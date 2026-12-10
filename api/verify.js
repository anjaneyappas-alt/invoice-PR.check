import { getZohoAccessToken } from './_zohoAuth.js';

function detectMimeType(contentType, fileName = '', base64Data = '') {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  if (ct && ct !== 'application/octet-stream' && ct !== 'binary/octet-stream') {
    return ct;
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (base64Data.startsWith('JVBERi0')) return 'application/pdf';
  if (base64Data.startsWith('iVBORw0KGgo')) return 'image/png';
  if (base64Data.startsWith('UklGR')) return 'image/webp';
  return 'image/jpeg';
}

// Free-tier models offered in the page dropdown. The first one is the default.
const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.1-flash-lite'];

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { ZOHO_ORG_ID, ZOHO_DC = 'in', GEMINI_API_KEY } = process.env;
  const { pr, customImageBase64, customMimeType } = req.body || {};
  const apiKey = (GEMINI_API_KEY || '').trim();
  const model = MODELS.includes(req.body?.model) ? req.body.model : MODELS[0];

  try {
    if (!pr) return res.status(400).json({ error: 'Missing PR payload.' });

    const files = [];
    if (customImageBase64) {
      files.push({ mime_type: customMimeType || 'image/jpeg', data: customImageBase64 });
    } else {
      if (!pr.documents || pr.documents.length === 0) {
        return res.status(400).json({ error: 'No invoice image/PDF attached to this Purchase Receive in Zoho.' });
      }
      const accessToken = await getZohoAccessToken();
      const headers = { Authorization: `Zoho-oauthtoken ${accessToken}` };
      const invBase = `https://www.zohoapis.${ZOHO_DC}/inventory/v1`;

      // A PR can carry damage photos as well as the bill, so send up to 4 files
      for (const doc of pr.documents.slice(0, 4)) {
        const candidateUrls = [
          `${invBase}/purchasereceives/${pr.purchasereceive_id}/documents/${doc.document_id}?organization_id=${ZOHO_ORG_ID}`,
          `${invBase}/purchasereceives/${pr.purchasereceive_id}/attachments/${doc.document_id}?organization_id=${ZOHO_ORG_ID}`,
          `${invBase}/documents/${doc.document_id}?organization_id=${ZOHO_ORG_ID}`
        ];
        for (const url of candidateUrls) {
          const attempt = await fetch(url, { headers });
          const ct = attempt.headers.get('content-type') || '';
          if (attempt.ok && !ct.includes('application/json')) {
            const data = Buffer.from(await attempt.arrayBuffer()).toString('base64');
            files.push({ mime_type: detectMimeType(ct, doc.file_name || '', data), data });
            break;
          }
        }
      }
      if (!files.length) {
        return res.status(502).json({ error: 'Failed to download attached invoice from Zoho Inventory.' });
      }
    }

    const fail = (why, status = 502) => res.status(status).json({ error: why });
    if (!apiKey) return fail('GEMINI_API_KEY is not set in Vercel.', 400);

    const prompt = `Read the supplier invoice in the attached files. Ignore files that are not invoices or delivery bills, such as photos of goods or damage; if none is a bill, return an empty lines list. For every item line on the bill, copy the description and billed quantity, and match it to one SKU from the Purchase Receive lines below.
If no PR line clearly matches, set sku to "". Never guess. Do not include tax, freight or total rows.
If the invoice unit differs from the PR unit (for example box vs pieces), keep the printed quantity and say so in note.

PR LINES:
${JSON.stringify((pr.line_items || []).map(({ sku, name, quantity, unit }) => ({ sku, name, quantity, unit })))}

Return JSON only:
{"invoice_number":"","vendor_name":"","lines":[{"invoice_item":"","sku":"","qty":0,"note":""}]}`;

    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }, ...files.map((f) => ({ inline_data: f }))] }],
          generationConfig: {
            responseMimeType: 'application/json',
            // Keep the larger models quick enough for Vercel's 30s limit
            ...(['gemini-3.8-flash', 'gemini-4-hydrogen'].includes(model) && { thinkingConfig: { thinkingLevel: 'low' } })
          }
        })
      }
    );
    const json = await resp.json();
    const rawText = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('');
    if (!rawText) return fail(`${model} ${resp.status}: ${json?.error?.message || 'empty reply'}`, resp.status === 429 ? 429 : 502);

    const extracted = JSON.parse(rawText);
    if (!Array.isArray(extracted.lines) || extracted.lines.length === 0) {
      return fail('No invoice item lines found in the attached file(s).', 422);
    }

    const result = compare(pr, extracted);
    result.summary += ` Checked with ${model}.`;
    return res.status(200).json({ ...result, model });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

// The AI only reads and matches. All quantity checks are done here.
function compare(pr, extracted) {
  const clean = (v) => String(v ?? '').replace(/[<>]/g, '');
  const num = (v) => Number(String(v ?? '').replace(/,/g, '')) || 0;
  const key = (v) => String(v || '').trim().toUpperCase();

  const prBySku = new Map();
  for (const li of pr.line_items || []) {
    const k = key(li.sku) || key(li.name);
    const row = prBySku.get(k) || { sku: li.sku, name: li.name, qty: 0 };
    row.qty += num(li.quantity);
    prBySku.set(k, row);
  }

  const rows = new Map();
  extracted.lines.forEach((l, i) => {
    const k = prBySku.has(key(l.sku)) ? key(l.sku) : `unmatched-${i}`;
    const row = rows.get(k) || { items: [], qty: 0 };
    row.items.push(clean(l.invoice_item) + (l.note ? ` (${clean(l.note)})` : ''));
    row.qty += num(l.qty);
    rows.set(k, row);
  });
  for (const k of prBySku.keys()) {
    if (!rows.has(k)) rows.set(k, { items: [], qty: 0 });
  }

  const lines = [...rows].map(([k, row], i) => {
    const match = prBySku.get(k);
    const prQty = match ? match.qty : 0;
    const diff = Math.round((prQty - row.qty) * 1000) / 1000;
    return {
      inv_line: row.items.length ? i + 1 : '-',
      invoice_item: row.items.join(' + ') || `${clean(match.name)} (not on invoice)`,
      pr_sku: match ? clean(match.sku) || '-' : 'Not in PR',
      inv_qty: row.qty,
      pr_qty: prQty,
      diff,
      status: match && diff === 0 ? 'MATCH' : 'VARIANCE'
    };
  });

  const count = lines.filter((l) => l.status === 'VARIANCE').length;
  const totalInv = lines.reduce((s, l) => s + l.inv_qty, 0);
  const totalPr = lines.reduce((s, l) => s + l.pr_qty, 0);
  return {
    invoice_number: clean(extracted.invoice_number),
    vendor_name: clean(extracted.vendor_name),
    is_match: count === 0,
    difference_count: count,
    summary: `Invoice ${clean(extracted.invoice_number) || '(number not read)'} vs ${clean(pr.purchasereceive_number)}: ${count} difference(s). Invoice qty ${totalInv}, PR qty ${totalPr}.`,
    lines,
    total_inv_qty: totalInv,
    total_pr_qty: totalPr,
    total_diff: Math.round((totalPr - totalInv) * 1000) / 1000
  };
}
