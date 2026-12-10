export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const {
    ZOHO_CLIENT_ID,
    ZOHO_CLIENT_SECRET,
    ZOHO_REFRESH_TOKEN,
    ZOHO_ORG_ID,
    ZOHO_DC = 'in',
    GEMINI_API_KEY
  } = process.env;

  if (!GEMINI_API_KEY) {
    return res.status(400).json({ error: 'Missing GEMINI_API_KEY environment variable on Vercel.' });
  }

  try {
    const { pr, customImageBase64, customMimeType, inventoryMaster = [] } = req.body;
    if (!pr) return res.status(400).json({ error: 'Missing PR payload.' });

    let fileBase64 = customImageBase64 || null;
    let mimeType = customMimeType || 'image/jpeg';

    // Fetch attached document from Zoho if no custom image was uploaded
    if (!fileBase64) {
      if ((!pr.documents || pr.documents.length === 0) && !pr.has_attachment) {
        return res.status(400).json({ error: 'No invoice image/PDF attached to this Purchase Receive in Zoho.' });
      }
      const tokenRes = await fetch(`https://accounts.zoho.${ZOHO_DC}/oauth/v2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          refresh_token: ZOHO_REFRESH_TOKEN,
          client_id: ZOHO_CLIENT_ID,
          client_secret: ZOHO_CLIENT_SECRET,
          grant_type: 'refresh_token'
        })
      });
      const tokenData = await tokenRes.json();
      const accessToken = tokenData.access_token;

      const doc = pr.documents?.[0];
      const base = pr.api_base || `https://www.zohoapis.${ZOHO_DC}/books/v3`;

      // Try multiple Zoho attachment download endpoints (Books & Inventory formats)
      const candidateUrls = [];
      if (doc?.document_id) {
        candidateUrls.push(`${base}/purchasereceives/${pr.purchasereceive_id}/documents/${doc.document_id}?organization_id=${ZOHO_ORG_ID}`);
        candidateUrls.push(`https://www.zohoapis.${ZOHO_DC}/books/v3/documents/${doc.document_id}?organization_id=${ZOHO_ORG_ID}`);
        candidateUrls.push(`https://www.zohoapis.${ZOHO_DC}/inventory/v1/documents/${doc.document_id}?organization_id=${ZOHO_ORG_ID}`);
      }
      candidateUrls.push(`${base}/purchasereceives/${pr.purchasereceive_id}/attachment?organization_id=${ZOHO_ORG_ID}`);

      let docRes = null;
      for (const url of candidateUrls) {
        const attempt = await fetch(url, {
          headers: { Authorization: `Zoho-oauthtoken ${accessToken}` }
        });
        const ct = attempt.headers.get('content-type') || '';
        if (attempt.ok && !ct.includes('application/json')) {
          docRes = attempt;
          break;
        }
      }

      if (!docRes) {
        return res.status(502).json({ error: 'Failed to download attached invoice from Zoho (check ZohoBooks.documents.READ scope).' });
      }

      const arrayBuf = await docRes.arrayBuffer();
      fileBase64 = Buffer.from(arrayBuf).toString('base64');
      const ct = docRes.headers.get('content-type');
      if (ct) mimeType = ct.split(';')[0];
      else if ((doc?.file_name || '').toLowerCase().endsWith('.pdf')) mimeType = 'application/pdf';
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

CATALOG SKU REFERENCE (use to map invoice item names to PR SKUs if needed):
${JSON.stringify(inventoryMaster.slice(0, 400))}

INSTRUCTIONS:
1. Extract the supplier invoice number, subtotal, CGST/SGST/IGST, round-off, and grand total from the invoice.
2. Match every line item on the supplier invoice against the PR line items (and check if any PR item is missing from the invoice or vice versa).
3. Compare Invoice Quantity (inv_qty) vs PR Received Quantity (pr_qty).
4. Compute diff = pr_qty - inv_qty for each line.
5. Return ONLY valid JSON matching this exact schema:
{
  "invoice_number": "INV-XXXX",
  "vendor_name": "Supplier Name",
  "is_match": true or false,
  "difference_count": number of lines with variance,
  "summary": "Clear, concise audit summary matching this style: Invoice INV-001668 (Bridgemond Technologies) vs PR-08850: 1 difference. Line 9 (Sturlite Nuro 40W batten) is billed for 1, but the PR received 3, so 2 extra units came in (28 received vs 26 billed). Verified against printed subtotal ₹6,676.00 and total ₹7,878.00.",
  "lines": [
    {
      "inv_line": 1,
      "invoice_item": "Item description as printed on invoice",
      "pr_sku": "Matching PR SKU",
      "inv_qty": 1,
      "pr_qty": 1,
      "diff": 0,
      "status": "MATCH" or "VARIANCE"
    }
  ],
  "total_inv_qty": 26,
  "total_pr_qty": 28,
  "total_diff": 2
}`;

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: fileBase64 } }
              ]
            }
          ],
          generationConfig: {
            response_mime_type: 'application/json',
            temperature: 0.1
          }
        })
      }
    );

    const geminiJson = await geminiRes.json();
    const rawText = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      return res.status(502).json({ error: 'Gemini AI returned an empty response', raw: geminiJson });
    }

    const parsed = JSON.parse(rawText);
    return res.status(200).json(parsed);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
