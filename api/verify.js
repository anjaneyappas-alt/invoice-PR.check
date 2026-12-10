import { getZohoAccessToken } from './_zohoAuth.js';

function detectMimeType(contentType, fileName = '') {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  if (ct && ct !== 'application/octet-stream' && ct !== 'binary/octet-stream') {
    return ct;
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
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
    return res.status(400).json({ error: 'Missing GEMINI_API_KEY. Set it in Vercel Env Vars or paste it in the top API Key box.' });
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
      mimeType = detectMimeType(docRes.headers.get('content-type'), doc.file_name || '');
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

    // Compatible with both Vertex AI Express (AQ.*) and AI Studio (AIza*) without unsupported v1 fields
    const payloadObj = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: mimeType,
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

    const isVertexKey = apiKey.startsWith('AQ.');
    const endpoints = isVertexKey
      ? [
          `https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
          `https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.0-flash-001:generateContent?key=${encodeURIComponent(apiKey)}`,
          `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`
        ]
      : [
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`
        ];

    let rawText = null;
    const errors = [];

    for (const url of endpoints) {
      const geminiRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadObj)
      });
      const geminiJson = await geminiRes.json();
      rawText = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text || null;
      if (rawText) break;
      const errMsg = geminiJson?.error?.message || JSON.stringify(geminiJson);
      errors.push(`[${geminiRes.status}] ${errMsg}`);
    }

    if (!rawText) {
      return res.status(502).json({ error: `Gemini API failed: ${errors.join(' | ')}` });
    }

    // Extract JSON object cleanly even if wrapped in markdown fences
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    const cleanedJson = jsonMatch ? jsonMatch[0] : rawText;
    const parsed = JSON.parse(cleanedJson);
    return res.status(200).json(parsed);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
