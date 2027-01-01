const express = require('express');
const crypto = require('crypto');

// Compléments agences/métiers : choix du type, description, photo de profil, catalogue, accès employé délégué
module.exports = function(pool, page, getConnectedPro, escapeHtml, upload, uploadToCloudinary, takeRateLimit, COOKIE_SECURE) {
  const router = express.Router();
  const MAX_PRODUCTS = 5;
  const EMP_COOKIE = "tm_emp_session";
  const EMP_IDLE_MIN = 10;
  const sha = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");

  const inputStyle = "width:100%; padding:10px; border:1px solid #cbd5e1; border-radius:8px; margin:4px 0 8px; box-sizing:border-box;";

  function csrfOk(req) {
    let cookieToken = null;
    for (const item of (req.headers.cookie || "").split(";")) {
      const [key, ...val] = item.trim().split("=");
      if (key === "tm_pro_csrf") cookieToken = val.join("=");
    }
    const submitted = (req.body && req.body.csrfToken) || "";
    return !!(cookieToken && submitted && cookieToken === submitted);
  }

  function parseCatalog(json) {
    try { const c = JSON.parse(json || "[]"); return Array.isArray(c) ? c : []; } catch (e) { return []; }
  }

  // ---- Formulaire partagé (pro principal et employé) ----
  function catalogForm(agency, action, extraHidden = "") {
    const cat = parseCatalog(agency.catalog_json);
    let products = "";
    for (let i = 0; i < MAX_PRODUCTS; i++) {
      const p = cat[i] || {};
      products += `<div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:14px; margin-bottom:12px;">
        <div style="font-weight:800; color:#1e3a8a; margin-bottom:6px;">Produit ${i + 1}</div>
        ${p.photo ? `<img src="${escapeHtml(p.photo)}" style="width:100%; max-height:150px; object-fit:cover; border-radius:8px; margin-bottom:6px;">` : ""}
        <input type="file" name="prod_photo_${i}" accept="image/*" style="${inputStyle}">
        <input name="prod_name_${i}" maxlength="80" placeholder="Nom du produit" value="${escapeHtml(p.name || "")}" style="${inputStyle}">
        <textarea name="prod_desc_${i}" maxlength="300" rows="2" placeholder="Description" style="${inputStyle}">${escapeHtml(p.desc || "")}</textarea>
        <input name="prod_price_${i}" type="number" min="0" max="100000000" placeholder="Prix (FCFA)" value="${p.price != null ? escapeHtml(String(p.price)) : ""}" style="${inputStyle}">
        ${p.name ? `<label style="font-size:13px; color:#b91c1c;"><input type="checkbox" name="prod_remove_${i}" value="1" style="width:auto;"> Retirer ce produit</label>` : ""}
      </div>`;
    }
    return `<form method="POST" action="${action}" enctype="multipart/form-data">${extraHidden}
      <label style="font-weight:700;">Photo de profil de l'${agency.kind === "metier" ? "activité" : "agence"}</label>
      ${agency.profile_photo ? `<img src="${escapeHtml(agency.profile_photo)}" style="width:90px; height:90px; object-fit:cover; border-radius:50%; display:block; margin:6px 0;">` : ""}
      <input type="file" name="profile_photo" accept="image/*" style="${inputStyle}">
      <label style="font-weight:700;">Description</label>
      <textarea name="description" maxlength="800" rows="4" placeholder="Présentez votre activité" style="${inputStyle}">${escapeHtml(agency.description || "")}</textarea>
      <h3 style="color:#1e3a8a; margin:18px 0 10px;">🛍️ Catalogue (${MAX_PRODUCTS} produits maximum)</h3>
      ${products}
      <button type="submit" style="width:100%; padding:14px; font-weight:bold;">Enregistrer</button>
    </form>`;
  }

  const catalogUpload = upload.fields([
    { name: "profile_photo", maxCount: 1 },
    ...Array.from({ length: MAX_PRODUCTS }, (_, i) => ({ name: "prod_photo_" + i, maxCount: 1 }))
  ]);

  async function saveCatalog(agency, req) {
    const files = req.files || {};
    const old = parseCatalog(agency.catalog_json);
    const out = [];
    for (let i = 0; i < MAX_PRODUCTS; i++) {
      const name = String(req.body["prod_name_" + i] || "").trim().slice(0, 80);
      if (!name || req.body["prod_remove_" + i] === "1") continue;
      const price = Math.max(0, Math.min(100000000, parseInt(req.body["prod_price_" + i], 10) || 0));
      let photo = (old[i] && old[i].photo) || null;
      if (files["prod_photo_" + i]?.[0]) {
        const up = await uploadToCloudinary(files["prod_photo_" + i][0].buffer, "trouvemoi/agences-catalogue", `cat_${agency.id}_${Date.now()}_${i}`);
        photo = up.secure_url;
      }
      out.push({ name, desc: String(req.body["prod_desc_" + i] || "").trim().slice(0, 300), price, photo });
    }
    let profilePhoto = agency.profile_photo || null;
    if (files.profile_photo?.[0]) {
      const up = await uploadToCloudinary(files.profile_photo[0].buffer, "trouvemoi/agences-profil", `profil_${agency.id}_${Date.now()}`);
      profilePhoto = up.secure_url;
    }
    await pool.query(
      `UPDATE agencies SET description = $1, profile_photo = $2, catalog_json = $3 WHERE id = $4`,
      [String(req.body.description || "").trim().slice(0, 800) || null, profilePhoto, JSON.stringify(out), agency.id]
    );
  }

  // ---- 1. Choix métier / agence (pt 36) ----
  router.get("/mon-espace-pro/agences/ajouter", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const card = (emoji, title, text, href, color) => `<a href="${href}" style="display:block; text-decoration:none; background:#fff; border:2px solid ${color}; border-radius:16px; padding:24px; text-align:center; margin-bottom:16px;">
      <div style="font-size:42px;">${emoji}</div><div style="font-size:20px; font-weight:800; color:${color}; margin:8px 0;">${title}</div>
      <div style="font-size:14px; color:#475569;">${text}</div></a>`;
    res.send(page("Ajouter", `<section class="card" style="max-width:560px; margin:40px auto;">
      <h1 style="margin-top:0; text-align:center;">➕ Que souhaitez-vous ajouter ?</h1>
      <p style="text-align:center; color:#64748b;">Un compte principal peut ajouter un autre métier (ex. un restaurant qui ajoute un menuisier) ou une agence.</p>
      ${card("🛠️", "Un métier", "Une autre activité exercée sous votre compte.", "/mon-espace-pro/agences/nouvelle?type=metier", "#7c3aed")}
      ${card("🏢", "Une agence", "Un autre point de vente ou une succursale de votre activité.", "/mon-espace-pro/agences/nouvelle?type=agence", "#1e3a8a")}
      <p style="text-align:center;"><a href="/mon-espace-pro">← Retour</a></p></section>`, proConnected));
  });

  // ---- 2. Catalogue / description / photo de profil (pro principal) ----
  async function ownedAgency(req, proConnected) {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return null;
    const r = await pool.query(`SELECT * FROM agencies WHERE id = $1 AND parent_pro_id = $2 AND deleted_at IS NULL`, [id, proConnected.pro.id]);
    return r.rows[0] || null;
  }

  router.get("/mon-espace-pro/agences/:id/catalogue", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const agency = await ownedAgency(req, proConnected);
    if (!agency) return res.redirect(303, "/mon-espace-pro/agences");
    res.send(page("Catalogue", `<section class="card" style="max-width:700px; margin:40px auto;">
      <h1 style="margin-top:0;">🛍️ ${escapeHtml(agency.name)}</h1>
      ${catalogForm(agency, `/mon-espace-pro/agences/${agency.id}/catalogue`)}
      <p style="text-align:center; margin-top:20px;"><a href="/mon-espace-pro/agences/${agency.id}">← Retour</a></p></section>`, proConnected));
  });

  router.post("/mon-espace-pro/agences/:id/catalogue", catalogUpload, async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    if (!csrfOk(req)) return res.status(403).send(page("Erreur", "<h1>🔒 Session expirée</h1>", null));
    const agency = await ownedAgency(req, proConnected);
    if (!agency) return res.redirect(303, "/mon-espace-pro/agences");
    try { await saveCatalog(agency, req); } catch (e) { console.error("[CATALOGUE AGENCE]", e.message); }
    res.redirect(303, `/mon-espace-pro/agences/${agency.id}`);
  });

  // ---- 3. Gestion des accès employés par le pro principal ----
  router.get("/mon-espace-pro/agences/:id/acces", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const agency = await ownedAgency(req, proConnected);
    if (!agency) return res.redirect(303, "/mon-espace-pro/agences");
    const list = await pool.query(`SELECT id, label, revoked_at, last_used_at, created_at FROM agency_employee_access WHERE agency_id = $1 ORDER BY id DESC`, [agency.id]);
    const newCode = req.query.code ? String(req.query.code).replace(/[^A-F0-9]/g, "").slice(0, 12) : "";
    const rows = list.rows.map(a => `<div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 0; border-bottom:1px solid #e2e8f0; flex-wrap:wrap;">
      <div><strong>${escapeHtml(a.label || "Employé")}</strong><div style="font-size:12px; color:#64748b;">Créé le ${new Date(a.created_at).toLocaleDateString("fr-FR")}${a.last_used_at ? " · dernière connexion " + new Date(a.last_used_at).toLocaleDateString("fr-FR") : ""}</div></div>
      ${a.revoked_at ? `<span style="color:#991b1b; font-weight:700;">Révoqué</span>` : `<form method="POST" action="/mon-espace-pro/agences/${agency.id}/acces/${a.id}/revoquer" style="margin:0;" onsubmit="return confirm('Révoquer cet accès ?');"><button type="submit" style="background:#b91c1c; color:#fff; border:none; padding:8px 14px; border-radius:8px; font-weight:700; cursor:pointer;">Révoquer</button></form>`}
    </div>`).join("");
    res.send(page("Accès employés", `<section class="card" style="max-width:640px; margin:40px auto;">
      <h1 style="margin-top:0;">👥 Accès employés — ${escapeHtml(agency.name)}</h1>
      <p style="color:#64748b;">Déléguez la gestion (description, catalogue, photo de profil) à un employé. Vous pouvez révoquer son accès à tout moment.</p>
      ${newCode ? `<div style="background:#ecfdf5; border:2px solid #10b981; padding:16px; border-radius:12px; margin-bottom:16px; text-align:center;"><div>Code d'accès de l'employé (affiché une seule fois) :</div><div style="font-size:28px; font-weight:900; letter-spacing:3px; color:#065f46;">${newCode}</div><div style="font-size:13px;">Connexion sur <strong>/agence-employe</strong></div></div>` : ""}
      <form method="POST" action="/mon-espace-pro/agences/${agency.id}/acces" style="margin-bottom:20px;">
        <input name="label" maxlength="100" placeholder="Nom de l'employé" required style="${inputStyle}">
        <button type="submit" style="width:100%; padding:12px; font-weight:bold;">Créer un accès</button>
      </form>
      ${rows || "<p style='color:#94a3b8;'>Aucun accès créé.</p>"}
      <p style="text-align:center; margin-top:20px;"><a href="/mon-espace-pro/agences/${agency.id}">← Retour</a></p></section>`, proConnected));
  });

  router.post("/mon-espace-pro/agences/:id/acces", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    if (!csrfOk(req)) return res.status(403).send(page("Erreur", "<h1>🔒 Session expirée</h1>", null));
    const agency = await ownedAgency(req, proConnected);
    if (!agency) return res.redirect(303, "/mon-espace-pro/agences");
    const code = crypto.randomBytes(5).toString("hex").toUpperCase();
    await pool.query(`INSERT INTO agency_employee_access (agency_id, parent_pro_id, label, code_hash) VALUES ($1, $2, $3, $4)`,
      [agency.id, proConnected.pro.id, String(req.body.label || "Employé").trim().slice(0, 100), sha(code)]);
    res.redirect(303, `/mon-espace-pro/agences/${agency.id}/acces?code=${code}`);
  });

  router.post("/mon-espace-pro/agences/:id/acces/:accessId/revoquer", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    if (!csrfOk(req)) return res.status(403).send(page("Erreur", "<h1>🔒 Session expirée</h1>", null));
    const agency = await ownedAgency(req, proConnected);
    if (!agency) return res.redirect(303, "/mon-espace-pro/agences");
    const accessId = Number(req.params.accessId);
    if (Number.isSafeInteger(accessId)) {
      await pool.query(`UPDATE agency_employee_access SET revoked_at = NOW() WHERE id = $1 AND agency_id = $2`, [accessId, agency.id]);
      await pool.query(`DELETE FROM agency_employee_sessions WHERE access_id = $1`, [accessId]);
    }
    res.redirect(303, `/mon-espace-pro/agences/${agency.id}/acces`);
  });

  // ---- 4. Espace employé ----
  function readCookie(req, name) {
    for (const item of (req.headers.cookie || "").split(";")) {
      const [k, ...v] = item.trim().split("=");
      if (k === name) return v.join("=");
    }
    return null;
  }

  async function getEmployee(req) {
    const token = readCookie(req, EMP_COOKIE);
    if (!token) return null;
    const r = await pool.query(
      `SELECT s.token_hash, a.id AS access_id, ag.*
       FROM agency_employee_sessions s
       JOIN agency_employee_access a ON a.id = s.access_id AND a.revoked_at IS NULL
       JOIN agencies ag ON ag.id = a.agency_id AND ag.deleted_at IS NULL
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`, [sha(token)]);
    if (!r.rows.length) return null;
    await pool.query(`UPDATE agency_employee_sessions SET expires_at = NOW() + INTERVAL '${EMP_IDLE_MIN} minutes' WHERE token_hash = $1`, [sha(token)]);
    return r.rows[0];
  }

  router.get("/agence-employe", (req, res) => {
    res.send(page("Accès employé", `<section class="card" style="max-width:420px; margin:60px auto; text-align:center;">
      <h1>👥 Accès employé</h1><p style="color:#64748b;">Saisissez le code fourni par votre responsable.</p>
      ${req.query.err ? `<p style="color:#b91c1c; font-weight:700;">Code invalide ou accès révoqué.</p>` : ""}
      <form method="POST" action="/agence-employe"><input name="code" required maxlength="12" autocomplete="off" placeholder="Code d'accès" style="${inputStyle} text-align:center; text-transform:uppercase; letter-spacing:2px;">
      <button type="submit" style="width:100%; padding:12px; font-weight:bold;">Se connecter</button></form></section>`, null));
  });

  router.post("/agence-employe", async (req, res) => {
    const ip = req.ip || "ip";
    if (!(await takeRateLimit("emp-login:" + ip, 10, 15 * 60 * 1000))) return res.status(429).send(page("Trop de tentatives", "<h1>⏳ Trop de tentatives</h1>", null));
    const code = String(req.body.code || "").trim().toUpperCase().slice(0, 12);
    const r = await pool.query(`SELECT a.id FROM agency_employee_access a JOIN agencies ag ON ag.id = a.agency_id AND ag.deleted_at IS NULL WHERE a.code_hash = $1 AND a.revoked_at IS NULL`, [sha(code)]);
    if (!r.rows.length) return res.redirect(303, "/agence-employe?err=1");
    const token = crypto.randomBytes(24).toString("hex");
    await pool.query(`INSERT INTO agency_employee_sessions (token_hash, access_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '${EMP_IDLE_MIN} minutes')`, [sha(token), r.rows[0].id]);
    await pool.query(`UPDATE agency_employee_access SET last_used_at = NOW() WHERE id = $1`, [r.rows[0].id]);
    res.append("Set-Cookie", `${EMP_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${COOKIE_SECURE || ""}`);
    res.redirect(303, "/agence-employe/gerer");
  });

  router.get("/agence-employe/gerer", async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) return res.redirect(303, "/agence-employe");
    res.send(page("Gestion", `<section class="card" style="max-width:700px; margin:40px auto;">
      <h1 style="margin-top:0;">🛍️ ${escapeHtml(emp.name)}</h1>
      ${req.query.ok ? `<p style="background:#ecfdf5; color:#065f46; padding:10px; border-radius:8px; font-weight:700;">✅ Modifications enregistrées.</p>` : ""}
      ${catalogForm(emp, "/agence-employe/gerer")}
      <form method="POST" action="/agence-employe/deconnexion" style="text-align:center; margin-top:20px;"><button type="submit" style="background:#64748b; color:#fff; border:none; padding:10px 18px; border-radius:8px; cursor:pointer;">Se déconnecter</button></form></section>`, null));
  });

  router.post("/agence-employe/gerer", catalogUpload, async (req, res) => {
    const emp = await getEmployee(req);
    if (!emp) return res.redirect(303, "/agence-employe");
    try { await saveCatalog(emp, req); } catch (e) { console.error("[CATALOGUE EMPLOYE]", e.message); }
    res.redirect(303, "/agence-employe/gerer?ok=1");
  });

  router.post("/agence-employe/deconnexion", async (req, res) => {
    const token = readCookie(req, EMP_COOKIE);
    if (token) await pool.query(`DELETE FROM agency_employee_sessions WHERE token_hash = $1`, [sha(token)]);
    res.append("Set-Cookie", `${EMP_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${COOKIE_SECURE || ""}`);
    res.redirect(303, "/agence-employe");
  });

  return router;
};
