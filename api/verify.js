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

  // Support free no-billing keys: OpenRouter (sk-or-...), Groq (gsk_...), or AI Studio (AIza...)
  const rawKey = (overrideApiKey || process.env.OPENROUTER_API_KEY || process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY || '').trim();
  const isUsableAiKey = rawKey && !rawKey.startsWith('AQ.');

  try {
    if (!pr) return res.status(400).json({ error: 'Missing PR payload.' });

    let fileBase64 = customImageBase64 || null;
    let mimeType = customMimeType || 'image/jpeg';
    let fileName = pr.documents?.[0]?.file_name || 'invoice.jpg';

    if (!fileBase64) {
      if (!pr.documents || pr.documents.length === 0) {
        return res.status(400).json({ error: 'No invoice image/PDF attached to this Purchase Receive in Zoho.' });
      }
      const accessToken = await getZohoAccessToken();
      const headers = { Authorization: `Zoho-oauthtoken ${accessToken}` };
      const doc = pr.documents[0];
      fileName = doc.file_name || fileName;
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
      mimeType = detectMimeType(docRes.headers.get('content-type'), fileName, fileBase64);
    }

    // If no free AI Vision key is configured, return the downloaded invoice so browser OCR processes it with 0 API keys
    if (!isUsableAiKey) {
      return res.status(200).json({
        fallback_browser_ocr: true,
        file_base64: fileBase64,
        mime_type: mimeType,
        file_name: fileName
      });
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
${JSON.stringify(inventoryMaster.slice(0, 350))}

Return ONLY raw valid JSON (no markdown fences, no extra text) matching this exact schema:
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

    const dataUrl = `data:${mimeType};base64,${fileBase64}`;
    let rawText = null;
    const errors = [];

    // 1. OpenRouter Free Vision (sk-or-...) — 100% free, no credit card required
    if (rawKey.startsWith('sk-or-')) {
      const orModels = [
        'google/gemma-4-31b-it:free',
        'nvidia/nemotron-3.5-super-vl:free',
        'openrouter/free'
      ];
      for (const model of orModels) {
        const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rawKey}`,
            'HTTP-Referer': 'https://homerun-pr-verifier.vercel.app',
            'X-Title': 'HomeRun PR Verifier'
          },
          body: JSON.stringify({
            model,
            temperature: 0.1,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  { type: 'image_url', image_url: { url: dataUrl } }
                ]
              }
            ]
          })
        });
        const json = await resp.json();
        rawText = json?.choices?.[0]?.message?.content || null;
        if (rawText) break;
        errors.push(`[OpenRouter ${model}] ${json?.error?.message || resp.status}`);
      }
    }
    // 2. Groq Free Vision (gsk_...) — 100% free tier, no credit card required
    else if (rawKey.startsWith('gsk_')) {
      const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rawKey}`
        },
        body: JSON.stringify({
          model: 'meta-llama/llama-4-scout-17b-16e-instruct',
          temperature: 0.1,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: dataUrl } }
              ]
            }
          ]
        })
      });
      const json = await resp.json();
      rawText = json?.choices?.[0]?.message?.content || null;
      if (!rawText) {
        errors.push(`[Groq] ${json?.error?.message || resp.status}`);
      }
    }
    // 3. Google AI Studio Free Key (AIza...)
    else {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(rawKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: fileBase64 } }] }],
            generationConfig: { temperature: 0.1 }
          })
        }
      );
      const json = await resp.json();
      rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || null;
      if (!rawText) {
        errors.push(`[Gemini] ${json?.error?.message || resp.status}`);
      }
    }

    // If external AI failed or hit rate limit, seamlessly fall back to built-in Browser OCR instead of failing!
    if (!rawText) {
      return res.status(200).json({
        fallback_browser_ocr: true,
        ai_warning: errors.join(' | '),
        file_base64: fileBase64,
        mime_type: mimeType,
        file_name: fileName
      });
    }

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    const cleanedJson = jsonMatch ? jsonMatch[0] : rawText;
    const parsed = JSON.parse(cleanedJson);
    parsed.file_base64 = fileBase64;
    parsed.mime_type = mimeType;
    return res.status(200).json(parsed);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
