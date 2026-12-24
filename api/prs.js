import { getZohoAccessToken } from './_zohoAuth.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { ZOHO_ORG_ID, ZOHO_DC = 'in' } = process.env;
  if (!ZOHO_ORG_ID) {
    return res.status(400).json({ error: 'Missing ZOHO_ORG_ID environment variable.' });
  }

  try {
    const accessToken = await getZohoAccessToken();
    const headers = { Authorization: `Zoho-oauthtoken ${accessToken}` };

    const date30DaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
      .toISOString()
      .split('T')[0];

    const url = new URL(`https://www.zohoapis.${ZOHO_DC}/inventory/v1/purchasereceives`);
    url.searchParams.set('organization_id', ZOHO_ORG_ID);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : '';
    // With a chosen date, filter here instead of relying on Zoho's date parameters
    if (!date) url.searchParams.set('date_after', date30DaysAgo);
    url.searchParams.set('per_page', '200');
    url.searchParams.set('sort_column', 'created_time');
    url.searchParams.set('sort_order', 'D');

    const allPrs = [];
    // ?days=N lists everything received in the last N calendar days, in parts (see offset below)
    const days = Math.min(Number(req.query.days) || 0, 30);
    const since = days ? new Date(Date.now() + 5.5 * 3600000 - (days - 1) * 86400000).toISOString().split('T')[0] : '';

    // Zoho's list rows don't always carry `date`; fall back to the other date fields
    const dayOf = p => String(p.date || p.receive_date || p.created_time || '').slice(0, 10);

    for (let page = 1; page <= 10; page++) {
      url.searchParams.set('page', String(page));
      const prRes = await fetch(url.toString(), { headers });
      const prJson = await prRes.json();

      if (!prJson.purchasereceives) {
        return res.status(502).json({ error: 'Zoho Purchase Receives API error', details: prJson });
      }
      allPrs.push(...prJson.purchasereceives);

      // Stop once we have gone further back than the chosen date
      const passedDate = prJson.purchasereceives.some(p => dayOf(p) && dayOf(p) < (date || since));
      const dated = prJson.purchasereceives.some(p => dayOf(p));
      if (!(date || since) || !dated || passedDate || !prJson.page_context?.has_more_page) break;
    }
    const hoursWindow = Number(req.query.hours || 15);
    let targetPrs = allPrs;

    if (since) {
      targetPrs = allPrs.filter(p => dayOf(p) >= since);
    } else if (date) {
      targetPrs = allPrs.filter(p => dayOf(p) === date);
      // Nothing on that day: show the most recent day that has PRs
      if (!targetPrs.length) {
        const latestDate = allPrs.map(dayOf).sort().pop();
        targetPrs = latestDate ? allPrs.filter(p => dayOf(p) === latestDate) : allPrs.slice(0, 30);
      }
    } else if (allPrs.length > 0 && req.query.all !== 'true') {
      const timestamps = allPrs
        .map(p => Date.parse(p.created_time || p.date))
        .filter(t => !Number.isNaN(t));

      if (timestamps.length > 0) {
        const latestTime = Math.max(...timestamps);
        const cutoffTime = latestTime - hoursWindow * 60 * 60 * 1000;
        const recent = allPrs.filter(p => {
          const t = Date.parse(p.created_time || p.date);
          return !Number.isNaN(t) && t >= cutoffTime;
        });
        if (recent.length > 0) targetPrs = recent;
      }
    }

    // Each PR needs its own Zoho calls and Zoho blocks the whole organisation above its per-minute limit,
    // so at most 30 are detailed per request. Pass next_offset back (after a pause) to get the rest.
    // skip=PR-1,PR-2 leaves out PRs already checked, so no calls are spent on them.
    const skip = new Set(String(req.query.skip || '').split(',').map(s => s.trim()).filter(Boolean));
    targetPrs = targetPrs.filter(p => !skip.has(p.purchasereceive_number));
    // list=1 returns only number, vendor and time: no per-PR Zoho calls
    if (req.query.list) {
      return res.status(200).json({
        total: targetPrs.length,
        rows: targetPrs.map(p => ({ pr: p.purchasereceive_number, vendor: p.vendor_name, date: dayOf(p), created_time: p.created_time || '' }))
      });
    }
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const limit = Math.min(Number(req.query.limit) > 0 ? Number(req.query.limit) : 30, 30);
    const part = targetPrs.slice(offset, offset + limit);
    const detail = async (pr) => {
        const prId = pr.purchasereceive_id;
        try {
          const detailUrl = `https://www.zohoapis.${ZOHO_DC}/inventory/v1/purchasereceives/${prId}?organization_id=${ZOHO_ORG_ID}`;
          const detailRes = await fetch(detailUrl, { headers });
          const detailJson = await detailRes.json();
          const full = detailJson.purchasereceive || pr;

          let docs = [...(full.documents || []), ...(full.attachments || [])];

          if (docs.length === 0) {
            const attUrl = `https://www.zohoapis.${ZOHO_DC}/inventory/v1/purchasereceives/${prId}/attachments?organization_id=${ZOHO_ORG_ID}`;
            const attRes = await fetch(attUrl, { headers });
            const attJson = await attRes.json();
            if (Array.isArray(attJson.attachments)) {
              docs = attJson.attachments;
            }
          }

          if (!detailJson.purchasereceive) throw new Error(detailJson.message || 'Zoho detail error');

          return {
            purchasereceive_id: prId,
            purchasereceive_number: full.purchasereceive_number || pr.purchasereceive_number,
            purchaseorder_number: full.purchaseorder_number || pr.purchaseorder_number || '-',
            date: full.date || pr.date,
            created_time: full.created_time || pr.created_time,
            vendor_name: full.vendor_name || pr.vendor_name,
            status: (full.status || pr.status || 'RECEIVED').toUpperCase(),
            billed_status: full.billed_status || pr.billed_status || 'unbilled',
            total_quantity: (full.line_items || []).reduce(
              (sum, li) => sum + Number(li.quantity || li.quantity_received || 0),
              0
            ),
            line_items: (full.line_items || []).map((li) => ({
              line_item_id: li.line_item_id,
              item_id: li.item_id,
              sku: li.sku || '',
              name: li.name || li.item_name || '',
              quantity: Number(li.quantity || li.quantity_received || 0),
              unit: li.unit || 'Nos'
            })),
            documents: docs.map((d) => ({
              document_id: d.document_id || d.attachment_id,
              file_name: d.file_name || 'Invoice',
              file_type: d.file_type || ''
            })),
            has_attachment: docs.length > 0
          };
        } catch (err) {
          return {
            purchasereceive_id: prId,
            purchasereceive_number: pr.purchasereceive_number,
            purchaseorder_number: pr.purchaseorder_number || '-',
            date: pr.date,
            vendor_name: pr.vendor_name,
            status: (pr.status || 'RECEIVED').toUpperCase(),
            billed_status: pr.billed_status || 'unbilled',
            total_quantity: 0,
            line_items: [],
            documents: [],
            has_attachment: false,
            incomplete: true
          };
        }
    };

    const detailedPrs = [];
    for (let i = 0; i < part.length; i += 8) {
      detailedPrs.push(...await Promise.all(part.slice(i, i + 8).map(detail)));
    }

    return res.status(200).json({
      count: detailedPrs.length,
      total: targetPrs.length,
      list_fields: Object.keys(allPrs[0] || {}).filter(k => /date|time/i.test(k)),
      next_offset: offset + part.length < targetPrs.length ? offset + part.length : null,
      purchasereceives: detailedPrs
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
