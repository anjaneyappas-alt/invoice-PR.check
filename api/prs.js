export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const {
    ZOHO_CLIENT_ID,
    ZOHO_CLIENT_SECRET,
    ZOHO_REFRESH_TOKEN,
    ZOHO_ORG_ID,
    ZOHO_DC = 'in'
  } = process.env;

  if (!ZOHO_CLIENT_ID || !ZOHO_CLIENT_SECRET || !ZOHO_REFRESH_TOKEN || !ZOHO_ORG_ID) {
    return res.status(400).json({ error: 'Missing Zoho environment variables on Vercel.' });
  }

  try {
    // 1. Refresh Zoho OAuth Access Token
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
    if (!tokenData.access_token) {
      return res.status(401).json({ error: 'Failed to refresh Zoho token', details: tokenData });
    }
    const accessToken = tokenData.access_token;

    // 2. Fetch Purchase Receives from Zoho Inventory
    const dateFilter = req.query.date || new Date().toISOString().split('T')[0];
    const listUrl = `https://www.zohoapis.${ZOHO_DC}/inventory/v1/purchasereceives?organization_id=${ZOHO_ORG_ID}&sort_column=date&sort_order=D&per_page=50`;
    const listRes = await fetch(listUrl, {
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}` }
    });
    const listJson = await listRes.json();
    const allPrs = listJson.purchasereceives || [];

    // Filter by date if requested (or return today's / latest if none match today)
    const filtered = req.query.all === 'true'
      ? allPrs
      : allPrs.filter(pr => pr.date === dateFilter);
    const targetPrs = filtered.length > 0 ? filtered : allPrs.slice(0, 20);

    // 3. Hydrate line items and attachment metadata for each PR
    const detailedPrs = await Promise.all(
      targetPrs.map(async (pr) => {
        try {
          const detailRes = await fetch(
            `https://www.zohoapis.${ZOHO_DC}/inventory/v1/purchasereceives/${pr.purchasereceive_id}?organization_id=${ZOHO_ORG_ID}`,
            { headers: { Authorization: `Zoho-oauthtoken ${accessToken}` } }
          );
          const detailJson = await detailRes.json();
          const full = detailJson.purchasereceive || pr;
          const docs = full.documents || [];
          return {
            purchasereceive_id: full.purchasereceive_id,
            purchasereceive_number: full.purchasereceive_number,
            purchaseorder_number: full.purchaseorder_number || pr.purchaseorder_number || '-',
            date: full.date,
            vendor_name: full.vendor_name,
            status: (full.status || 'RECEIVED').toUpperCase(),
            billed_status: full.billed_status || pr.billed_status || 'unbilled',
            total_quantity: (full.line_items || []).reduce((sum, li) => sum + Number(li.quantity || 0), 0),
            line_items: (full.line_items || []).map((li) => ({
              line_item_id: li.line_item_id,
              item_id: li.item_id,
              sku: li.sku || '',
              name: li.name || li.item_name || '',
              quantity: Number(li.quantity || 0),
              unit: li.unit || 'Nos'
            })),
            documents: docs.map((d) => ({
              document_id: d.document_id,
              file_name: d.file_name,
              file_type: d.file_type
            })),
            has_attachment: docs.length > 0
          };
        } catch (err) {
          return {
            ...pr,
            line_items: [],
            documents: [],
            has_attachment: false
          };
        }
      })
    );

    return res.status(200).json({
      date: dateFilter,
      count: detailedPrs.length,
      purchasereceives: detailedPrs
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
