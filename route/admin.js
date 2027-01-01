const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcrypt'); 
const cloudinary = require('cloudinary').v2; 

module.exports = function(pool, page, requireAdmin, verifyCsrf, getCsrf, escapeHtml, adminMenu, verifySessionToken, readCookie, clearSessionCookie, createSessionToken, setSessionCookie, safeEqual, ADMIN_PASSWORD, verifyTotp, ADMIN_TOTP_SECRET, SESSION_COOKIE, SESSION_DURATION, logAdminAction, takeRateLimit, clearRateLimit, generateUniqueProCode, deleteFromCloudinary, sendSMS, upload, uploadToCloudinary) {
  const router = express.Router();

  // ✅ Middleware pour restreindre l'accès au Super Admin uniquement
  function requireSuperAdmin(req, res, next) {
    if (req.adminSession?.role !== 'super_admin') {
      return res.status(403).send(page("Accès refusé", "<h2>Accès refusé. Seul le Super Administrateur peut voir cette page.</h2><a href='/admin/dashboard' class='button'>Retour au dashboard</a>", null));
    }
    next();
  }

  // ✅ Menu admin optimisé : 1 seule requête SQL au lieu de 8
  async function customAdminMenu(current, csrf, role = 'super_admin') {
    let gdprCount = 0, prosPendingCount = 0, reviewsPendingCount = 0, msgsCount = 0, withdrawalsCount = 0, reportsCount = 0, notificationsFailed = 0, jobsPendingCount = 0;
    try {
      const counts = await pool.query(`
        SELECT 
          (SELECT COUNT(*) FROM gdpr_requests WHERE status = 'pending') AS gdpr,
          (SELECT COUNT(*) FROM professional_applications WHERE status IN ('pending', 'under_review', 'corrections_requested')) AS pros,
          (SELECT COUNT(*) FROM reviews WHERE status = 'pending') AS reviews,
          (SELECT COUNT(*) FROM contact_messages WHERE is_read = false AND pro_id IS NULL) AS msgs,
          (SELECT COUNT(*) FROM withdrawal_requests WHERE status = 'pending') AS withdrawals,
          (SELECT COUNT(*) FROM review_reports WHERE status = 'pending') AS reports,
          (SELECT COUNT(*) FROM notifications WHERE status = 'failed') AS notifs,
          (SELECT COUNT(*) FROM job_offers WHERE status = 'pending') AS jobs
      `);
      const c = counts.rows[0];
      gdprCount = Number(c.gdpr);
      prosPendingCount = Number(c.pros);
      reviewsPendingCount = Number(c.reviews);
      msgsCount = Number(c.msgs);
      withdrawalsCount = Number(c.withdrawals);
      reportsCount = Number(c.reports);
      notificationsFailed = Number(c.notifs);
      jobsPendingCount = Number(c.jobs);
    } catch (e) { console.error("Erreur compteurs admin:", e); }

    let links = [
      { href: "/admin/dashboard", label: "📊 Dashboard", badge: 0 }, 
      { href: "/admin/suivi", label: "📈 Suivi & Export", badge: 0 }, 
      { href: "/admin/candidatures", label: "📋 Candidatures", badge: prosPendingCount }, 
      { href: "/admin/agences", label: "🏢 Agences", badge: 0 },
      { href: "/admin/avis", label: "⭐ Avis", badge: reviewsPendingCount }, 
      { href: "/admin/signalisations", label: "🚩 Signalements", badge: reportsCount }, 
      { href: "/admin/emplois", label: "💼 Offres", badge: jobsPendingCount }, 
      { href: "/admin/messages", label: "📩 Messages", badge: msgsCount }, 
      { href: "/admin/abonnements", label: "💳 Abonnements", badge: 0 },
      { href: "/admin/blog", label: "📝 Blog", badge: 0 },
      { href: "/admin/trafic", label: "🌍 Trafic", badge: 0 },
      { href: "/admin/demandes-a-moderer", label: "🔴 Demandes en direct", badge: 0 },
      { href: "/admin/logs", label: "🗂️ Journal", badge: 0 },
      { href: "/admin/qrcode", label: "📱 QR Code", badge: 0 },
      { href: "/admin/scanner", label: "📷 Scanner", badge: 0 },
      { href: "/admin/billetterie", label: "🎟️ Billetterie", badge: 0 },
      { href: "/admin/mon-profil", label: "👤 Mon Profil", badge: 0 }
    ];

    if (role === 'super_admin') {
      links.push({ href: "/admin/finances", label: "💰 Finances", badge: 0 });
      links.push({ href: "/admin/tresorerie", label: "🏦 Trésorerie", badge: 0 });
      links.push({ href: "/admin/rgpd", label: "🔐 RGPD", badge: gdprCount });
      links.push({ href: "/admin/exports", label: "📊 Exports CSV", badge: 0 });
      links.push({ href: "/admin/journal-paiements", label: "🧾 Journal paiements", badge: 0 });
      links.push({ href: "/admin/dons", label: "❤️ Dons", badge: 0 });
      links.push({ href: "/admin/prestataires", label: "🪪 Prestataires", badge: 0 });
      links.push({ href: "/admin/admins", label: "👑 Gestion Admins", badge: 0 });
      links.push({ href: "/admin/parametres", label: "⚙️ Paramètres", badge: 0 });
    }
    if (role !== 'super_admin') {
     const allowedForModerator =["/admin/candidatures", "/admin/messages", "/admin/emplois", "/admin/abonnements", "/admin/mon-profil", "/admin/scanner"];
      links = links.filter(l => allowedForModerator.includes(l.href));
}
    const roleLabel = role === 'super_admin' ? '👑 Super Admin' : '🛡️ Modérateur';

    return `<section class="card" style="background:#f9fafb; border:1px solid #e5e7eb; padding:16px;"><div style="text-align:center; margin-bottom:15px; font-weight:bold; color:#4b5563;">Connecté en tant que : ${roleLabel}</div><div class="actions" style="justify-content:center; gap:10px; display:flex; flex-wrap:wrap;">${links.map(l => `<a class="button ${current === l.href ? "" : "secondary"}" href="${l.href}" style="padding:8px 16px; font-size:14px; margin:0;">${l.label}${l.badge > 0 ? ` <span class="badge badge-new" style="background:red; color:white; padding:2px 6px; border-radius:10px; font-size:10px;">${l.badge}</span>` : ""}</a>`).join("")}</div><div style="text-align:center; margin-top:20px;"><form action="/admin/logout" method="POST"><input type="hidden" name="csrfToken" value="${escapeHtml(csrf)}"><button class="danger" style="padding:8px 24px; font-size:14px; margin:0;">Déconnexion</button></form></div></section>`;
  }

  // ==========================================
  // CONNEXION
  // ==========================================
  router.get("/", async (req, res) => {
    const session = verifySessionToken(readCookie(req, SESSION_COOKIE));
    if (session?.jti) {
      const active = await pool.query(`SELECT 1 FROM admin_sessions WHERE jti = $1 AND revoked_at IS NULL AND expires_at > NOW()`, [session.jti]);
      if (active.rows.length) return res.redirect(303, "/admin/dashboard");
    }
    clearSessionCookie(res);
    
    res.send(page("Admin", `
      <section class="card" style="max-width: 400px; margin: 60px auto;">
        <h1 style="text-align:center;">Admin</h1>
        <form action="/admin/login" method="POST">
          
          <label>Adresse Email</label>
          <input type="email" name="email" required placeholder="contact@trouvemoi.bj" style="text-align:center; font-size:16px; margin-bottom:15px;">

          <label>Mot de passe</label>
          <div style="position:relative; margin-bottom:15px;">
            <input type="password" name="password" id="pass-input" required style="text-align:center; font-size:20px; padding-right: 40px;">
            <span onclick="document.getElementById('pass-input').type = document.getElementById('pass-input').type === 'password' ? 'text' : 'password'" style="position:absolute; right:15px; top:50%; transform:translateY(-50%); cursor:pointer; color:#6b7280; font-size:20px;">👁️</span>
          </div>
          
          <div style="background:#f8fafc; padding:10px; border-radius:8px; margin-bottom:20px; border:1px dashed #cbd5e1;">
            <label style="font-size:12px; color:#64748b; margin-bottom:5px; display:block;">Code de validation (Super Admin uniquement)</label>
            <input type="text" name="totp" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" id="totp-input" style="text-align:center; font-size:20px; letter-spacing:4px; padding: 12px;">
          </div>
          
          <button style="width:100%; margin-top:10px; padding:14px; font-size:16px;">Connexion</button>
        </form>
      </section>
    `, null));
  });

  async function openAdminSession(res, user) {
    const expiresAt = Date.now() + SESSION_DURATION;
    const jti = crypto.randomBytes(16).toString("hex");
    const session = { jti, expiresAt, csrf: crypto.randomBytes(32).toString("hex"), adminId: user.id, role: user.role, email: user.email };
    await pool.query(`INSERT INTO admin_sessions (jti, expires_at) VALUES ($1, to_timestamp($2 / 1000.0))`, [jti, expiresAt]);
    setSessionCookie(res, createSessionToken(session));
  }

  router.post("/login-code", async (req, res) => {
    const ipKey = `admin_code:ip:${req.ip || 'unknown'}`;
    if (!(await takeRateLimit(ipKey, 10, 15 * 60 * 1000))) return res.status(429).send(page("Trop de tentatives", "<section class='card' style='text-align:center;'><h1>⏳ Trop de tentatives</h1><p>Patientez 15 minutes.</p></section>", null));
    const challenge = String(req.body.challenge || "");
    const code = String(req.body.code || "").trim();
    const fail = (msg) => res.status(401).send(page("Refusé", `<section class='card' style='max-width:420px; margin:60px auto; text-align:center;'><h2>${msg}</h2><a href='/admin'>Recommencer la connexion</a></section>`, null));
    try {
      if (!/^[a-f0-9]{48}$/.test(challenge) || !/^\d{6}$/.test(code)) return fail("Code invalide.");
      const r = await pool.query(`SELECT c.*, u.email, u.role, u.id AS uid FROM admin_login_codes c JOIN admin_users u ON u.id = c.admin_id WHERE c.id = $1 AND c.expires_at > NOW() AND u.is_active = true`, [challenge]);
      if (!r.rows.length) return fail("Code expiré ou invalide.");
      const row = r.rows[0];
      if (row.attempts >= 5) { await pool.query(`DELETE FROM admin_login_codes WHERE id = $1`, [challenge]); return fail("Trop d'essais. Recommencez la connexion."); }
      const given = crypto.createHash("sha256").update(code).digest("hex");
      if (!safeEqual(given, row.code_hash)) {
        await pool.query(`UPDATE admin_login_codes SET attempts = attempts + 1 WHERE id = $1`, [challenge]);
        await req.app.locals.logFailedLogin("admin", row.email + " (code e-mail)", req);
        return fail("Code incorrect.");
      }
      await pool.query(`DELETE FROM admin_login_codes WHERE id = $1`, [challenge]);
      await pool.query(`UPDATE admin_users SET last_login = NOW() WHERE id = $1`, [row.uid]);
      await openAdminSession(res, { id: row.uid, role: row.role, email: row.email });
      res.redirect(303, "/admin/dashboard");
    } catch (e) {
      console.error(e);
      res.status(500).send(page("Erreur", "<h2>Erreur de connexion.</h2>", null));
    }
  });

  router.post("/login", async (req, res) => {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const totpCode = String(req.body.totp || "").trim();
    
    const ipKey = `admin_login:ip:${req.ip || 'unknown'}`;
    if (!(await takeRateLimit(ipKey, 5, 15 * 60 * 1000))) {
      return res.status(429).send(page("Trop de tentatives", "<section class='card' style='text-align:center;'><h1>⏳ Trop de tentatives</h1><p>Pour des raisons de sécurité, veuillez patienter 15 minutes avant de réessayer.</p></section>", null));
    }

    if (!email || !password) return res.status(401).send(page("Refuse", "<h2>Email et mot de passe requis.</h2><a href='/admin'>Retour</a>", null));

    try {
      const userResult = await pool.query(`SELECT * FROM admin_users WHERE email = $1 AND is_active = true`, [email]);
      if (!userResult.rows.length) { await req.app.locals.logFailedLogin("admin", email, req); return res.status(401).send(page("Refuse", "<h2>Identifiants incorrects.</h2><a href='/admin'>Retour</a>", null)); }
      
      const user = userResult.rows[0];
      const match = await bcrypt.compare(password, user.password_hash);
      if (!match) { await req.app.locals.logFailedLogin("admin", email, req); return res.status(401).send(page("Refuse", "<h2>Identifiants incorrects.</h2><a href='/admin'>Retour</a>", null)); }

      if (user.role === 'super_admin') {
        if (!verifyTotp(ADMIN_TOTP_SECRET, totpCode)) {
          await req.app.locals.logFailedLogin("admin", email + " (TOTP)", req);
          return res.status(401).send(page("Refuse", "<h2>Code TOTP invalide ou manquant.</h2><a href='/admin'>Retour</a>", null));
        }
      }

      // Modérateurs : un code est envoyé par e-mail personnel avant l'ouverture de session.
      if (user.role !== 'super_admin') {
        const sendEmail = req.app.locals.sendEmail;
        const target = user.personal_email || user.email;
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
        const challengeId = crypto.randomBytes(24).toString("hex");
        await pool.query(`DELETE FROM admin_login_codes WHERE admin_id = $1 OR expires_at < NOW()`, [user.id]);
        await pool.query(`INSERT INTO admin_login_codes (id, admin_id, code_hash, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '10 minutes')`,
          [challengeId, user.id, crypto.createHash("sha256").update(code).digest("hex")]);
        let sent = false;
        try {
          const r = sendEmail ? await sendEmail(target, "Code de connexion administrateur TrouveMoi", `<div style="font-family:system-ui,sans-serif; max-width:480px; margin:auto; padding:24px; border:1px solid #e5e7eb; border-radius:12px;"><h2 style="color:#1e3a8a;">Connexion à l'espace administrateur</h2><p>Une connexion vient d'être demandée avec votre compte. Votre code de vérification est :</p><p style="font-size:34px; font-weight:900; letter-spacing:8px; color:#1e3a8a; text-align:center;">${code}</p><p style="color:#6b7280; font-size:13px;">Ce code expire dans 10 minutes. Si vous n'êtes pas à l'origine de cette connexion, ignorez ce message et prévenez le super administrateur.</p></div>`) : null;
          sent = !!(r && r.success);
        } catch (e) { sent = false; }
        if (!sent) {
          await pool.query(`DELETE FROM admin_login_codes WHERE id = $1`, [challengeId]);
          return res.status(503).send(page("Indisponible", "<section class='card' style='max-width:440px; margin:60px auto; text-align:center;'><h2>❌ Code non envoyé</h2><p>L'e-mail de vérification n'a pas pu être envoyé. Réessayez dans quelques minutes ou contactez le super administrateur.</p><a href='/admin'>Retour</a></section>", null));
        }
        const masked = String(target).replace(/^(.{2}).*(@.*)$/, "$1***$2");
        return res.send(page("Vérification", `<section class="card" style="max-width:420px; margin:60px auto; text-align:center;"><h1>📧 Vérifiez votre e-mail</h1><p>Un code à 6 chiffres vient d'être envoyé à <strong>${escapeHtml(masked)}</strong>.</p><form action="/admin/login-code" method="POST"><input type="hidden" name="challenge" value="${challengeId}"><input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autofocus style="text-align:center; font-size:26px; letter-spacing:8px; padding:12px;"><button style="width:100%; margin-top:14px; padding:14px; font-size:16px;">Valider et me connecter</button></form></section>`, null));
      }

      await pool.query(`UPDATE admin_users SET last_login = NOW() WHERE id = $1`, [user.id]);
      await clearRateLimit(ipKey);
      await openAdminSession(res, user);
      res.redirect(303, "/admin/dashboard");
    } catch (e) {
      console.error(e);
      res.status(500).send(page("Erreur", "<h2>Erreur de connexion.</h2>", null));
    }
  });

  // ==========================================
  // MON PROFIL
  // ==========================================
  router.get("/mon-profil", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const user = (await pool.query(`SELECT email, role FROM admin_users WHERE id = $1`, [req.adminSession.adminId])).rows[0];
    
    res.send(page("Mon Profil", `
      <h1 style="text-align:center; margin-bottom:20px;">👤 Mon Profil</h1>
      ${await customAdminMenu("/admin/mon-profil", csrf, req.adminSession.role)}
      
      <section class="card" style="max-width: 500px; margin: 40px auto;">
        <div style="text-align:center; margin-bottom:20px;">
          <div style="font-size:16px; font-weight:bold; color:#1e3a8a;">${escapeHtml(user.email)}</div>
          <div style="font-size:12px; color:#64748b;">Rôle : ${user.role === 'super_admin' ? 'Super Administrateur' : 'Modérateur'}</div>
        </div>
        <h2 style="font-size: 18px; margin-bottom: 16px; border-top:1px solid #e5e7eb; padding-top:20px;">🔒 Changer mon mot de passe</h2>
        <form action="/admin/mon-profil" method="POST">
          <input type="hidden" name="csrfToken" value="${csrf}">
          <label>Ancien mot de passe</label>
          <input type="password" name="old_password" required>
          <label>Nouveau mot de passe (min. 8 caractères)</label>
          <input type="password" name="new_password" required minlength="8">
          <button type="submit" class="success" style="width:100%; margin-top:10px;">💾 Enregistrer</button>
        </form>
      </section>
    `, null));
  });

  router.post("/mon-profil", requireAdmin, verifyCsrf, async (req, res) => {
    const oldPassword = String(req.body.old_password || "");
    const newPassword = String(req.body.new_password || "");

    if (newPassword.length < 8) {
      return res.status(400).send(page("Erreur", "<h2>Le nouveau mot de passe doit faire au moins 8 caractères.</h2>", null));
    }

    try {
      const user = (await pool.query(`SELECT password_hash FROM admin_users WHERE id = $1`, [req.adminSession.adminId])).rows[0];
      const match = await bcrypt.compare(oldPassword, user.password_hash);
      if (!match) return res.status(400).send(page("Erreur", "<h2>Ancien mot de passe incorrect.</h2>", null));

      const newHash = await bcrypt.hash(newPassword, 12);
      await pool.query(`UPDATE admin_users SET password_hash = $1 WHERE id = $2`, [newHash, req.adminSession.adminId]);
      
      clearSessionCookie(res);
      res.send(page("Succès", `
        <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;">
          <h1>✅ Mot de passe modifié</h1>
          <p>Veuillez vous reconnecter avec votre nouveau mot de passe.</p>
          <a href="/admin" class="button" style="margin-top:20px;">Se connecter</a>
        </section>
      `, null));
    } catch (e) {
      res.status(500).send(page("Erreur", "<h2>Erreur.</h2>", null));
    }
  });

  // ==========================================
  // GESTION DES ADMINS
  // ==========================================
  router.get("/admins", requireAdmin, requireSuperAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const admins = (await pool.query(`SELECT id, email, role, is_active, created_at, last_login FROM admin_users ORDER BY created_at DESC`)).rows;
    
    const listHtml = admins.map(a => `
      <tr style="border-bottom: 1px solid #e5e7eb;">
        <td style="padding: 12px; font-weight: bold;">${escapeHtml(a.email)}</td>
        <td style="padding: 12px;">
          ${a.role === 'super_admin' ? '<span class="badge" style="background:#fef3c7;color:#92400e;">👑 Super Admin</span>' : '<span class="badge" style="background:#dbeafe;color:#1e40af;">Modérateur</span>'}
        </td>
        <td style="padding: 12px;">
          ${a.is_active ? '<span class="badge" style="background:#d1fae5;color:#065f46;">Actif</span>' : '<span class="badge" style="background:#fee2e2;color:#991b1b;">Désactivé</span>'}
        </td>
        <td style="padding: 12px; font-size: 13px;">${a.last_login ? new Date(a.last_login).toLocaleString("fr-FR") : "Jamais"}</td>
        <td style="padding: 12px;">
          ${a.role !== 'super_admin' ? `
            <form action="/admin/admins/${a.id}/toggle" method="POST" style="margin:0;">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <button class="${a.is_active ? 'danger' : 'success'}" style="padding:6px 12px; font-size:12px; margin:0;">
                ${a.is_active ? '⏸️ Désactiver' : '▶️ Réactiver'}
              </button>
            </form>
          ` : '<span style="font-size:12px; color:#9ca3af;">-</span>'}
        </td>
      </tr>
    `).join("");

    res.send(page("Gestion des Admins", `
      <h1 style="text-align:center; margin-bottom:20px;">👑 Gestion des Administrateurs</h1>
      ${await customAdminMenu("/admin/admins", csrf, req.adminSession.role)}

      <div style="display:grid; grid-template-columns: 1fr 2fr; gap:20px; margin-top:20px;">
        
        <section class="card" style="margin:0;">
          <h2 style="font-size:18px; margin-bottom:16px;">➕ Ajouter un modérateur</h2>
          <form action="/admin/admins/nouveau" method="POST">
            <input type="hidden" name="csrfToken" value="${csrf}">
            <label>Adresse Email</label>
            <input type="email" name="email" required placeholder="employe@trouvemoi.bj">
            
            <label>E-mail personnel (reçoit le code de connexion)</label>
            <input type="email" name="personal_email" required placeholder="prenom.nom@gmail.com">

            <label>Mot de passe provisoire</label>
            <input type="password" name="password" required minlength="8" placeholder="Min. 8 caractères">
            
            <button type="submit" class="success" style="width:100%; margin-top:10px;">Créer le compte</button>
          </form>
        </section>

        <section class="card" style="margin:0;">
          <h2 style="font-size:18px; margin-bottom:16px;">Liste des administrateurs</h2>
          <table style="width:100%; border-collapse:collapse; text-align:left;">
            <thead>
              <tr style="background:#f9fafb; border-bottom:2px solid #e5e7eb;">
                <th style="padding:12px; font-size:12px; color:#6b7280; text-transform:uppercase;">Email</th>
                <th style="padding:12px; font-size:12px; color:#6b7280; text-transform:uppercase;">Rôle</th>
                <th style="padding:12px; font-size:12px; color:#6b7280; text-transform:uppercase;">Statut</th>
                <th style="padding:12px; font-size:12px; color:#6b7280; text-transform:uppercase;">Dernière connexion</th>
                <th style="padding:12px; font-size:12px; color:#6b7280; text-transform:uppercase;">Action</th>
              </tr>
            </thead>
            <tbody>${listHtml}</tbody>
          </table>
        </section>

      </div>
    `, null));
  });

  router.post("/admins/nouveau", requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const personalEmail = String(req.body.personal_email || "").trim().toLowerCase();

    if (!email || password.length < 8 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(personalEmail)) return res.redirect(303, "/admin/admins");

    try {
      const existing = await pool.query(`SELECT id FROM admin_users WHERE email = $1`, [email]);
      if (existing.rows.length) return res.status(400).send(page("Erreur", "<h2>Cet email est déjà utilisé.</h2><a href='/admin/admins'>Retour</a>", null));

      const hash = await bcrypt.hash(password, 12);
      await pool.query(`INSERT INTO admin_users (email, password_hash, role, personal_email) VALUES ($1, $2, 'moderator', $3)`, [email, hash, personalEmail]);
      await logAdminAction("admin_created", "admin", null, `[Par: ${req.adminSession.email}] Nouveau modérateur : ${email}`);
      
      res.redirect(303, "/admin/admins");
    } catch (e) {
      res.redirect(303, "/admin/admins");
    }
  });

  router.post("/admins/:id/toggle", requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    try {
      await pool.query(`UPDATE admin_users SET is_active = NOT is_active WHERE id = $1 AND role = 'moderator'`, [Number(req.params.id)]);
      res.redirect(303, "/admin/admins");
    } catch (e) {
      res.redirect(303, "/admin/admins");
    }
  });

  // ==========================================
  // DASHBOARD AVANCÉ
  // ==========================================
  router.get("/dashboard", requireAdmin, async (req, res) => {
    try {
      // ✅ Stats générales (1 seule requête)
      const stats = await pool.query(`
        SELECT 
          (SELECT COUNT(*) FROM professional_applications WHERE status = 'approved') AS total_pros,
          (SELECT COUNT(*) FROM professional_applications WHERE status IN ('pending', 'under_review', 'corrections_requested')) AS pending_pros,
          (SELECT COUNT(*) FROM reviews WHERE status = 'pending') AS pending_reviews,
          (SELECT COUNT(*) FROM contact_messages WHERE is_read = false AND pro_id IS NULL) AS unread_messages,
          (SELECT COUNT(*) FROM professional_applications WHERE DATE(created_at) = CURRENT_DATE) AS pros_today,
          (SELECT COALESCE(SUM(payment_amount), 0) FROM professional_applications WHERE payment_status = 'paid') AS total_inscriptions_revenue,
          (SELECT COUNT(*) FROM subscription_payments) AS total_subscriptions_count,
          (SELECT COALESCE(SUM(amount), 0) FROM subscription_payments) AS total_subscriptions_revenue
      `);
      const s = stats.rows[0];

      // ✅ Graphique : inscriptions par mois (6 derniers mois)
      const chartData = await pool.query(`
        SELECT TO_CHAR(created_at, 'YYYY-MM') AS month, COUNT(*) AS count 
        FROM professional_applications 
        WHERE created_at >= NOW() - INTERVAL '6 months'
        GROUP BY month ORDER BY month
      `);
      
      const labels = chartData.rows.map(r => r.month);
      const data = chartData.rows.map(r => Number(r.count));
      const chartScript = `
        <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
        <script>
          document.addEventListener("DOMContentLoaded", function() {
            const ctx = document.getElementById('myChart').getContext('2d');
            new Chart(ctx, {
              type: 'bar',
              data: {
                labels: ${JSON.stringify(labels)},
                datasets: [{
                  label: 'Inscriptions par mois',
                  data: ${JSON.stringify(data)},
                  backgroundColor: '#3b82f6',
                  borderRadius: 8
                }]
              },
              options: { responsive: true, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true } } }
            });
          });
        </script>
      `;

      const menu = await customAdminMenu("/admin/dashboard", getCsrf(req), req.adminSession.role);
      
      res.send(page("Dashboard", `
        <h1 style="text-align:center; margin-bottom:30px;">Tableau de bord</h1>
        ${menu}
        <div style="text-align: center; margin-bottom: 20px;">
        <a href="/admin/promotions" class="button warning" style="background: #f59e0b; color: white; padding: 15px 30px; font-size: 18px; font-weight: bold; border-radius: 12px; text-decoration: none; display: inline-block; box-shadow: 0 4px 6px rgba(245, 158, 11, 0.3);">
        🔥 Gérer les promotions en attente
        </a>
        </div>
        <div class="stats-grid" style="margin-top:30px; display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:15px;">
          <div class="stat-card" style="background:white; padding:20px; border-radius:12px; border-left:4px solid #10b981;">
            <div style="font-size:32px; font-weight:800; color:#0f172a;">${s.total_pros}</div>
            <div style="font-size:14px; color:#64748b;">Pros approuvés</div>
          </div>
          <div class="stat-card" style="background:white; padding:20px; border-radius:12px; border-left:4px solid #f59e0b;">
            <div style="font-size:32px; font-weight:800; color:#0f172a;">${s.pending_pros}</div>
            <div style="font-size:14px; color:#64748b;">En attente</div>
          </div>
          <div class="stat-card" style="background:white; padding:20px; border-radius:12px; border-left:4px solid #ef4444;">
            <div style="font-size:32px; font-weight:800; color:#0f172a;">${s.pending_reviews}</div>
            <div style="font-size:14px; color:#64748b;">Avis à modérer</div>
          </div>
          <div class="stat-card" style="background:white; padding:20px; border-radius:12px; border-left:4px solid #3b82f6;">
            <div style="font-size:32px; font-weight:800; color:#0f172a;">${s.unread_messages}</div>
            <div style="font-size:14px; color:#64748b;">Messages non lus</div>
          </div>
          <div class="stat-card" style="background:white; padding:20px; border-radius:12px; border-left:4px solid #8b5cf6;">
            <div style="font-size:32px; font-weight:800; color:#0f172a;">${s.pros_today}</div>
            <div style="font-size:14px; color:#64748b;">Inscrits aujourd'hui</div>
          </div>
        </div>

        ${req.adminSession.role === 'super_admin' ? `<div style="margin-top:20px; display:grid; grid-template-columns:1fr 1fr; gap:20px;">
          <div class="card" style="background:#f0fdf4; border-left:4px solid #10b981; margin:0;">
            <h3 style="font-size:16px; color:#065f46; margin-bottom:10px;">💰 Revenus Inscriptions</h3>
            <div style="font-size:28px; font-weight:800; color:#10b981;">${Number(s.total_inscriptions_revenue).toLocaleString('fr-FR')} FCFA</div>
            <p style="font-size:12px; color:#64748b; margin-top:5px;">Total des inscriptions payées</p>
          </div>
          <div class="card" style="background:#eff6ff; border-left:4px solid #3b82f6; margin:0;">
            <h3 style="font-size:16px; color:#1e40af; margin-bottom:10px;">🔄 Revenus Abonnements</h3>
            <div style="font-size:28px; font-weight:800; color:#3b82f6;">${Number(s.total_subscriptions_revenue).toLocaleString('fr-FR')} FCFA</div>
            <p style="font-size:12px; color:#64748b; margin-top:5px;">${s.total_subscriptions_count} abonnement(s) payé(s)</p>
          </div>
        </div>` : ''}

        <div class="card" style="margin-top:20px;">
          <h3 style="font-size:18px; color:#1e40af; margin-bottom:15px;">📊 Inscriptions par mois (6 derniers mois)</h3>
          <canvas id="myChart" style="max-height:300px;"></canvas>
        </div>
        
        ${chartScript}
      `, null));
    } catch (e) {
      console.error("Erreur dashboard:", e);
      res.status(500).send("Erreur");
    }
  });

  // ==========================================
  // GESTION DES CANDIDATURES
  // ==========================================
  function searchBar(q, action) {
    return `<form action="${action}" method="GET" style="display:flex; gap:8px; margin:16px 0; flex-wrap:wrap;"><input type="search" name="q" value="${escapeHtml(q || "")}" placeholder="🔎 ID personnel (ex. P000123, A000045), nom, entreprise ou téléphone" style="flex:1; min-width:240px; margin:0; padding:12px 14px; border:2px solid #1e3a8a; border-radius:10px;"><button style="margin:0; padding:12px 22px; background:#1e3a8a; color:#fff; border:none; border-radius:10px; font-weight:700;">Rechercher</button>${q ? `<a href="${action}" style="align-self:center; color:#475569;">Effacer</a>` : ""}</form>`;
  }

  router.get("/recherche", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const q = String(req.query.q || "").trim().slice(0, 80);
    let body = "";
    if (q) {
      const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
      const pros = (await pool.query(`SELECT id, personal_code, full_name, company_name, phone, city, profession, status, subscription_status, subscription_expires_at FROM professional_applications WHERE personal_code ILIKE $1 OR full_name ILIKE $1 OR company_name ILIKE $1 OR phone ILIKE $1 ORDER BY created_at DESC LIMIT 30`, [like])).rows;
      const ags = (await pool.query(`SELECT a.id, a.personal_code, a.name, a.city, a.kind, a.status, a.parent_pro_id, p.full_name AS owner FROM agencies a LEFT JOIN professional_applications p ON p.id = a.parent_pro_id WHERE a.personal_code ILIKE $1 OR a.name ILIKE $1 ORDER BY a.id DESC LIMIT 30`, [like])).rows;
      const cell = "padding:10px; border-bottom:1px solid #e5e7eb;";
      const proRows = pros.map(p => `<tr><td style="${cell} font-weight:800; color:#1e3a8a;">${escapeHtml(p.personal_code || "—")}</td><td style="${cell}">${escapeHtml(p.company_name || p.full_name)}<br><span style="font-size:12px; color:#64748b;">${escapeHtml(p.full_name)} · ${escapeHtml(p.phone || "")}</span></td><td style="${cell}">${escapeHtml(p.profession || "")}<br><span style="font-size:12px; color:#64748b;">${escapeHtml(p.city || "")}</span></td><td style="${cell}">${escapeHtml(p.status)} / ${escapeHtml(p.subscription_status || "—")}</td><td style="${cell}"><a href="/admin/candidatures?q=${encodeURIComponent(p.personal_code || p.full_name)}">Candidature</a> · <a href="/admin/abonnements/pro/${p.id}">Abonnement</a></td></tr>`).join("");
      const agRows = ags.map(a => `<tr><td style="${cell} font-weight:800; color:#0f766e;">${escapeHtml(a.personal_code || "—")}</td><td style="${cell}">${escapeHtml(a.name)}<br><span style="font-size:12px; color:#64748b;">${a.kind === "metier" ? "Métier" : "Agence"} · ${escapeHtml(a.city || "")}</span></td><td style="${cell}">Pro : ${escapeHtml(a.owner || "—")}</td><td style="${cell}">${escapeHtml(a.status || "")}</td><td style="${cell}"><a href="/admin/abonnements/pro/${a.parent_pro_id}">Abonnement du pro</a> · <a href="/admin/agences">Agences</a></td></tr>`).join("");
      body = `<h2 style="font-size:18px;">Professionnels (${pros.length})</h2><table style="width:100%; border-collapse:collapse; background:#fff;">${proRows || `<tr><td style="padding:14px;">Aucun professionnel.</td></tr>`}</table><h2 style="font-size:18px; margin-top:24px;">Agences et métiers (${ags.length})</h2><table style="width:100%; border-collapse:collapse; background:#fff;">${agRows || `<tr><td style="padding:14px;">Aucune agence.</td></tr>`}</table>`;
    }
    res.send(page("Recherche", `<h1>Recherche par ID personnel</h1>${await customAdminMenu("/admin/candidatures", csrf, req.adminSession.role)}${searchBar(q, "/admin/recherche")}${body}`, null));
  });

  router.get("/candidatures", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const showArchived = req.query.archives === "1";
    await pool.query(`UPDATE professional_applications SET assigned_to = NULL, assigned_at = NULL WHERE assigned_to IS NOT NULL AND status IN ('pending','under_review') AND (assigned_at IS NULL OR assigned_at < NOW() - INTERVAL '2 hours')`);

    let whereClause = showArchived 
      ? `WHERE p.status IN ('rejected', 'suspended')` 
      : `WHERE p.status IN ('pending', 'under_review', 'approved')`;
    const q = String(req.query.q || "").trim().slice(0, 80);
    const qParams = [];
    if (q) {
      qParams.push(`%${q.replace(/[%_\\]/g, "\\$&")}%`);
      whereClause = `WHERE (p.personal_code ILIKE $1 OR p.full_name ILIKE $1 OR p.company_name ILIKE $1 OR p.phone ILIKE $1 OR p.id IN (SELECT parent_pro_id FROM agencies WHERE personal_code ILIKE $1 OR name ILIKE $1))`;
    }

    const result = await pool.query(`
      SELECT p.*, pr.category AS profession_category, 
             a_assign.email AS assigned_email, 
             a_process.email AS processed_email
      FROM professional_applications p
      LEFT JOIN professions pr ON p.profession = pr.name
      LEFT JOIN admin_users a_assign ON p.assigned_to = a_assign.id
      LEFT JOIN admin_users a_process ON p.processed_by = a_process.id
      ${whereClause}
      ORDER BY CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END, p.created_at DESC
    `, qParams);
    
    const apps = result.rows.map(c => {
      let statusColor = "#f59e0b", statusLabel = "En attente";
      if (c.status === 'approved') { 
        statusColor = "#10b981"; 
        statusLabel = "Approuvé"; 
        if (c.subscription_status === 'expired') { statusColor = "#ef4444"; statusLabel = "Abonnement expiré"; }
      }
      else if (c.status === 'rejected') { statusColor = "#ef4444"; statusLabel = "Rejeté"; }
      else if (c.status === 'suspended') { statusColor = "#f97316"; statusLabel = "Suspendu"; }

      const currentAdminId = req.adminSession.adminId;
      const isAssignedToMe = c.assigned_to === currentAdminId;
      const isAssignedToOther = c.assigned_to && c.assigned_to !== currentAdminId;

      let actionButtons = "";
      
      if (isAssignedToOther) {
        actionButtons = `
          <div style="background:#fef2f2; padding:12px; border-radius:8px; border:1px solid #fecaca; text-align:center;">
            <strong style="color:#991b1b;">🔒 En cours de traitement</strong>
            <p style="font-size:12px; color:#7f1d1d; margin-top:4px;">Par : ${escapeHtml(c.assigned_email)}</p>
          </div>`;
      } else if (c.status === 'pending' || c.status === 'under_review') {
        if (!c.assigned_to) {
          actionButtons = `
            <form action="/admin/candidatures/${c.id}/assign" method="POST" style="margin:0;">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <button class="button" style="width:100%; padding:10px; font-size:14px; background:#3b82f6; border-radius:8px;">🔓 Prendre en charge ce dossier</button>
            </form>`;
        } else if (isAssignedToMe) {
          actionButtons = `
            <div style="display:flex; flex-direction:column; gap:8px;">
              <div style="background:#eff6ff; padding:8px; border-radius:8px; text-align:center; font-size:12px; color:#1e40af; font-weight:bold;">Vous traitez ce dossier</div>
              <form action="/admin/candidatures/${c.id}/status" method="POST" style="margin:0;">
                <input type="hidden" name="csrfToken" value="${csrf}">
                <input type="hidden" name="status" value="approved">
                <button class="success" style="width:100%; padding:8px; font-size:13px; border-radius:8px;">✅ Approuver</button>
              </form>
              <form action="/admin/candidatures/${c.id}/status" method="POST" style="margin:0;">
                <input type="hidden" name="csrfToken" value="${csrf}">
                <input type="hidden" name="status" value="rejected">
                <div style="display:flex; gap:5px;">
                  <input name="rejection_reason" placeholder="Motif du rejet..." required style="margin:0; padding:6px; font-size:12px; flex:1; border-radius:6px;">
                  <button class="danger" style="padding:6px 10px; font-size:12px; margin:0; border-radius:6px;">❌ Rejeter</button>
                </div>
              </form>
            </div>`;
        }
      } else if (c.status === 'approved') {
        actionButtons = `
          <div style="display:flex; flex-direction:column; gap:8px;">
            <div style="background:#eff6ff; padding:8px; border-radius:8px; text-align:center;">
              <div style="font-size:10px; color:#1e40af; text-transform:uppercase;">Code Pro</div>
              <div style="font-size:16px; font-weight:bold; font-family:monospace; color:#1e3a8a;">${escapeHtml(c.pro_code || '-')}</div>
            </div>
            <form action="/admin/candidatures/${c.id}/regenerer-code" method="POST" style="margin:0;">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <button class="warning" style="width:100%; padding:8px; font-size:12px; border-radius:8px;">🔄 Nouveau code</button>
            </form>
           ${req.adminSession.role === 'super_admin' ? `<form action="/admin/candidatures/${c.id}/abonnement" method="POST" style="margin:0;">
  <input type="hidden" name="csrfToken" value="${csrf}">
  <button class="secondary" style="width:100%; padding:8px; font-size:12px; border-radius:8px;">+ Ajouter 1 mois</button>
</form>` : ''}
            ${req.adminSession.role === 'super_admin' ? `
            <form action="/admin/candidatures/${c.id}/status" method="POST" style="margin:0;">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <input type="hidden" name="status" value="suspended"> 
              <button class="warning" style="width:100%; padding:8px; font-size:12px; border-radius:8px; background:#f97316;">⏸️ Suspendre</button>
            </form>
            <form action="/admin/candidatures/${c.id}/supprimer" method="POST" style="margin:0;" onsubmit="return confirm('⚠️ Supprimer définitivement ?');">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <button class="danger" style="width:100%; padding:8px; font-size:12px; border-radius:8px;">🗑️ Supprimer</button>
            </form>
            ` : ''}
          </div>`;
      } else if (c.status === 'suspended') {
        actionButtons = `
          <div style="display:flex; flex-direction:column; gap:8px;">
            ${req.adminSession.role === 'super_admin' ? `
            <form action="/admin/candidatures/${c.id}/status" method="POST" style="margin:0;">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <input type="hidden" name="status" value="approved">
              <button class="success" style="width:100%; padding:8px; font-size:13px; border-radius:8px;">▶️ Réactiver</button>
            </form>
            <form action="/admin/candidatures/${c.id}/supprimer" method="POST" style="margin:0;" onsubmit="return confirm('⚠️ Supprimer définitivement ?');">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <button class="danger" style="width:100%; padding:8px; font-size:13px; border-radius:8px;">🗑️ Supprimer</button>
            </form>
            ` : '<p style="text-align:center; font-size:12px; color:#9ca3af;">Action réservée au Super Admin</p>'}
          </div>`;
      } else if (c.status === 'rejected') {
        actionButtons = `
          <div style="display:flex; flex-direction:column; gap:8px;">
            <div style="background:#fee2e2; padding:8px; border-radius:8px; font-size:12px; color:#991b1b;">
              <strong>Motif :</strong> ${escapeHtml(c.rejection_reason || 'Non précisé')}
            </div>
            ${req.adminSession.role === 'super_admin' ? `
            <form action="/admin/candidatures/${c.id}/supprimer" method="POST" style="margin:0;" onsubmit="return confirm('⚠️ Supprimer définitivement ?');">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <button class="danger" style="width:100%; padding:8px; font-size:13px; border-radius:8px;">🗑️ Supprimer</button>
            </form>
            ` : ''}
          </div>`;
      }

      return `
        <details style="background:white; border-radius:12px; border:1px solid #e5e7eb; box-shadow:0 2px 4px rgba(0,0,0,0.02); overflow:hidden; border-left:4px solid ${statusColor}; margin-bottom:10px;">
          
          <summary style="padding:12px 15px; display:flex; align-items:center; gap:12px; cursor:pointer; list-style:none; outline:none;">
            ${c.photo_profil_url ? `<img src="/admin/kyc/${c.id}/photo_profil_url" style="width:40px; height:40px; object-fit:cover; border-radius:50%; border:2px solid #e2e8f0;">` : `<div style="width:40px; height:40px; background:#f1f5f9; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:16px;">👤</div>`}
            <div style="flex:1; min-width:0;">
              <div style="font-size:15px; font-weight:700; color:#0f172a; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(c.full_name)}${c.personal_code ? ` <span style="font-size:11px; background:#e0e7ff; color:#1e3a8a; padding:2px 8px; border-radius:999px; font-weight:800;">${escapeHtml(c.personal_code)}</span>` : ""}</div>
              <div style="font-size:12px; color:#64748b;">${escapeHtml(c.profession)} • ${escapeHtml(c.city)}</div>
              ${c.processed_email ? `<div style="font-size:11px; color:#059669; font-weight:bold; margin-top:2px;">✅ Traité par : ${escapeHtml(c.processed_email)}</div>` : ""}
              ${c.assigned_email && !c.processed_email ? `<div style="font-size:11px; color:#d97706; font-weight:bold; margin-top:2px;">⏳ En cours par : ${escapeHtml(c.assigned_email)}</div>` : ""}
            </div>
            <span style="background:${statusColor}20; color:${statusColor}; padding:4px 10px; border-radius:12px; font-size:11px; font-weight:800; text-transform:uppercase; white-space:nowrap;">${statusLabel}</span>
            <div style="color:#94a3b8; font-size:18px; margin-left:5px;">▼</div>
          </summary>

          <div style="padding:15px; border-top:1px solid #f1f5f9; background:#fafafa;">
            <div style="font-size:13px; display:flex; flex-direction:column; gap:6px;">
              <div style="display:flex; justify-content:space-between;"><span style="color:#64748b;">Téléphone</span><strong>${escapeHtml(c.phone)}</strong></div>
              <div style="display:flex; justify-content:space-between;"><span style="color:#64748b;">NPI</span><strong>${escapeHtml(c.npi)}</strong></div>
              <div style="display:flex; justify-content:space-between;"><span style="color:#64748b;">Ville</span><strong>${escapeHtml(c.city)}</strong></div>
              <div style="display:flex; justify-content:space-between;"><span style="color:#64748b;">Quartier</span><strong>${escapeHtml(c.neighborhood || '-')}</strong></div>
              <div style="display:flex; justify-content:space-between;"><span style="color:#64748b;">Code suivi</span><strong>${escapeHtml(c.tracking_code)}</strong></div>
              
              <div style="margin-top:10px; display:flex; gap:10px; flex-wrap:wrap;">
                ${c.photo_profil_url ? `<img src="/admin/kyc/${c.id}/photo_profil_url" onclick="zoomImage(this.src)" style="width:50px; height:50px; object-fit:cover; border-radius:6px; cursor:pointer; border:1px solid #cbd5e1;" title="Visage">` : ''}
                ${c.photo_identite_url ? `<img src="/admin/kyc/${c.id}/photo_identite_url" onclick="zoomImage(this.src)" style="width:50px; height:50px; object-fit:cover; border-radius:6px; cursor:pointer; border:1px solid #cbd5e1;" title="Pièce d'identité">` : ''}
                ${c.photo_kyc_url ? `<img src="/admin/kyc/${c.id}/photo_kyc_url" onclick="zoomImage(this.src)" style="width:50px; height:50px; object-fit:cover; border-radius:6px; cursor:pointer; border:1px solid #cbd5e1;" title="Photo KYC">` : ''}
              </div>
            </div>

           <div style="margin-top:15px; padding-top:15px; border-top:1px dashed #e2e8f0;">
  ${actionButtons}
  
  ${c.status === 'approved' ? `
  <div style="background:#fef3c7; padding:15px; border-radius:8px; margin-top:15px; border-left:4px solid #f59e0b;">
    <h3 style="margin:0 0 8px;">🔐 Actions de secours</h3>
    <p style="font-size:12px; color:#92400e; margin-bottom:10px;">À utiliser si le pro a perdu son mot de passe (fallback).</p>
    <form method="POST" action="/admin/pros/${c.id}/reset-password" style="display:inline;">
      <input type="hidden" name="csrfToken" value="${csrf}">
      <button type="submit" class="warning" onclick="return confirm('Supprimer le mot de passe du pro ?');">🔓 Supprimer le mot de passe</button>
    </form>
  </div>
  ` : ''}
</div>
          </div>
        </details>
      `;
    }).join("");

    res.send(page("Candidatures", `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; flex-wrap:wrap; gap:10px;">
        <h1 style="margin:0; font-size:24px;">Candidatures</h1>
        <a href="/admin/candidatures${showArchived ? '' : '?archives=1'}" class="button ${showArchived ? 'success' : 'secondary'}" style="margin:0; font-size:14px;">
          ${showArchived ? '👈 Retour aux candidatures actives' : '🗂️ Voir les rejetés & suspendus'}
        </a>
      </div>
      
      ${await customAdminMenu("/admin/candidatures", csrf, req.adminSession.role)}
      ${searchBar(q, "/admin/candidatures")}
      
      <style>
        details summary::-webkit-details-marker { display: none; }
        details[open] summary { background: #f8fafc; border-bottom: 1px solid #e5e7eb; }
        details[open] summary div:last-child { transform: rotate(180deg); }
      </style>

      <div style="margin-top:20px;">
        ${apps || `<p style="text-align:center; color:#64748b; padding:40px;">Aucun dossier dans cette section.</p>`}
      </div>
    `, null));
  });

  router.post("/candidatures/:id/assign", requireAdmin, verifyCsrf, async (req, res) => {
  const id = Number(req.params.id);
  try {
    const r = await pool.query(
      `UPDATE professional_applications SET assigned_to = $1, assigned_at = NOW() WHERE id = $2 AND (assigned_to IS NULL OR assigned_to = $1)`, 
      [req.adminSession.adminId, id]
    );
    if (r.rowCount) await logAdminAction("dossier_pris_en_charge", "pro", id, `[Par: ${req.adminSession.email}]`);
    res.redirect(303, "/admin/candidatures");
  } catch (e) { res.redirect(303, "/admin/candidatures"); }
});

  router.post("/candidatures/:id/status", requireAdmin, verifyCsrf, async (req, res) => {
    const id = Number(req.params.id); 
    const status = req.body.status; 
    const reason = req.body.rejection_reason || null;
    const adminId = req.adminSession.adminId;
    const adminEmail = req.adminSession.email;
    
    try {
      if (status === "approved") {
        const current = await pool.query(`SELECT status, pro_code, full_name, phone FROM professional_applications WHERE id = $1`, [id]);
        const isReactivation = current.rows[0]?.status === 'suspended';
        
        if (isReactivation) {
        await pool.query(`UPDATE professional_applications SET status = 'approved', processed_by = $1, assigned_to = NULL, assigned_at = NULL,
  approved_at = COALESCE(approved_at, NOW()),
  subscription_expires_at = CASE WHEN suspended_at IS NOT NULL AND subscription_status = 'active' AND subscription_expires_at IS NOT NULL THEN subscription_expires_at + (NOW() - suspended_at) ELSE subscription_expires_at END,
  suspended_at = NULL WHERE id = $2`, [adminId, id]);
        } else {
          const newCode = `TM${crypto.randomInt(10000000, 99999999)}`;
          const referralCode = crypto.randomBytes(3).toString('hex');
          
          await pool.query(`UPDATE professional_applications SET status = $1, pro_code = $2, referral_code = $3, kyc_verified = true, subscription_status = 'active', subscription_expires_at = NOW() + INTERVAL '6 months', processed_by = $4, assigned_to = NULL WHERE id = $5`, [status, newCode, referralCode, adminId, id]);    
          
          if (current.rows.length > 0) {
            const pro = current.rows[0];
            const messageSMS = `Félicitations ${pro.full_name} ! Votre compte TrouveMoi est validé. Votre code de connexion est : ${newCode}. Gardez-le précieusement.`;
            try { await sendSMS(pro.phone, messageSMS); } catch(e) { console.error("Erreur SMS:", e); }
          }
        }
      } else {
        await pool.query(`UPDATE professional_applications SET status = $1, rejection_reason = $2, processed_by = $3, assigned_to = NULL WHERE id = $4`, [status, reason, adminId, id]);
        if (status === "rejected") await pool.query(`UPDATE job_offers SET status = 'closed' WHERE pro_id = $1`, [id]);
        if (status === "suspended") await pool.query(`UPDATE professional_applications SET suspended_at = COALESCE(suspended_at, NOW()) WHERE id = $1`, [id]);
if (status === "rejected") {
  const rp = await pool.query(`SELECT full_name, phone FROM professional_applications WHERE id = $1`, [id]);
  if (rp.rows[0]?.phone) {
    try { await sendSMS(rp.rows[0].phone, `Bonjour ${rp.rows[0].full_name}, votre dossier TrouveMoi n'a pas été validé. Motif : ${String(reason || "non précisé").slice(0, 200)}. Corrigez-le sur trouvemoi.bj/suivi avec votre code de suivi.`); } catch (e) { console.error("Erreur SMS rejet:", e); }
  }
}
      }
      if (["approved", "rejected", "suspended"].includes(status)) {
        await pool.query(`INSERT INTO kyc_decisions (pro_id, admin_id, decision, reason) VALUES ($1, $2, $3, $4)`, [id, adminId, status, reason ? String(reason).slice(0, 500) : null]);
      }
      await logAdminAction(`status_${status}`, "pro", id, `[Par: ${adminEmail}] ${reason || ''}`);
      res.redirect(303, "/admin/candidatures");
    } catch (e) {
      console.error("Erreur changement statut:", e);
      res.redirect(303, "/admin/candidatures");
    }
  });

  router.post("/candidatures/:id/regenerer-code", requireAdmin, verifyCsrf, async (req, res) => {
    const id = Number(req.params.id);
    try {
      const newCode = `TM${crypto.randomInt(10000000, 99999999)}`;
      const updateResult = await pool.query(`UPDATE professional_applications SET pro_code = $1 WHERE id = $2 RETURNING id`, [newCode, id]);
      
      if (updateResult.rowCount === 0) return res.redirect(303, "/admin/candidatures");

      const proResult = await pool.query(`SELECT full_name, phone FROM professional_applications WHERE id = $1`, [id]);
      
      if (proResult.rows.length > 0) {
        const pro = proResult.rows[0];
        const messageSMS = `Bonjour ${pro.full_name}, voici votre nouveau code de connexion TrouveMoi : ${newCode}. Gardez-le précieusement.`;
        try { await sendSMS(pro.phone, messageSMS); } catch(e) { console.log("Erreur SMS ignorée"); }
      }
      
      await logAdminAction("pro_code_regenerated", "pro", id, `[Par: ${req.adminSession.email}] Nouveau code : ${newCode}`);
      res.redirect(303, "/admin/candidatures");
    } catch (e) {
      console.error("❌ ERREUR CRITIQUE REGENERATION CODE:", e.message);
      res.status(500).send("Erreur interne.");
    }
  });
  // ==========================================
// RÉINITIALISATION MOT DE PASSE PRO (Fallback admin)
// ==========================================
router.post("/pros/:id/reset-password", requireAdmin, verifyCsrf, async (req, res) => {
  const proId = parseInt(req.params.id, 10);
  
  // Vérifier que c'est bien un super admin
  if (req.adminSession?.role !== 'super_admin') {
    return res.status(403).send(page("Accès refusé", "<section class='card'><h2>Accès refusé</h2><p>Réservé au Super Administrateur.</p></section>", null));
  }
  
  try {
    await pool.query(
      `UPDATE professional_applications SET password_hash = NULL, password_enabled = false WHERE id = $1`,
      [proId]
    );
    await logAdminAction('pro_password_reset_admin', 'pro', proId, `[Par: ${req.adminSession.email}] Mot de passe supprimé (fallback)`);
    res.redirect(303, "/admin/candidatures");
  } catch (e) {
    console.error("Erreur reset password pro:", e.message);
    res.redirect(303, "/admin/candidatures");
  }
});
  router.post("/candidatures/:id/abonnement", requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const id = Number(req.params.id);
    try {
      await pool.query(`
        UPDATE professional_applications 
        SET subscription_status = 'active', 
            subscription_expires_at = GREATEST(NOW(), COALESCE(subscription_expires_at, NOW())) + INTERVAL '30 days',
            last_payment_at = NOW() 
        WHERE id = $1
      `, [id]);
      await logAdminAction("subscription_manual_renewal", "pro", id, `[Par: ${req.adminSession.email}] Abonnement renouvelé manuellement`);
      res.redirect(303, "/admin/candidatures"); 
    } catch (e) {
      console.error(e);
      res.redirect(303, "/admin/candidatures");
    }
  });

  router.post("/candidatures/:id/supprimer", requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => { 
    const id = Number(req.params.id);
    try {
      const proResult = await pool.query(
        `SELECT photo_profil_url, photo_identite_url, photo_kyc_url, photo_activite_url,
                photo_galerie_1, photo_galerie_2, photo_galerie_3
         FROM professional_applications WHERE id = $1`,
        [id]
      );
      if (proResult.rows.length) {
        const pro = proResult.rows[0];
        const photosToDelete = [
          pro.photo_profil_url, pro.photo_identite_url, pro.photo_kyc_url, pro.photo_activite_url,
          pro.photo_galerie_1, pro.photo_galerie_2, pro.photo_galerie_3
        ];
        for (let p of photosToDelete) {
          if (p) { try { await deleteFromCloudinary(p); } catch (e) {} }
        }
      }
      const agenciesResult = await pool.query(
        `SELECT photo_1, photo_2, photo_3 FROM agencies WHERE parent_pro_id = $1`,
        [id]
      );
      for (const ag of agenciesResult.rows) {
        for (let p of [ag.photo_1, ag.photo_2, ag.photo_3]) {
          if (p) { try { await deleteFromCloudinary(p); } catch (e) {} }
        }
      }
      
      await pool.query(`DELETE FROM job_offers WHERE pro_id = $1`, [id]);
      await pool.query(`DELETE FROM agencies WHERE parent_pro_id = $1`, [id]);
      await pool.query(`DELETE FROM reviews WHERE pro_id = $1`, [id]);
      await pool.query(`DELETE FROM withdrawal_requests WHERE pro_id = $1`, [id]);
      await pool.query(`DELETE FROM contact_events WHERE pro_id = $1`, [id]);
      await pool.query(`DELETE FROM pro_stats WHERE pro_id = $1`, [id]);
      await pool.query(`DELETE FROM professional_applications WHERE id = $1`, [id]);
      
      await logAdminAction("pro_deleted_by_admin", "pro", id, `[Par: ${req.adminSession.email}] Compte supprimé définitivement`);
      res.redirect(303, "/admin/candidatures");
    } catch (e) { res.redirect(303, "/admin/candidatures"); }
  });

  // ==========================================
  // SUIVI DES PROS & EXPORT
  // ==========================================
  router.get("/suivi", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const currentPage = Math.max(1, parseInt(req.query.page) || 1);
    const limit = 50;
    const offset = (currentPage - 1) * limit;

    const countResult = await pool.query(`SELECT COUNT(*) FROM professional_applications`);
    const total = parseInt(countResult.rows[0].count);
    const totalPages = Math.ceil(total / limit);

    const result = await pool.query(`
      SELECT id, full_name, company_name, phone, npi, city, profession, status, payment_status, created_at, tracking_code, pro_code 
      FROM professional_applications 
      ORDER BY created_at DESC 
      LIMIT $1 OFFSET $2
    `, [limit, offset]);

    const rowsHtml = result.rows.map(p => {
      const dateStr = new Date(p.created_at).toLocaleDateString("fr-FR");
      const paymentBadge = p.payment_status === 'paid' ? '💳 Payé' : p.payment_status === 'refunded' ? '💸 Remboursé' : '⏳ Impayé';
      return `
        <tr style="border-bottom: 1px solid #e5e7eb;">
          <td style="padding: 12px; font-size: 13px;">${dateStr}</td>
          <td style="padding: 12px;">
            <div style="font-weight: 700; color: #111827;">${escapeHtml(p.full_name)}</div>
            <div style="font-size: 12px; color: #6b7280;">${escapeHtml(p.phone)}</div>
          </td>
          <td style="padding: 12px; font-size: 13px;">${escapeHtml(p.profession)}<br><span style="color:#6b7280; font-size:11px;">${escapeHtml(p.city)}</span></td>
          <td style="padding: 12px; font-size: 13px;"><code>${escapeHtml(p.npi)}</code></td>
          <td style="padding: 12px; font-size: 13px;">${paymentBadge}</td>
          <td style="padding: 12px; font-size: 13px;"><code>${escapeHtml(p.pro_code || "—")}</code></td>
        </tr>
      `;
    }).join("");

    const menu = await customAdminMenu("/admin/suivi", csrf, req.adminSession.role);
    
    res.send(page("Suivi des Pros", `
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; flex-wrap: wrap; gap: 10px;">
        <h1 style="margin: 0;">Tableau de suivi</h1>
        <a href="/admin/suivi/export" class="button success" style="margin: 0; padding: 12px 24px; font-size: 14px;">📥 Exporter pour Excel (CSV)</a>
      </div>
      ${menu}
      
      <section class="card" style="margin-top: 20px; overflow-x: auto;">
        <table style="width: 100%; border-collapse: collapse; text-align: left;">
          <thead>
            <tr style="background: #f9fafb; border-bottom: 2px solid #e5e7eb;">
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Date</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Professionnel</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Métier / Ville</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">NPI</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Paiement</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Code Pro</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml || `<tr><td colspan="6" style="text-align: center; padding: 20px; color: #6b7280;">Aucun professionnel enregistré.</td></tr>`}
          </tbody>
        </table>
      </section>
    `, null));
  });

  router.get("/suivi/export", requireAdmin, async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT full_name, company_name, phone, npi, city, profession, status, payment_status, created_at, tracking_code, pro_code 
        FROM professional_applications 
        ORDER BY created_at DESC
      `);

      let csv = "Date;Nom;Entreprise;Telephone;NPI;Ville;Metier;Statut;Paiement;Code de suivi;Code Pro\n";
      for (const p of result.rows) {
        const dateStr = new Date(p.created_at).toLocaleDateString("fr-FR");
        const payment = p.payment_status === 'paid' ? 'Payé' : p.payment_status === 'refunded' ? 'Remboursé' : 'Impayé';
        const clean = (val) => {
          let str = String(val ?? "");
          if (str.match(/^[=+\-@]/)) str = "'" + str;
          return `"${str.replace(/"/g, '""')}"`;
        };
        csv += `${dateStr};${clean(p.full_name)};${clean(p.company_name)};${clean(p.phone)};${clean(p.npi)};${clean(p.city)};${clean(p.profession)};${clean(p.status)};${payment};${clean(p.tracking_code)};${clean(p.pro_code)}\n`;
      }

      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="suivi_professionnels_${new Date().toISOString().slice(0,10)}.csv"`);
      res.send("\uFEFF" + csv);
    } catch (error) { res.status(500).send("Erreur lors de l'export."); }
  });

  // ==========================================
  // PROXY KYC
  // ==========================================
  const KYC_FIELDS = new Set(["photo_profil_url", "photo_identite_url", "photo_kyc_url"]);
  router.get("/kyc/:id/:field", requireAdmin, async (req, res) => {
    const id = Number(req.params.id); const field = String(req.params.field || "");
    if (!Number.isSafeInteger(id) || id < 1 || !KYC_FIELDS.has(field)) return res.status(404).send("Not found");
    try {
      const result = await pool.query(`SELECT ${field} AS url FROM professional_applications WHERE id = $1`, [id]);
      const url = result.rows[0]?.url;
      if (!url || !/^https:\/\/res\.cloudinary\.com\//.test(url)) return res.status(404).send("Not found");
let fetchUrl = url;
const privateMatch = url.match(/\/image\/authenticated\/(?:s--[^/]+--\/)?(?:v(\d+)\/)?(.+)\.([a-zA-Z0-9]+)$/);
if (privateMatch) {
  fetchUrl = cloudinary.url(privateMatch[2], {
    resource_type: "image",
    type: "authenticated",
    sign_url: true,
    secure: true,
    format: privateMatch[3],
    version: privateMatch[1] || undefined
  });
}
const upstream = await fetch(fetchUrl, { redirect: "follow" });
      if (!upstream.ok) return res.status(404).send("Not found");
      const buffer = Buffer.from(await upstream.arrayBuffer());
      res.setHeader("Content-Type", upstream.headers.get("content-type") || "image/jpeg"); res.setHeader("Cache-Control", "private, no-store"); res.send(buffer);
    } catch (error) { res.status(502).send("Bad gateway"); }
  });

  // ==========================================
  // GESTION DES AGENCES
  // ==========================================
  router.get("/agences", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const result = await pool.query(`SELECT a.*, p.full_name AS parent_name FROM agencies a JOIN professional_applications p ON a.parent_pro_id = p.id WHERE a.status != 'pending_payment' ORDER BY a.created_at DESC`);
    const rows = result.rows.map(a => `
      <article class="card" style="margin-bottom:20px; border-left: 4px solid #8b5cf6;">
        <div style="display:flex; justify-content:space-between;">
          <div><h2 style="font-size:18px;">${escapeHtml(a.name)}</h2><p class="muted" style="font-size:14px;">Réseau : <strong>${escapeHtml(a.parent_name)}</strong></p><p style="font-size:13px;">📍 ${escapeHtml(a.address)}</p></div>
          <div>${a.status === 'pending_validation' ? `<span class="badge" style="background:#fef3c7;color:#92400e;">⏳ À valider</span>` : a.status === 'approved' ? `<span class="badge" style="background:#d1fae5;color:#065f46;">✅ Validée</span>` : `<span class="badge" style="background:#fee2e2;color:#991b1b;">❌ Refusée</span>`}</div>
        </div>
        ${a.status === 'pending_validation' ? `<div style="margin-top:15px; display:flex; gap:10px;"><form action="/admin/agences/${a.id}/statut" method="POST" style="margin:0;"><input type="hidden" name="csrfToken" value="${csrf}"><button name="status" value="approved" class="success">Approuver</button></form><form action="/admin/agences/${a.id}/statut" method="POST" style="margin:0;"><input type="hidden" name="csrfToken" value="${csrf}"><button name="status" value="rejected" class="danger">Refuser</button></form></div>` : ""}
      </article>`).join("");
    res.send(page("Agences", `<h1 style="text-align:center; margin-bottom:20px;">Gestion des Agences</h1>${await customAdminMenu("/admin/agences", csrf, req.adminSession.role)}${rows || "<p>Aucune agence.</p>"}`, null));
  });

  router.post("/agences/:id/statut", requireAdmin, verifyCsrf, async (req, res) => {
    try {
      if (["approved", "rejected"].includes(req.body.status)) {
        await pool.query(`UPDATE agencies SET status = $1, updated_at = NOW() WHERE id = $2`, [req.body.status, Number(req.params.id)]);
        await logAdminAction(`agency_${req.body.status}`, "agency", Number(req.params.id), `[Par: ${req.adminSession.email}]`);
      }
    } catch (e) { console.error("Erreur agence admin:", e); }
    res.redirect(303, "/admin/agences");
  });

  // ==========================================
  // AVIS & MESSAGES
  // ==========================================
  router.get("/avis", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const result = await pool.query(`SELECT r.*, p.full_name AS pro_name FROM reviews r LEFT JOIN professional_applications p ON p.id = r.pro_id ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created_at DESC LIMIT 50`);
    const rows = result.rows.map(r => `<article class="card"><h2>${escapeHtml(r.author_name)}</h2><p>Avis sur : ${escapeHtml(r.pro_name)}</p><p>"${escapeHtml(r.comment || "")}"</p><form action="/admin/avis/${r.id}/statut" method="POST"><input type="hidden" name="csrfToken" value="${csrf}"><button name="status" value="approved" class="success">Approuver</button> <button name="status" value="rejected" class="danger">Rejeter</button></form></article>`).join("");
    res.send(page("Avis", `<h1>Avis</h1>${await customAdminMenu("/admin/avis", csrf, req.adminSession.role)}${rows}`, null));
  });

  router.post("/avis/:id/statut", requireAdmin, verifyCsrf, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const status = String(req.body.status || "");
      if (["pending", "approved", "rejected"].includes(status)) {
        await pool.query(`UPDATE reviews SET status = $1, processed_at = NOW() WHERE id = $2`, [status, id]);
        await logAdminAction(`review_${status}`, "review", id, `[Par: ${req.adminSession.email}]`);
      }
      res.redirect(303, "/admin/avis");
    } catch (error) { res.redirect(303, "/admin/avis"); }
  });

  router.get("/messages", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const result = await pool.query(`SELECT * FROM contact_messages WHERE pro_id IS NULL ORDER BY created_at DESC`);
    const msgs = result.rows.map(m => `<article class="card"><h2>${escapeHtml(m.name)}</h2><p>Email: ${escapeHtml(m.email)} | Tel: ${escapeHtml(m.phone || "-")}</p><p style="background:#f9fafb; padding:10px;">${escapeHtml(m.message)}</p></article>`).join("");
    
    await pool.query(`UPDATE contact_messages SET is_read = true WHERE is_read = false AND pro_id IS NULL`);
    res.send(page("Messages", `<h1>Messages (Support)</h1>${await customAdminMenu("/admin/messages", csrf, req.adminSession.role)}${msgs || "<p>Aucun message général.</p>"}`, null));
  });

  // ==========================================
  // RETRAITS (Super Admin)
  // ==========================================
  router.get("/retraits", requireAdmin, requireSuperAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const result = await pool.query(`SELECT w.*, p.full_name, p.pro_code FROM withdrawal_requests w JOIN professional_applications p ON p.id = w.pro_id ORDER BY CASE WHEN w.status = 'pending' THEN 0 ELSE 1 END, w.created_at DESC`);
    const rows = result.rows.map(w => `
      <article class="card" style="margin-bottom:20px;">
        <h2>${escapeHtml(w.full_name)} (${escapeHtml(w.pro_code)})</h2>
        <p><strong>Montant :</strong> ${w.amount} FCFA</p>
        <p><strong>Numéro :</strong> ${escapeHtml(w.phone_number)}</p>
        <p><strong>Statut :</strong> ${w.status}</p>
        ${w.status === 'pending' ? `<div style="display:flex; gap:10px;"><form action="/admin/retraits/${w.id}/approuver" method="POST"><input type="hidden" name="csrfToken" value="${csrf}"><button class="success">Approuver</button></form><form action="/admin/retraits/${w.id}/rejeter" method="POST"><input type="hidden" name="csrfToken" value="${csrf}"><button class="danger">Rejeter</button></form></div>` : ""}
      </article>
    `).join("");
    res.send(page("Retraits", `<h1>Retraits</h1>${await customAdminMenu("/admin/retraits", csrf, req.adminSession.role)}${rows || "<p>Aucune demande.</p>"}`, null));
  });

  router.post("/retraits/:id/approuver", requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const r = await pool.query(`UPDATE withdrawal_requests SET status = 'processed', processed_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING pro_id, amount`, [Number(req.params.id)]);
  if (r.rowCount) await logAdminAction("withdrawal_approved", "pro", r.rows[0].pro_id, `[Par: ${req.adminSession.email}] Retrait de ${r.rows[0].amount} FCFA approuvé.`);
  res.redirect(303, "/admin/retraits");
});

  router.post("/retraits/:id/rejeter", requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const id = Number(req.params.id);
    try {
      const result = await pool.query(`SELECT pro_id, amount FROM withdrawal_requests WHERE id = $1 AND status = 'pending'`, [id]);
      if (result.rows.length) {
        const withdrawal = result.rows[0];
        await pool.query(`UPDATE professional_applications SET referral_balance = referral_balance + $1 WHERE id = $2`, [withdrawal.amount, withdrawal.pro_id]);
        await pool.query(`UPDATE withdrawal_requests SET status = 'rejected', processed_at = NOW() WHERE id = $1`, [id]);
        await logAdminAction("withdrawal_rejected", "pro", withdrawal.pro_id, `[Par: ${req.adminSession.email}] Retrait de ${withdrawal.amount} FCFA rejeté. Solde recrédité.`);
      }
      res.redirect(303, "/admin/retraits");
    } catch (error) { res.redirect(303, "/admin/retraits"); }
  });

  // ==========================================
// PAGE RGPD (Affichage)
// ==========================================
router.get("/rgpd", requireAdmin, requireSuperAdmin, async (req, res) => {
  const csrf = getCsrf(req);
  const result = await pool.query(`
    SELECT g.*, p.full_name AS pro_name 
    FROM gdpr_requests g 
    LEFT JOIN professional_applications p ON p.id = g.pro_id 
    ORDER BY g.created_at DESC
  `);
  const rows = result.rows.map(r => `
    <article class="card" style="margin-bottom:15px;">
      <h2>${escapeHtml(r.request_type)} - ${escapeHtml(r.pro_name || "Inconnu")}</h2>
      <p>Statut : <strong>${escapeHtml(r.status)}</strong></p>
      <p>Date : ${new Date(r.created_at).toLocaleString("fr-FR")}</p>
      ${r.status === "pending" ? `
      <form action="/admin/rgpd/${r.id}/traiter" method="POST" style="margin:0;">
        <input type="hidden" name="csrfToken" value="${csrf}">
        <button class="success" onclick="return confirm('⚠️ Supprimer définitivement ce compte ?')">✅ Traiter (supprimer)</button>
      </form>
      ` : `<span class="badge" style="background:#d1fae5; color:#065f46;">${escapeHtml(r.status)}</span>`}
    </article>
  `).join("");
  res.send(page("RGPD", `
    <h1>🔐 Demandes RGPD</h1>
    ${await customAdminMenu("/admin/rgpd", csrf, req.adminSession.role)}
    ${rows || "<p style='text-align:center; padding:40px;'>Aucune demande RGPD en attente.</p>"}
  `, null));
});
  // RGPD (Super Admin)
  // ==========================================
  router.post("/rgpd/:id/traiter", requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const id = Number(req.params.id);
    try {
      const requestResult = await pool.query(`SELECT pro_id FROM gdpr_requests WHERE id = $1`, [id]);
      if (requestResult.rows.length && requestResult.rows[0].pro_id) {
        const proId = requestResult.rows[0].pro_id;
        
        const proResult = await pool.query(
          `SELECT photo_profil_url, photo_identite_url, photo_kyc_url, photo_activite_url,
                  photo_galerie_1, photo_galerie_2, photo_galerie_3
           FROM professional_applications WHERE id = $1`,
          [proId]
        );
        if (proResult.rows.length) {
          const pro = proResult.rows[0];
          const photosToDelete = [
            pro.photo_profil_url, pro.photo_identite_url, pro.photo_kyc_url, pro.photo_activite_url,
            pro.photo_galerie_1, pro.photo_galerie_2, pro.photo_galerie_3
          ];
          for (let p of photosToDelete) {
            if (p) { try { await deleteFromCloudinary(p); } catch (e) {} }
          }
        }
        
        const agenciesResult = await pool.query(
          `SELECT photo_1, photo_2, photo_3 FROM agencies WHERE parent_pro_id = $1`,
          [proId]
        );
        for (const ag of agenciesResult.rows) {
          for (let p of [ag.photo_1, ag.photo_2, ag.photo_3]) {
            if (p) { try { await deleteFromCloudinary(p); } catch (e) {} }
          }
        }

        await pool.query(`DELETE FROM job_offers WHERE pro_id = $1`, [proId]);
        await pool.query(`DELETE FROM agencies WHERE parent_pro_id = $1`, [proId]);
        await pool.query(`DELETE FROM reviews WHERE pro_id = $1`, [proId]);
        await pool.query(`DELETE FROM withdrawal_requests WHERE pro_id = $1`, [proId]);
        await pool.query(`DELETE FROM contact_events WHERE pro_id = $1`, [proId]);
        await pool.query(`DELETE FROM pro_stats WHERE pro_id = $1`, [proId]);
        await pool.query(`DELETE FROM professional_applications WHERE id = $1`, [proId]);
        await pool.query(`UPDATE gdpr_requests SET status = 'processed', processed_at = NOW() WHERE id = $1`, [id]);
        await logAdminAction("gdpr_deleted_pro", "pro", proId, `[Par: ${req.adminSession.email}] Compte supprimé définitivement (DB + Cloudinary)`);
      } else {
        await pool.query(`UPDATE gdpr_requests SET status = 'processed', processed_at = NOW() WHERE id = $1`, [id]);
      }
      res.redirect(303, "/admin/rgpd");
    } catch (error) { 
      res.status(500).send("Erreur lors de la suppression."); 
    }
  });

  router.post("/logout", requireAdmin, verifyCsrf, async (req, res) => {
    await pool.query(`UPDATE admin_sessions SET revoked_at = NOW() WHERE jti = $1`, [req.adminSession.jti]).catch(() => {});
    clearSessionCookie(res); res.redirect(303, "/admin");
  });
  // ==========================================
  // SIGNALEMENTS
  router.get("/signalisations", requireAdmin, async (req, res) => {
  try {
    const csrf = getCsrf(req);
    const result = await pool.query(`
      SELECT r.*, v.comment AS review_comment, v.author_name, p.full_name AS pro_name 
      FROM review_reports r 
      JOIN reviews v ON v.id = r.review_id 
      JOIN professional_applications p ON p.id = v.pro_id 
      ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created_at DESC
    `);
    
    const reports = result.rows.map(r => `
      <article class="card">
        <h2>Signalement de ${escapeHtml(r.pro_name)}</h2>
        <p><strong>Motif :</strong> ${escapeHtml(r.reason)}</p>
        <p><strong>Avis concerné :</strong> "${escapeHtml(r.review_comment)}" par ${escapeHtml(r.author_name)}</p>
        ${r.status === 'pending' ? `
          <div style="display:flex; gap:10px;">
            <form action="/admin/signalisations/${r.id}/supprimer-avis" method="POST" style="margin:0;">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <button class="danger">Supprimer l'avis</button>
            </form>
            <form action="/admin/signalisations/${r.id}/rejeter" method="POST" style="margin:0;">
              <input type="hidden" name="csrfToken" value="${csrf}">
              <button class="secondary">Rejeter le signalement</button>
            </form>
          </div>
        ` : `<span class="badge">${escapeHtml(r.status)}</span>`}
      </article>
    `).join("");
    
    res.send(page("Signalements", `
      <h1>🚩 Signalements</h1>
      ${await customAdminMenu("/admin/signalisations", csrf, req.adminSession.role)}
      ${reports || "<p style='text-align:center; padding:40px;'>Aucun signalement en attente.</p>"}
    `, null));
  } catch (e) {
    console.error("Erreur signalements:", e);
    res.status(500).send("Erreur lors du chargement des signalements.");
  }
});
// ==========================================
// SIGNALEMENTS (Affichage)
// ==========================================
router.get("/signalisations", requireAdmin, async (req, res) => {
  const csrf = getCsrf(req);
  const result = await pool.query(`
    SELECT r.*, v.comment AS review_comment, v.author_name, p.full_name AS pro_name 
    FROM review_reports r 
    JOIN reviews v ON v.id = r.review_id 
    JOIN professional_applications p ON p.id = v.pro_id 
    ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created_at DESC
  `);
  const reports = result.rows.map(r => `
    <article class="card">
      <h2>Signalement de ${escapeHtml(r.pro_name)}</h2>
      <p><strong>Motif :</strong> ${escapeHtml(r.reason)}</p>
      <p><strong>Avis concerné :</strong> "${escapeHtml(r.review_comment)}" par ${escapeHtml(r.author_name)}</p>
      ${r.status === 'pending' ? `
        <div style="display:flex; gap:10px;">
          <form action="/admin/signalisations/${r.id}/supprimer-avis" method="POST" style="margin:0;">
            <input type="hidden" name="csrfToken" value="${csrf}">
            <button class="danger">Supprimer l'avis</button>
          </form>
          <form action="/admin/signalisations/${r.id}/rejeter" method="POST" style="margin:0;">
            <input type="hidden" name="csrfToken" value="${csrf}">
            <button class="secondary">Rejeter le signalement</button>
          </form>
        </div>
      ` : `<span class="badge">${escapeHtml(r.status)}</span>`}
    </article>
  `).join("");
  res.send(page("Signalements", `
    <h1>🚩 Signalements</h1>
    ${await customAdminMenu("/admin/signalisations", csrf, req.adminSession.role)}
    ${reports || "<p style='text-align:center; padding:40px;'>Aucun signalement en attente.</p>"}
  `, null));
});
  router.post("/signalisations/:id/supprimer-avis", requireAdmin, verifyCsrf, async (req, res) => {
    const id = Number(req.params.id);
    try {
      const report = await pool.query(`SELECT review_id FROM review_reports WHERE id = $1`, [id]);
      if (report.rows.length) {
        await pool.query(`DELETE FROM reviews WHERE id = $1`, [report.rows[0].review_id]);
        await pool.query(`UPDATE review_reports SET status = 'processed', processed_at = NOW() WHERE id = $1`, [id]);
      }
    } catch(e) { console.error("Erreur suppression avis signalé", e); }
    res.redirect(303, "/admin/signalisations");
  });

  router.post("/signalisations/:id/rejeter", requireAdmin, verifyCsrf, async (req, res) => {
    await pool.query(`UPDATE review_reports SET status = 'rejected', processed_at = NOW() WHERE id = $1`, [Number(req.params.id)]);
    res.redirect(303, "/admin/signalisations");
  });

  // ==========================================
  // EMPLOIS
  // ==========================================
  router.get("/emplois", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const result = await pool.query(`SELECT j.*, p.full_name AS pro_name FROM job_offers j LEFT JOIN professional_applications p ON p.id = j.pro_id ORDER BY CASE WHEN j.status = 'pending' THEN 0 ELSE 1 END, j.created_at DESC`);
    const offers = result.rows.map(j => `<article class="card"><h2>${escapeHtml(j.job_title)}</h2><p>Par : ${escapeHtml(j.pro_name || "Inconnu")}</p><p>${escapeHtml(j.description)}</p>${j.status === 'pending' ? `<div style="display:flex; gap:10px;"><form action="/admin/emplois/${j.id}/statut" method="POST" style="margin:0;"><input type="hidden" name="csrfToken" value="${csrf}"><button name="status" value="approved" class="success">Approuver</button></form><form action="/admin/emplois/${j.id}/statut" method="POST" style="margin:0;"><input type="hidden" name="csrfToken" value="${csrf}"><button name="status" value="rejected" class="danger">Rejeter</button></form></div>` : `<span class="badge">${escapeHtml(j.status)}</span>`}</article>`).join("");
    res.send(page("Offres d'emploi", `<h1>Offres d'emploi</h1>${await customAdminMenu("/admin/emplois", csrf, req.adminSession.role)}${offers || "<p>Aucune offre.</p>"}`, null));
  });

  router.post("/emplois/:id/statut", requireAdmin, verifyCsrf, async (req, res) => {
  const id = Number(req.params.id);
  const newStatus = String(req.body.status);
  if (!["approved", "rejected", "closed", "pending"].includes(newStatus) || !Number.isSafeInteger(id)) return res.redirect(303, "/admin/emplois");
  // À la validation, la durée de visibilité démarre à la date d'approbation
  await pool.query(`UPDATE job_offers SET status = $1, expires_at = CASE WHEN $1 = 'approved' THEN NOW() + INTERVAL '15 days' ELSE expires_at END WHERE id = $2`, [newStatus, id]);
  await logAdminAction(`job_${String(req.body.status).slice(0, 20)}`, "job", id, `[Par: ${req.adminSession.email}]`);
  res.redirect(303, "/admin/emplois");
});

  // ==========================================
  // GESTION DES ABONNEMENTS
  // ==========================================
  router.get("/abonnements", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    
    const currentMonth = new Date().toISOString().slice(0, 7);
    const selectedMonth = String(req.query.month || currentMonth);
    const startDate = `${selectedMonth}-01`;

    const inscriptionsRes = await pool.query(`
      SELECT COUNT(*) as count, SUM(payment_amount) as total 
      FROM professional_applications 
      WHERE payment_status = 'paid' 
        AND payment_date >= $1::date 
        AND payment_date < ($1::date + INTERVAL '1 month')
    `, [startDate]);
    const totalInscriptions = Number(inscriptionsRes.rows[0].total || 0);
    const countInscriptions = Number(inscriptionsRes.rows[0].count || 0);

    const abonnementsRes = await pool.query(`
      SELECT COUNT(*) as count, SUM(600) as total 
      FROM professional_applications 
      WHERE last_payment_at >= $1::date 
        AND last_payment_at < ($1::date + INTERVAL '1 month')
    `, [startDate]);
    const totalAbonnements = Number(abonnementsRes.rows[0].total || 0);
    const countAbonnements = Number(abonnementsRes.rows[0].count || 0);

    const totalGeneral = totalInscriptions + totalAbonnements;

    const result = await pool.query(`
      SELECT id, full_name, company_name, phone, profession, subscription_status, subscription_expires_at, last_payment_at
      FROM professional_applications 
      WHERE status = 'approved'
      ORDER BY 
        CASE WHEN subscription_status = 'expired' THEN 0 ELSE 1 END,
        subscription_expires_at ASC
    `);

    const filtre = String(req.query.filtre || "");
const dayDiff = (p) => p.subscription_expires_at ? Math.ceil((new Date(p.subscription_expires_at) - new Date()) / 86400000) : null;
const filteredRows = result.rows.filter(p => {
  const d = dayDiff(p);
  if (filtre === "7j") return d !== null && d > 0 && d <= 7;
  if (filtre === "3j") return d !== null && d > 0 && d <= 3;
  if (filtre === "echus") return d !== null && d <= 0;
  return true;
});

const rows = filteredRows.map(p => {
      const isExpired = p.subscription_status === 'expired' && p.subscription_expires_at != null;
      const expiryDate = p.subscription_expires_at ? new Date(p.subscription_expires_at) : null;
      
      let daysLeft = 0;
      if (expiryDate) {
        const diffTime = expiryDate - new Date();
        daysLeft = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      }

      let badgeColor = "#10b981";
      let badgeText = `Actif (${daysLeft} j)`;
      if (p.subscription_expires_at == null) { badgeText = "Actif (Legacy)"; }
      else if (isExpired || daysLeft <= 0) { badgeColor = "#ef4444"; badgeText = "Expiré"; }
      else if (daysLeft <= 7) { badgeColor = "#f59e0b"; badgeText = `Bientôt expiré (${daysLeft} j)`; }

      const waNumber = p.phone ? p.phone.replace(/\D/g, "").replace(/^(00229|229)/, "") : "";
      const waMessage = encodeURIComponent(`Bonjour ${p.full_name}, votre abonnement TrouveMoi ${isExpired ? 'a expiré' : 'arrive à échéance'}. Merci de régler vos 600 FCFA pour rester visible sur la plateforme.`);

      return `
        <tr style="border-bottom: 1px solid #e5e7eb;">
          <td style="padding: 12px;">
           <a href="/admin/abonnements/pro/${p.id}" style="font-weight: 700; color: #1d4ed8; text-decoration:none;">${escapeHtml(p.company_name || p.full_name)}</a>
            <div style="font-size: 12px; color: #6b7280;">${escapeHtml(p.profession)}</div>
          </td>
          <td style="padding: 12px; font-size: 13px;">${p.phone ? `<a href="tel:+229${p.phone}" style="color:#2563eb; text-decoration:none;">${escapeHtml(p.phone)}</a>` : '-'}</td>
          <td style="padding: 12px; font-size: 13px;">${expiryDate ? expiryDate.toLocaleDateString("fr-FR") : "Non défini"}</td>
          <td style="padding: 12px;">
            <span class="badge" style="background:${badgeColor}20; color:${badgeColor}; padding:6px 10px; border-radius:12px; font-weight:bold;">${badgeText}</span>
          </td>
          <td style="padding: 12px; font-size: 13px;">${p.last_payment_at ? new Date(p.last_payment_at).toLocaleDateString("fr-FR") : "Aucun"}</td>
          <td style="padding: 12px;">
            <div style="display:flex; gap:5px;">
              ${req.adminSession.role === 'super_admin' ? `<form action="/admin/candidatures/${p.id}/abonnement" method="POST" style="margin:0;">
  <input type="hidden" name="csrfToken" value="${csrf}">
  <button class="success" style="padding:6px 10px; font-size:11px; margin:0; border-radius:6px;">+ 1 mois</button>
</form>` : ''}
              ${p.phone ? `<a href="https://wa.me/229${waNumber}?text=${waMessage}" target="_blank" class="button whatsapp" style="padding:6px 10px; font-size:11px; margin:0; border-radius:6px;">💬 Relancer</a>` : ''}
            </div>
          </td>
        </tr>
      `;
    }).join("");

    res.send(page("Abonnements", `
      <h1 style="text-align:center; margin-bottom:20px;">💳 Gestion des Abonnements</h1>
      ${await customAdminMenu("/admin/abonnements", csrf, req.adminSession.role)}
      ${searchBar("", "/admin/recherche")}
      
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:20px;">
  <a href="/admin/abonnements" class="button ${filtre === '' ? '' : 'secondary'}" style="margin:0; padding:8px 14px; font-size:13px;">Tous</a>
  <a href="/admin/abonnements?filtre=7j" class="button ${filtre === '7j' ? '' : 'secondary'}" style="margin:0; padding:8px 14px; font-size:13px;">⏳ Expirent sous 7 jours</a>
  <a href="/admin/abonnements?filtre=3j" class="button ${filtre === '3j' ? '' : 'secondary'}" style="margin:0; padding:8px 14px; font-size:13px;">🔥 Expirent sous 3 jours</a>
  <a href="/admin/abonnements?filtre=echus" class="button ${filtre === 'echus' ? '' : 'secondary'}" style="margin:0; padding:8px 14px; font-size:13px;">❌ Échus</a>
</div>
        ${req.adminSession.role === 'super_admin' ? `<div style="display:flex; justify-content:space-between; align-items:center; margin-top:20px; flex-wrap:wrap; gap:10px; background:white; padding:15px; border-radius:12px; border:1px solid #e5e7eb;">
        <form action="/admin/abonnements" method="GET" style="display:flex; align-items:center; gap:10px; margin:0;">
          <label style="font-weight:bold; font-size:14px; color:#374151;">📅 Sélectionner le mois :</label>
          <input type="month" name="month" value="${selectedMonth}" onchange="this.form.submit()" style="padding:8px; border-radius:8px; border:1px solid #cbd5e1; margin:0; width:auto;">
        </form>
        <a href="/admin/abonnements/export?month=${selectedMonth}" class="button success" style="margin:0; padding:10px 20px; font-size:14px;">📥 Télécharger le rapport (CSV)</a>
      </div>

      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 20px; margin: 20px 0;">
        <div class="card" style="text-align: center; border-top: 4px solid #3b82f6; margin: 0;">
          <h3 style="font-size: 14px; color: #64748b; text-transform: uppercase;">Inscriptions (${selectedMonth})</h3>
          <div style="font-size: 32px; font-weight: 900; color: #1e3a8a; margin: 10px 0;">${totalInscriptions} FCFA</div>
          <p style="font-size: 13px; color: #94a3b8;">${countInscriptions} inscription(s) validée(s)</p>
        </div>
        
        <div class="card" style="text-align: center; border-top: 4px solid #10b981; margin: 0;">
          <h3 style="font-size: 14px; color: #64748b; text-transform: uppercase;">Abonnements (${selectedMonth})</h3>
          <div style="font-size: 32px; font-weight: 900; color: #065f46; margin: 10px 0;">${totalAbonnements} FCFA</div>
          <p style="font-size: 13px; color: #94a3b8;">${countAbonnements} abonnement(s) payé(s)</p>
        </div>

        <div class="card" style="text-align: center; border-top: 4px solid #f59e0b; margin: 0; background: #fffbeb;">
          <h3 style="font-size: 14px; color: #92400e; text-transform: uppercase;">Total Encaissé</h3>
          <div style="font-size: 32px; font-weight: 900; color: #b45309; margin: 10px 0;">${totalGeneral} FCFA</div>
          <p style="font-size: 13px; color: #d97706;">Mois sélectionné</p>
  </div>
</div>` : ''}

      <div class="alert alert-info" style="margin-top:20px; font-size:14px;">
        💡 <strong>Info :</strong> L'abonnement est de 600 FCFA / mois. Les pros bénéficient de 6 mois gratuits après leur inscription.
      </div>

      <section class="card" style="margin-top: 20px; overflow-x: auto;">
        <table style="width: 100%; border-collapse: collapse; text-align: left;">
          <thead>
            <tr style="background: #f9fafb; border-bottom: 2px solid #e5e7eb;">
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Professionnel</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Téléphone</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Date d'expiration</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Statut</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Dernier paiement</th>
              <th style="padding: 12px; font-size: 12px; color: #6b7280; text-transform: uppercase;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${rows || `<tr><td colspan="6" style="text-align: center; padding: 20px; color: #6b7280;">Aucun professionnel enregistré.</td></tr>`}
          </tbody>
        </table>
      </section>
    `, null));
  });
router.get("/abonnements/pro/:id", requireAdmin, async (req, res) => {
  const csrf = getCsrf(req);
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).send("ID invalide");
  const r = await pool.query(`
    SELECT id, full_name, company_name, phone, whatsapp_number, contact_email, profession, service_area,
           subscription_status, subscription_expires_at, last_payment_at,
           (SELECT COUNT(*) FROM agencies a WHERE a.parent_pro_id = professional_applications.id AND a.status = 'approved') AS agencies_count
    FROM professional_applications WHERE id = $1 AND status = 'approved'
  `, [id]);
  if (!r.rows.length) return res.status(404).send(page("Introuvable", "<h2>Professionnel introuvable.</h2><a href='/admin/abonnements' class='button'>Retour</a>", null));
  const p = r.rows[0];
  const exp = p.subscription_expires_at ? new Date(p.subscription_expires_at) : null;
  const daysLeft = exp ? Math.ceil((exp - new Date()) / 86400000) : null;
  const isExpired = daysLeft !== null && daysLeft <= 0;
  const statut = exp === null ? "Actif (sans date)" : isExpired ? `Expiré depuis ${Math.abs(daysLeft)} jour(s)` : `Actif, expire dans ${daysLeft} jour(s)`;
  const waRaw = String(p.whatsapp_number || p.phone || "").replace(/\D/g, "").replace(/^(00229|229)/, "");
  const waMessage = encodeURIComponent(`Bonjour ${p.full_name}, votre abonnement TrouveMoi ${isExpired ? 'a expiré' : 'arrive à échéance'}. Merci de régler vos 600 FCFA pour rester visible sur la plateforme.`);
  const line = (label, value) => `<tr><td style="padding:8px; color:#6b7280; width:40%;">${label}</td><td style="padding:8px; font-weight:600;">${value}</td></tr>`;
  res.send(page("Fiche abonnement", `
    <h1 style="text-align:center; margin-bottom:20px;">👤 ${escapeHtml(p.company_name || p.full_name)}</h1>
    ${await customAdminMenu("/admin/abonnements", csrf, req.adminSession.role)}
    <section class="card" style="margin-top:20px;">
      <table style="width:100%; border-collapse:collapse;">
        ${line("Nom", escapeHtml(p.full_name))}
        ${line("Profession", escapeHtml(p.profession || "-"))}
        ${line("Zone", escapeHtml(p.service_area || "-"))}
        ${line("Téléphone", p.phone ? escapeHtml(p.phone) : "-")}
        ${line("Email", escapeHtml(p.contact_email || "-"))}
        ${line("Agences approuvées", Number(p.agencies_count))}
        ${line("Statut abonnement", escapeHtml(statut))}
        ${line("Date d'expiration", exp ? exp.toLocaleDateString("fr-FR") : "Non définie")}
        ${line("Dernier paiement", p.last_payment_at ? new Date(p.last_payment_at).toLocaleDateString("fr-FR") : "Aucun")}
      </table>
      <div style="display:flex; gap:10px; margin-top:20px; flex-wrap:wrap;">
        ${waRaw ? `<a href="https://wa.me/229${waRaw}?text=${waMessage}" target="_blank" rel="noopener" class="button whatsapp" style="margin:0;">💬 Relancer par WhatsApp</a>` : ""}
        <a href="/admin/abonnements" class="button secondary" style="margin:0;">← Retour à la liste</a>
      </div>
    </section>
  `, null));
});
router.get("/abonnements/export", requireAdmin, requireSuperAdmin, async (req, res) => {
          try {
      const currentMonth = new Date().toISOString().slice(0, 7);
      const selectedMonth = String(req.query.month || currentMonth);
      const startDate = `${selectedMonth}-01`;

      const inscriptions = await pool.query(`
        SELECT full_name, company_name, payment_amount, payment_date, payment_ref 
        FROM professional_applications 
        WHERE payment_status = 'paid' 
          AND payment_date >= $1::date 
          AND payment_date < ($1::date + INTERVAL '1 month')
      `, [startDate]);

      const abonnements = await pool.query(`
        SELECT full_name, company_name, last_payment_at 
        FROM professional_applications 
        WHERE last_payment_at >= $1::date 
          AND last_payment_at < ($1::date + INTERVAL '1 month')
      `, [startDate]);

      let csv = `RAPPORT FINANCIER - ${selectedMonth}\n\n`;

      const safeCsv = (val) => {
        let str = String(val ?? "");
        if (str.match(/^[=+\-@]/)) str = "'" + str;
        return `"${str.replace(/"/g, '""')}"`;
      };

      csv += `--- INSCRIPTIONS (1500 FCFA) ---\n`;
      csv += `Date;Nom;Entreprise;Montant;Reference\n`;
      let totalInscr = 0;
      inscriptions.rows.forEach(i => {
        csv += `${new Date(i.payment_date).toLocaleDateString('fr-FR')};${safeCsv(i.full_name)};${safeCsv(i.company_name || '')};${i.payment_amount};${safeCsv(i.payment_ref || '')}\n`;
        totalInscr += Number(i.payment_amount);
      });
      csv += `Total Inscriptions;;;${totalInscr};\n\n`;

      csv += `--- ABONNEMENTS (600 FCFA) ---\n`;
      csv += `Date;Nom;Entreprise;Montant\n`;
      let totalAbo = 0;
      abonnements.rows.forEach(a => {
        csv += `${new Date(a.last_payment_at).toLocaleDateString('fr-FR')};${safeCsv(a.full_name)};${safeCsv(a.company_name || '')};600\n`;
        totalAbo += 600;
      });
      csv += `Total Abonnements;;;${totalAbo};\n\n`;
      
      csv += `TOTAL GENERAL;;;${totalInscr + totalAbo};\n`;

      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="rapport_trouvemoi_${selectedMonth}.csv"`);
      res.send("\uFEFF" + csv);
    } catch (e) {
      console.error(e);
      res.status(500).send("Erreur lors de l'export.");
    }
  });

  // ==========================================
  // DONS (Super Admin)
  // ==========================================
  router.get("/dons", requireAdmin, requireSuperAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const csrf = getCsrf(req);
    const result = await pool.query(`SELECT * FROM global_donations ORDER BY created_at DESC`);
    const total = result.rows.reduce((t, d) => t + Number(d.amount || 0), 0);
    const rows = result.rows.map(d => `<tr style="border-bottom:1px solid #e5e7eb;"><td style="padding:12px;">${new Date(d.created_at).toLocaleString("fr-FR")}</td><td style="padding:12px; font-weight:bold; color:#10b981;">${Number(d.amount).toLocaleString("fr-FR")} FCFA</td><td style="padding:12px;">${escapeHtml(d.donor_name)}</td><td style="padding:12px; font-size:12px; color:#64748b;">${escapeHtml(d.transaction_id || "")}</td></tr>`).join("");
    const attempts = (await pool.query(`SELECT provider, reference, status, amount, message, created_at FROM payment_journal WHERE kind = 'DON' AND status IN ('initie', 'echec') ORDER BY created_at DESC LIMIT 30`)).rows;
    res.send(page("Dons", `<h1>Dons reçus</h1>${await customAdminMenu("/admin/dons", csrf, req.adminSession.role)}
      <section class="card"><div style="font-size:18px; font-weight:800; margin-bottom:12px;">Total : <span style="color:#10b981;">${total.toLocaleString("fr-FR")} FCFA</span> · ${result.rows.length} don(s)</div>
      <div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; min-width:520px;"><thead><tr style="background:#f9fafb;"><th style="padding:12px; text-align:left;">Date</th><th style="padding:12px; text-align:left;">Montant</th><th style="padding:12px; text-align:left;">Donateur</th><th style="padding:12px; text-align:left;">Référence</th></tr></thead><tbody>${rows || '<tr><td colspan="4" style="padding:24px; text-align:center; color:#64748b;">Aucun don confirmé pour le moment.</td></tr>'}</tbody></table></div></section>
      <section class="card"><h2 style="margin-top:0;">Tentatives de don récentes</h2><p style="font-size:13px; color:#64748b;">Dons initiés ou échoués. Un don « initié » passe en « confirmé » automatiquement dès que le paiement est vérifié auprès du fournisseur.</p>
      <div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; min-width:520px; font-size:13px;"><tbody>${attempts.map(a => `<tr style="border-bottom:1px solid #e5e7eb;"><td style="padding:8px;">${new Date(a.created_at).toLocaleString("fr-FR")}</td><td style="padding:8px;">${escapeHtml(a.provider)}</td><td style="padding:8px;">${a.amount ? Number(a.amount).toLocaleString("fr-FR") + " F" : ""}</td><td style="padding:8px; color:${a.status === "echec" ? "#dc2626" : "#b45309"};">${a.status === "echec" ? "Échec" : "Initié"}</td><td style="padding:8px; color:#64748b;">${escapeHtml(a.message || "")}</td></tr>`).join("") || '<tr><td style="padding:12px; color:#64748b;">Aucune tentative.</td></tr>'}</tbody></table></div></section>`, null));
  });

  // Journal des transactions financières (réussies et échouées)
  router.get("/journal-paiements", requireAdmin, requireSuperAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const csrf = getCsrf(req);
    const st = ["succes", "echec", "initie"].includes(req.query.statut) ? req.query.statut : null;
    const pv = ["saspay", "kkiapay", "solde"].includes(req.query.moyen) ? req.query.moyen : null;
    const r = await pool.query(`SELECT j.*, p.full_name, p.personal_code FROM payment_journal j LEFT JOIN professional_applications p ON p.id = j.pro_id
      WHERE ($1::text IS NULL OR j.status = $1) AND ($2::text IS NULL OR j.provider = $2) ORDER BY j.created_at DESC LIMIT 300`, [st, pv]);
    const badge = (x) => x === "succes" ? '<span style="background:#dcfce7; color:#166534; padding:3px 8px; border-radius:99px; font-weight:700;">✅ Réussi</span>' : x === "echec" ? '<span style="background:#fee2e2; color:#991b1b; padding:3px 8px; border-radius:99px; font-weight:700;">❌ Échec</span>' : '<span style="background:#fef3c7; color:#92400e; padding:3px 8px; border-radius:99px; font-weight:700;">⏳ Initié</span>';
    const opt = (v, cur, l) => `<option value="${v}" ${cur === v ? "selected" : ""}>${l}</option>`;
    res.send(page("Journal des paiements", `<h1>🧾 Journal des transactions financières</h1>${await customAdminMenu("/admin/journal-paiements", csrf, req.adminSession.role)}
      <section class="card"><form method="GET" style="display:flex; gap:10px; flex-wrap:wrap; margin-bottom:14px;">
        <select name="statut" style="padding:10px; border-radius:8px;">${opt("", st, "Tous statuts")}${opt("succes", st, "Réussis")}${opt("echec", st, "Échecs")}${opt("initie", st, "Initiés")}</select>
        <select name="moyen" style="padding:10px; border-radius:8px;">${opt("", pv, "Tous moyens")}${opt("saspay", pv, "Saspay")}${opt("kkiapay", pv, "Kkiapay")}${opt("solde", pv, "Solde")}</select>
        <button type="submit" style="padding:10px 16px; background:#1e3a8a; color:#fff; border:none; border-radius:8px; font-weight:700;">Filtrer</button></form>
      <div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; min-width:820px; font-size:13px;">
        <thead><tr style="background:#f8fafc;"><th style="padding:10px; text-align:left;">Date</th><th style="padding:10px; text-align:left;">Moyen</th><th style="padding:10px; text-align:left;">Type</th><th style="padding:10px; text-align:right;">Montant</th><th style="padding:10px; text-align:left;">Statut</th><th style="padding:10px; text-align:left;">Pro</th><th style="padding:10px; text-align:left;">Référence</th><th style="padding:10px; text-align:left;">Détail</th></tr></thead>
        <tbody>${r.rows.map(j => `<tr style="border-bottom:1px solid #e5e7eb;"><td style="padding:10px; white-space:nowrap;">${new Date(j.created_at).toLocaleString("fr-FR")}</td><td style="padding:10px;">${escapeHtml(j.provider)}</td><td style="padding:10px;">${escapeHtml(j.kind || "")}</td><td style="padding:10px; text-align:right;">${j.amount != null ? Number(j.amount).toLocaleString("fr-FR") + " F" : ""}</td><td style="padding:10px;">${badge(j.status)}</td><td style="padding:10px;">${j.pro_id ? escapeHtml((j.personal_code || "#" + j.pro_id) + " " + (j.full_name || "")) : ""}</td><td style="padding:10px; font-size:11px; color:#64748b; word-break:break-all;">${escapeHtml(j.reference)}</td><td style="padding:10px; color:#475569;">${escapeHtml(j.message || "")}</td></tr>`).join("") || '<tr><td colspan="8" style="padding:24px; text-align:center; color:#64748b;">Aucune transaction.</td></tr>'}</tbody></table></div></section>`, null));
  });

  // ==========================================
  // BLOG & LOGS & QRCODE & NOTIFICATIONS
  // ==========================================
  router.get("/blog", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const articles = (await pool.query(`SELECT * FROM blog_posts ORDER BY created_at DESC`)).rows;
    const list = articles.map(a => `<article class="card"><h2>${escapeHtml(a.title)}</h2><p>${a.published ? 'En ligne' : 'Brouillon'}</p><form action="/admin/blog/${a.id}/supprimer" method="POST" style="margin:0;"><input type="hidden" name="csrfToken" value="${csrf}"><button class="danger">Supprimer</button></form></article>`).join("");
    res.send(page("Blog", `<h1>Blog</h1>${await customAdminMenu("/admin/blog", csrf, req.adminSession.role)}<a href="/admin/blog/nouveau" class="button" style="margin-bottom:20px;">➕ Nouvel article</a>${list || "<p>Aucun article.</p>"}`, null));
  });

  router.get("/blog/nouveau", requireAdmin, (req, res) => {
    const csrf = getCsrf(req);
    const tb = "background:#1e3a8a; color:#fff; border:none; padding:8px 14px; border-radius:8px; font-weight:700; cursor:pointer; margin:0 6px 6px 0;";
    res.send(page("Nouvel article", `<section class="card" style="max-width:760px; margin:0 auto;"><h1>Nouvel article</h1>
      <form action="/admin/blog/nouveau" method="POST"><input type="hidden" name="csrfToken" value="${csrf}">
        <label>Titre</label><input name="title" required maxlength="200">
        <label>Contenu</label>
        <div>
          <button type="button" style="${tb}" onclick="blogWrap('# ', '', 'Titre de la section')">H1 Titre</button>
          <button type="button" style="${tb}" onclick="blogWrap('## ', '', 'Sous-titre')">H2 Sous-titre</button>
          <button type="button" style="${tb}" onclick="blogWrap('**', '**', 'texte en gras')"><b>G</b> Gras</button>
          <button type="button" style="${tb} background:#047857;" onclick="document.getElementById('blog-img').click()">📷 Ajouter une photo</button>
          <input type="file" id="blog-img" accept="image/jpeg,image/png,image/webp" style="display:none;">
        </div>
        <textarea name="content" id="blog-content" required rows="16" style="font-family:inherit;"></textarea>
        <p style="font-size:13px; color:#64748b;">Astuce : <code># Titre</code> et <code>## Sous-titre</code> s'affichent en gras, <code>**texte**</code> met le texte en gras, et une photo s'insère sur sa propre ligne. Laissez une ligne vide entre les blocs.</p>
        <button type="submit">Publier</button>
      </form>
      <script>
        var csrfBlog = ${JSON.stringify(csrf)};
        function blogWrap(before, after, placeholder) {
          var t = document.getElementById('blog-content'), s = t.selectionStart, e = t.selectionEnd;
          var sel = t.value.substring(s, e) || placeholder;
          var prefix = (before.charAt(0) === '#' && s > 0 && t.value.charAt(s - 1) !== '\\n') ? '\\n\\n' : '';
          t.value = t.value.substring(0, s) + prefix + before + sel + after + t.value.substring(e);
          t.focus();
        }
        document.getElementById('blog-img').addEventListener('change', function () {
          var f = this.files[0]; if (!f) return;
          var fd = new FormData(); fd.append('csrfToken', csrfBlog); fd.append('image', f);
          fetch('/admin/blog/image', { method: 'POST', body: fd }).then(function (r) { return r.json(); }).then(function (d) {
            if (!d.ok) { Swal.fire({ icon: 'error', title: 'Photo non ajoutée', text: d.error || 'Réessayez.' }); return; }
            var cap = prompt('Légende de la photo (facultatif) :', '') || '';
            var t = document.getElementById('blog-content');
            var pos = t.selectionStart;
            t.value = t.value.substring(0, pos) + '\\n\\n![' + cap.replace(/[\\]\\[\\n]/g, ' ') + '](' + d.url + ')\\n\\n' + t.value.substring(pos);
            Swal.fire({ icon: 'success', title: 'Photo ajoutée', timer: 1200, showConfirmButton: false });
          }).catch(function () { Swal.fire({ icon: 'error', title: 'Erreur réseau' }); });
          this.value = '';
        });
      </script></section>`, null));
  });

  router.post("/blog/image", requireAdmin, upload.single("image"), verifyCsrf, async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ ok: false, error: "Aucune image reçue." });
      const up = await uploadToCloudinary(req.file.buffer, "trouvemoi/blog", `blog_${Date.now()}`);
      res.json({ ok: true, url: up.secure_url });
    } catch (e) { res.status(500).json({ ok: false, error: "Échec du téléversement." }); }
  });

  router.post("/blog/nouveau", requireAdmin, verifyCsrf, async (req, res) => {
    const slug = req.body.title.toLowerCase().replace(/[^a-z0-9]+/g, "-") + "-" + crypto.randomInt(1000, 9999);
    await pool.query(`INSERT INTO blog_posts (title, slug, content, published) VALUES ($1, $2, $3, true)`, [req.body.title, slug, req.body.content]);
    res.redirect(303, "/admin/blog");
  });

  router.post("/blog/:id/supprimer", requireAdmin, verifyCsrf, async (req, res) => {
    await pool.query(`DELETE FROM blog_posts WHERE id = $1`, [Number(req.params.id)]);
    res.redirect(303, "/admin/blog");
  });

  router.get("/logs", requireAdmin, async (req, res) => {
  const csrf = getCsrf(req);
  const today = new Date().toISOString().slice(0, 10);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || "")) ? String(req.query.date) : today;
  const shift = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

  const logs = (await pool.query(`
    SELECT l.*, p.full_name AS pro_name, p.company_name AS pro_company, p.phone AS pro_phone
    FROM admin_logs l
    LEFT JOIN professional_applications p ON l.target_type = 'pro' AND l.target_id = p.id
    WHERE (l.created_at AT TIME ZONE 'Africa/Porto-Novo')::date = $1::date
    ORDER BY l.created_at DESC LIMIT 1000`, [day])).rows;

  const rows = logs.map(l => {
    let cible = "";
    if (l.target_type === "pro" && l.target_id) {
      const nom = l.pro_company || l.pro_name;
      cible = nom
        ? `<a href="/pro/${l.target_id}" target="_blank">${escapeHtml(nom)}</a><br><span style="font-size:11px; color:#6b7280;">#${l.target_id} ${escapeHtml(l.pro_phone || "")}</span>`
        : `<span style="color:#6b7280;">Pro #${l.target_id} (supprimé)</span>`;
    } else if (l.target_type) {
      cible = escapeHtml(l.target_type) + (l.target_id ? " #" + l.target_id : "");
    }
    return `<tr style="border-bottom:1px solid #e5e7eb;"><td style="padding:10px; font-size:12px;">${new Date(l.created_at).toLocaleTimeString("fr-FR", { timeZone: "Africa/Porto-Novo" })}</td><td style="padding:10px; font-weight:bold;">${escapeHtml(l.action)}</td><td style="padding:10px;">${cible}</td><td style="padding:10px;">${escapeHtml(l.details || "")}</td></tr>`;
  }).join("");

  const nav = `<form method="GET" action="/admin/logs" style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; justify-content:center; margin-bottom:16px;">
    <a class="button secondary" href="/admin/logs?date=${shift(day, -1)}">← Jour précédent</a>
    <input type="date" name="date" value="${day}" max="${today}" style="width:auto; margin:0;">
    <button type="submit" style="margin:0;">Filtrer</button>
    <a class="button secondary" href="/admin/logs">Aujourd'hui</a>
    ${day < today ? `<a class="button secondary" href="/admin/logs?date=${shift(day, 1)}">Jour suivant →</a>` : ""}
  </form>`;

  res.send(page("Journal", `<h1>Journal d'activité</h1>${await customAdminMenu("/admin/logs", csrf, req.adminSession.role)}<section class="card">${nav}<p style="text-align:center; font-weight:bold;">${new Date(day + "T12:00:00Z").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" })} : ${logs.length} action(s)</p><table style="width:100%; border-collapse:collapse;"><thead><tr style="background:#f9fafb;"><th>Heure</th><th>Action</th><th>Pro concerné</th><th>Détails</th></tr></thead><tbody>${rows || "<tr><td colspan='4' style='text-align:center; padding:30px; color:#6b7280;'>Aucune action ce jour-là.</td></tr>"}</tbody></table></section>`, null));
});

  router.get("/qrcode", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(process.env.APP_URL || "https://trouvemoi.bj")}`;
    res.send(page("QR Code", `<h1>QR Code Officiel</h1>${await customAdminMenu("/admin/qrcode", csrf, req.adminSession.role)}<section class="card" style="text-align:center;"><img src="${qrUrl}" style="width:250px; border-radius:8px;"><p>Scannez pour visiter le site.</p></section>`, null));
  });

  router.get("/notifications", requireAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    const notifs = (await pool.query(`SELECT * FROM notifications ORDER BY created_at DESC LIMIT 100`)).rows;
    const rows = notifs.map(n => `<tr style="border-bottom:1px solid #e5e7eb;"><td style="padding:10px; font-size:12px;">${new Date(n.created_at).toLocaleString("fr-FR")}</td><td style="padding:10px;">${escapeHtml(n.recipient)}</td><td style="padding:10px;">${escapeHtml(n.body)}</td><td style="padding:10px;"><span class="badge">${escapeHtml(n.status)}</span></td></tr>`).join("");
    res.send(page("Notifications", `<h1>Notifications</h1>${await customAdminMenu("/admin/notifications", csrf, req.adminSession.role)}<section class="card"><table style="width:100%; border-collapse:collapse;"><thead><tr style="background:#f9fafb;"><th>Date</th><th>Destinataire</th><th>Message</th><th>Statut</th></tr></thead><tbody>${rows}</tbody></table></section>`, null));
  });

  // ==========================================
  // PARAMETRES (Super Admin)
  // ==========================================
  router.get("/parametres", requireAdmin, requireSuperAdmin, async (req, res) => {
    const csrf = getCsrf(req);
    res.send(page("Paramètres", `
      <h1 style="text-align:center; margin-bottom:20px;">⚙️ Paramètres Administrateur</h1>
      ${await customAdminMenu("/admin/parametres", csrf, req.adminSession.role)}
      
      <section class="card" style="max-width: 500px; margin: 40px auto;">
        <h2 style="font-size: 18px; margin-bottom: 16px;">🔒 Changer le mot de passe</h2>
        <form action="/admin/parametres/mot-de-passe" method="POST">
          <input type="hidden" name="csrfToken" value="${csrf}">
          <label>Ancien mot de passe</label>
          <input type="password" name="old_password" required>
          <label>Nouveau mot de passe (min. 12 caractères)</label>
          <input type="password" name="new_password" required minlength="12">
          <button type="submit" class="success" style="width:100%; margin-top:10px;">💾 Enregistrer le nouveau mot de passe</button>
        </form>
      </section>

      <section class="card" style="max-width: 500px; margin: 40px auto;">
        <h2 style="font-size: 18px; margin-bottom: 16px;">📊 Informations système</h2>
        <p style="font-size:14px; color:#4b5563;"><strong>Mode :</strong> ${process.env.NODE_ENV || "development"}</p>
        <p style="font-size:14px; color:#4b5563;"><strong>Base de données :</strong> Connectée</p>
        <p style="font-size:14px; color:#4b5563;"><strong>Version Node :</strong> ${process.version}</p>
      </section>
    `, null));
  });

  router.post("/parametres/mot-de-passe", requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const oldPassword = String(req.body.old_password || "");
    const newPassword = String(req.body.new_password || "");

    if (newPassword.length < 12) {
      return res.status(400).send(page("Erreur", "<h2>Le nouveau mot de passe doit faire au moins 12 caractères.</h2>", null));
    }

    try {
      const user = (await pool.query(`SELECT password_hash FROM admin_users WHERE id = $1`, [req.adminSession.adminId])).rows[0];
      const match = await bcrypt.compare(oldPassword, user.password_hash);
      
      if (!match) return res.status(400).send(page("Erreur", "<h2>Ancien mot de passe incorrect.</h2>", null));

      const newHash = await bcrypt.hash(newPassword, 12);
      await pool.query(`UPDATE admin_users SET password_hash = $1 WHERE id = $2`, [newHash, req.adminSession.adminId]);
      
      res.send(page("Succès", `
        <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;">
          <h1>✅ Mot de passe modifié</h1>
          <p>Votre nouveau mot de passe est actif.</p>
          <a href="/admin/parametres" class="button" style="margin-top:20px;">← Retour</a>
        </section>
      `, null));
    } catch (e) {
      res.status(500).send(page("Erreur", "<h2>Erreur technique.</h2>", null));
    }
  });
// ==========================================
// --- GESTION DES PROMOTIONS (ADMIN) ---
// ==========================================

// 1. Afficher la liste des promos en attente
router.get("/promotions", requireAdmin, async (req, res) => {
  const promos = await pool.query(`
    SELECT pr.*, pa.full_name, pa.company_name 
    FROM promotions pr 
    JOIN professional_applications pa ON pr.pro_id = pa.id 
    WHERE pr.status IN ('pending_admin', 'active')
    ORDER BY pr.created_at ASC
  `);
  
  let html = `<h1>🔥 Promotions à valider</h1>`;
  
  if (promos.rows.length === 0) {
    html += `<div class="alert alert-info">Aucune promotion en attente de validation pour le moment.</div>`;
  }
  
  promos.rows.forEach(p => {
    html += `
      <div class="card" style="margin-bottom:20px; border-left: 4px solid #f59e0b;">
        <h3 style="margin-bottom:5px;">${escapeHtml(p.title)}</h3>
        <p style="font-size:14px; color:#64748b; margin-bottom:10px;">
          Proposé par : <strong>${escapeHtml(p.company_name || p.full_name)}</strong>
        </p>
        <p style="margin-bottom:15px;">${escapeHtml(p.description)}</p>
        
        <div style="background:#f8fafc; padding:10px; border-radius:8px; margin-bottom:15px;">
          <span style="text-decoration:line-through; color:#ef4444;">${p.old_price} FCFA</span> ➔ 
          <span style="color:#10b981; font-weight:bold; font-size:18px;">${p.promo_price} FCFA</span>
          <br><span style="font-size:13px;">Durée demandée : ${p.duration_days} jours</span>
        </div>

        ${p.photo_1 ? `<img src="${p.photo_1}" style="height:80px; border-radius:8px; margin-right:5px;">` : ''}
        ${p.photo_2 ? `<img src="${p.photo_2}" style="height:80px; border-radius:8px; margin-right:5px;">` : ''}
        ${p.photo_3 ? `<img src="${p.photo_3}" style="height:80px; border-radius:8px;">` : ''}
        
        <div style="display:flex; gap:10px; margin-top:20px;">
  ${p.status === 'pending_admin' ? `
    <form action="/admin/promotions/approuver" method="POST" style="flex:1;">
      <input type="hidden" name="promo_id" value="${p.id}">
      <button type="submit" class="success" style="width:100%;">✅ Approuver et publier</button>
    </form>
    <form action="/admin/promotions/rejeter" method="POST" style="flex:1;">
      <input type="hidden" name="promo_id" value="${p.id}">
      <button type="submit" class="danger" style="width:100%;" onclick="return confirm('Rejeter cette promotion ?');">❌ Rejeter</button>
    </form>
  ` : `
    <div style="flex:1; text-align:center; background:#ecfdf5; color:#065f46; padding:10px; border-radius:8px; font-weight:bold;">Promo Active</div>
    <form action="/admin/promotions/suspendre" method="POST" style="flex:1;">
      <input type="hidden" name="promo_id" value="${p.id}">
      <button type="submit" class="danger" style="width:100%;" onclick="return confirm('Suspendre immédiatement cette promotion ?');">🚫 Suspendre</button>
    </form>
  `}
</div>
      </div>
    `;
  });
  
  res.send(page("Admin - Promotions", html, null));
});

// 2. Approuver (Calcule les dates de début et de fin)
router.post("/promotions/approuver", requireAdmin, async (req, res) => {
  const promoId = req.body.promo_id;
  await pool.query(`
    UPDATE promotions 
    SET status = 'active', start_date = NOW(), end_date = NOW() + INTERVAL '1 day' * duration_days 
    WHERE id = $1
  `, [promoId]);
  res.redirect(303, "/admin/promotions");
});

// 3. Rejeter
router.post("/promotions/rejeter", requireAdmin, async (req, res) => {
  await pool.query(`UPDATE promotions SET status = 'rejected' WHERE id = $1`, [req.body.promo_id]);
  res.redirect(303, "/admin/promotions");
});
  // 4. Suspendre une promo active
router.post("/promotions/suspendre", requireAdmin, async (req, res) => {
  await pool.query(`UPDATE promotions SET status = 'suspended' WHERE id = $1`, [req.body.promo_id]);
  res.redirect(303, "/admin/promotions");
});
 // ==========================================
// --- TABLEAU DE BORD FINANCIER ---
// ==========================================
router.get("/finances", requireAdmin, requireSuperAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store");
  try {
    // 1. Gestion du filtre par Année (Par défaut, l'année en cours)
    const currentYear = new Date().getFullYear();
    const parsedYear = parseInt(req.query.year, 10);
    const selectedYear = Number.isInteger(parsedYear) && parsedYear >= 2020 && parsedYear <= 2100 ? parsedYear : currentYear;

    // 2. Récupérer la liste des années où il y a eu des paiements (pour le menu déroulant)
    const yearsQuery = await pool.query(`
      SELECT DISTINCT EXTRACT(YEAR FROM created_at)::int AS year FROM professional_applications WHERE payment_status = 'paid'
      UNION
      SELECT DISTINCT EXTRACT(YEAR FROM created_at)::int AS year FROM subscription_payments
      UNION
      SELECT DISTINCT EXTRACT(YEAR FROM created_at)::int AS year FROM promotions
      UNION
      SELECT DISTINCT EXTRACT(YEAR FROM created_at)::int AS year FROM global_donations
      ORDER BY year DESC
    `);
    let yearsOptions = yearsQuery.rows.map(r => `<option value="${r.year}" ${r.year === selectedYear ? 'selected' : ''}>${r.year}</option>`).join("");
    if (!yearsOptions.includes(String(selectedYear))) {
       yearsOptions += `<option value="${selectedYear}" selected>${selectedYear}</option>`;
    }

    // 3. Totaux Globaux (On garde tout l'historique pour les cartes du haut)
    const insQuery = await pool.query(`SELECT COALESCE(SUM(payment_amount), 0) AS total FROM professional_applications WHERE payment_status = 'paid'`);
    // Chaque paiement d'agence ou d'abonnement (comptant ou par solde) figure dans subscription_payments : on les sépare ici sans double compte.
    const AGENCY_SQL = `(transaction_id ILIKE '%agence%' OR amount = 1500)`;
    const agencesQuery = await pool.query(`SELECT COALESCE(SUM(amount), 0) AS total FROM subscription_payments WHERE ${AGENCY_SQL}`);
    const abosQuery = await pool.query(`SELECT COALESCE(SUM(amount), 0) AS total FROM subscription_payments WHERE NOT ${AGENCY_SQL}`);
    const promosQuery = await pool.query(`
      SELECT COALESCE(SUM(CASE WHEN duration_days = 3 THEN 2000 WHEN duration_days = 7 THEN 3000 WHEN duration_days = 15 THEN 5000 WHEN duration_days = 30 THEN 8000 ELSE 0 END), 0) AS total 
      FROM promotions WHERE status IN ('pending_admin', 'active', 'expired')
    `);
    const donsQuery = await pool.query(`SELECT COALESCE(SUM(amount), 0) AS total FROM global_donations`);

    const tIns = Number(insQuery.rows[0].total);
    const tAgences = Number(agencesQuery.rows[0].total);
    const tAbos = Number(abosQuery.rows[0].total);
    const tPromos = Number(promosQuery.rows[0].total);
    const tDons = Number(donsQuery.rows[0].total);
    const totalGlobal = tIns + tAgences + tAbos + tPromos + tDons;

    // 4. Détails par mois (UNIQUEMENT pour l'année sélectionnée)
    // On génère les 12 mois de l'année choisie
    const monthlyStats = await pool.query(`
      WITH months AS (
        SELECT TO_CHAR(d, 'YYYY-MM') AS month FROM generate_series(
          TO_DATE($1::text || '-01-01', 'YYYY-MM-DD'),
          TO_DATE($1::text || '-12-01', 'YYYY-MM-DD'),
          '1 month'::interval
        ) d
      )
      SELECT m.month,
        (SELECT COALESCE(SUM(payment_amount), 0) FROM professional_applications WHERE TO_CHAR(created_at, 'YYYY-MM') = m.month AND payment_status = 'paid') AS ins,
        (SELECT COALESCE(SUM(amount), 0) FROM subscription_payments WHERE TO_CHAR(created_at, 'YYYY-MM') = m.month AND (transaction_id ILIKE '%agence%' OR amount = 1500)) AS agences,
        (SELECT COALESCE(SUM(amount), 0) FROM subscription_payments WHERE TO_CHAR(created_at, 'YYYY-MM') = m.month AND NOT (transaction_id ILIKE '%agence%' OR amount = 1500)) AS abos,
        (SELECT COALESCE(SUM(CASE WHEN duration_days = 3 THEN 2000 WHEN duration_days = 7 THEN 3000 WHEN duration_days = 15 THEN 5000 WHEN duration_days = 30 THEN 8000 ELSE 0 END), 0) FROM promotions WHERE TO_CHAR(created_at, 'YYYY-MM') = m.month AND status IN ('pending_admin', 'active', 'expired')) AS promos,
        (SELECT COALESCE(SUM(amount), 0) FROM global_donations WHERE TO_CHAR(created_at, 'YYYY-MM') = m.month) AS dons
      FROM months m ORDER BY m.month DESC
    `, [String(selectedYear)]);
    
    let totalAnnee = 0;
    let tableRows = monthlyStats.rows.map(r => {
      const mIns = Number(r.ins);
      const mAgen = Number(r.agences);
      const mAbo = Number(r.abos);
      const mPromo = Number(r.promos);
      const mDon = Number(r.dons);
      const mTotal = mIns + mAgen + mAbo + mPromo + mDon;
      
      totalAnnee += mTotal;
      
      const dateObj = new Date(r.month + '-01');
      const monthName = dateObj.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });

      // Si le mois n'a aucun revenu, on peut décider de l'afficher quand même avec des 0 (utile pour voir les mois creux)
      return `
        <tr style="border-bottom:1px solid #e2e8f0;">
          <td style="padding:12px; text-transform:capitalize; font-weight:bold;">${monthName}</td>
          <td style="padding:12px; color:#3b82f6;">${mIns.toLocaleString('fr-FR')} F</td>
          <td style="padding:12px; color:#0ea5e9;">${mAgen.toLocaleString('fr-FR')} F</td>
          <td style="padding:12px; color:#8b5cf6;">${mAbo.toLocaleString('fr-FR')} F</td>
          <td style="padding:12px; color:#f59e0b;">${mPromo.toLocaleString('fr-FR')} F</td>
          <td style="padding:12px; color:#ec4899;">${mDon.toLocaleString('fr-FR')} F</td>
          <td style="padding:12px; font-weight:bold; color:#10b981;">${mTotal.toLocaleString('fr-FR')} F</td>
        </tr>
      `;
    }).join("");

    // Billetterie : point financier par événement payant (hors trésorerie générale)
    const evRows = (await pool.query(`
      SELECT e.id, e.name, e.event_date, e.status, e.is_private, e.ticket_price,
             COALESCE(SUM(o.amount) FILTER (WHERE o.status = 'paid'), 0)::int AS revenue,
             COALESCE(SUM(o.quantity) FILTER (WHERE o.status = 'paid'), 0)::int AS sold,
             COUNT(o.id) FILTER (WHERE o.status = 'paid')::int AS paid_orders,
             COUNT(o.id) FILTER (WHERE o.status <> 'paid')::int AS unpaid_orders
      FROM events e LEFT JOIN ticket_orders o ON o.event_id = e.id
      WHERE e.ticket_price > 0 OR EXISTS (SELECT 1 FROM ticket_orders x WHERE x.event_id = e.id AND x.status = 'paid')
      GROUP BY e.id ORDER BY e.event_date DESC LIMIT 200`)).rows;
    const fc = (n) => Number(n).toLocaleString('fr-FR') + ' F';
    const eventsSection = `
      <div class="card" style="background:white; padding:20px; border-radius:12px; overflow-x:auto; margin-top:24px;">
        <h2 style="font-size:18px; margin-top:0;">🎟️ Billetterie : point financier par événement</h2>
        <p style="font-size:13px; color:#64748b;">Ces montants ne sont pas inclus dans le chiffre d'affaires général ci-dessus.</p>
        <table style="width:100%; border-collapse:collapse; text-align:left; font-size:14px; min-width:640px;">
          <thead><tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;"><th style="padding:12px;">Événement</th><th style="padding:12px;">Type</th><th style="padding:12px;">Date</th><th style="padding:12px; text-align:right;">Billets vendus</th><th style="padding:12px; text-align:right;">Commandes non payées</th><th style="padding:12px; text-align:right;">Recettes</th></tr></thead>
          <tbody>${evRows.map(ev => `<tr style="border-bottom:1px solid #e2e8f0;"><td style="padding:12px; font-weight:700;">${escapeHtml(ev.name)}</td><td style="padding:12px;">${ev.is_private ? "🔒 Privé" : "🌍 Public"}</td><td style="padding:12px;">${ev.event_date ? new Date(ev.event_date).toLocaleDateString('fr-FR') : "—"}</td><td style="padding:12px; text-align:right;">${ev.sold}</td><td style="padding:12px; text-align:right; color:#94a3b8;">${ev.unpaid_orders}</td><td style="padding:12px; text-align:right; font-weight:800; color:#ef4444;">${fc(ev.revenue)}</td></tr>`).join("") || `<tr><td colspan="6" style="padding:14px; color:#64748b;">Aucun événement payant.</td></tr>`}</tbody>
          <tfoot><tr style="background:#fef2f2;"><td colspan="5" style="padding:12px; font-weight:900;">Total billetterie</td><td style="padding:12px; text-align:right; font-weight:900;">${fc(evRows.reduce((t, x) => t + x.revenue, 0))}</td></tr></tfoot>
        </table>
      </div>`;

    // 5. Affichage HTML
    const content = `
      <style>
        @media print {
          header, nav, .no-print, .admin-menu { display: none !important; }
          body { background: white; }
          .card { box-shadow: none; border: 1px solid #000; }
        }
      </style>

      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; flex-wrap:wrap; gap:10px;" class="no-print">
        <h1 style="margin:0;">💰 Tableau de bord Financier</h1>
        <a href="/admin/dons" style="background:#ec4899; color:#fff; padding:10px 16px; border-radius:8px; font-weight:700; text-decoration:none;">💝 Dons</a>
        
        <div style="display:flex; gap:10px;">
          <!-- Formulaire de filtre par année -->
          <form method="GET" action="/admin/finances" style="display:flex; gap:5px; margin:0;">
            <select name="year" style="padding:10px; border-radius:8px; border:1px solid #ccc; font-weight:bold;">
              ${yearsOptions}
            </select>
            <button type="submit" style="padding:10px 15px; background:#3b82f6; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">Filtrer</button>
          </form>
          
          <!-- Bouton d'impression / téléchargement PDF -->
          <button onclick="window.print()" style="padding:10px 15px; background:#10b981; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer; display:flex; align-items:center; gap:5px;">
            📥 Télécharger / Imprimer
          </button>
        </div>
      </div>

      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap:15px; margin-bottom:20px;">
        <div style="background:white; padding:15px; border-radius:12px; border-left:4px solid #3b82f6; box-shadow:0 2px 4px rgba(0,0,0,0.05);">
          <div style="font-size:13px; color:#64748b;">Inscriptions (Total)</div>
          <div style="font-size:22px; font-weight:800; color:#0f172a;">${tIns.toLocaleString('fr-FR')} F</div>
        </div>
        <div style="background:white; padding:15px; border-radius:12px; border-left:4px solid #0ea5e9; box-shadow:0 2px 4px rgba(0,0,0,0.05);">
          <div style="font-size:13px; color:#64748b;">Agences (Total)</div>
          <div style="font-size:22px; font-weight:800; color:#0f172a;">${tAgences.toLocaleString('fr-FR')} F</div>
        </div>
        <div style="background:white; padding:15px; border-radius:12px; border-left:4px solid #8b5cf6; box-shadow:0 2px 4px rgba(0,0,0,0.05);">
          <div style="font-size:13px; color:#64748b;">Abonnements (Total)</div>
          <div style="font-size:22px; font-weight:800; color:#0f172a;">${tAbos.toLocaleString('fr-FR')} F</div>
        </div>
        <div style="background:white; padding:15px; border-radius:12px; border-left:4px solid #f59e0b; box-shadow:0 2px 4px rgba(0,0,0,0.05);">
          <div style="font-size:13px; color:#64748b;">Promotions (Total)</div>
          <div style="font-size:22px; font-weight:800; color:#0f172a;">${tPromos.toLocaleString('fr-FR')} F</div>
        </div>
        <div style="background:white; padding:15px; border-radius:12px; border-left:4px solid #ec4899; box-shadow:0 2px 4px rgba(0,0,0,0.05);">
          <div style="font-size:13px; color:#64748b;">Dons (Total)</div>
          <div style="font-size:22px; font-weight:800; color:#0f172a;">${tDons.toLocaleString('fr-FR')} F</div>
        </div>
      </div>

      <div style="background:#ecfdf5; padding:25px; border-radius:16px; border:2px solid #10b981; text-align:center; margin-bottom:30px;">
        <div style="font-size:16px; color:#065f46; font-weight:bold; text-transform:uppercase;">Chiffre d'Affaires Global (Depuis le début)</div>
        <div style="font-size:40px; font-weight:900; color:#10b981;">${totalGlobal.toLocaleString('fr-FR')} FCFA</div>
      </div>

      <div class="card" style="background:white; padding:20px; border-radius:12px; overflow-x:auto;">
      <div style="background:#eff6ff; padding:15px 20px; border-radius:12px; border-left:4px solid #3b82f6; margin-bottom:20px; display:flex; justify-content:space-between; align-items:center; box-shadow:0 2px 4px rgba(0,0,0,0.05);">
  <div style="font-size:16px; color:#1e40af; font-weight:bold; text-transform:uppercase;">Total de l'année ${selectedYear}</div>
  <div style="font-size:26px; font-weight:900; color:#2563eb;">${totalAnnee.toLocaleString('fr-FR')} FCFA</div>
</div>

  <h2 style="font-size:18px; margin-bottom:15px;">📊 Détail de l'année ${selectedYear}</h2>
        <table style="width:100%; border-collapse:collapse; text-align:left; font-size:14px; min-width: 700px;">
          <thead>
            <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;">
              <th style="padding:12px;">Mois</th>
              <th style="padding:12px; color:#3b82f6;">Inscr.</th>
              <th style="padding:12px; color:#0ea5e9;">Agences</th>
              <th style="padding:12px; color:#8b5cf6;">Abos</th>
              <th style="padding:12px; color:#f59e0b;">Promos</th>
              <th style="padding:12px; color:#ec4899;">Dons</th>
              <th style="padding:12px; color:#10b981;">TOTAL</th>
            </tr>
          </thead>
          <tbody>
            ${tableRows}
          </tbody>
        </table>
      </div>
      ${eventsSection}
    `;
    res.send(page("Finances", content, null));
  } catch (e) {
    console.error("Erreur finances:", e);
    res.status(500).send("Erreur lors du calcul des finances.");
  }
});

  // ==========================================
// BLOC 7 : EXPORTS CSV (Prospection)
// ==========================================
const escCsv = (v) => {
  const s = String(v == null ? '' : v).replace(/"/g, '""');
  return /[",\n;]/.test(s) ? `"${s}"` : s;
};

// --- PAGE /admin/exports ---
router.get("/exports", requireAdmin, async (req, res) => {
  const prosCount = (await pool.query(`SELECT COUNT(*)::int AS n FROM professional_applications WHERE status = 'approved'`)).rows[0].n;
  const clientsCount = (await pool.query(`SELECT COUNT(*)::int AS n FROM client_codes WHERE phone IS NOT NULL AND phone <> ''`)).rows[0].n;
  const eventsCount = (await pool.query(`SELECT COUNT(*)::int AS n FROM events WHERE status IN ('published','closed','cancelled')`)).rows[0].n;
  const csrf = getCsrf(req);

  res.send(page("Exports CSV", `
    <h1 style="text-align:center;">📊 Exports CSV (Prospection)</h1>
    <p style="text-align:center; color:#64748b; font-size:14px;">Ces fichiers sont générés à la demande à partir de la base de données. Ils sont donc toujours à jour.</p>

    <div style="display:grid; grid-template-columns:1fr; gap:15px; max-width:700px; margin:30px auto;">

      <div class="card" style="border-left:4px solid #2563eb;">
        <h3 style="margin:0 0 6px;">👤 Pros inscrits (${prosCount})</h3>
        <p style="font-size:13px; color:#64748b; margin:0 0 12px;">Nom, téléphone, WhatsApp, email, ville, profession, date d'inscription. Idéal pour une campagne SMS/WhatsApp ciblée.</p>
        <a href="/admin/exports/pros.csv" class="button">📥 Télécharger pros.csv</a>
      </div>

      <div class="card" style="border-left:4px solid #10b981;">
        <h3 style="margin:0 0 6px;">🙋 Clients inscrits (${clientsCount})</h3>
        <p style="font-size:13px; color:#64748b; margin:0 0 12px;">Nom, téléphone, date d'inscription. Uniquement les comptes clients créés sur TrouveMoi.</p>
        <a href="/admin/exports/clients.csv" class="button">📥 Télécharger clients.csv</a>
      </div>

      <div class="card" style="border-left:4px solid #f59e0b;">
        <h3 style="margin:0 0 6px;">🎟️ Participants par événement (${eventsCount} événements)</h3>
        <p style="font-size:13px; color:#64748b; margin:0 0 12px;">Ouvrez la page d'un événement dans <a href="/admin/billetterie">Billetterie</a> et cliquez sur "Exporter les participants".</p>
      </div>
    </div>
  `, null));
});

// --- CSV PROS ---
router.get("/exports/pros.csv", requireAdmin, async (req, res) => {
  const r = await pool.query(`
    SELECT full_name, phone, whatsapp_number, contact_email, city, neighborhood, profession, company_name,
           TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI') AS created_at
    FROM professional_applications
    WHERE status = 'approved'
    ORDER BY created_at DESC
  `);
  const header = 'Nom;Téléphone;WhatsApp;Email;Ville;Quartier;Profession;Société;Date inscription\n';
  const rows = r.rows.map(p => [
    escCsv(p.full_name), escCsv(p.phone), escCsv(p.whatsapp_number), escCsv(p.contact_email),
    escCsv(p.city), escCsv(p.neighborhood), escCsv(p.profession), escCsv(p.company_name), escCsv(p.created_at)
  ].join(';')).join('\n');
  const csv = '\uFEFF' + header + rows;
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="pros_trouvemoi_${new Date().toISOString().slice(0,10)}.csv"`);
  res.send(csv);
});

// --- CSV CLIENTS ---
router.get("/exports/clients.csv", requireAdmin, async (req, res) => {
  const r = await pool.query(`
    SELECT full_name, phone, TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI') AS created_at
    FROM client_codes
    WHERE phone IS NOT NULL AND phone <> ''
    ORDER BY created_at DESC
  `);
  const header = 'Nom;Téléphone;Date inscription\n';
  const rows = r.rows.map(c => [
    escCsv(c.full_name), escCsv(c.phone), escCsv(c.created_at)
  ].join(';')).join('\n');
  const csv = '\uFEFF' + header + rows;
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="clients_trouvemoi_${new Date().toISOString().slice(0,10)}.csv"`);
  res.send(csv);
});

  // ==========================================
// BLOC 8C : TRÉSORERIE ADMIN
// ==========================================
router.get("/tresorerie", requireAdmin, requireSuperAdmin, async (req, res) => {
  try {
    const csrf = getCsrf(req);
    
    // 1. Dernier snapshot manuel
    const lastSnap = await pool.query(`SELECT * FROM treasury_snapshots ORDER BY created_at DESC LIMIT 1`);
    const snapshot = lastSnap.rows[0] || { kkiapay_balance: 0, saspay_balance: 0, bank_balance: 0, created_at: null };
    const tresorerie = Number(snapshot.kkiapay_balance) + Number(snapshot.saspay_balance || 0) + Number(snapshot.bank_balance);
    res.set("Cache-Control", "no-store");
    
    // 2. Float : somme des soldes pros (recharge + parrainage)
    const floatRes = await pool.query(`
      SELECT COALESCE(SUM(COALESCE(recharge_balance, 0) + COALESCE(referral_balance, 0)), 0)::int AS total
      FROM professional_applications
    `);
    const float = Number(floatRes.rows[0].total);
    
    // 3. CA du mois en cours
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    
    // CA par catégorie. Les débits du solde ne sont pas recomptés : chaque abonnement ou agence
    // (payé au comptant ou par le solde) crée déjà une ligne dans subscription_payments.
    const revenueFor = async (from) => {
      const w = from ? "AND created_at >= $1" : "";
      const prm = from ? [from] : [];
      const ins = await pool.query(`SELECT COALESCE(SUM(payment_amount), 0)::int AS t FROM professional_applications WHERE payment_status = 'paid' ${from ? "AND COALESCE(payment_date, created_at) >= $1" : ""}`, prm);
      const agc = await pool.query(`SELECT COALESCE(SUM(amount), 0)::int AS t FROM subscription_payments WHERE (transaction_id ILIKE '%agence%' OR amount = 1500) ${w}`, prm);
      const abo = await pool.query(`SELECT COALESCE(SUM(amount), 0)::int AS t FROM subscription_payments WHERE NOT (transaction_id ILIKE '%agence%' OR amount = 1500) ${w}`, prm);
      const pro = await pool.query(`SELECT COALESCE(SUM(CASE WHEN duration_days = 3 THEN 2000 WHEN duration_days = 7 THEN 3000 WHEN duration_days = 15 THEN 5000 WHEN duration_days = 30 THEN 8000 ELSE 0 END), 0)::int AS t FROM promotions WHERE status IN ('pending_admin', 'active', 'expired', 'cancelled', 'suspended') ${w}`, prm);
      const don = await pool.query(`SELECT COALESCE(SUM(amount), 0)::int AS t FROM global_donations WHERE true ${w}`, prm);
      const r = { inscriptions: ins.rows[0].t, agences: agc.rows[0].t, abonnements: abo.rows[0].t, promotions: pro.rows[0].t, dons: don.rows[0].t };
      r.total = r.inscriptions + r.agences + r.abonnements + r.promotions + r.dons;
      return r;
    };
    const revMonth = await revenueFor(monthStart);
    const revAll = await revenueFor(null);
    const caMois = revMonth.total;

    const proBalances = (await pool.query(`
      SELECT id, personal_code, full_name, company_name, COALESCE(recharge_balance, 0)::int AS recharge, COALESCE(referral_balance, 0)::int AS referral
      FROM professional_applications
      WHERE (COALESCE(recharge_balance, 0) + COALESCE(referral_balance, 0)) > 0
      ORDER BY (COALESCE(recharge_balance, 0) + COALESCE(referral_balance, 0)) DESC LIMIT 300`)).rows;
    const fcfa = (n) => Number(n).toLocaleString('fr-FR') + ' F';
    const catRow = (label, icon, m, t) => `<tr><td style="padding:10px;">${icon} ${label}</td><td style="padding:10px; text-align:right; font-weight:700;">${fcfa(m)}</td><td style="padding:10px; text-align:right; color:#64748b;">${fcfa(t)}</td></tr>`;
    const revenueCard = `
      <div class="card" style="max-width:900px; margin:20px auto; overflow-x:auto;">
        <h3 style="margin-top:0;">📊 Revenus par catégorie</h3>
        <table style="width:100%; border-collapse:collapse; font-size:14px;">
          <thead><tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;"><th style="padding:10px; text-align:left;">Catégorie</th><th style="padding:10px; text-align:right;">Ce mois</th><th style="padding:10px; text-align:right;">Total cumulé</th></tr></thead>
          <tbody>
            ${catRow("Inscriptions professionnels", "🧾", revMonth.inscriptions, revAll.inscriptions)}
            ${catRow("Agences (ajouts)", "🏢", revMonth.agences, revAll.agences)}
            ${catRow("Abonnements et réabonnements", "🔄", revMonth.abonnements, revAll.abonnements)}
            ${catRow("Promotions", "🔥", revMonth.promotions, revAll.promotions)}
            ${catRow("Dons", "💝", revMonth.dons, revAll.dons)}
            <tr style="border-top:2px solid #1e3a8a; background:#eff6ff;"><td style="padding:10px; font-weight:900;">TOTAL</td><td style="padding:10px; text-align:right; font-weight:900; color:#1e3a8a;">${fcfa(revMonth.total)}</td><td style="padding:10px; text-align:right; font-weight:900;">${fcfa(revAll.total)}</td></tr>
          </tbody>
        </table>
        <p style="font-size:12px; color:#64748b; margin-bottom:0;">Les billetteries d'événements ne sont pas incluses : leur point financier se trouve dans <a href="/admin/finances">Finance</a>.</p>
      </div>
      <div class="card" style="max-width:900px; margin:20px auto; overflow-x:auto;">
        <h3 style="margin-top:0;">👛 Solde disponible de chaque professionnel</h3>
        <table style="width:100%; border-collapse:collapse; font-size:13px; min-width:560px;">
          <thead><tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;"><th style="padding:10px; text-align:left;">ID</th><th style="padding:10px; text-align:left;">Professionnel</th><th style="padding:10px; text-align:right;">Rechargé</th><th style="padding:10px; text-align:right;">Parrainage</th><th style="padding:10px; text-align:right;">Total</th></tr></thead>
          <tbody>${proBalances.map(b => `<tr style="border-bottom:1px solid #e2e8f0;"><td style="padding:10px; font-weight:700; color:#1e3a8a;">${escapeHtml(b.personal_code || "—")}</td><td style="padding:10px;">${escapeHtml(b.company_name || b.full_name)}</td><td style="padding:10px; text-align:right;">${fcfa(b.recharge)}</td><td style="padding:10px; text-align:right;">${fcfa(b.referral)}</td><td style="padding:10px; text-align:right; font-weight:800;">${fcfa(b.recharge + b.referral)}</td></tr>`).join("") || `<tr><td colspan="5" style="padding:14px; color:#64748b;">Aucun solde.</td></tr>`}</tbody>
          <tfoot><tr style="background:#faf5ff;"><td colspan="4" style="padding:10px; font-weight:800;">Total dû aux pros</td><td style="padding:10px; text-align:right; font-weight:900; color:#8b5cf6;">${fcfa(float)}</td></tr></tfoot>
        </table>
      </div>`;

    const byProvider = (await pool.query(`
      SELECT provider,
        COALESCE(SUM(amount) FILTER (WHERE status = 'succes'), 0)::int AS ok_total,
        COALESCE(SUM(amount) FILTER (WHERE status = 'succes' AND created_at >= $1), 0)::int AS ok_month,
        COUNT(*) FILTER (WHERE status = 'succes')::int AS ok_n,
        COUNT(*) FILTER (WHERE status = 'echec')::int AS ko_n
      FROM payment_journal GROUP BY provider`, [monthStart])).rows;
    const providerCard = `
      <div class="card" style="max-width:900px; margin:20px auto; overflow-x:auto;">
        <h3 style="margin-top:0;">💳 Encaissements par moyen de paiement</h3>
        <table style="width:100%; border-collapse:collapse; font-size:14px;">
          <thead><tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;"><th style="padding:10px; text-align:left;">Moyen</th><th style="padding:10px; text-align:right;">Ce mois</th><th style="padding:10px; text-align:right;">Total</th><th style="padding:10px; text-align:right;">Réussis</th><th style="padding:10px; text-align:right;">Échecs</th></tr></thead>
          <tbody>${["saspay", "kkiapay"].map(p => { const r = byProvider.find(x => x.provider === p) || { ok_total: 0, ok_month: 0, ok_n: 0, ko_n: 0 }; return `<tr style="border-bottom:1px solid #e2e8f0;"><td style="padding:10px; font-weight:700;">${p === "saspay" ? "📱 Saspay" : "💳 Kkiapay"}</td><td style="padding:10px; text-align:right;">${fcfa(r.ok_month)}</td><td style="padding:10px; text-align:right;">${fcfa(r.ok_total)}</td><td style="padding:10px; text-align:right; color:#059669;">${r.ok_n}</td><td style="padding:10px; text-align:right; color:#dc2626;">${r.ko_n}</td></tr>`; }).join("")}</tbody>
        </table>
        <p style="font-size:12px; color:#64748b; margin-bottom:0;">Source : <a href="/admin/journal-paiements">journal des paiements</a> (depuis son activation).</p>
      </div>`;

    // 4. Provision impôts 25%
    const provision = Math.round(caMois * 0.25);
    
    // 5. Disponible réel
    const disponible = tresorerie - float - provision;
    
    // 6. Historique des snapshots (10 derniers)
    const historySnaps = await pool.query(`
      SELECT ts.*, au.email AS admin_email
      FROM treasury_snapshots ts
      LEFT JOIN admin_users au ON au.id = ts.created_by
      ORDER BY ts.created_at DESC LIMIT 10
    `);
    
    // 7. Contrôle cohérence : somme des mouvements wallet
    const consistencyCheck = await pool.query(`
      SELECT 
        COALESCE(SUM(CASE WHEN type = 'recharge' THEN amount ELSE 0 END), 0)::int AS total_recharges,
        COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE 0 END), 0)::int AS total_debits,
        COALESCE(SUM(CASE WHEN type = 'credit_parrainage' THEN amount ELSE 0 END), 0)::int AS total_parrainages
      FROM wallet_transactions
    `);
    
    const availableColor = disponible >= 0 ? '#10b981' : '#ef4444';
    const availableBg = disponible >= 0 ? '#f0fdf4' : '#fef2f2';
    
    const snapRows = historySnaps.rows.map(s => `
      <tr style="border-bottom:1px solid #e2e8f0;">
        <td style="padding:10px; font-size:12px;">${new Date(s.created_at).toLocaleString('fr-FR')}</td>
        <td style="padding:10px; font-size:13px; text-align:right;">${Number(s.kkiapay_balance).toLocaleString('fr-FR')} F</td>
        <td style="padding:10px; font-size:13px; text-align:right;">${Number(s.saspay_balance || 0).toLocaleString('fr-FR')} F</td>
        <td style="padding:10px; font-size:13px; text-align:right;">${Number(s.bank_balance).toLocaleString('fr-FR')} F</td>
        <td style="padding:10px; font-size:13px; text-align:right; font-weight:bold;">${(Number(s.kkiapay_balance) + Number(s.saspay_balance || 0) + Number(s.bank_balance)).toLocaleString('fr-FR')} F</td>
        <td style="padding:10px; font-size:12px; color:#64748b;">${escapeHtml(s.admin_email || 'admin')}</td>
        <td style="padding:10px; font-size:12px; color:#64748b;">${escapeHtml(s.note || '')}</td>
      </tr>
    `).join('');
    
    res.send(page("Trésorerie", `
      <h1 style="text-align:center;">🏦 Trésorerie & Santé Financière</h1>
      <p style="text-align:center; color:#64748b; font-size:14px;">Mise à jour : ${snapshot.created_at ? new Date(snapshot.created_at).toLocaleString('fr-FR') : 'Jamais saisi'}</p>
      
      <!-- CARTE PRINCIPALE : DISPONIBLE RÉEL -->
      <div style="background:${availableBg}; padding:30px; border-radius:20px; text-align:center; border:3px solid ${availableColor}; margin:20px auto; max-width:800px;">
        <div style="font-size:14px; color:#475569; text-transform:uppercase; font-weight:bold; letter-spacing:1px;">💎 Disponible réel</div>
        <div style="font-size:56px; font-weight:900; color:${availableColor}; margin:10px 0;">
          ${disponible.toLocaleString('fr-FR')} FCFA
        </div>
        <div style="font-size:13px; color:#64748b;">
          = Trésorerie − Float − Provision impôts
        </div>
        ${disponible < 0 ? '<p style="color:#991b1b; font-weight:bold; margin-top:10px;">⚠️ ATTENTION : Disponible négatif. Ne retire rien pour le moment.</p>' : ''}
      </div>
      
      <!-- LES 4 INDICATEURS -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:15px; margin:20px auto; max-width:1000px;">
        <div style="background:#eff6ff; padding:20px; border-radius:12px; text-align:center;">
          <div style="font-size:12px; color:#64748b; text-transform:uppercase;">🏦 Trésorerie</div>
          <div style="font-size:28px; font-weight:900; color:#1e40af;">${tresorerie.toLocaleString('fr-FR')} F</div>
          <div style="font-size:11px; color:#64748b; margin-top:5px;">Kkiapay: ${Number(snapshot.kkiapay_balance).toLocaleString('fr-FR')} · Saspay: ${Number(snapshot.saspay_balance || 0).toLocaleString('fr-FR')} · Banque: ${Number(snapshot.bank_balance).toLocaleString('fr-FR')}</div>
        </div>
        
        <div style="background:#faf5ff; padding:20px; border-radius:12px; text-align:center;">
          <div style="font-size:12px; color:#64748b; text-transform:uppercase;">🧾 Float (dû aux pros)</div>
          <div style="font-size:28px; font-weight:900; color:#8b5cf6;">${float.toLocaleString('fr-FR')} F</div>
          <div style="font-size:11px; color:#64748b; margin-top:5px;">Soldes recharge + parrainage</div>
        </div>
        
        <div style="background:#f0fdf4; padding:20px; border-radius:12px; text-align:center;">
          <div style="font-size:12px; color:#64748b; text-transform:uppercase;">📈 CA du mois</div>
          <div style="font-size:28px; font-weight:900; color:#10b981;">${caMois.toLocaleString('fr-FR')} F</div>
          <div style="font-size:11px; color:#64748b; margin-top:5px;">Inscriptions + Agences + Abonnements + Promos + Dons</div>
        </div>
        
        <div style="background:#fef3c7; padding:20px; border-radius:12px; text-align:center;">
          <div style="font-size:12px; color:#64748b; text-transform:uppercase;">🏛️ Provision impôts (25%)</div>
          <div style="font-size:28px; font-weight:900; color:#d97706;">${provision.toLocaleString('fr-FR')} F</div>
          <div style="font-size:11px; color:#64748b; margin-top:5px;">À provisionner pour la DGI</div>
        </div>
      </div>
      
      ${revenueCard}${providerCard}
      <!-- FORMULAIRE MISE À JOUR TRÉSORERIE -->
      <div class="card" style="max-width:700px; margin:30px auto; background:#f8fafc;">
        <h3 style="margin-top:0;">💰 Mettre à jour ma trésorerie réelle</h3>
        <p style="font-size:13px; color:#64748b;">Saisissez les soldes actuels de vos comptes (Kkiapay + Saspay + Banque) pour que le calcul soit à jour.</p>
        
        <form method="POST" action="/admin/tresorerie/update">
          <input type="hidden" name="csrfToken" value="${escapeHtml(csrf)}">
          
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:15px;">
            <div>
              <label style="font-size:13px; font-weight:bold; display:block; margin-bottom:5px;">Solde Saspay (FCFA)</label>
              <input type="number" name="saspay_balance" min="0" step="1" value="${Number(snapshot.saspay_balance || 0)}" required style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; box-sizing:border-box;">
            </div>
            <div>
              <label style="font-size:13px; font-weight:bold; display:block; margin-bottom:5px;">Solde Kkiapay (FCFA)</label>
              <input type="number" name="kkiapay_balance" min="0" step="1" value="${Number(snapshot.kkiapay_balance)}" required style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1;">
            </div>
            <div>
              <label style="font-size:13px; font-weight:bold; display:block; margin-bottom:5px;">Solde Banque (FCFA)</label>
              <input type="number" name="bank_balance" min="0" step="1" value="${Number(snapshot.bank_balance)}" required style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1;">
            </div>
          </div>
          
          <label style="font-size:13px; font-weight:bold; display:block; margin-bottom:5px; margin-top:15px;">Note (optionnel)</label>
          <input type="text" name="note" maxlength="200" placeholder="Ex: Relevé du lundi matin" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1;">
          
          <button type="submit" class="button" style="margin-top:15px; width:100%;">💾 Enregistrer le relevé</button>
        </form>
      </div>
      
      <!-- CONTRÔLE DE COHÉRENCE -->
      <div class="card" style="max-width:700px; margin:20px auto; background:#eff6ff;">
        <h3 style="margin-top:0;">🔍 Contrôle de cohérence du journal</h3>
        <p style="font-size:13px; color:#64748b; margin-bottom:15px;">Vérification : le total des recharges − débits + parrainages doit correspondre au Float.</p>
        
        <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:10px; text-align:center;">
          <div>
            <div style="font-size:11px; color:#64748b;">Total recharges</div>
            <div style="font-size:18px; font-weight:bold; color:#10b981;">+${Number(consistencyCheck.rows[0].total_recharges).toLocaleString('fr-FR')} F</div>
          </div>
          <div>
            <div style="font-size:11px; color:#64748b;">Total débits</div>
            <div style="font-size:18px; font-weight:bold; color:#ef4444;">−${Number(consistencyCheck.rows[0].total_debits).toLocaleString('fr-FR')} F</div>
          </div>
          <div>
            <div style="font-size:11px; color:#64748b;">Total parrainages</div>
            <div style="font-size:18px; font-weight:bold; color:#8b5cf6;">+${Number(consistencyCheck.rows[0].total_parrainages).toLocaleString('fr-FR')} F</div>
          </div>
        </div>
      </div>
      
      <!-- HISTORIQUE SNAPSHOTS -->
      <div class="card" style="max-width:900px; margin:20px auto; overflow-x:auto;">
        <h3>📋 Historique des relevés</h3>
        ${snapRows ? `<table style="width:100%; border-collapse:collapse; font-size:13px; min-width:600px;">
          <thead><tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;">
            <th style="padding:10px; text-align:left;">Date</th>
            <th style="padding:10px; text-align:right;">Kkiapay</th>
            <th style="padding:10px; text-align:right;">Saspay</th>
            <th style="padding:10px; text-align:right;">Banque</th>
            <th style="padding:10px; text-align:right;">Total</th>
            <th style="padding:10px; text-align:left;">Par</th>
            <th style="padding:10px; text-align:left;">Note</th>
          </tr></thead>
          <tbody>${snapRows}</tbody>
        </table>` : '<p style="color:#64748b;">Aucun relevé enregistré pour le moment.</p>'}
      </div>
    `, null));
  } catch (e) {
    console.error("Erreur trésorerie:", e);
    res.status(500).send(page("Erreur", `<section class="card"><h2>Erreur</h2><p>Une erreur est survenue. Réessayez.</p></section>`, null));
  }
});

// --- MISE À JOUR DU RELEVÉ ---
router.post("/tresorerie/update", requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  try {
    const kkiapay = parseInt(req.body.kkiapay_balance, 10) || 0;
    const bank = parseInt(req.body.bank_balance, 10) || 0;
    const saspay = parseInt(req.body.saspay_balance, 10) || 0;
    const note = String(req.body.note || '').trim().slice(0, 200);
    
    await pool.query(
      `INSERT INTO treasury_snapshots (kkiapay_balance, saspay_balance, bank_balance, note, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [kkiapay, saspay, bank, note, req.adminSession.adminId || null]
    );
    
    await logAdminAction('treasury_updated', 'treasury', null, `[Par: ${req.adminSession.email}] Kkiapay: ${kkiapay} F · Saspay: ${saspay} F · Banque: ${bank} F · Note: ${note}`);
    
    res.redirect(303, '/admin/tresorerie');
  } catch (e) {
    console.error("Erreur update trésorerie:", e);
    res.redirect(303, '/admin/tresorerie');
  }
});

// RÉINITIALISATION PRO (Fallback admin)
// ==========================================
router.post('/pros/:id(\\d+)/reset-password', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const proId = parseInt(req.params.id, 10);
  await pool.query(`UPDATE professional_applications SET password_hash = NULL, password_enabled = false WHERE id = $1`, [proId]);
  await logAdminAction('pro_password_reset_admin', 'pro', proId, `[Par: ${req.adminSession.email}] Mot de passe supprimé (fallback)`);
  res.redirect(303, '/admin/pros/' + proId);
});

router.post('/pros/:id(\\d+)/reset-code', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const proId = parseInt(req.params.id, 10);
  const newCode = `TM${crypto.randomInt(10000000, 99999999)}`;
  await pool.query(`UPDATE professional_applications SET pro_code = $1 WHERE id = $2`, [newCode, proId]);
  await logAdminAction('pro_code_reset_admin', 'pro', proId, `[Par: ${req.adminSession.email}] Code Pro réinitialisé → ${newCode}`);
  res.redirect(303, '/admin/pros/' + proId);
});
  return router;
};
