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

    const dateFilter = req.query.date || new Date().toISOString().split('T')[0];

    // 1. Try Zoho Inventory v1 sorted descending (latest first)
    const invBase = `https://www.zohoapis.${ZOHO_DC}/inventory/v1`;
    const invUrl = `${invBase}/purchasereceives?organization_id=${ZOHO_ORG_ID}&sort_column=created_time&sort_order=D&per_page=50`;
    const invRes = await fetch(invUrl, {
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}` }
    });
    const invJson = await invRes.json();

    // 2. Try Zoho Books v3 sorted descending (latest first)
    const booksBase = `https://www.zohoapis.${ZOHO_DC}/books/v3`;
    const booksUrl = `${booksBase}/purchasereceives?organization_id=${ZOHO_ORG_ID}&sort_column=created_time&sort_order=D&per_page=50`;
    const booksRes = await fetch(booksUrl, {
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}` }
    });
    const booksJson = await booksRes.json();

    let apiBase = invBase;
    let allPrs = invJson.purchasereceives || [];

    if (allPrs.length === 0 && (booksJson.purchasereceives || []).length > 0) {
      apiBase = booksBase;
      allPrs = booksJson.purchasereceives;
    }

    // Sort descending by PR number / created_time / date so newest PR is always at top
    allPrs.sort((a, b) => {
      const numA = String(a.purchasereceive_number || a.receive_number || '');
      const numB = String(b.purchasereceive_number || b.receive_number || '');
      return numB.localeCompare(numA, undefined, { numeric: true });
    });

    // Filter to selected date if matches exist, otherwise show the latest 25 PRs
    const filtered = (req.query.all === 'true' || !dateFilter)
      ? allPrs
      : allPrs.filter(pr => pr.date === dateFilter);
    const targetPrs = filtered.length > 0 ? filtered : allPrs.slice(0, 25);

    const detailedPrs = await Promise.all(
      targetPrs.map(async (pr) => {
        const prId = pr.purchasereceive_id || pr.receive_id;
        try {
          const detailRes = await fetch(
            `${apiBase}/purchasereceives/${prId}?organization_id=${ZOHO_ORG_ID}`,
            { headers: { Authorization: `Zoho-oauthtoken ${accessToken}` } }
          );
          const detailJson = await detailRes.json();
          const full = detailJson.purchasereceive || detailJson.receive || pr;
          const docs = full.documents || [];
          const prNumber =
            full.purchasereceive_number ||
            full.receive_number ||
            pr.purchasereceive_number ||
            pr.receive_number ||
            prId;

          return {
            api_base: apiBase,
            purchasereceive_id: prId,
            purchasereceive_number: prNumber,
            purchaseorder_number: full.purchaseorder_number || pr.purchaseorder_number || '-',
            date: full.date || pr.date,
            vendor_name: full.vendor_name || pr.vendor_name,
            status: (full.status || pr.status || 'RECEIVED').toUpperCase(),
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
            has_attachment: docs.length > 0 || Boolean(full.attachment_name)
          };
        } catch (err) {
          return {
            api_base: apiBase,
            purchasereceive_id: prId,
            purchasereceive_number: pr.purchasereceive_number || pr.receive_number || prId,
            purchaseorder_number: pr.purchaseorder_number || '-',
            date: pr.date,
            vendor_name: pr.vendor_name,
            status: (pr.status || 'RECEIVED').toUpperCase(),
            billed_status: pr.billed_status || 'unbilled',
            total_quantity: 0,
            line_items: [],
            documents: [],
            has_attachment: false
          };
        }
      })
    );

    return res.status(200).json({
      date: dateFilter,
      api_used: apiBase,
      count: detailedPrs.length,
      purchasereceives: detailedPrs
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
