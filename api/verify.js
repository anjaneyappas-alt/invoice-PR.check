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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { ZOHO_ORG_ID, ZOHO_DC = 'in' } = process.env;
  const { pr, customImageBase64, customMimeType, inventoryMaster = [], overrideApiKey } = req.body || {};
  const apiKey = (overrideApiKey || process.env.GEMINI_API_KEY || '').trim();

  if (!apiKey) {
    return res.status(400).json({ error: 'Missing GEMINI_API_KEY. Paste your free Google AI Studio key in the top AI Key button.' });
  }

  try {
    if (!pr) return res.status(400).json({ error: 'Missing PR payload.' });

    let fileBase64 = customImageBase64 || null;
    let mimeType = customMimeType || 'image/jpeg';

    if (!fileBase64) {
      if (!pr.documents || pr.documents.length === 0) {
        return res.status(400).json({ error: 'No invoice image/PDF attached to this Purchase Receive in Zoho.' });
      }
      const accessToken = await getZohoAccessToken();
      const headers = { Authorization: `Zoho-oauthtoken ${accessToken}` };
      const doc = pr.documents[0];
      const invBase = `https://www.zohoapis.${ZOHO_DC}/inventory/v1`;

      const candidateUrls = [
        `${invBase}/purchasereceives/${pr.purchasereceive_id}/documents/${doc.document_id}?organization_id=${ZOHO_ORG_ID}`,
        `${invBase}/purchasereceives/${pr.purchasereceive_id}/attachments/${doc.document_id}?organization_id=${ZOHO_ORG_ID}`,
        `${invBase}/documents/${doc.document_id}?organization_id=${ZOHO_ORG_ID}`
      ];

      let docRes = null;
      for (const url of candidateUrls) {
        const attempt = await fetch(url, { headers });
        const ct = attempt.headers.get('content-type') || '';
        if (attempt.ok && !ct.includes('application/json')) {
          docRes = attempt;
          break;
        }
      }

      if (!docRes) {
        return res.status(502).json({ error: 'Failed to download attached invoice from Zoho Inventory.' });
      }

      const arrayBuf = await docRes.arrayBuffer();
      fileBase64 = Buffer.from(arrayBuf).toString('base64');
      mimeType = detectMimeType(docRes.headers.get('content-type'), doc.file_name || '', fileBase64);
    }

    const prompt = `You are an expert warehouse Purchase Receive (PR) auditor for HomeRun Commerce Private Limited.
Compare the attached supplier invoice image/PDF line-by-line against the Zoho Purchase Receive record below.

PURCHASE RECEIVE DATA:
${JSON.stringify({
  pr_number: pr.purchasereceive_number,
  po_number: pr.purchaseorder_number,
  vendor_name: pr.vendor_name,
  date: pr.date,
  line_items: pr.line_items
}, null, 2)}

CATALOG SKU REFERENCE:
${JSON.stringify(inventoryMaster.slice(0, 400))}

Return ONLY raw valid JSON (no markdown, no explanation outside JSON) matching this exact schema:
{
  "invoice_number": "INV-XXXX",
  "vendor_name": "Supplier Name",
  "is_match": true,
  "difference_count": 0,
  "summary": "Plain-English summary comparing invoice items, quantities, subtotal, and GST against the PR.",
  "lines": [
    {
      "inv_line": 1,
      "invoice_item": "Item description as printed on invoice",
      "pr_sku": "Matching PR SKU",
      "inv_qty": 1,
      "pr_qty": 1,
      "diff": 0,
      "status": "MATCH"
    }
  ],
  "total_inv_qty": 0,
  "total_pr_qty": 0,
  "total_diff": 0
}`;

    // Always use the free Gemini Developer API (generativelanguage.googleapis.com) — no Google Cloud billing required
    const payloadObj = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inline_data: {
                mime_type: mimeType,
                data: fileBase64
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1
      }
    };

    const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'];
    let rawText = null;
    const errors = [];

    for (const model of models) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const geminiRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(payloadObj)
      });
      const geminiJson = await geminiRes.json();
      rawText = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text || null;
      if (rawText) break;
      const errMsg = geminiJson?.error?.message || JSON.stringify(geminiJson);
      errors.push(`[${model} ${geminiRes.status}] ${errMsg}`);
    }

    if (!rawText) {
      return res.status(502).json({ error: `Gemini API failed: ${errors.join(' | ')}` });
    }

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    const cleanedJson = jsonMatch ? jsonMatch[0] : rawText;
    const parsed = JSON.parse(cleanedJson);
    return res.status(200).json(parsed);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
