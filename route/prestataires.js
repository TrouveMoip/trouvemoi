const crypto = require('crypto');

// Codes prestataires : ambassadeurs (terrain) et agents de validation KYC (bureau).
module.exports = function (express, pool, page, requireAdmin, verifyCsrf, getCsrf, escapeHtml, takeRateLimit, logAdminAction) {
  const router = express.Router();
  const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const BENIN_TS = (col) => `(${col} + INTERVAL '1 hour')`;

  const genCode = (kind) => {
    let s = "";
    for (let i = 0; i < 8; i++) s += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
    return (kind === "bureau" ? "BUR-" : "AMB-") + s;
  };

  const todayBenin = () => new Date(Date.now() + 3600000).toISOString().slice(0, 10);
  const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

  // Renvoie [début inclus, fin exclue] pour la période demandée
  function range(periode, dateStr) {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(dateStr || "") ? dateStr : todayBenin();
    if (periode === "semaine") {
      const dow = (new Date(date + "T00:00:00Z").getUTCDay() + 6) % 7;
      const from = addDays(date, -dow);
      return { periode, date, from, to: addDays(from, 7), label: `Semaine du ${from}` };
    }
    if (periode === "mois") {
      const from = date.slice(0, 7) + "-01";
      const d = new Date(from + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() + 1);
      return { periode, date, from, to: d.toISOString().slice(0, 10), label: `Mois de ${date.slice(0, 7)}` };
    }
    return { periode: "jour", date, from: date, to: addDays(date, 1), label: `Journée du ${date}` };
  }

  async function terrainReport(code, r, withDetails) {
    const base = `FROM professional_applications WHERE agent_code = $1 AND ${BENIN_TS("created_at")} >= $2::date AND ${BENIN_TS("created_at")} < $3::date`;
    const t = (await pool.query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'approved')::int AS ok,
        COUNT(*) FILTER (WHERE status = 'rejected')::int AS ko,
        COUNT(*) FILTER (WHERE status NOT IN ('approved','rejected'))::int AS wait ${base}`, [code, r.from, r.to])).rows[0];
    const days = (await pool.query(`SELECT to_char(${BENIN_TS("created_at")}, 'YYYY-MM-DD') AS d, COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'approved')::int AS ok, COUNT(*) FILTER (WHERE status = 'rejected')::int AS ko ${base} GROUP BY 1 ORDER BY 1`, [code, r.from, r.to])).rows;
    let details = [];
    if (withDetails) {
      details = (await pool.query(`SELECT full_name, phone, profession, city, status, rejection_reason, created_at ${base} ORDER BY created_at DESC LIMIT 500`, [code, r.from, r.to])).rows;
    }
    return { t: { total: t.total, ok: t.ok, ko: t.ko, wait: t.wait }, days, details };
  }

  async function bureauReport(adminId, r, withDetails) {
    const base = `FROM kyc_decisions k JOIN professional_applications p ON p.id = k.pro_id WHERE k.admin_id = $1 AND ${BENIN_TS("k.created_at")} >= $2::date AND ${BENIN_TS("k.created_at")} < $3::date`;
    const t = (await pool.query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE k.decision = 'approved')::int AS ok,
        COUNT(*) FILTER (WHERE k.decision = 'rejected')::int AS ko,
        COUNT(*) FILTER (WHERE k.decision = 'suspended')::int AS susp ${base}`, [adminId, r.from, r.to])).rows[0];
    const days = (await pool.query(`SELECT to_char(${BENIN_TS("k.created_at")}, 'YYYY-MM-DD') AS d, COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE k.decision = 'approved')::int AS ok, COUNT(*) FILTER (WHERE k.decision = 'rejected')::int AS ko ${base} GROUP BY 1 ORDER BY 1`, [adminId, r.from, r.to])).rows;
    let details = [];
    if (withDetails) {
      details = (await pool.query(`SELECT p.full_name, p.phone, p.profession, p.city, k.decision AS status, k.reason AS rejection_reason, k.created_at ${base} ORDER BY k.created_at DESC LIMIT 500`, [adminId, r.from, r.to])).rows;
    }
    return { t: { total: t.total, ok: t.ok, ko: t.ko, wait: t.susp }, days, details };
  }

  const kpi = (label, value, color) => `<div style="flex:1; min-width:130px; background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:16px; text-align:center;"><div style="font-size:12px; color:#64748b; text-transform:uppercase;">${label}</div><div style="font-size:30px; font-weight:900; color:${color};">${value}</div></div>`;

  function reportHtml(agent, rep, r, withDetails) {
    const bureau = agent.kind === "bureau";
    const labels = bureau ? ["Décisions", "Validés", "Rejetés", "Suspendus"] : ["Inscrits", "Réussis (validés)", "Échecs (rejetés)", "En attente"];
    const cell = "padding:9px; border-bottom:1px solid #e5e7eb; font-size:13px;";
    const dayRows = rep.days.map(d => `<tr><td style="${cell}">${escapeHtml(d.d)}</td><td style="${cell} text-align:right;">${d.total}</td><td style="${cell} text-align:right; color:#047857;">${d.ok}</td><td style="${cell} text-align:right; color:#b91c1c;">${d.ko}</td></tr>`).join("");
    const detailRows = withDetails ? rep.details.map(x => `<tr><td style="${cell}">${escapeHtml(x.full_name)}<br><span style="color:#64748b;">${escapeHtml(x.phone || "")}</span></td><td style="${cell}">${escapeHtml(x.profession || "")}<br><span style="color:#64748b;">${escapeHtml(x.city || "")}</span></td><td style="${cell}">${escapeHtml(x.status)}</td><td style="${cell}">${escapeHtml(x.rejection_reason || "—")}</td></tr>`).join("") : "";
    return `<div style="display:flex; gap:10px; flex-wrap:wrap; margin:14px 0;">${kpi(labels[0], rep.t.total, "#1e3a8a")}${kpi(labels[1], rep.t.ok, "#047857")}${kpi(labels[2], rep.t.ko, "#b91c1c")}${kpi(labels[3], rep.t.wait, "#b45309")}</div>
      <table style="width:100%; border-collapse:collapse; background:#fff;"><tr style="background:#f8fafc;"><th style="${cell} text-align:left;">Jour</th><th style="${cell} text-align:right;">${labels[0]}</th><th style="${cell} text-align:right;">Validés</th><th style="${cell} text-align:right;">Rejetés</th></tr>${dayRows || `<tr><td colspan="4" style="padding:14px; color:#64748b;">Aucune activité sur cette période.</td></tr>`}</table>
      ${withDetails ? `<h3 style="margin-top:22px;">Détail (visible uniquement par le super administrateur)</h3><div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; background:#fff; min-width:560px;"><tr style="background:#f8fafc;"><th style="${cell} text-align:left;">Professionnel</th><th style="${cell} text-align:left;">Métier / Ville</th><th style="${cell} text-align:left;">Issue</th><th style="${cell} text-align:left;">Motif</th></tr>${detailRows || `<tr><td colspan="4" style="padding:14px; color:#64748b;">Aucun dossier.</td></tr>`}</table></div>` : ""}`;
  }

  const periodTabs = (action, r, extra) => ["jour", "semaine", "mois"].map(k => `<a href="${action}?periode=${k}&date=${r.date}${extra || ""}" style="padding:9px 16px; border-radius:999px; text-decoration:none; font-weight:700; ${k === r.periode ? "background:#1e3a8a; color:#fff;" : "background:#e2e8f0; color:#0f172a;"}">${k === "jour" ? "Jour" : k === "semaine" ? "Semaine" : "Mois"}</a>`).join(" ");

  // ----- Espace prestataire (par code) : chiffres personnels uniquement, sans aucune donnée de professionnel -----
  const codeForm = (msg) => `<section class="card" style="max-width:420px; margin:60px auto; text-align:center;"><h1>🪪 Espace prestataire</h1>${msg ? `<p style="color:#b91c1c; font-weight:700;">${escapeHtml(msg)}</p>` : ""}<p style="color:#64748b;">Saisissez votre code prestataire pour consulter votre rapport.</p><form method="POST" action="/prestataire"><input name="code" required maxlength="20" autocomplete="off" placeholder="AMB-XXXXXXXX" style="text-align:center; text-transform:uppercase; font-size:20px; letter-spacing:2px;"><button style="width:100%; margin-top:12px; padding:14px;">Voir mon rapport</button></form></section>`;

  router.get("/prestataire", (req, res) => res.send(page("Espace prestataire", codeForm(), null)));

  router.post("/prestataire", async (req, res) => {
    if (!(await takeRateLimit(`prestataire:${req.ip || "x"}`, 15, 15 * 60 * 1000))) return res.status(429).send(page("Trop de tentatives", codeForm("Trop de tentatives. Patientez 15 minutes."), null));
    const code = String(req.body.code || "").trim().toUpperCase();
    if (!/^(AMB|BUR)-[A-Z0-9]{8}$/.test(code)) return res.status(401).send(page("Espace prestataire", codeForm("Code invalide."), null));
    try {
      const agent = (await pool.query(`SELECT * FROM staff_agents WHERE code = $1 AND is_active = true`, [code])).rows[0];
      if (!agent) return res.status(401).send(page("Espace prestataire", codeForm("Code invalide."), null));
      const r = range(["jour", "semaine", "mois"].includes(req.body.periode) ? req.body.periode : "jour", req.body.date);
      const rep = agent.kind === "bureau"
        ? (agent.admin_user_id ? await bureauReport(agent.admin_user_id, r, false) : { t: { total: 0, ok: 0, ko: 0, wait: 0 }, days: [], details: [] })
        : await terrainReport(code, r, false);
      const tabs = ["jour", "semaine", "mois"].map(k => `<button name="periode" value="${k}" style="margin:0 4px 0 0; padding:9px 16px; border-radius:999px; border:none; font-weight:700; cursor:pointer; ${k === r.periode ? "background:#1e3a8a; color:#fff;" : "background:#e2e8f0; color:#0f172a;"}">${k === "jour" ? "Jour" : k === "semaine" ? "Semaine" : "Mois"}</button>`).join("");
      res.send(page("Mon rapport", `<div style="max-width:800px; margin:30px auto;"><h1>Bonjour ${escapeHtml(agent.name)}</h1><p style="color:#64748b;">${agent.kind === "bureau" ? "Agent bureau (validation KYC)" : "Ambassadeur terrain"} — ${escapeHtml(r.label)}</p>
        <form method="POST" action="/prestataire" style="margin:10px 0;"><input type="hidden" name="code" value="${escapeHtml(code)}"><input type="date" name="date" value="${escapeHtml(r.date)}" style="width:auto; display:inline-block; margin-right:8px;">${tabs}</form>
        ${reportHtml(agent, rep, r, false)}</div>`, null));
    } catch (e) {
      console.error("Erreur espace prestataire:", e.message);
      res.status(500).send(page("Erreur", codeForm("Erreur. Réessayez."), null));
    }
  });

  // ----- Administration (super administrateur) -----
  const superOnly = (req, res, next) => {
    if (!req.adminSession || req.adminSession.role !== "super_admin") return res.status(403).send(page("Accès refusé", "<section class='card'><h2>Réservé au super administrateur.</h2></section>", null));
    next();
  };

  router.get("/admin/prestataires", requireAdmin, superOnly, async (req, res) => {
    const csrf = getCsrf(req);
    const r = range(["jour", "semaine", "mois"].includes(req.query.periode) ? req.query.periode : "mois", String(req.query.date || ""));
    const agents = (await pool.query(`SELECT s.*, u.email AS admin_email FROM staff_agents s LEFT JOIN admin_users u ON u.id = s.admin_user_id ORDER BY s.kind, s.created_at DESC`)).rows;
    const mods = (await pool.query(`SELECT id, email FROM admin_users WHERE role = 'moderator' AND is_active = true ORDER BY email`)).rows;
    const selected = Number(req.query.agent) || null;
    let detail = "";
    const reports = {};
    for (const a of agents) {
      reports[a.id] = a.kind === "bureau" ? (a.admin_user_id ? await bureauReport(a.admin_user_id, r, a.id === selected) : null) : await terrainReport(a.code, r, a.id === selected);
    }
    const cell = "padding:10px; border-bottom:1px solid #e5e7eb; font-size:13px;";
    const rows = agents.map(a => {
      const rep = reports[a.id];
      const t = rep ? rep.t : { total: 0, ok: 0, ko: 0 };
      return `<tr style="${a.is_active ? "" : "opacity:.5;"}"><td style="${cell}">${a.kind === "bureau" ? "🗂️ Bureau" : "🚶 Terrain"}</td><td style="${cell} font-weight:700;">${escapeHtml(a.name)}${a.kind === "bureau" ? `<br><span style="color:#64748b; font-weight:400;">${escapeHtml(a.admin_email || "Aucun modérateur lié")}</span>` : ""}</td><td style="${cell} font-family:monospace; font-weight:800; color:#1e3a8a;">${escapeHtml(a.code)}</td><td style="${cell} text-align:right;">${t.total}</td><td style="${cell} text-align:right; color:#047857;">${t.ok}</td><td style="${cell} text-align:right; color:#b91c1c;">${t.ko}</td><td style="${cell}"><a href="/admin/prestataires?periode=${r.periode}&date=${r.date}&agent=${a.id}">Voir le détail</a> <form method="POST" action="/admin/prestataires/${a.id}/toggle" style="display:inline;"><input type="hidden" name="csrfToken" value="${csrf}"><button style="margin:0 0 0 8px; padding:4px 10px; font-size:12px;">${a.is_active ? "Désactiver" : "Activer"}</button></form></td></tr>`;
    }).join("");
    const sel = agents.find(a => a.id === selected);
    if (sel && reports[sel.id]) detail = `<section class="card" style="margin-top:20px;"><h2 style="margin-top:0;">${escapeHtml(sel.name)} — ${escapeHtml(r.label)}</h2>${reportHtml(sel, reports[sel.id], r, true)}</section>`;
    res.send(page("Prestataires", `<div style="max-width:1000px; margin:0 auto;">
      <p><a href="/admin/dashboard" style="color:#2563eb;">← Tableau de bord</a></p>
      <h1>🪪 Codes prestataires</h1>
      <section class="card"><h3 style="margin-top:0;">Nouveau prestataire</h3>
        <form method="POST" action="/admin/prestataires/nouveau" style="display:grid; gap:10px; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); align-items:end;">
          <input type="hidden" name="csrfToken" value="${csrf}">
          <div><label>Nom</label><input name="name" required maxlength="100"></div>
          <div><label>Téléphone</label><input name="phone" maxlength="20" placeholder="01XXXXXXXX"></div>
          <div><label>Type</label><select name="kind" id="kind-sel"><option value="terrain">Ambassadeur (terrain)</option><option value="bureau">Agent bureau (validation KYC)</option></select></div>
          <div><label>Modérateur lié (bureau)</label><select name="admin_user_id"><option value="">—</option>${mods.map(m => `<option value="${m.id}">${escapeHtml(m.email)}</option>`).join("")}</select></div>
          <button class="success" style="margin:0;">Créer et générer le code</button>
        </form></section>
      <div style="margin:18px 0; display:flex; gap:8px; flex-wrap:wrap; align-items:center;">${periodTabs("/admin/prestataires", r)}
        <span style="color:#64748b;">${escapeHtml(r.label)}</span>
        <form method="GET" action="/admin/prestataires" style="margin:0 0 0 auto;"><input type="hidden" name="periode" value="${r.periode}"><input type="date" name="date" value="${escapeHtml(r.date)}" style="width:auto; display:inline-block;"><button style="margin:0 0 0 6px;">OK</button></form></div>
      <div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; background:#fff; min-width:760px;"><tr style="background:#f8fafc;"><th style="${cell} text-align:left;">Type</th><th style="${cell} text-align:left;">Prestataire</th><th style="${cell} text-align:left;">Code</th><th style="${cell} text-align:right;">Total</th><th style="${cell} text-align:right;">Réussis</th><th style="${cell} text-align:right;">Échecs</th><th style="${cell}"></th></tr>${rows || `<tr><td colspan="7" style="padding:16px; color:#64748b;">Aucun prestataire.</td></tr>`}</table></div>
      ${detail}
      <section class="card" style="margin-top:24px;"><h3 style="margin-top:0;">📥 Rapport mensuel</h3>
        <form method="GET" action="/admin/prestataires/export.csv" style="display:flex; gap:10px; flex-wrap:wrap; align-items:end;">
          <div><label>Mois</label><input type="month" name="month" value="${r.date.slice(0, 7)}" required></div>
          <div><label>Contenu</label><select name="infos"><option value="0">Sans informations des professionnels</option><option value="1">Avec informations des professionnels</option></select></div>
          <button style="margin:0;">Télécharger (CSV)</button>
        </form></section>
      <p style="font-size:12px; color:#64748b;">Les prestataires consultent leurs chiffres (sans données de professionnels) sur <strong>/prestataire</strong> avec leur code. Les ambassadeurs le saisissent aussi dans le formulaire d'inscription des professionnels.</p>
    </div>`, null));
  });

  router.post("/admin/prestataires/nouveau", requireAdmin, superOnly, verifyCsrf, async (req, res) => {
    const name = String(req.body.name || "").trim().slice(0, 100);
    const phone = String(req.body.phone || "").trim().slice(0, 20) || null;
    const kind = req.body.kind === "bureau" ? "bureau" : "terrain";
    const adminUserId = kind === "bureau" ? (Number(req.body.admin_user_id) || null) : null;
    if (!name) return res.redirect(303, "/admin/prestataires");
    try {
      for (let i = 0; i < 5; i++) {
        const ins = await pool.query(`INSERT INTO staff_agents (name, phone, kind, code, admin_user_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (code) DO NOTHING RETURNING id`, [name, phone, kind, genCode(kind), adminUserId]);
        if (ins.rows.length) break;
      }
      await logAdminAction("staff_agent_created", "staff_agent", null, `[Par: ${req.adminSession.email}] ${kind} : ${name}`);
    } catch (e) { console.error("Erreur création prestataire:", e.message); }
    res.redirect(303, "/admin/prestataires");
  });

  router.post("/admin/prestataires/:id/toggle", requireAdmin, superOnly, verifyCsrf, async (req, res) => {
    const id = Number(req.params.id);
    if (Number.isSafeInteger(id)) await pool.query(`UPDATE staff_agents SET is_active = NOT is_active WHERE id = $1`, [id]);
    res.redirect(303, "/admin/prestataires");
  });

  const csvCell = (v) => { let s = String(v == null ? "" : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; s = s.replace(/"/g, '""'); return /[",\n;]/.test(s) ? `"${s}"` : s; };

  router.get("/admin/prestataires/export.csv", requireAdmin, superOnly, async (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || "")) ? String(req.query.month) : todayBenin().slice(0, 7);
    const withInfos = req.query.infos === "1";
    const r = range("mois", month + "-01");
    const agents = (await pool.query(`SELECT * FROM staff_agents ORDER BY kind, name`)).rows;
    const lines = [];
    for (const a of agents) {
      const rep = a.kind === "bureau"
        ? (a.admin_user_id ? await bureauReport(a.admin_user_id, r, withInfos) : { t: {}, days: [], details: [] })
        : await terrainReport(a.code, r, withInfos);
      if (withInfos) {
        for (const x of rep.details) lines.push([a.kind, a.name, a.code, new Date(x.created_at).toISOString().slice(0, 16).replace("T", " "), x.full_name, x.phone, x.profession, x.city, x.status, x.rejection_reason].map(csvCell).join(";"));
      } else {
        for (const d of rep.days) lines.push([a.kind, a.name, a.code, d.d, d.total, d.ok, d.ko].map(csvCell).join(";"));
      }
    }
    const header = withInfos ? "Type;Prestataire;Code;Date;Professionnel;Téléphone;Métier;Ville;Issue;Motif\n" : "Type;Prestataire;Code;Jour;Total;Validés;Rejetés\n";
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="prestataires_${month}${withInfos ? "_avec_infos" : ""}.csv"`);
    res.send("\uFEFF" + header + lines.join("\n"));
  });

  return router;
};
