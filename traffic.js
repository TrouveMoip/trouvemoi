const crypto = require('crypto');

const BOT_RE = /bot|crawl|spider|slurp|monitor|uptime|curl|wget|headless|preview/i;
const SKIP_RE = /^(\/admin|\/cron|\/api|\/webhook|\/uploads|\/static|\/favicon|\/robots|\/sitemap|\/pro\/\d+\/qr)/;

function clientCountry(req) {
  const c = String(req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || req.headers['x-country-code'] || '').toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : 'ZZ';
}

function trackingMiddleware(pool) {
  return (req, res, next) => {
    try {
      if (req.method !== 'GET' || SKIP_RE.test(req.path) || /\.[a-z0-9]{2,5}$/i.test(req.path)) return next();
      const ua = String(req.headers['user-agent'] || '');
      if (!ua || BOT_RE.test(ua)) return next();
      // Aucune IP ni cookie stocké : empreinte anonyme salée par jour, impossible à relier d'un jour à l'autre.
      const day = new Date().toISOString().slice(0, 10);
      const secret = process.env.TRAFFIC_SALT || process.env.ADMIN_PASSWORD || 'tm';
      const fingerprint = crypto.createHash('sha256').update(`${day}|${secret}|${req.ip}|${ua}`).digest('hex').slice(0, 24);
      const path = req.path.length > 120 ? req.path.slice(0, 120) : req.path;
      pool.query(`INSERT INTO site_visits (visit_day, country, path, fingerprint) VALUES ($1::date, $2, $3, $4)`, [day, clientCountry(req), path, fingerprint])
        .catch(() => {});
    } catch (e) { /* le suivi ne doit jamais bloquer une page */ }
    next();
  };
}

const COUNTRY_NAMES = (() => {
  try { return new Intl.DisplayNames(['fr'], { type: 'region' }); } catch (e) { return null; }
})();
function countryLabel(code) {
  if (code === 'ZZ') return 'Inconnu';
  try { return (COUNTRY_NAMES && COUNTRY_NAMES.of(code)) || code; } catch (e) { return code; }
}
function flag(code) {
  if (!/^[A-Z]{2}$/.test(code) || code === 'ZZ') return '🌐';
  return String.fromCodePoint(...[...code].map(c => 127397 + c.charCodeAt(0)));
}

function trafficRouter(express, pool, page, requireAdmin, escapeHtml) {
  const router = express.Router();
  router.get('/trafic', requireAdmin, async (req, res) => {
    const periods = { jour: ['Aujourd\'hui (24 h)', "1 day", 'hour'], semaine: ['7 derniers jours', "7 days", 'day'], mois: ['30 derniers jours', "30 days", 'day'] };
    const key = periods[req.query.periode] ? req.query.periode : 'jour';
    const [label, interval, bucket] = periods[key];
    const since = `NOW() - INTERVAL '${interval}'`;
    const one = async (sql) => (await pool.query(sql)).rows;
    const [tot] = await one(`SELECT COUNT(*)::int AS views, COUNT(DISTINCT visit_day || fingerprint)::int AS visitors FROM site_visits WHERE created_at >= ${since}`);
    const series = await one(`SELECT date_trunc('${bucket}', created_at) AS t, COUNT(*)::int AS views FROM site_visits WHERE created_at >= ${since} GROUP BY 1 ORDER BY 1`);
    const countries = await one(`SELECT country, COUNT(*)::int AS views, COUNT(DISTINCT visit_day || fingerprint)::int AS visitors FROM site_visits WHERE created_at >= ${since} GROUP BY country ORDER BY views DESC LIMIT 25`);
    const pages = await one(`SELECT path, COUNT(*)::int AS views FROM site_visits WHERE created_at >= ${since} GROUP BY path ORDER BY views DESC LIMIT 10`);
    const max = Math.max(1, ...series.map(s => s.views));
    const fmt = (d) => { const x = new Date(d); return bucket === 'hour' ? x.getHours() + 'h' : x.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }); };
    const bars = series.map(s => `<div style="flex:1; min-width:14px; display:flex; flex-direction:column; align-items:center; justify-content:flex-end;" title="${escapeHtml(fmt(s.t))} : ${s.views}"><div style="width:80%; height:${Math.max(3, Math.round(s.views / max * 150))}px; background:linear-gradient(180deg,#2563eb,#1e3a8a); border-radius:4px 4px 0 0;"></div><span style="font-size:10px; color:#64748b; margin-top:4px;">${escapeHtml(fmt(s.t))}</span></div>`).join('');
    const tabs = Object.keys(periods).map(k => `<a href="/admin/trafic?periode=${k}" style="padding:10px 18px; border-radius:999px; text-decoration:none; font-weight:700; ${k === key ? 'background:#1e3a8a; color:#fff;' : 'background:#e2e8f0; color:#0f172a;'}">${k === 'jour' ? 'Jour' : k === 'semaine' ? 'Semaine' : 'Mois'}</a>`).join(' ');
    const kpi = (t, v) => `<div style="flex:1; min-width:160px; background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:18px;"><div style="font-size:13px; color:#64748b;">${t}</div><div style="font-size:30px; font-weight:900; color:#1e3a8a;">${v}</div></div>`;
    const rows = countries.map(c => `<tr><td style="padding:8px;">${flag(c.country)} ${escapeHtml(countryLabel(c.country))}</td><td style="padding:8px; text-align:right;">${c.visitors}</td><td style="padding:8px; text-align:right; font-weight:700;">${c.views}</td></tr>`).join('');
    const prow = pages.map(p => `<tr><td style="padding:8px; word-break:break-all;">${escapeHtml(p.path)}</td><td style="padding:8px; text-align:right; font-weight:700;">${p.views}</td></tr>`).join('');
    res.send(page('Trafic', `<div style="max-width:1000px; margin:0 auto;">
      <p><a href="/admin" style="color:#2563eb;">← Tableau de bord</a></p>
      <h1>🌍 Trafic de la plateforme</h1>
      <div style="display:flex; gap:8px; margin:16px 0;">${tabs}</div>
      <p style="color:#64748b;">${escapeHtml(label)} — visiteurs du monde entier, sans stockage d'adresse IP.</p>
      <div style="display:flex; gap:12px; flex-wrap:wrap; margin:16px 0;">${kpi('Pages vues', tot.views)}${kpi('Visiteurs uniques', tot.visitors)}</div>
      <div style="background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:18px; margin-bottom:18px;"><h3 style="margin-top:0;">Flux</h3><div style="display:flex; align-items:flex-end; gap:3px; height:190px; overflow-x:auto;">${bars || '<p>Aucune visite enregistrée.</p>'}</div></div>
      <div style="display:flex; gap:18px; flex-wrap:wrap;">
        <div style="flex:1; min-width:300px; background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:18px;"><h3 style="margin-top:0;">Pays</h3><table style="width:100%; border-collapse:collapse;"><tr style="color:#64748b; font-size:13px;"><th style="text-align:left; padding:8px;">Pays</th><th style="text-align:right; padding:8px;">Visiteurs</th><th style="text-align:right; padding:8px;">Vues</th></tr>${rows || '<tr><td>—</td></tr>'}</table></div>
        <div style="flex:1; min-width:300px; background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:18px;"><h3 style="margin-top:0;">Pages les plus vues</h3><table style="width:100%; border-collapse:collapse;">${prow || '<tr><td>—</td></tr>'}</table></div>
      </div>
      <p style="font-size:12px; color:#94a3b8; margin-top:14px;">Le pays provient de l'en-tête du fournisseur d'hébergement (Cloudflare : CF-IPCountry). Sans cet en-tête, le pays apparaît « Inconnu ».</p>
    </div>`, null));
  });
  return router;
}

module.exports = { trackingMiddleware, trafficRouter };
