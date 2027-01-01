const crypto = require('crypto');

// « Demandes en direct » : un client connecté publie un besoin (modéré par l'admin),
// les pros abonnés de la même ville peuvent le prendre et contacter le client directement.
module.exports = function (express, pool, page, escapeHtml, getConnectedPro, requireAdmin, verifyCsrf, getCsrf, logAdminAction, notify, cleanBeninPhone, VILLES, COOKIE_SECURE) {
  const router = express.Router();
  const DAILY_QUOTA = 3;
  const GUARD_MINUTES = 30;

  // ---------- utilitaires ----------
  function cookie(req, name) {
    for (const item of (req.headers.cookie || "").split(";")) {
      const [k, ...v] = item.trim().split("=");
      if (k === name) return v.join("=");
    }
    return null;
  }

  async function getClient(req) {
    const vid = cookie(req, "tm_visitor_id");
    if (!vid || vid.length < 20) return null;
    const r = await pool.query(`SELECT id, full_name, phone, email FROM client_codes WHERE visitor_id = $1 AND phone IS NOT NULL`, [vid]);
    return r.rows[0] || null;
  }

  function clientCsrf(req, res) {
    let t = cookie(req, "tm_direct_csrf");
    if (!t || !/^[a-f0-9]{48}$/.test(t)) {
      t = crypto.randomBytes(24).toString("hex");
      res.cookie("tm_direct_csrf", t, { httpOnly: false, sameSite: "lax", secure: !!COOKIE_SECURE, maxAge: 6 * 3600 * 1000, path: "/" });
    }
    return t;
  }
  const clientCsrfOk = (req) => { const c = cookie(req, "tm_direct_csrf"); const s = req.body && req.body.csrfToken; return !!(c && s && c === s); };
  const proCsrfOk = (req) => { const c = cookie(req, "tm_pro_csrf"); const s = req.body && req.body.csrfToken; return !!(c && s && c === s); };

  function ago(d) {
    const min = Math.max(0, Math.floor((Date.now() - new Date(d).getTime()) / 60000));
    if (min < 1) return "à l'instant";
    if (min < 60) return `il y a ${min} min`;
    const h = Math.floor(min / 60);
    if (h < 24) return `il y a ${h} h`;
    return `il y a ${Math.floor(h / 24)} j`;
  }

  const MESSAGES = {
    created: ["ok", "✅ Votre demande a été envoyée. Elle sera vérifiée par notre équipe avant publication."],
    cancelled: ["ok", "✅ Votre demande a été annulée."],
    closed: ["ok", "✅ Merci ! Votre demande est clôturée."],
    reported: ["ok", "✅ Signalement enregistré. Votre demande est de nouveau visible par les autres professionnels."],
    confirmed: ["ok", "✅ Merci, nous avons noté que le professionnel vous a contacté."],
    taken_ok: ["ok", "✅ Demande prise ! Contactez le client maintenant."],
    late: ["err", "⏱ Trop tard, cette demande a été prise par un autre professionnel il y a quelques secondes."],
    quota: ["err", "❌ Vous avez atteint votre quota de demandes aujourd'hui. Revenez demain."],
    nosub: ["err", "❌ Renouvelez votre abonnement pour prendre les demandes."],
    invalid: ["err", "❌ Vérifiez les champs du formulaire."],
    csrf: ["err", "❌ Session expirée. Rechargez la page et réessayez."],
    toosoon: ["err", "❌ Ce signalement n'est possible que 30 minutes après la prise de la demande."],
    limit: ["err", "❌ Trop de demandes récentes. Réessayez plus tard."],
    validated: ["ok", "✅ Demande validée et publiée."],
    rejected: ["ok", "✅ Demande rejetée."]
  };
  function banner(req) {
    const m = MESSAGES[String(req.query.m || "")];
    if (!m) return "";
    const ok = m[0] === "ok";
    return `<div style="position:sticky; top:8px; z-index:50; margin:0 0 16px; padding:14px 18px; border-radius:12px; font-weight:700; text-align:center; background:${ok ? "#dcfce7" : "#fee2e2"}; color:${ok ? "#166534" : "#991b1b"}; border:2px solid ${ok ? "#22c55e" : "#ef4444"}; box-shadow:0 6px 16px rgba(0,0,0,.08);">${m[1]}</div>`;
  }

  const btnDark = "display:inline-block; padding:13px 22px; background:#1e3a8a; color:#ffffff; border:none; border-radius:10px; font-weight:800; text-decoration:none; cursor:pointer; font-size:15px;";
  const card = "background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:16px; margin-bottom:12px; box-shadow:0 2px 6px rgba(15,23,42,.04);";
  const chip = (t, bg, fg) => `<span style="display:inline-block; background:${bg}; color:${fg}; padding:3px 10px; border-radius:999px; font-size:12px; font-weight:700; margin-right:6px;">${escapeHtml(t)}</span>`;

  const waLink = (phone, text) => `https://wa.me/229${encodeURIComponent(phone)}?text=${encodeURIComponent(text)}`;

  // ---------- PUBLIC ----------
  async function openRequests(limit) {
    return (await pool.query(`SELECT city, quartier, category, description, moderated_at FROM service_requests WHERE status = 'open' AND expires_at > NOW() ORDER BY moderated_at DESC NULLS LAST LIMIT $1`, [limit])).rows;
  }

  router.get("/api/direct/feed", async (req, res) => {
    try {
      const c = await pool.query(`SELECT COUNT(*)::int AS n FROM service_requests WHERE status = 'open' AND expires_at > NOW()`);
      const items = req.query.count === "1" ? [] : (await openRequests(30)).map(r => ({ city: r.city, quartier: r.quartier, category: r.category, description: r.description, ago: ago(r.moderated_at) }));
      res.set("Cache-Control", "no-store");
      res.json({ count: c.rows[0].n, items });
    } catch (e) { console.error("[API_DIRECT_FEED]", e); res.status(500).json({ count: 0, items: [] }); }
  });

  router.get("/direct", async (req, res) => {
    try {
      const client = await getClient(req);
      const rows = await openRequests(30);
      const item = (r) => `<div style="${card}"><div style="margin-bottom:8px;">${chip("📍 " + r.city, "#dbeafe", "#1e3a8a")}${chip(r.quartier, "#f1f5f9", "#334155")}${chip(r.category, "#fef3c7", "#92400e")}</div><div style="color:#0f172a; line-height:1.5;">${escapeHtml(r.description)}</div><div style="font-size:12px; color:#64748b; margin-top:8px;">🕒 ${escapeHtml(ago(r.moderated_at))}</div></div>`;
      const cta = client
        ? `<a href="/direct/publier" style="${btnDark}">✍️ Publier ma demande</a>`
        : `<p style="color:#64748b; font-size:14px;">Connectez-vous à votre compte client pour publier une demande.</p>`;
      res.send(page("Demandes en direct", `<div style="max-width:760px; margin:0 auto;">
        ${banner(req)}
        <h1 style="display:flex; align-items:center; gap:10px;"><span style="width:12px; height:12px; border-radius:50%; background:#ef4444; display:inline-block; box-shadow:0 0 0 4px rgba(239,68,68,.25);"></span> Demandes en direct</h1>
        <p style="color:#475569;">Les besoins publiés en ce moment sur TrouveMoi.</p>
        <div style="margin:14px 0 20px;">${cta}</div>
        <div id="direct-list">${rows.map(item).join("") || `<p style="color:#64748b;">Aucune demande en direct pour le moment.</p>`}</div>
      </div>
      <script>
        function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
        function chip(t,bg,fg){return '<span style="display:inline-block;background:'+bg+';color:'+fg+';padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;margin-right:6px;">'+esc(t)+'</span>';}
        setInterval(function(){
          fetch('/api/direct/feed',{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){
            var box=document.getElementById('direct-list');
            if(!d.items.length){box.innerHTML='<p style="color:#64748b;">Aucune demande en direct pour le moment.</p>';return;}
            box.innerHTML=d.items.map(function(r){return '<div style="${card}"><div style="margin-bottom:8px;">'+chip('📍 '+r.city,'#dbeafe','#1e3a8a')+chip(r.quartier,'#f1f5f9','#334155')+chip(r.category,'#fef3c7','#92400e')+'</div><div style="color:#0f172a;line-height:1.5;">'+esc(r.description)+'</div><div style="font-size:12px;color:#64748b;margin-top:8px;">🕒 '+esc(r.ago)+'</div></div>';}).join('');
          }).catch(function(){});
        },60000);
      </script>`, null));
    } catch (e) { console.error("[DIRECT]", e); res.status(500).send(page("Erreur", "<h2>Page indisponible.</h2>", null)); }
  });

  // ---------- CLIENT ----------
  function needLogin(res) {
    res.cookie("tm_client_next", "/direct/publier", { httpOnly: true, sameSite: "lax", secure: !!COOKIE_SECURE, maxAge: 30 * 60 * 1000, path: "/" });
    return res.redirect(303, "/mon-compte");
  }

  router.get("/direct/publier", async (req, res) => {
    try {
      const client = await getClient(req);
      if (!client) return needLogin(res);
      const csrf = clientCsrf(req, res);
      const professions = (await pool.query(`SELECT name, category FROM professions ORDER BY category, name`)).rows;
      const groups = {};
      for (const p of professions) (groups[p.category || "Autres"] = groups[p.category || "Autres"] || []).push(p.name);
      const opts = Object.entries(groups).map(([g, names]) => `<optgroup label="${escapeHtml(g)}">${names.map(n => `<option>${escapeHtml(n)}</option>`).join("")}</optgroup>`).join("");
      const f = "width:100%; padding:12px; border:1px solid #cbd5e1; border-radius:10px; margin:4px 0 14px; box-sizing:border-box; font-size:15px;";
      res.send(page("Publier ma demande", `<div style="max-width:560px; margin:0 auto;">${banner(req)}
        <h1>✍️ Publier ma demande</h1>
        <form method="POST" action="/direct/publier" style="${card}">
          <input type="hidden" name="csrfToken" value="${csrf}">
          <label style="font-weight:700;">Prénom ou pseudo</label><input name="first_name" required maxlength="100" value="${escapeHtml(String(client.full_name || "").split(" ")[0])}" style="${f}">
          <label style="font-weight:700;">Téléphone</label><input value="${escapeHtml(client.phone)}" readonly style="${f} background:#f1f5f9;">
          <label style="font-weight:700;">Ville</label><select name="city" required style="${f}"><option value="">Choisir…</option>${VILLES.map(v => `<option>${escapeHtml(v)}</option>`).join("")}</select>
          <label style="font-weight:700;">Quartier</label><input name="quartier" required maxlength="80" style="${f}">
          <label style="font-weight:700;">Métier / commerce concerné</label><select name="category" required style="${f}"><option value="">Choisir…</option>${opts}</select>
          <label style="font-weight:700;">Description courte <span id="cnt" style="color:#64748b; font-weight:400;">(0/200)</span></label>
          <textarea name="description" required maxlength="200" rows="4" style="${f}" oninput="document.getElementById('cnt').textContent='('+this.value.length+'/200)'"></textarea>
          <label style="display:flex; gap:10px; align-items:flex-start; margin-bottom:14px;"><input type="checkbox" name="consent" value="yes" required style="width:20px; height:20px; margin-top:2px;"><span style="font-size:14px;">J'accepte que des professionnels vérifiés de TrouveMoi me contactent au sujet de cette demande.</span></label>
          <p style="font-size:12px; color:#64748b;">Dès qu'un professionnel prend votre demande, votre téléphone et votre prénom ou pseudo lui sont transmis. Votre e-mail n'est jamais partagé.</p>
          <button style="${btnDark} width:100%;">Publier ma demande</button>
        </form></div>`, null));
    } catch (e) { console.error("[DIRECT_PUBLIER_GET]", e); res.status(500).send(page("Erreur", "<h2>Page indisponible.</h2>", null)); }
  });

  router.post("/direct/publier", async (req, res) => {
    try {
      const client = await getClient(req);
      if (!client) return needLogin(res);
      if (!clientCsrfOk(req)) return res.redirect(303, "/direct/publier?m=csrf");
      const b = req.body || {};
      const first = String(b.first_name || "").trim().slice(0, 100);
      const city = String(b.city || "").trim();
      const quartier = String(b.quartier || "").trim().slice(0, 80);
      const category = String(b.category || "").trim().slice(0, 80);
      const description = String(b.description || "").trim().slice(0, 200);
      const okCat = category && (await pool.query(`SELECT 1 FROM professions WHERE name = $1`, [category])).rows.length;
      if (!first || !VILLES.includes(city) || !quartier || !okCat || !description || b.consent !== "yes") return res.redirect(303, "/direct/publier?m=invalid");
      const recent = await pool.query(`SELECT COUNT(*)::int AS n FROM service_requests WHERE client_id = $1 AND created_at > NOW() - INTERVAL '24 hours'`, [client.id]);
      if (recent.rows[0].n >= 5) return res.redirect(303, "/direct/publier?m=limit");
      const ins = await pool.query(
        `INSERT INTO service_requests (client_id, client_first_name, client_phone, city, quartier, category, description, status, consent_given, consent_given_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending_moderation', true, NOW()) RETURNING id`,
        [client.id, first, client.phone, city, quartier, category, description]);
      res.redirect(303, `/direct/suivi/${ins.rows[0].id}?m=created`);
    } catch (e) { console.error("[DIRECT_PUBLIER_POST]", e); res.redirect(303, "/direct/publier?m=invalid"); }
  });

  const STATUS_LABEL = {
    pending_moderation: ["⏳ En attente de modération", "#fef3c7", "#92400e"],
    open: ["🟢 En ligne — visible par les professionnels", "#dcfce7", "#166534"],
    taken: ["🤝 Prise en charge par un professionnel", "#dbeafe", "#1e3a8a"],
    rejected: ["❌ Refusée par la modération", "#fee2e2", "#991b1b"],
    cancelled: ["🚫 Annulée", "#f1f5f9", "#334155"],
    expired: ["⌛ Expirée", "#f1f5f9", "#334155"],
    closed: ["✅ Service conclu", "#dcfce7", "#166534"]
  };

  router.get("/direct/suivi/:id", async (req, res) => {
    try {
      const client = await getClient(req);
      if (!client) return needLogin(res);
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) return res.redirect(303, "/direct");
      const r = (await pool.query(`SELECT * FROM service_requests WHERE id = $1 AND client_id = $2`, [id, client.id])).rows[0];
      if (!r) return res.redirect(303, "/direct");
      const csrf = clientCsrf(req, res);
      const st = STATUS_LABEL[r.status] || [r.status, "#f1f5f9", "#334155"];
      let proBlock = "";
      let actions = "";
      const form = (action, label, style, confirmMsg) => `<form method="POST" action="/direct/${id}/${action}" style="display:inline-block; margin:6px 6px 0 0;" ${confirmMsg ? `onsubmit="return confirm('${confirmMsg}')"` : ""}><input type="hidden" name="csrfToken" value="${csrf}"><button style="${style}">${label}</button></form>`;
      if (r.status === "taken" && r.taken_by) {
        const p = (await pool.query(`SELECT id, full_name, company_name, profession, city, neighborhood, phone, whatsapp_number FROM professional_applications WHERE id = $1`, [r.taken_by])).rows[0];
        if (p) {
          const tel = String(p.whatsapp_number || p.phone || "");
          proBlock = `<div style="${card} border-color:#93c5fd; background:#eff6ff;"><strong>${escapeHtml(p.company_name || p.full_name)}</strong><br><span style="color:#475569;">${escapeHtml(p.profession || "")} — ${escapeHtml(p.neighborhood || p.city || "")}</span><div style="margin-top:10px;"><a href="/pro/${p.id}" style="${btnDark}">Voir son profil</a> <a href="tel:+229${escapeHtml(String(p.phone || ""))}" style="${btnDark} background:#047857;">📞 Appeler</a> <a href="${waLink(tel, "Bonjour, je vous contacte au sujet de ma demande sur TrouveMoi.")}" target="_blank" rel="noopener" style="${btnDark} background:#128c4a;">💬 WhatsApp</a></div></div>`;
        }
        const late = Date.now() - new Date(r.taken_at).getTime() >= GUARD_MINUTES * 60000;
        actions += form("fermer", "✅ Service conclu", btnDark + "background:#047857;");
        if (late && !r.client_confirmed_contact) {
          actions += form("signaler-non-contact", "⚠️ Ce pro ne m'a jamais contacté", btnDark + "background:#b45309;", "Confirmer le signalement ? La demande sera de nouveau visible par les autres professionnels.");
          actions += form("retirer-signalement", "Finalement, il m'a contacté", btnDark + "background:#475569;");
        }
      }
      if (["pending_moderation", "open", "taken"].includes(r.status)) actions += form("annuler", "Annuler ma demande", btnDark + "background:#991b1b;", "Annuler cette demande ?");
      res.send(page("Suivi de ma demande", `<div style="max-width:620px; margin:0 auto;">${banner(req)}
        <h1>Suivi de ma demande</h1>
        <div style="${card}"><div style="margin-bottom:10px;">${chip(st[0], st[1], st[2])}</div>
          <div style="margin-bottom:8px;">${chip("📍 " + r.city, "#dbeafe", "#1e3a8a")}${chip(r.quartier, "#f1f5f9", "#334155")}${chip(r.category, "#fef3c7", "#92400e")}</div>
          <div style="line-height:1.5;">${escapeHtml(r.description)}</div>
          ${r.status === "pending_moderation" ? `<p style="margin:12px 0 0; color:#92400e;">✅ Votre demande a été envoyée. Elle sera vérifiée par notre équipe avant publication.</p>` : ""}
          ${r.status === "open" ? `<p style="margin:12px 0 0; color:#166534;">Elle expire ${escapeHtml(new Date(r.expires_at).toLocaleString("fr-FR"))}.</p>` : ""}
          ${r.status === "rejected" && r.rejection_reason ? `<p style="margin:12px 0 0; color:#991b1b;">Motif : ${escapeHtml(r.rejection_reason)}</p>` : ""}
        </div>
        ${proBlock}
        <div>${actions}</div>
        <p style="margin-top:22px;"><a href="/direct" style="color:#1e3a8a;">← Demandes en direct</a></p></div>`, null));
    } catch (e) { console.error("[DIRECT_SUIVI]", e); res.status(500).send(page("Erreur", "<h2>Page indisponible.</h2>", null)); }
  });

  async function clientAction(req, res, fn) {
    try {
      const client = await getClient(req);
      if (!client) return needLogin(res);
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) return res.redirect(303, "/direct");
      if (!clientCsrfOk(req)) return res.redirect(303, `/direct/suivi/${id}?m=csrf`);
      const msg = await fn(id, client);
      res.redirect(303, `/direct/suivi/${id}?m=${msg}`);
    } catch (e) { console.error("[DIRECT_CLIENT_ACTION]", e); res.redirect(303, "/direct"); }
  }

  router.post("/direct/:id/annuler", (req, res) => clientAction(req, res, async (id, c) => {
    await pool.query(`UPDATE service_requests SET status = 'cancelled' WHERE id = $1 AND client_id = $2 AND status IN ('pending_moderation','open','taken')`, [id, c.id]);
    return "cancelled";
  }));

  router.post("/direct/:id/fermer", (req, res) => clientAction(req, res, async (id, c) => {
    await pool.query(`UPDATE service_requests SET status = 'closed', closed_at = NOW() WHERE id = $1 AND client_id = $2 AND status = 'taken'`, [id, c.id]);
    return "closed";
  }));

  router.post("/direct/:id/retirer-signalement", (req, res) => clientAction(req, res, async (id, c) => {
    await pool.query(`UPDATE service_requests SET client_confirmed_contact = true WHERE id = $1 AND client_id = $2 AND status = 'taken'`, [id, c.id]);
    return "confirmed";
  }));

  router.post("/direct/:id/signaler-non-contact", (req, res) => clientAction(req, res, async (id, c) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const cur = (await db.query(`SELECT * FROM service_requests WHERE id = $1 AND client_id = $2 AND status = 'taken' AND client_confirmed_contact = false FOR UPDATE`, [id, c.id])).rows[0];
      if (!cur) { await db.query("ROLLBACK"); return "invalid"; }
      if (Date.now() - new Date(cur.taken_at).getTime() < GUARD_MINUTES * 60000) { await db.query("ROLLBACK"); return "toosoon"; }
      const proId = cur.taken_by;
      // La demande repart vers les autres pros ; le pro ne peut pas la reprendre et n'est pas recrédité.
      await db.query(`UPDATE service_requests SET status = 'open', taken_by = NULL, taken_at = NULL, client_reported_no_contact = true, client_reported_no_contact_at = NOW(), pro_penalty_applied = true WHERE id = $1`, [id]);
      await db.query(`INSERT INTO pro_daily_demand_quota (pro_id, day, taken_count, penalty_count) VALUES ($1, (NOW() + INTERVAL '1 hour')::date, 0, 1) ON CONFLICT (pro_id, day) DO UPDATE SET penalty_count = pro_daily_demand_quota.penalty_count + 1`, [proId]);
      await db.query(`INSERT INTO pro_penalty_notices (pro_id, request_id, client_first_name, quartier) VALUES ($1, $2, $3, $4)`, [proId, id, cur.client_first_name, cur.quartier]);
      await db.query(`INSERT INTO notifications_log (kind, pro_id, request_id, channel, note) VALUES ('penalty_recorded', $1, $2, 'internal', 'Pénalité de quota enregistrée, aucun envoi externe')`, [proId, id]);
      await db.query("COMMIT");
      await logAdminAction("penalty_no_contact", "pro", proId, `demande #${id} — ${new Date().toISOString()}`);
      return "reported";
    } catch (e) { await db.query("ROLLBACK").catch(() => {}); throw e; } finally { db.release(); }
  }));

  // ---------- ESPACE PRO ----------
  const proSubscribed = (p) => p && p.subscription_status === "active" && p.subscription_expires_at && new Date(p.subscription_expires_at) > new Date();

  async function quotaFor(proId) {
    const q = (await pool.query(`SELECT taken_count, penalty_count FROM pro_daily_demand_quota WHERE pro_id = $1 AND day = (NOW() + INTERVAL '1 hour')::date`, [proId])).rows[0];
    return { taken: q ? q.taken_count : 0, penalties: q ? q.penalty_count : 0 };
  }

  router.get("/mon-espace-pro/demandes", async (req, res) => {
    try {
      const pro = await getConnectedPro(req);
      if (!pro) return res.redirect(303, "/mon-espace-pro");
      const p = pro.pro || pro;
      const city = VILLES.includes(String(req.query.ville || "")) ? String(req.query.ville) : p.city;
      const quartier = String(req.query.quartier || "").trim().slice(0, 80);
      const metier = String(req.query.metier || "").trim().slice(0, 80);
      const vals = [city];
      let where = `status = 'open' AND expires_at > NOW() AND city = $1 AND NOT EXISTS (SELECT 1 FROM pro_penalty_notices n WHERE n.request_id = service_requests.id AND n.pro_id = $2)`;
      vals.push(p.id);
      if (quartier) { vals.push(quartier); where += ` AND quartier = $${vals.length}`; }
      if (metier) { vals.push(metier); where += ` AND category = $${vals.length}`; }
      const rows = (await pool.query(`SELECT id, city, quartier, category, description, moderated_at FROM service_requests WHERE ${where} ORDER BY moderated_at DESC NULLS LAST LIMIT 100`, vals)).rows;
      const quartiers = (await pool.query(`SELECT DISTINCT quartier FROM service_requests WHERE status = 'open' AND expires_at > NOW() AND city = $1 ORDER BY quartier`, [city])).rows;
      const cats = (await pool.query(`SELECT DISTINCT category FROM service_requests WHERE status = 'open' AND expires_at > NOW() AND city = $1 ORDER BY category`, [city])).rows;
      const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM service_requests WHERE status = 'open' AND expires_at > NOW() AND city = $1`, [p.city])).rows[0].n;
      const quota = await quotaFor(p.id);
      const subscribed = proSubscribed(p);
      const remaining = Math.max(0, DAILY_QUOTA - quota.taken);

      // Bandeau de pénalité : lu une fois, puis masqué (ou après 24 h)
      const notices = (await pool.query(`SELECT * FROM pro_penalty_notices WHERE pro_id = $1 AND read_at IS NULL AND created_at > NOW() - INTERVAL '24 hours' ORDER BY created_at DESC`, [p.id])).rows;
      const noticeHtml = notices.map(n => `<div style="background:#fef3c7; border:2px solid #f59e0b; color:#78350f; padding:14px 18px; border-radius:12px; margin-bottom:12px; font-weight:600;">⚠️ Vous avez pris la demande #${n.request_id} (${escapeHtml(n.client_first_name || "client")}, ${escapeHtml(n.quartier || "")}) mais le client indique que vous ne l'avez pas contacté. Votre quota a été réduit de 1. Il vous reste ${remaining} prise(s) sur ${DAILY_QUOTA} aujourd'hui.</div>`).join("");
      if (notices.length) await pool.query(`UPDATE pro_penalty_notices SET read_at = NOW() WHERE pro_id = $1 AND read_at IS NULL`, [p.id]);

      // Demandes que ce pro a prises (téléphone visible uniquement ici)
      const mine = (await pool.query(`SELECT id, client_first_name, client_phone, quartier, city, category, description, taken_at FROM service_requests WHERE taken_by = $1 AND status = 'taken' ORDER BY taken_at DESC LIMIT 20`, [p.id])).rows;
      const mineHtml = mine.map(m => `<div style="${card} border-color:#86efac; background:#f0fdf4;"><strong>${escapeHtml(m.client_first_name)}</strong> — ${escapeHtml(m.quartier)}, ${escapeHtml(m.city)} ${chip(m.category, "#fef3c7", "#92400e")}<div style="margin:8px 0;">${escapeHtml(m.description)}</div><div style="font-size:12px; color:#64748b; margin-bottom:8px;">Prise ${escapeHtml(ago(m.taken_at))}</div><a href="tel:+229${escapeHtml(m.client_phone)}" style="${btnDark} background:#047857;">📞 Appeler ${escapeHtml(m.client_phone)}</a> <a href="${waLink(m.client_phone, "Bonjour " + m.client_first_name + ", je suis votre professionnel TrouveMoi au sujet de votre demande.")}" target="_blank" rel="noopener" style="${btnDark} background:#128c4a;">💬 WhatsApp</a></div>`).join("");

      const warn = `⏱ Une fois que vous cliquez 'JE PRENDS', vous avez ${GUARD_MINUTES} minutes pour contacter le client. Au-delà, s'il n'a reçu aucun appel, votre quota sera réduit de 1 et la demande repartira vers d'autres pros.`;
      let action;
      if (!subscribed) action = `<div style="background:#fee2e2; color:#991b1b; padding:12px; border-radius:10px; font-weight:700;">Renouvelez votre abonnement pour prendre les demandes. <a href="/mon-espace-pro/abonnement" style="${btnDark} margin-left:8px;">Renouveler</a></div>`;
      else if (remaining <= 0) action = `<div style="background:#fef3c7; color:#92400e; padding:12px; border-radius:10px; font-weight:700;">Vous avez atteint votre quota de demandes aujourd'hui. Revenez demain.</div>`;
      const list = rows.map(r => `<div style="${card}"><div style="margin-bottom:8px;">${chip("📍 " + r.city, "#dbeafe", "#1e3a8a")}${chip(r.quartier, "#f1f5f9", "#334155")}${chip(r.category, "#fef3c7", "#92400e")}</div><div style="line-height:1.5;">${escapeHtml(r.description)}</div><div style="font-size:12px; color:#64748b; margin:8px 0;">🕒 ${escapeHtml(ago(r.moderated_at))}</div>
        ${action || `<div style="font-size:12px; color:#78350f; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:8px; margin-bottom:10px;">${warn}</div><form method="POST" action="/mon-espace-pro/demandes/${r.id}/prendre"><input type="hidden" name="csrfToken" value=""><button style="${btnDark} background:#0f172a; width:100%;">JE PRENDS</button></form>`}</div>`).join("");

      const f = "padding:10px; border:1px solid #cbd5e1; border-radius:8px;";
      res.send(page("Demandes en direct", `<div style="max-width:760px; margin:0 auto;">${banner(req)}${noticeHtml}
        <p><a href="/mon-espace-pro/dashboard" style="color:#1e3a8a;">← Mon espace</a></p>
        <h1>🔴 Demandes en direct</h1>
        <div style="${card} background:#eff6ff;"><strong>${total}</strong> demande(s) ouverte(s) dans votre ville.<br>Vous avez pris <strong>${quota.taken}</strong> demande(s) aujourd'hui sur votre quota de ${DAILY_QUOTA}.</div>
        ${mineHtml ? `<h2 style="font-size:18px;">Mes demandes prises</h2>${mineHtml}` : ""}
        <form method="GET" action="/mon-espace-pro/demandes" style="display:flex; gap:8px; flex-wrap:wrap; margin:14px 0;">
          <select name="ville" style="${f}">${VILLES.map(v => `<option ${v === city ? "selected" : ""}>${escapeHtml(v)}</option>`).join("")}</select>
          <select name="quartier" style="${f}"><option value="">Toute la ville</option>${quartiers.map(q => `<option ${q.quartier === quartier ? "selected" : ""}>${escapeHtml(q.quartier)}</option>`).join("")}</select>
          <select name="metier" style="${f}"><option value="">Tous les métiers</option>${cats.map(c => `<option ${c.category === metier ? "selected" : ""}>${escapeHtml(c.category)}</option>`).join("")}</select>
          <button style="${btnDark}">Filtrer</button>
        </form>
        <h2 style="font-size:18px;">Demandes ouvertes</h2>
        ${list || `<p style="color:#64748b;">Aucune demande ouverte avec ces filtres.</p>`}</div>`, pro));
    } catch (e) { console.error("[PRO_DEMANDES]", e); res.status(500).send(page("Erreur", "<h2>Page indisponible.</h2>", null)); }
  });

  router.get("/api/mon-espace-pro/demandes/feed", async (req, res) => {
    try {
      const pro = await getConnectedPro(req);
      if (!pro) return res.status(401).json({ count: 0 });
      const p = pro.pro || pro;
      const n = (await pool.query(`SELECT COUNT(*)::int AS n FROM service_requests WHERE status = 'open' AND expires_at > NOW() AND city = $1`, [p.city])).rows[0].n;
      res.set("Cache-Control", "no-store");
      res.json({ count: n });
    } catch (e) { console.error("[API_PRO_DEMANDES_FEED]", e); res.status(500).json({ count: 0 }); }
  });

  router.post("/mon-espace-pro/demandes/:id/prendre", async (req, res) => {
    const back = (m) => res.redirect(303, `/mon-espace-pro/demandes?m=${m}`);
    const db = await pool.connect();
    try {
      const pro = await getConnectedPro(req);
      if (!pro) { db.release(); return res.redirect(303, "/mon-espace-pro"); }
      const p = pro.pro || pro;
      const id = Number(req.params.id);
      if (!proCsrfOk(req)) { db.release(); return back("csrf"); }
      if (!Number.isSafeInteger(id) || id < 1) { db.release(); return back("late"); }
      if (!proSubscribed(p)) { db.release(); return back("nosub"); }

      await db.query("BEGIN");
      await db.query(`INSERT INTO pro_daily_demand_quota (pro_id, day, taken_count, penalty_count) VALUES ($1, (NOW() + INTERVAL '1 hour')::date, 0, 0) ON CONFLICT (pro_id, day) DO NOTHING`, [p.id]);
      const q = (await db.query(`SELECT taken_count FROM pro_daily_demand_quota WHERE pro_id = $1 AND day = (NOW() + INTERVAL '1 hour')::date FOR UPDATE`, [p.id])).rows[0];
      if (q.taken_count >= DAILY_QUOTA) { await db.query("ROLLBACK"); db.release(); return back("quota"); }

      // Prise atomique : premier arrivé, premier servi ; jamais une demande pour laquelle ce pro a été pénalisé
      const taken = await db.query(
        `UPDATE service_requests SET status = 'taken', taken_by = $1, taken_at = NOW(), client_confirmed_contact = false
         WHERE id = $2 AND status = 'open' AND expires_at > NOW() AND NOT EXISTS (SELECT 1 FROM pro_penalty_notices n WHERE n.request_id = $2 AND n.pro_id = $1)
         RETURNING *`, [p.id, id]);
      if (!taken.rows.length) { await db.query("ROLLBACK"); db.release(); return back("late"); }
      await db.query(`UPDATE pro_daily_demand_quota SET taken_count = taken_count + 1 WHERE pro_id = $1 AND day = (NOW() + INTERVAL '1 hour')::date`, [p.id]);
      await db.query("COMMIT");
      db.release();
      const r = taken.rows[0];

      // Notification unique au client (cascade WhatsApp > e-mail > SMS) ; son échec ne bloque rien
      (async () => {
        try {
          const rating = (await pool.query(`SELECT ROUND(AVG(rating)::numeric, 1) AS avg FROM reviews WHERE pro_id = $1 AND status = 'approved'`, [p.id])).rows[0];
          const client = (await pool.query(`SELECT email FROM client_codes WHERE id = $1`, [r.client_id])).rows[0] || {};
          const tel = String(p.whatsapp_number || p.phone || "");
          const text = `${p.company_name || p.full_name} (${p.profession || "professionnel"} vérifié${rating && rating.avg ? ", note ⭐ " + rating.avg : ""}, ${p.neighborhood || p.city}) va vous contacter au sujet de votre demande : ${r.description}. Vous pouvez aussi le joindre directement : ${tel} ou ${waLink(tel, "Bonjour, je vous contacte au sujet de votre demande TrouveMoi.")}`;
          const out = await notify({ phone: r.client_phone, email: client.email || null, subject: "Un professionnel va vous contacter", text, smsText: `${p.company_name || p.full_name} va vous contacter au sujet de votre demande. Tel : ${tel}` });
          await pool.query(`INSERT INTO notifications_log (kind, pro_id, request_id, channel, note) VALUES ('client_taken', $1, $2, $3, $4)`, [p.id, r.id, out.canal || "none", out.success ? "envoyée" : "échec (visible sur la page de suivi)"]);
        } catch (e) { console.error("[DIRECT_NOTIFY_CLIENT]", e); }
      })();

      res.send(page("Demande prise", `<div style="max-width:560px; margin:0 auto;">${banner({ query: { m: "taken_ok" } })}
        <div style="${card} text-align:center; border-color:#22c55e;">
          <div style="font-size:13px; color:#64748b; text-transform:uppercase;">Client</div>
          <div style="font-size:26px; font-weight:900;">${escapeHtml(r.client_first_name)}</div>
          <div style="font-size:30px; font-weight:900; color:#1e3a8a; margin:8px 0;">${escapeHtml(r.client_phone)}</div>
          <div style="color:#475569; margin-bottom:14px;">${escapeHtml(r.description)}</div>
          <a href="tel:+229${escapeHtml(r.client_phone)}" style="${btnDark} background:#047857; font-size:18px; padding:16px 26px;">📞 Appeler</a>
          <a href="${waLink(r.client_phone, "Bonjour " + r.client_first_name + ", je suis votre professionnel TrouveMoi au sujet de votre demande.")}" target="_blank" rel="noopener" style="${btnDark} background:#128c4a; font-size:18px; padding:16px 26px;">💬 WhatsApp</a>
        </div>
        <p style="font-size:13px; color:#78350f; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:10px;">⏱ Vous avez ${GUARD_MINUTES} minutes pour contacter ce client.</p>
        <p><a href="/mon-espace-pro/demandes" style="color:#1e3a8a;">← Retour aux demandes</a></p></div>`, pro));
    } catch (e) {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
      console.error("[PRO_PRENDRE]", e);
      back("late");
    }
  });

  // ---------- ADMIN ----------
  router.get("/admin/demandes-a-moderer", requireAdmin, async (req, res) => {
    try {
      const csrf = getCsrf(req);
      const rows = (await pool.query(`SELECT id, client_first_name, city, quartier, category, description, created_at FROM service_requests WHERE status = 'pending_moderation' ORDER BY created_at ASC LIMIT 200`)).rows;
      const items = rows.map(r => `<div style="${card}"><div style="margin-bottom:8px;"><strong>${escapeHtml(r.client_first_name)}</strong> ${chip("📍 " + r.city, "#dbeafe", "#1e3a8a")}${chip(r.quartier, "#f1f5f9", "#334155")}${chip(r.category, "#fef3c7", "#92400e")}</div><div style="margin-bottom:10px;">${escapeHtml(r.description)}</div><div style="font-size:12px; color:#64748b; margin-bottom:10px;">Reçue ${escapeHtml(ago(r.created_at))}</div>
        <form method="POST" action="/admin/demandes/${r.id}/valider" style="display:inline-block; margin-right:8px;"><input type="hidden" name="csrfToken" value="${csrf}"><button style="${btnDark} background:#047857;">✅ Valider</button></form>
        <form method="POST" action="/admin/demandes/${r.id}/rejeter" style="display:inline-flex; gap:6px; align-items:center;"><input type="hidden" name="csrfToken" value="${csrf}"><input name="reason" maxlength="200" placeholder="Motif (facultatif)" style="padding:10px; border:1px solid #cbd5e1; border-radius:8px;"><button style="${btnDark} background:#991b1b;">❌ Rejeter</button></form></div>`).join("");
      res.send(page("Demandes à modérer", `<div style="max-width:820px; margin:0 auto;">${banner(req)}<p><a href="/admin/dashboard" style="color:#2563eb;">← Tableau de bord</a></p><h1>Demandes en direct — à modérer (${rows.length})</h1>${items || `<p style="color:#64748b;">Aucune demande en attente.</p>`}</div>`, null));
    } catch (e) { console.error("[ADMIN_DEMANDES]", e); res.status(500).send(page("Erreur", "<h2>Erreur.</h2>", null)); }
  });

  router.post("/admin/demandes/:id/valider", requireAdmin, verifyCsrf, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (Number.isSafeInteger(id)) {
        await pool.query(`UPDATE service_requests SET status = 'open', moderated_by = $1, moderated_at = NOW(), expires_at = NOW() + INTERVAL '24 hours' WHERE id = $2 AND status = 'pending_moderation'`, [req.adminSession.adminId, id]);
        await logAdminAction("direct_request_validated", "service_request", id, `[Par: ${req.adminSession.email}]`);
      }
    } catch (e) { console.error("[ADMIN_DEMANDE_VALIDER]", e); }
    res.redirect(303, "/admin/demandes-a-moderer?m=validated");
  });

  router.post("/admin/demandes/:id/rejeter", requireAdmin, verifyCsrf, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const reason = String(req.body.reason || "").trim().slice(0, 200) || null;
      if (Number.isSafeInteger(id)) {
        await pool.query(`UPDATE service_requests SET status = 'rejected', moderated_by = $1, moderated_at = NOW(), rejection_reason = $2 WHERE id = $3 AND status = 'pending_moderation'`, [req.adminSession.adminId, reason, id]);
        await logAdminAction("direct_request_rejected", "service_request", id, `[Par: ${req.adminSession.email}] ${reason || ""}`);
      }
    } catch (e) { console.error("[ADMIN_DEMANDE_REJETER]", e); }
    res.redirect(303, "/admin/demandes-a-moderer?m=rejected");
  });

  // ---------- TÂCHES PLANIFIÉES ----------
  router.startJobs = function () {
    const beninHour = () => new Date(Date.now() + 3600000).getUTCHours();

    async function tick() {
      try {
        await pool.query(`UPDATE service_requests SET status = 'expired' WHERE status = 'open' AND expires_at <= NOW()`);
        // Conservation : expirées/annulées/rejetées 30 jours ; prises ou closes 3 mois (anonymisées)
        await pool.query(`DELETE FROM service_requests WHERE status IN ('expired','cancelled','rejected') AND COALESCE(expires_at, moderated_at, created_at) < NOW() - INTERVAL '30 days'`);
        await pool.query(`UPDATE service_requests SET client_phone = NULL, client_first_name = 'Anonyme', client_id = NULL WHERE status IN ('taken','closed') AND created_at < NOW() - INTERVAL '3 months' AND client_phone IS NOT NULL`);
        await pool.query(`DELETE FROM pro_penalty_notices WHERE created_at < NOW() - INTERVAL '30 days'`);
      } catch (e) { console.error("[DIRECT_JOB_CLEANUP]", e.message); }

      if (beninHour() === 8) {
        try {
          const pros = (await pool.query(`
            SELECT p.id, p.full_name, p.phone, p.whatsapp_number, p.contact_email, COUNT(r.id)::int AS n
            FROM professional_applications p
            JOIN service_requests r ON r.city = p.city AND r.status = 'open' AND r.expires_at > NOW()
            WHERE p.status = 'approved' AND p.subscription_status = 'active' AND p.subscription_expires_at > NOW()
            GROUP BY p.id`)).rows;
          for (const p of pros) {
            // Un seul rappel par pro et par jour (l'index unique fait foi, même après un redémarrage)
            const mark = await pool.query(`INSERT INTO notifications_log (kind, pro_id, channel, day) VALUES ('daily_reminder', $1, 'pending', (NOW() + INTERVAL '1 hour')::date) ON CONFLICT DO NOTHING RETURNING id`, [p.id]);
            if (!mark.rows.length) continue;
            const first = String(p.full_name || "").split(" ")[0];
            const text = `${first}, ${p.n} demande${p.n > 1 ? "s sont" : " est"} en cours dans votre ville aujourd'hui sur TrouveMoi. Ouvrez le fil pour ne pas les rater.`;
            const out = await notify({ phone: p.phone, whatsapp: p.whatsapp_number || p.phone, email: p.contact_email || null, subject: "Demandes en direct dans votre ville", text });
            await pool.query(`UPDATE notifications_log SET channel = $1, note = $2 WHERE id = $3`, [out.canal || "none", out.success ? "envoyée" : "échec", mark.rows[0].id]);
          }
        } catch (e) { console.error("[DIRECT_JOB_REMINDER]", e.message); }
      }
    }
    setInterval(tick, 60 * 1000);
    tick();
    console.log("✅ Tâches « Demandes en direct » activées");
  };

  return router;
};
