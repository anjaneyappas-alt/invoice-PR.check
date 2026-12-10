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
  const { pr } = req.body || {};

  try {
    if (!pr) return res.status(400).json({ error: 'Missing PR payload.' });
    if (!pr.documents || pr.documents.length === 0) {
      return res.status(400).json({ error: 'No invoice image or PDF is attached to this PR in Zoho.' });
    }

    const accessToken = await getZohoAccessToken();
    const headers = { Authorization: `Zoho-oauthtoken ${accessToken}` };
    const doc = pr.documents[0];
    const fileName = doc.file_name || 'invoice.jpg';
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
    const fileBase64 = Buffer.from(arrayBuf).toString('base64');
    const mimeType = detectMimeType(docRes.headers.get('content-type'), fileName, fileBase64);

    return res.status(200).json({
      file_base64: fileBase64,
      mime_type: mimeType,
      file_name: fileName
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
