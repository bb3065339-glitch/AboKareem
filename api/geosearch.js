// Geocoding proxy for the address sheet.
// Nominatim's usage policy wants an identifying User-Agent, which a browser page cannot set,
// so the search goes through here. Results are cached at the edge for a day.
const UA = 'AboKareemRestaurantSite/1.0 (https://akre-nine.vercel.app; +201200440463)';

module.exports = async (req, res) => {
  const q = String((req.query && req.query.q) || '').trim().slice(0, 140);
  if (q.length < 3) {
    res.status(400).json({ error: 'query too short' });
    return;
  }
  const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=0&limit=5&accept-language=ar&countrycodes=eg&q=' + encodeURIComponent(q);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json', 'Accept-Language': 'ar' }
    });
    if (!r.ok) {
      res.status(502).json({ error: 'upstream ' + r.status });
      return;
    }
    const j = await r.json();
    const out = (Array.isArray(j) ? j : []).slice(0, 5).map((x) => ({
      lat: Number(x.lat),
      lon: Number(x.lon),
      name: String(x.display_name || '').slice(0, 220)
    })).filter((x) => isFinite(x.lat) && isFinite(x.lon) && x.name);
    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).json(out);
  } catch (e) {
    res.status(502).json({ error: 'upstream failed' });
  }
};
