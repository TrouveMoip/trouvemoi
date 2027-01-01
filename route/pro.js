const express = require('express');
const crypto = require('crypto');
const { debitWallet } = require('../wallet');

const { saspayBlock } = require('../saspay-widget');
module.exports = function(pool, page, getConnectedPro, escapeHtml, upload, uploadToCloudinary, clearRateLimit, takeRateLimit, setProCookie, clearProCookie, generateUniqueProCode, logAdminAction, OFFER_DURATION_DAYS, deleteFromCloudinary, cleanBeninPhone, APP_URL, sendSMS, verifyOTP, safeCoord, verifyKkiapayTransaction) {
  const router = express.Router();

  // ✅ VIGILE CSRF : vérifie le jeton sur tous les POST  
  async function verifyProCsrf(req, res, next) {
    if (req.method !== 'POST') return next();
    if (req.path === '/login' || req.path.endsWith('/logout') || req.path === '/reinitialiser' || req.path === '/verifier-code-pro' || req.path.startsWith('/api/')) return next();
    let cookieToken = null;
    for (const item of (req.headers.cookie || "").split(";")) {
      const [key, ...val] = item.trim().split("=");
      if (key === "tm_pro_csrf") cookieToken = val.join("=");
    }
    
    const submittedToken = (req.body && req.body.csrfToken) || String(req.query.csrfToken || "");
if (!cookieToken || !submittedToken || cookieToken !== submittedToken) {
    return res.status(403).send(page("Erreur de sécurité", "<section class='card' style='text-align:center;'><h1>🔒 Session expirée</h1><p>Pour votre sécurité, veuillez vous reconnecter.</p><a href='/mon-espace-pro' class='button'>Se reconnecter</a></section>", null));
    }
    next();
  }
   router.use(verifyProCsrf);
  router.post("/login", async (req, res) => {
    const ip = req.ip || "unknown"; const ipKey = `pro_login:ip:${ip}`;
    if (!(await takeRateLimit(ipKey, 30, 15 * 60 * 1000))) return res.status(429).send(page("Trop de tentatives", "<h1>⏳ Trop de tentatives</h1>", null));
    
    const code = String(req.body.pro_code || "").trim().toUpperCase();
    const codeKey = `pro_login:code:${code}`;
    if (!(await takeRateLimit(codeKey, 3, 15 * 60 * 1000))) return res.status(429).send(page("Trop de tentatives", "<h1>⏳ Trop de tentatives sur ce code</h1>", null));
    
    try {
        const result = await pool.query(`SELECT id, status, password_hash, password_enabled FROM professional_applications WHERE pro_code = $1`, [code]);      
      if (!result.rows.length) {
        await req.app.locals.logFailedLogin("pro", code, req);
        return res.status(401).send(page("Erreur", "<h2>Code pro incorrect.</h2><a href='/mon-espace-pro'>Réessayer</a>", null));
      }
      
      const pro = result.rows[0];

      if (pro.status === 'suspended') {
        return res.status(403).send(page("Compte suspendu", `
          <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;">
            <h1 style="color:#f59e0b;">⏸️ Compte suspendu</h1>
            <p style="margin-bottom:20px;">Votre compte professionnel a été suspendu par l'administration.</p>
            <p style="margin-bottom:20px; font-size:14px; color:#64748b;">Si vous pensez qu'il s'agit d'une erreur, veuillez contacter notre support.</p>
            <a href="/contact" class="button" style="width:100%;">📩 Contacter l'administration</a>
          </section>
        `, null));
      }
      // 🔐 Vérifier le mot de passe si activé
if (pro.password_enabled && pro.password_hash) {
  const password = String(req.body.password || '');
  if (!password) {
    return res.status(401).send(page("Erreur", "<h2>Mot de passe requis.</h2><a href='/mon-espace-pro'>Réessayer</a>", null));
  }
  const bcrypt = require('bcrypt');
  const valid = await bcrypt.compare(password, pro.password_hash);
  if (!valid) {
    await req.app.locals.logFailedLogin("pro", code, req);
    return res.status(401).send(page("Erreur", "<h2>Mot de passe incorrect.</h2><a href='/mon-espace-pro'>Réessayer</a>", null));
  }
}
      if (pro.status !== 'approved') {
        return res.status(403).send(page("Compte non actif", `
          <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;">
            <h1 style="color:#3b82f6;">⏳ Compte non actif</h1>
            <p style="margin-bottom:20px;">Votre dossier n'est pas encore approuvé par l'administration.</p>
            <a href="/suivi" class="button" style="width:100%;">Vérifier l'état de mon dossier</a>
          </section>
        `, null));
      }

      await clearRateLimit(codeKey); 

      const csrfToken = crypto.randomBytes(32).toString("hex");
      res.append("Set-Cookie", `tm_pro_csrf=${csrfToken}; ${process.env.NODE_ENV === "production" ? "Secure; " : ""}SameSite=Strict; Path=/; Max-Age=86400`);
      await setProCookie(res, pro.id);
      res.redirect(303, "/mon-espace-pro");
      
    } catch (error) { 
      res.redirect(303, "/mon-espace-pro"); 
    }
  });

router.post("/logout", async (req, res) => {
  try { await clearProCookie(req, res); } catch (e) {}
  res.redirect(303, "/mon-espace-pro");
});
  router.get("/", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.send(page("Espace pro", `
      <section class="card" style="max-width: 500px; margin: 40px auto;">
        <h1 style="text-align: center;">Espace pro</h1>
        <form action="/mon-espace-pro/login" method="POST">
  <label>Code pro</label>
  <input name="pro_code" id="login_pro_code" required maxlength="10" placeholder="TM12345678" style="text-transform:uppercase; text-align:center; font-size:20px;" oninput="checkPasswordField()">
  
  <div id="password_field" style="display:none;">
    <label>Mot de passe</label>
    <input name="password" type="password" id="login_password" placeholder="Votre mot de passe" style="text-align:center; font-size:16px;">
  </div>
  
  <button type="submit" style="width: 100%;">Se connecter</button>
</form>

<script>
  async function checkPasswordField() {
    const code = document.getElementById('login_pro_code').value.trim().toUpperCase();
    const field = document.getElementById('password_field');
    
    if (code.length < 10) {
      field.style.display = 'none';
      return;
    }
    
    try {
      const res = await fetch('/api/check-pro-password?code=' + encodeURIComponent(code));
      const data = await res.json();
      field.style.display = data.hasPassword ? 'block' : 'none';
      if (!data.hasPassword) document.getElementById('login_password').value = '';
    } catch (e) {
      field.style.display = 'none';
    }
  }
</script>
        <div style="text-align:center; margin-top:20px;">
          <a href="/mon-espace-pro/reinitialiser" style="color:#ef4444; font-size:14px; text-decoration:none;">🔐 Code perdu ?</a>
        </div>
      </section>
    `, null));

    let offers = [], gdprRequests = [], myReviews = [], withdrawals = [];
    let unreadMessagesCount = 0;
    let stats30 = { views: 0, phone: 0, wa: 0 }, stats90 = { views: 0, phone: 0, wa: 0 }, statsAll = { views: 0, phone: 0, wa: 0 };
    
    try {
      if (!proConnected.pro.referral_code) {
        const newRefCode = crypto.randomBytes(3).toString('hex');
        await pool.query(`UPDATE professional_applications SET referral_code = $1 WHERE id = $2`, [newRefCode, proConnected.pro.id]);
        proConnected.pro.referral_code = newRefCode;
      }

      offers = (await pool.query(`SELECT * FROM job_offers WHERE pro_id = $1 ORDER BY created_at DESC`, [proConnected.pro.id])).rows;
      gdprRequests = (await pool.query(`SELECT * FROM gdpr_requests WHERE pro_id = $1 ORDER BY created_at DESC LIMIT 20`, [proConnected.pro.id])).rows;
      myReviews = (await pool.query(`SELECT * FROM reviews WHERE pro_id = $1 AND status = 'approved' ORDER BY created_at DESC LIMIT 10`, [proConnected.pro.id])).rows;
      withdrawals = (await pool.query(`SELECT * FROM withdrawal_requests WHERE pro_id = $1 ORDER BY created_at DESC LIMIT 10`, [proConnected.pro.id])).rows;
      
      const unreadRes = await pool.query(`SELECT COUNT(*) FROM contact_messages WHERE pro_id = $1 AND pro_is_read = false`, [proConnected.pro.id]);
      unreadMessagesCount = Number(unreadRes.rows[0]?.count || 0);

      const s30 = await pool.query(`SELECT SUM(views) as v, SUM(phone_clicks) as p, SUM(wa_clicks) as w FROM pro_stats WHERE pro_id = $1 AND date >= CURRENT_DATE - INTERVAL '30 days'`, [proConnected.pro.id]);
      if (s30.rows.length) { stats30 = { views: Number(s30.rows[0].v || 0), phone: Number(s30.rows[0].p || 0), wa: Number(s30.rows[0].w || 0) }; }
      
      const s90 = await pool.query(`SELECT SUM(views) as v, SUM(phone_clicks) as p, SUM(wa_clicks) as w FROM pro_stats WHERE pro_id = $1 AND date >= CURRENT_DATE - INTERVAL '90 days'`, [proConnected.pro.id]);
      if (s90.rows.length) { stats90 = { views: Number(s90.rows[0].v || 0), phone: Number(s90.rows[0].p || 0), wa: Number(s90.rows[0].w || 0) }; }
      
      const sAll = await pool.query(`SELECT SUM(views) as v, SUM(phone_clicks) as p, SUM(wa_clicks) as w FROM pro_stats WHERE pro_id = $1`, [proConnected.pro.id]);
      if (sAll.rows.length) { statsAll = { views: Number(sAll.rows[0].v || 0), phone: Number(sAll.rows[0].p || 0), wa: Number(sAll.rows[0].w || 0) }; }
    } catch (error) { return res.status(500).send(page("Erreur", "<h2>Erreur technique.</h2>", proConnected)); }

    const pendingDeletion = gdprRequests.some(r => r.request_type === "deletion" && r.status === "pending");
    const isOnLeave = proConnected.pro.unavailable_until && new Date(proConnected.pro.unavailable_until) > new Date();
    const leaveStatus = isOnLeave ? `<span class="badge" style="background:#fee2e2;color:#991b1b;">En congés jusqu'au ${new Date(proConnected.pro.unavailable_until).toLocaleDateString("fr-FR")}</span>` : `<span class="badge" style="background:#d1fae5;color:#065f46;">Actif</span>`;
    let retraitAlert = "";

if (req.query.retrait === "demande") {
  retraitAlert = `
    <script>
      document.addEventListener("DOMContentLoaded", function() {
        Swal.fire({
          icon: 'success',
          title: 'Demande enregistrée !',
          text: "Votre demande de retrait a bien été enregistrée. Le délai de traitement est de 24 heures. Vous recevrez vos fonds sur votre compte Mobile Money.",
          confirmButtonText: 'Compris',
          confirmButtonColor: '#10b981'
        });
      });
    </script>
  `;
} else if (req.query.retrait === "min") {
  retraitAlert = `
    <script>
      document.addEventListener("DOMContentLoaded", function() {
        Swal.fire({
          icon: 'error',
          title: 'Montant trop faible',
          text: "Le montant minimum de retrait est de 1 000 FCFA.",
          confirmButtonText: 'OK',
          confirmButtonColor: '#ef4444'
        });
      });
    </script>
  `;
} else if (req.query.retrait === "solde") {
  retraitAlert = `
    <script>
      document.addEventListener("DOMContentLoaded", function() {
        Swal.fire({
          icon: 'error',
          title: 'Solde insuffisant',
          text: "Votre solde de parrainage est insuffisant pour ce retrait.",
          confirmButtonText: 'OK',
          confirmButtonColor: '#ef4444'
        });
      });
    </script>
  `;
} else if (req.query.retrait === "phone") {
  retraitAlert = `
    <script>
      document.addEventListener("DOMContentLoaded", function() {
        Swal.fire({
          icon: 'error',
          title: 'Numéro invalide',
          text: "Veuillez entrer un numéro Mobile Money valide (ex: 01XXXXXXXX).",
          confirmButtonText: 'OK',
          confirmButtonColor: '#ef4444'
        });
      });
    </script>
  `;
} else if (req.query.retrait === "erreur") {
  retraitAlert = `
    <script>
      document.addEventListener("DOMContentLoaded", function() {
        Swal.fire({
          icon: 'error',
          title: 'Erreur',
          text: "Une erreur est survenue. Veuillez réessayer.",
          confirmButtonText: 'OK',
          confirmButtonColor: '#ef4444'
        });
      });
    </script>
  `;
}
    res.send(page("Espace pro", `
      ${retraitAlert}
      ${proConnected.pro.subscription_status === 'expired' ? `
        <div class="alert alert-animated" style="text-align:center; margin-bottom:20px;">
          ⚠️ Votre abonnement a expiré. Votre profil et vos agences ne sont plus visibles.
          <br><a href="/mon-espace-pro/payer-abonnement" class="button danger" style="margin-top:10px;">Payer mon abonnement pour réactiver</a>
        </div>
      ` : `
        <div class="alert alert-success" style="text-align:center; margin-bottom:20px;">
          ✅ Abonnement actif jusqu'au ${proConnected.pro.subscription_expires_at ? new Date(proConnected.pro.subscription_expires_at).toLocaleDateString("fr-FR") : "prochain paiement"}.
        </div>
      `}

      <div class="card" style="background: linear-gradient(135deg, #1e3a8a 0%, #3b82f6 100%); color: white; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:20px;">
        <div><h2 style="color:white; margin:0;">Bonjour ${escapeHtml(proConnected.pro.company_name || proConnected.pro.full_name)} 👋</h2></div>
        <div style="background:rgba(255,255,255,0.15); padding:12px 24px; border-radius:12px; text-align:center;">
          <div style="font-size:11px; text-transform:uppercase; letter-spacing:1px;">Votre code pro</div>
        <div style="display:flex; align-items:center; justify-content:center; gap:10px;">
  <span id="pro-code-text" data-code="${escapeHtml(proConnected.code)}" style="font-size:28px; font-weight:800; font-family:monospace; letter-spacing:2px;">••••••••••</span>
  <button type="button" aria-label="Afficher ou masquer le code" onclick="var s=document.getElementById('pro-code-text'); var h=s.dataset.shown!=='1'; s.textContent=h?s.dataset.code:'••••••••••'; s.dataset.shown=h?'1':'0'; this.textContent=h?'🙈':'👁️';" style="margin:0; padding:6px 10px; background:rgba(255,255,255,0.2);">👁️</button>
</div>
        </div>
      </div>
      <div style="background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); padding: 20px; border-radius: 16px; margin-bottom: 24px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 15px; box-shadow: 0 10px 15px -3px rgba(245, 158, 11, 0.3);">
  <div>
    <h3 style="color: white; margin: 0 0 5px 0; font-size: 20px;">🔥 Boostez votre activité !</h3>
    <p style="color: #fef3c7; margin: 0; font-size: 14px;">Lancez une promotion pour apparaître en haut de la page d'accueil.</p>
  </div>
  <a href="/mon-espace-pro/promotions" style="background: white; color: #d97706; padding: 12px 24px; border-radius: 10px; font-weight: bold; text-decoration: none; white-space: nowrap; font-size: 15px; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
    Créer une promo ➔
  </a>
</div>
      <div style="display:flex; gap:16px; align-items:center; background:#f8fafc; border:1px solid #e2e8f0; border-radius:16px; padding:16px; margin-bottom:24px; flex-wrap:wrap;">
        <img src="/pro/${proConnected.pro.id}/qr.png" alt="QR code de mon profil" width="110" height="110" style="border-radius:8px; background:#fff; padding:4px;">
        <div style="flex:1; min-width:200px;">
          <div style="font-weight:800; color:#1e3a8a;">📱 Mon QR code</div>
          <div style="font-size:13px; color:#64748b; margin:4px 0 8px;">Vos clients le scannent et arrivent directement sur votre profil public.</div>
          <a href="/pro/${proConnected.pro.id}/qr.png?download=1" style="display:inline-block; background:#1e3a8a; color:#fff; padding:8px 14px; border-radius:8px; text-decoration:none; font-weight:700; font-size:13px;">⬇️ Télécharger</a>
          <a href="/pro/${proConnected.pro.id}" style="display:inline-block; background:#e2e8f0; color:#1e293b; padding:8px 14px; border-radius:8px; text-decoration:none; font-weight:700; font-size:13px;">Mon profil public</a>
          ${proConnected.pro.personal_code ? `<div style="font-size:12px; color:#64748b; margin-top:8px;">🆔 Votre ID personnel : <strong>${escapeHtml(proConnected.pro.personal_code)}</strong> (visible uniquement par vous et les administrateurs)</div>` : ""}
        </div>
      </div>
      <div style="display:flex; gap:10px; margin-bottom:24px; flex-wrap:wrap;">
  <a class="button" href="/publier-emploi">📢 Publier une offre</a>
  <a class="button" href="/mon-espace-pro/solde" style="background: #10b981; color: white; font-weight: bold;">💰 Mon Solde</a>
  <a class="button" href="/mon-espace-pro/agences" style="background: #dbeafe; color: #1e40af;">📋 Mes agences</a>
  <a class="button" href="/mon-espace-pro/agences/ajouter" style="background: #8b5cf6;">🏢 Ajouter une agence ou un métier</a>
  <a class="button" href="/mon-espace-pro/securite" style="background: #f59e0b; color: white; font-weight: bold;">🔐 Sécurité</a>
  <form action="/mon-espace-pro/logout" method="POST" style="display:inline; margin-left:auto;"><button class="danger" type="submit">Déconnexion</button></form>
</div>
      
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap:20px;">
        <section class="card">
          <h2 style="font-size:20px; margin-bottom:16px;">Mes infos</h2>
          <p><span class="label">Nom :</span> ${escapeHtml(proConnected.pro.full_name)}</p>
          <p><span class="label">Profession :</span> ${escapeHtml(proConnected.pro.profession)}</p>
          <p><span class="label">Ville :</span> ${escapeHtml(proConnected.pro.city)}</p>
          <p><span class="label">Statut :</span> ${leaveStatus}</p>

          <div style="margin-top: 20px; padding: 16px; background: #f8fafc; border-radius: 12px; border: 1px solid #e2e8f0;">
            <p style="font-weight: bold; margin-bottom: 12px; font-size:14px; color:#1e40af;">📊 Statistiques (30 derniers jours)</p>
            <div style="display:flex; justify-content:space-between; font-size:13px; margin-bottom:6px;"><span>Vues du profil :</span> <strong>${stats30.views}</strong></div>
            <div style="display:flex; justify-content:space-between; font-size:13px; margin-bottom:6px;"><span>Clics "Appeler" :</span> <strong>${stats30.phone}</strong></div>
            <div style="display:flex; justify-content:space-between; font-size:13px;"><span>Clics "WhatsApp" :</span> <strong>${stats30.wa}</strong></div>
          </div>

          <div style="margin-top: 16px; padding: 16px; background: #fffbeb; border-radius: 12px; border: 1px solid #fde68a;">
            <form action="/mon-espace-pro/conges" method="POST" style="margin:0;">
              <label style="margin-top:0; font-size:12px;">M'absent jusqu'au :</label>
              <input type="date" name="unavailable_until" value="${proConnected.pro.unavailable_until ? new Date(proConnected.pro.unavailable_until).toISOString().split('T')[0] : ''}" style="padding:8px; margin-bottom:8px;">
              <button type="submit" class="warning" style="width: 100%; padding:8px; font-size:13px; border-radius:8px;">Enregistrer congés</button>
            </form>
          </div>

          <div class="actions" style="margin-top:20px; display:grid; grid-template-columns: 1fr 1fr; gap:8px;">
            <a class="button secondary" href="/mon-espace-pro/modifier-profil">✏️ Modifier profil</a>
            <a class="button secondary" href="/mon-espace-pro/modifier-telephone">👁️ Visibilité</a>
            <a class="button secondary" href="/mon-espace-pro/modifier-photo">📷 Photo de profil</a>
            <a class="button secondary" href="/mon-espace-pro/modifier-galerie">🛍️ Catalogue</a>
            <a class="button secondary" href="/mon-espace-pro/modifier-horaires">🕒 Mes horaires</a>
            <a class="button secondary" href="/mon-espace-pro/mes-avis">⭐ Mes Avis</a>
            <a class="button secondary" href="/mon-espace-pro/demandes" style="position:relative;">🔴 Demandes en direct <span id="direct-badge" style="display:none; background:#dc2626; color:#fff; border-radius:999px; padding:1px 8px; font-size:12px; margin-left:6px;"></span></a>
            <script>fetch("/api/mon-espace-pro/demandes/feed",{cache:"no-store"}).then(function(x){return x.json();}).then(function(d){var b=document.getElementById("direct-badge");if(b&&d.count>0){b.textContent=d.count;b.style.display="inline-block";}}).catch(function(){});</script>
            <a class="button secondary" href="/mon-espace-pro/mes-messages" style="position:relative;">
              📩 Mes Messages
              ${unreadMessagesCount > 0 ? `<span style="position:absolute; top:-5px; right:-5px; background:red; color:white; border-radius:50%; padding:2px 6px; font-size:10px; font-weight:bold;">${unreadMessagesCount}</span>` : ""}
            </a>
          </div>
        </section>
        
        <section class="card">
          <h2 style="font-size:20px; margin-bottom:16px;">🎁 Parrainage</h2>
          <p style="font-size: 14px; margin-bottom: 12px;">Invitez un pro et gagnez <strong>100 FCFA</strong> dès qu'il paie son inscription.</p>
          
          <div style="background: white; padding: 12px; border-radius: 8px; margin-bottom: 12px; border:1px solid #e5e7eb;">
            <p style="font-size: 12px; color: #6b7280; margin-bottom: 4px;">Votre code de parrainage :</p>
            <div style="font-size: 24px; font-weight: 800; font-family: monospace; color: #059669;">${proConnected.pro.referral_code || 'En attente...'}</div>
          </div>

          <div style="background: white; padding: 12px; border-radius: 8px; margin-bottom: 12px; border:1px solid #e5e7eb;">
            <p style="font-size: 12px; color: #6b7280; margin-bottom: 4px;">Votre lien de parrainage :</p>
            <div style="display: flex; gap: 8px;">
              <input id="referral-link" readonly value="${APP_URL}/devenir-professionnel?ref=${proConnected.pro.referral_code || ''}" style="width:100%; padding:8px; font-size:12px; background:#f9fafb; border:1px solid #e5e7eb; border-radius:6px;">
              <button type="button" onclick="copyRefLink()" style="margin:0; padding:8px 12px; font-size:12px; border-radius:6px; background:#10b981; color:white; white-space:nowrap;">📋 Copier</button>
            </div>
          </div>

          <div style="background: white; padding: 12px; border-radius: 8px; text-align: center; margin-bottom: 12px; border:1px solid #e5e7eb;">
            <div style="font-size: 12px; color: #6b7280; text-transform: uppercase;">Solde disponible</div>
            <div style="font-size: 28px; font-weight: 800; color: #059669;">${proConnected.pro.referral_balance || 0} FCFA</div>
          </div>

          <div style="background:#f0fdf4; padding:15px; border-radius:10px; text-align:center; border:1px solid #10b981;">
  <p style="margin:0; font-size:13px; color:#065f46;">💡 Votre solde de parrainage est utilisable directement depuis votre portefeuille.</p>
  <a href="/mon-espace-pro/solde" class="button" style="background:#10b981; margin-top:10px; display:inline-block;">💰 Voir mon solde</a>
</div>
        </section>
      </div>
      
      <section class="card" style="margin-top:20px;">
        <h2 style="font-size:20px; margin-bottom:16px;">Mes offres (${offers.length})</h2>
        ${offers.length > 0 ? offers.map(offer => `
          <article class="card" style="box-shadow:none; border:1px solid #e5e7eb; margin-bottom:16px;">
            <h2 style="font-size:18px;">${escapeHtml(offer.job_title)}</h2>
            <p><span class="badge badge-${offer.status}">${offer.status}</span></p>
            <div class="actions" style="margin-top:10px; display:flex; gap:8px; flex-wrap:wrap;">
              ${offer.status === "approved" ? `<form action="/mon-espace-pro/offre/${offer.id}/close" method="POST" style="margin:0;"><button class="warning" type="submit" style="padding:6px 12px; font-size:12px;">🔒 Cloturer</button></form>` : ""}
              ${offer.status === "closed" ? `<form action="/mon-espace-pro/offre/${offer.id}/reopen" method="POST" style="margin:0;"><button class="success" type="submit" style="padding:6px 12px; font-size:12px;">🔓 Rouvrir</button></form>` : ""}
              <a class="button secondary" href="/mon-espace-pro/offre/${offer.id}/modifier" style="padding:6px 12px; font-size:12px; margin:0;">✏️ Modifier</a>
              <form action="/mon-espace-pro/offre/${offer.id}/supprimer" method="POST" style="margin:0;"><button class="danger" type="submit" style="padding:6px 12px; font-size:12px;">🗑️ Supprimer</button></form>
            </div>
          </article>
        `).join("") : `<p class="muted">Aucune offre.</p>`}
      </section>

      <section class="card" style="margin-top:20px;">
        <h2 style="font-size:20px; margin-bottom:16px;">RGPD & Confidentialité</h2>
        <div class="actions" style="display:flex; gap:10px; flex-wrap:wrap;">
          <a class="button secondary" href="/mon-espace-pro/mes-donnees">📥 Télécharger mes données</a>
          
          ${pendingDeletion ? `
            <div class="alert alert-warning" style="width:100%; margin:0 0 10px 0; text-align:left;">
              <strong>⚠️ Suppression en attente :</strong> Votre compte est en cours de suppression. Vous pouvez encore annuler.
            </div>
            <form action="/mon-espace-pro/annuler-suppression" method="POST" style="display:inline; margin:0;">
              <button class="warning" type="submit">↩️ Annuler la suppression</button>
            </form>
          ` : `
            <form action="/mon-espace-pro/demande-suppression" method="POST" style="display:inline; margin:0;">
              <button class="danger" type="submit" onclick="return confirm('⚠️ Êtes-vous sûr de vouloir supprimer définitivement votre compte ?')">🗑️ Supprimer mon compte</button>
            </form>
          `}
        </div>
      </section>

      <script>
        function copyRefLink() {
          const copyText = document.getElementById("referral-link");
          copyText.select();
          copyText.setSelectionRange(0, 99999);
          navigator.clipboard.writeText(copyText.value).then(function() {
            alert("✅ Lien copié ! Vous pouvez le coller sur WhatsApp.");
          }).catch(function() {
            alert("❌ Impossible de copier. Veuillez le faire manuellement.");
          });
        }
      </script>
    `, proConnected));
  });

  router.post("/conges", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    await pool.query(`UPDATE professional_applications SET unavailable_until = $1 WHERE id = $2`, [req.body.unavailable_until ? new Date(req.body.unavailable_until) : null, proConnected.pro.id]);
    res.redirect(303, "/mon-espace-pro");
  });

  router.get("/modifier-profil", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    res.send(page("Modifier Profil", `
      <section class="card" style="max-width: 600px; margin: 40px auto;">
        <h1 style="text-align:center; font-size:24px;">✏️ Modifier mon profil</h1>
        <form action="/mon-espace-pro/modifier-profil" method="POST" style="margin-top:24px;">
          <h3 style="margin-bottom:12px;">Identité et contact</h3>
          <label>Nom et prénom *</label>
          <input name="full_name" required minlength="2" maxlength="150" value="${escapeHtml(proConnected.pro.full_name)}">
          <label>Nom de l'entreprise (Modifiable)</label>
          <input name="company_name" maxlength="200" value="${escapeHtml(proConnected.pro.company_name || '')}">
           <label>Description de mes services</label>
          <textarea name="service_description" rows="5" required maxlength="3000">${escapeHtml(proConnected.pro.service_description || '')}</textarea>
          
          <label>Téléphone *</label>
          <input name="phone" id="phone-input" type="tel" required maxlength="30" pattern="01[0-9]{8}" value="${escapeHtml(proConnected.pro.phone)}">

          <div style="background:#eff6ff; padding:16px; border-radius:12px; margin-bottom:16px; border:1px solid #bfdbfe;">
            <label style="margin-top:0; color:#1e3a8a; font-weight:bold;">Vérification du numéro (Obligatoire pour changer)</label>
            <div id="tm-captcha" style="margin-bottom:10px;"></div>
            <script src="/captcha.js"></script>
            <div style="display:flex; gap:10px; margin-bottom:10px;">
              <button type="button" onclick="demanderCode()" style="margin-bottom:0; padding: 12px 20px; white-space: nowrap; background: #3b82f6; color: white; border: none; border-radius: 8px; cursor: pointer; font-weight:bold; width:100%;">📩 Recevoir le code par SMS</button>
            </div>
            <div id="otp-block" style="display:none;">
              <input name="otp_code" id="otp-code" placeholder="Entrez le code SMS" required style="margin-bottom:0;">
            </div>
          </div>
          
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
            <div><label>Préférence de contact</label><select name="contact_preference"><option value="whatsapp" ${proConnected.pro.contact_preference === 'whatsapp' ? 'selected' : ''}>WhatsApp</option><option value="email" ${proConnected.pro.contact_preference === 'email' ? 'selected' : ''}>E-mail</option></select></div>
            <div><label>Numéro WhatsApp</label><input name="whatsapp_number" type="tel" maxlength="30" pattern="01[0-9]{8}" value="${escapeHtml(proConnected.pro.whatsapp_number || '')}"></div>
          </div>
          <label>E-mail</label>
          <input name="contact_email" type="email" maxlength="254" value="${escapeHtml(proConnected.pro.contact_email || '')}">
          
          <h3 style="margin-top:24px; margin-bottom:12px; border-top:1px solid #e5e7eb; padding-top:20px;">📍 Localisation (si vous avez un local)</h3>
          
          <label>Adresse exacte / Point de repère</label>
          <input name="adresse_exacte" maxlength="200" value="${escapeHtml(proConnected.pro.adresse_exacte || '')}" placeholder="Ex: Carrefour Ste Rita">
          
          <input type="hidden" name="latitude" id="latitude" value="${proConnected.pro.latitude || ''}">
          <input type="hidden" name="longitude" id="longitude" value="${proConnected.pro.longitude || ''}">
          
          <button type="button" onclick="getLocation()" style="background:#3b82f6; width:100%; border-radius:12px; margin-bottom:10px; color:white; border:none; padding:10px; cursor:pointer;">📍 Mettre à jour ma position GPS</button>
          <p id="gps-status" style="text-align:center; color:#2563eb; font-weight:bold; font-size:13px;"></p>
          
          <div style="text-align:center; margin-top:30px;"><button type="submit" class="success" style="width:100%; padding:16px;">💾 Enregistrer les modifications</button></div>
        </form>
        <p style="text-align:center; margin-top:20px;"><a href="/mon-espace-pro" style="color:#6b7280;">← Retour</a></p>
      </section>
      <script>
        async function demanderCode() {
          const phoneInput = document.getElementById('phone-input');
          const phone = phoneInput.value;
          if (!phone || !/^01[0-9]{8}$/.test(phone)) { alert("Entrez un numéro valide (ex: 01XXXXXXXX)"); return; }
          
         const captcha = tmCaptchaToken();
        if (!captcha) { alert("Cochez la case « Je ne suis pas un robot »."); return; }

         const btn = event.target;
         btn.innerText = "Envoi..."; btn.disabled = true;
          
          try {
            const res = await fetch('/api/send-otp', {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ phone: phone, recaptcha: captcha })
            });
            const data = await res.json();
            if (data.ok) {
              alert("✅ Code envoyé ! Vérifiez vos SMS.");
              document.getElementById('otp-block').style.display = 'block';
              btn.innerText = "Renvoyer";
            } else {
              alert(data.error || "Erreur d'envoi.");
              btn.innerText = "Recevoir";
            }
          } catch(e) {
            alert("Erreur réseau.");
            btn.innerText = "Recevoir";
          }
          tmCaptchaReset();
  btn.disabled = false;
}

function getLocation() {
          const status = document.getElementById('gps-status');
          status.innerText = "Récupération...";
          navigator.geolocation.getCurrentPosition(
            (position) => {
              document.getElementById('latitude').value = position.coords.latitude;
              document.getElementById('longitude').value = position.coords.longitude;
              status.innerText = "✅ Position GPS mise à jour !";
            },
            () => { status.innerText = "❌ Impossible de vous localiser."; }
          );
        }
      </script>
    `, proConnected));
  });

  router.post("/modifier-profil", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const { company_name, phone, contact_email, contact_preference, whatsapp_number } = req.body;
    const cleanPhone = cleanBeninPhone(phone);
    const otpCode = String(req.body.otp_code || "").trim();

    if (cleanPhone !== proConnected.pro.phone) {
      const codeValide = await verifyOTP(cleanPhone, otpCode);
      if (!codeValide) {
        return res.status(400).send(page("Erreur", "<h2>Code SMS invalide ou expiré. Vous ne pouvez pas changer de numéro sans le vérifier.</h2><a href='/mon-espace-pro/modifier-profil'>Retour</a>", proConnected));
      }
    }
    if (!cleanPhone) return res.status(400).send(page("Erreur", "<h2>Téléphone invalide.</h2>", proConnected));
    const cleanWhatsapp = whatsapp_number ? cleanBeninPhone(whatsapp_number) : null;
    const email = String(contact_email || "").trim().slice(0, 254);
    const fullName = String(req.body.full_name || "").trim().replace(/\s+/g, " ").slice(0, 150);
    if (fullName.length < 2) return res.status(400).send(page("Erreur", "<h2>Le nom et prénom est obligatoire.</h2><a href='/mon-espace-pro/modifier-profil'>Retour</a>", proConnected));
    const description = String(req.body.service_description || "").trim().slice(0, 3000);
    if (description.length < 10) return res.status(400).send(page("Erreur", "<h2>Description trop courte (10 caractères minimum).</h2><a href='/mon-espace-pro/modifier-profil'>Retour</a>", proConnected));
    const preference = ["whatsapp", "email"].includes(contact_preference) ? contact_preference : "whatsapp";
    
    await pool.query(`UPDATE professional_applications SET full_name = $11, service_description = $10, company_name = $1, phone = $2, contact_email = $3, contact_preference = $4, whatsapp_number = $5, adresse_exacte = $6, latitude = $7, longitude = $8, updated_at = NOW() WHERE id = $9`, 
    [company_name || null, cleanPhone, email || null, preference, cleanWhatsapp, req.body.adresse_exacte || null, safeCoord(req.body.latitude, 90), safeCoord(req.body.longitude, 180), proConnected.pro.id,description,fullName]);
    if (fullName !== proConnected.pro.full_name) await logAdminAction('pro_name_changed', 'pro', proConnected.pro.id, `Nom modifié par le pro : « ${proConnected.pro.full_name} » → « ${fullName} »`);
    res.redirect(303, "/mon-espace-pro");
  });

  router.get("/mes-donnees", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    try {
      const offersResult = await pool.query(`SELECT * FROM job_offers WHERE pro_id = $1`, [proConnected.pro.id]);
      const gdprResult = await pool.query(`SELECT * FROM gdpr_requests WHERE pro_id = $1`, [proConnected.pro.id]);
      const reviewsResult = await pool.query(`SELECT * FROM reviews WHERE pro_id = $1`, [proConnected.pro.id]);
      const agenciesResult = await pool.query(`SELECT * FROM agencies WHERE parent_pro_id = $1`, [proConnected.pro.id]);
      const withdrawalsResult = await pool.query(`SELECT * FROM withdrawal_requests WHERE pro_id = $1`, [proConnected.pro.id]);
      const statsResult = await pool.query(`SELECT * FROM pro_stats WHERE pro_id = $1`, [proConnected.pro.id]);

      const exportData = { 
        utilisateur: proConnected.pro, 
        offres: offersResult.rows, 
        demandes_rgpd: gdprResult.rows, 
        avis: reviewsResult.rows, 
        agences: agenciesResult.rows,
        retraits: withdrawalsResult.rows,
        statistiques_quotidiennes: statsResult.rows
      };
      res.setHeader("Content-Type", "application/json"); 
      res.setHeader("Content-Disposition", `attachment; filename="trouvemoi-${proConnected.code}.json"`); 
      res.send(JSON.stringify(exportData, null, 2));
    } catch (e) { res.status(500).send("Erreur."); }
  });

  router.post("/demande-suppression", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const existing = await pool.query(`SELECT id FROM gdpr_requests WHERE pro_id = $1 AND request_type = 'deletion' AND status = 'pending' LIMIT 1`, [proConnected.pro.id]);
    if (existing.rows.length) return res.send(page("Déjà demandé", "<h1>Déjà en cours</h1>", proConnected));
    await pool.query(`INSERT INTO gdpr_requests (pro_id, request_type, status, message) VALUES ($1, 'deletion', 'pending', $2)`, [proConnected.pro.id, "Demande pro"]);
    await logAdminAction("gdpr_deletion_requested", "pro", proConnected.pro.id, "Demande de suppression de compte");
    res.redirect(303, "/mon-espace-pro");
  });

  router.post("/annuler-suppression", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    await pool.query(`UPDATE gdpr_requests SET status = 'rejected', processed_at = NOW() WHERE pro_id = $1 AND request_type = 'deletion' AND status = 'pending'`, [proConnected.pro.id]);
    res.redirect(303, "/mon-espace-pro");
  });

  router.get("/modifier-photo", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    res.send(page("Photo de profil", `<section class="card" style="max-width: 500px; margin: 40px auto;"><h1 style="text-align:center;">📷 Photo de profil</h1><form action="/mon-espace-pro/modifier-photo" method="POST" enctype="multipart/form-data"><input name="photo_activite" type="file" accept="image/*" required><button type="submit" style="width:100%; margin-top:10px;">📤 Enregistrer</button></form><p style="text-align:center; margin-top:24px;"><a href="/mon-espace-pro">← Retour</a></p></section>`, proConnected));
  });

  router.post("/modifier-photo", upload.single("photo_activite"), async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected || !req.file) return res.redirect(303, "/mon-espace-pro/modifier-photo");
    const photoKey = `photo_main_limit:${proConnected.pro.id}`;
    if (!(await takeRateLimit(photoKey, 2, 7 * 24 * 60 * 60 * 1000))) return res.status(429).send(page("Limite atteinte", "<h1>⏳ 2 fois par semaine maximum.</h1>", proConnected));
    try {
      const result = await uploadToCloudinary(req.file.buffer, "trouvemoi/activites", `activite_${proConnected.pro.id}_${Date.now()}`);
      if (proConnected.pro.photo_activite_url) await deleteFromCloudinary(proConnected.pro.photo_activite_url);
      await pool.query(`UPDATE professional_applications SET photo_activite_url = $1 WHERE id = $2`, [result.secure_url, proConnected.pro.id]);
      res.redirect(303, "/mon-espace-pro");
    } catch (e) { await clearRateLimit(photoKey); res.redirect(303, "/mon-espace-pro/modifier-photo"); }
  });

  router.get("/modifier-galerie", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const pro = proConnected.pro;
    const inp = "width:100%; box-sizing:border-box; padding:10px; border:1px solid #cbd5e1; border-radius:8px; margin:0 0 8px; font-size:14px;";
    const blocks = [1, 2, 3, 4, 5].map(n => {
      const img = pro["photo_galerie_" + n];
      const name = pro["photo_galerie_" + n + "_name"] || "";
      const desc = pro["photo_galerie_" + n + "_desc"] || "";
      const price = pro["photo_galerie_" + n + "_price"];
      return `<div style="background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:16px; margin-bottom:16px; box-shadow:0 2px 8px rgba(15,23,42,.05);">
        <div style="display:flex; align-items:center; gap:12px; margin-bottom:12px;">
          <div style="width:34px; height:34px; border-radius:50%; background:#1e3a8a; color:#fff; font-weight:bold; display:flex; align-items:center; justify-content:center; flex:none;">${n}</div>
          <strong style="color:#1e3a8a;">Produit ${n}</strong>
        </div>
        ${img ? `<img src="${escapeHtml(img)}" alt="" style="width:100%; max-height:180px; object-fit:cover; border-radius:10px; margin-bottom:10px;">` : ""}
        <input type="file" name="photo${n}" accept="image/*" style="${inp}">
        <input type="text" name="name${n}" maxlength="80" placeholder="Nom du produit" value="${escapeHtml(name)}" style="${inp}">
        <textarea name="desc${n}" maxlength="150" rows="2" placeholder="Description du produit" style="${inp} resize:vertical;">${escapeHtml(desc)}</textarea>
        <div style="display:flex; align-items:center; gap:8px;">
          <input type="number" name="price${n}" min="0" max="100000000" step="1" placeholder="Prix" value="${price != null ? Number(price) : ""}" style="${inp} margin:0; flex:1;">
          <span style="font-weight:bold; color:#475569;">FCFA</span>
        </div>
        ${(img || name) ? `<label style="display:block; margin-top:10px; font-size:13px; color:#b91c1c; cursor:pointer;"><input type="checkbox" name="remove${n}" value="1"> Retirer ce produit du catalogue</label>` : ""}
      </div>`;
    }).join("");
    res.send(page("Catalogue", `<section class="card" style="max-width: 640px; margin: 40px auto;">
      <h1 style="margin-top:0;">🛍️ Mon catalogue</h1>
      <p style="color:#64748b; margin-top:0;">Présentez jusqu'à 5 produits ou services : photo, nom, description et prix.</p>
      <form action="/mon-espace-pro/modifier-galerie" method="POST" enctype="multipart/form-data">${blocks}
        <button type="submit" style="width:100%; padding:14px; font-size:16px; font-weight:bold;">Enregistrer le catalogue</button>
      </form>
      <p style="text-align:center; margin-top:24px;"><a href="/mon-espace-pro">← Retour</a></p></section>`, proConnected));
  });

  router.post("/modifier-galerie", upload.fields([1,2,3,4,5].map(n => ({ name: 'photo' + n, maxCount: 1 }))), async (req, res) => {
  const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
  const galleryKey = `gallery_limit:${proConnected.pro.id}`;
  if (!(await takeRateLimit(galleryKey, 20, 24 * 60 * 60 * 1000))) return res.status(429).send(page("Limite atteinte", "<h1>⏳ Trop de modifications aujourd'hui. Réessayez demain.</h1>", proConnected));

  try {
    const files = req.files || {};
    const sets = [];
    const vals = [];
    for (const n of [1,2,3,4,5]) {
      const remove = req.body["remove" + n] === "1";
      let url = remove ? null : (proConnected.pro["photo_galerie_" + n] || null);
      if (!remove && files["photo" + n]?.[0]) {
        const r = await uploadToCloudinary(files["photo" + n][0].buffer, "trouvemoi/galeries", `galerie_${proConnected.pro.id}_${n}_${Date.now()}`);
        url = r.secure_url;
      }
      const name = remove ? null : (String(req.body["name" + n] || "").trim().slice(0, 80) || null);
      const desc = remove ? null : (String(req.body["desc" + n] || "").trim().slice(0, 150) || null);
      const rawPrice = String(req.body["price" + n] || "").trim();
      const priceNum = parseInt(rawPrice, 10);
      const price = remove || !rawPrice || !Number.isFinite(priceNum) || priceNum < 0 ? null : Math.min(priceNum, 100000000);
      for (const [col, v] of [["", url], ["_desc", desc], ["_name", name], ["_price", price]]) {
        vals.push(v);
        sets.push(`photo_galerie_${n}${col} = $${vals.length}`);
      }
    }
    vals.push(proConnected.pro.id);
    await pool.query(`UPDATE professional_applications SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);

    res.redirect(303, "/mon-espace-pro");
  } catch (e) {
    console.error("Erreur upload catalogue:", e);
    await clearRateLimit(galleryKey);
    res.redirect(303, "/mon-espace-pro/modifier-galerie");
  }
});

  // --- HORAIRES D'OUVERTURE ---
  const JOURS_HORAIRES = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
  router.get("/modifier-horaires", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    let h = {}; try { h = JSON.parse(proConnected.pro.horaires_json || "{}") || {}; } catch (e) { h = {}; }
    const rows = JOURS_HORAIRES.map(j => {
      const open = !!(h[j] && h[j].o && h[j].f);
      return `<div style="display:flex; align-items:center; gap:10px; padding:12px 0; border-bottom:1px solid #e2e8f0; flex-wrap:wrap;">
        <label style="width:110px; font-weight:700; text-transform:capitalize; margin:0; color:#334155;"><input type="checkbox" name="open_${j}" value="1" ${open ? "checked" : ""} style="width:auto; margin-right:8px;">${j}</label>
        <input type="time" name="o_${j}" value="${open ? escapeHtml(h[j].o) : "08:00"}" style="width:120px; margin:0;">
        <span style="color:#94a3b8;">à</span>
        <input type="time" name="f_${j}" value="${open ? escapeHtml(h[j].f) : "18:00"}" style="width:120px; margin:0;">
      </div>`;
    }).join("");
    res.send(page("Mes horaires", `<section class="card" style="max-width:640px; margin:40px auto;">
      <h1 style="margin-top:0;">🕒 Mes horaires d'ouverture</h1>
      <p style="color:#64748b;">Cochez les jours d'ouverture et indiquez vos heures. Votre profil affichera automatiquement « Ouvert » ou « Fermé » selon l'heure actuelle (heure du Bénin).</p>
      <form action="/mon-espace-pro/modifier-horaires" method="POST">${rows}
        <button type="submit" style="width:100%; margin-top:20px; padding:14px; font-weight:bold;">Enregistrer mes horaires</button>
      </form>
      <p style="text-align:center; margin-top:24px;"><a href="/mon-espace-pro">← Retour</a></p></section>`, proConnected));
  });

  router.post("/modifier-horaires", async (req, res) => {
    const proConnected = await getConnectedPro(req); if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
    const h = {};
    for (const j of JOURS_HORAIRES) {
      if (req.body["open_" + j] === "1") {
        const o = String(req.body["o_" + j] || ""), f = String(req.body["f_" + j] || "");
        if (timeRe.test(o) && timeRe.test(f) && o < f) h[j] = { o, f };
      }
    }
    try {
      await pool.query(`UPDATE professional_applications SET horaires_json = $1 WHERE id = $2`, [Object.keys(h).length ? JSON.stringify(h) : null, proConnected.pro.id]);
    } catch (e) { console.error("[HORAIRES]", e.message); }
    res.redirect(303, "/mon-espace-pro");
  });

  router.get("/modifier-telephone", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    res.send(page("Visibilité", `
      <section class="card" style="max-width: 500px; margin: 40px auto;">
        <h1 style="text-align:center;">👁️ Visibilité du numéro</h1>
        <form action="/mon-espace-pro/modifier-telephone" method="POST">
          <div style="background:#f9fafb; padding:16px; border-radius:12px; border:1px solid #e5e7eb;">
            <label><input type="checkbox" name="phone_public" value="yes" ${proConnected.pro.phone_public ? "checked" : ""}> <span>Rendre mon numéro public sur mon profil</span></label>
          </div>
          <button type="submit" style="width:100%; margin-top:20px;">Enregistrer</button>
        </form>
        <p style="text-align:center; margin-top:20px;"><a href="/mon-espace-pro" style="color:#6b7280;">← Retour</a></p>
      </section>
    `, proConnected));
  });

  router.post("/modifier-telephone", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    await pool.query(`UPDATE professional_applications SET phone_public = $1 WHERE id = $2`, [req.body.phone_public === "yes", proConnected.pro.id]);
    res.redirect(303, "/mon-espace-pro");
  });

  // RÉINITIALISATION DU CODE PRO
  router.get("/reinitialiser", (req, res) => {
    res.send(page("Récupérer mon code", `
      <section class="card" style="max-width: 500px; margin: 40px auto;">
        <h1 style="text-align:center;">🔐 Récupérer mon code</h1>
        <p style="font-size:14px; color:#6b7280; text-align:center; margin-bottom:20px;">
          Entrez le numéro de téléphone utilisé lors de votre inscription.
        </p>
        
        <form action="/mon-espace-pro/reinitialiser" method="POST">
          <label>Votre numéro de téléphone *</label>
          <input name="phone" type="tel" required pattern="01[0-9]{8}" placeholder="01XXXXXXXX" style="text-align:center;">
          
          <button type="submit" class="warning" style="width:100%; margin-top:10px;">Recevoir un code par SMS</button>
        </form>
        
        <p style="text-align:center; margin-top:20px;"><a href="/mon-espace-pro" style="color:#6b7280;">← Retour</a></p>
      </section>
    `, null));
  });

  router.post("/reinitialiser", async (req, res) => {
    const phone = cleanBeninPhone(req.body.phone);
    if (!phone) return res.redirect(303, "/mon-espace-pro/reinitialiser");

    try {
      const result = await pool.query(`SELECT id, full_name FROM professional_applications WHERE phone = $1 AND status = 'approved'`, [phone]);
      if (!result.rows.length) {
        return res.status(404).send(page("Erreur", "<h2>Aucun compte trouvé avec ce numéro.</h2><a href='/mon-espace-pro/reinitialiser'>Réessayer</a>", null));
      }

      const currentMonth = new Date().getMonth();
      const currentYear = new Date().getFullYear();
      const limitKey = `reset_pro_limit:${phone}:${currentYear}-${currentMonth}`;
      
      const attempts = await pool.query(`SELECT count FROM rate_limits_v2 WHERE limit_key = $1`, [limitKey]);
      const count = attempts.rows.length ? Number(attempts.rows[0].count) : 0;

      if (count >= 5) {
        return res.status(429).send(page("Limite atteinte", "<section class='card' style='text-align:center; padding:40px;'><h1 style='color:#f59e0b;'>⚠️ Limite atteinte</h1><p>Vous avez atteint la limite de 5 demandes par mois. Veuillez contacter l'administrateur.</p><a href='/contact' class='button'>Contacter l'admin</a></section>", null));
      }

      const code = crypto.randomInt(100000, 999999).toString();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      await pool.query(
        `INSERT INTO otp_codes (phone, code, expires_at) VALUES ($1, $2, $3) 
        ON CONFLICT (phone)
DO UPDATE SET
  code = $2,
  expires_at = $3,
  used_at = NULL`,
        [phone, code, expiresAt]
      );

      const smsResult = await sendSMS(
  phone,
  `Votre code de récupération TrouveMoi est : ${code}. Il expire dans 10 minutes.`
);

if (smsResult?.error) {
  await pool.query(
    `DELETE FROM otp_codes WHERE phone = $1`,
    [phone]
  );

  return res.status(502).send(
    page(
      "Erreur SMS",
      "<h2>Le SMS n’a pas pu être envoyé. Réessayez plus tard.</h2><a href='/mon-espace-pro/reinitialiser'>Retour</a>",
      null
    )
  );
}
      await pool.query(
        `INSERT INTO rate_limits_v2 (limit_key, count, window_start) VALUES ($1, 1, NOW()) 
         ON CONFLICT (limit_key) DO UPDATE SET count = rate_limits_v2.count + 1`,
        [limitKey]
      );

      res.send(page("Vérification", `
        <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;">
          <h1>📩 SMS envoyé</h1>
          <p>Entrez le code à 6 chiffres reçu au <strong>${escapeHtml(phone)}</strong>.</p>
          
          <form action="/mon-espace-pro/verifier-code-pro" method="POST">
            <input type="hidden" name="phone" value="${escapeHtml(phone)}">
            <input name="otp_code" type="text" required maxlength="6" placeholder="123456" style="text-align:center; font-size:24px; letter-spacing:5px;">
            <button type="submit" class="success" style="width:100%;">Vérifier le code</button>
          </form>
        </section>
      `, null));

    } catch (error) {
      console.error("Erreur réinit pro :", error.message);
      res.redirect(303, "/mon-espace-pro/reinitialiser");
    }
  });

  router.post("/verifier-code-pro", async (req, res) => {
    const phone = cleanBeninPhone(req.body.phone);
    const otpCode = String(req.body.otp_code || "").trim();

    try {
      const isCodeValid = await verifyOTP(phone, otpCode);
      if (!isCodeValid) {
        return res.status(400).send(page("Erreur", "<h2>Code SMS invalide ou expiré.</h2><a href='/mon-espace-pro/reinitialiser'>Recommencer</a>", null));
      }

      const result = await pool.query(`SELECT id, full_name FROM professional_applications WHERE phone = $1`, [phone]);
      const pro = result.rows[0];
      const newCode = await generateUniqueProCode();
      
      await pool.query(`UPDATE professional_applications SET pro_code = $1 WHERE id = $2`, [newCode, pro.id]);
      await logAdminAction("pro_code_reset", "pro", pro.id, `Numéro : ${phone} | Nouveau code : ${newCode}`);

      res.send(page("Nouveau Code", `
        <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;">
          <h1>✅ Nouveau code généré</h1>
          <p>Bonjour ${escapeHtml(pro.full_name)}, voici votre nouveau code de connexion :</p>
          <div style="background:#1e3a8a; color:white; padding:20px; border-radius:12px; margin:20px 0;">
            <div style="font-size:32px; font-weight:800; font-family:monospace; letter-spacing:4px;">${escapeHtml(newCode)}</div>
          </div>
          <a href="/mon-espace-pro" class="button success" style="margin-top:20px; width:100%;">Se connecter</a>
        </section>
      `, null));

    } catch (error) {
      res.redirect(303, "/mon-espace-pro/reinitialiser");
    }
  });
  // ==========================================
  // MES MESSAGES (avec pagination intégrée)
  // ==========================================
  router.get("/mes-messages", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");

    const showArchived = req.query.archives === "1";
    const currentPage = Math.max(1, parseInt(req.query.page) || 1);
    const limit = 10;
    const offset = (currentPage - 1) * limit;

    if (!showArchived) {
      await pool.query(`UPDATE contact_messages SET pro_is_read = true WHERE pro_id = $1`, [proConnected.pro.id]);
    }

    let whereClause = showArchived 
      ? `WHERE pro_id = $1 AND is_archived = true` 
      : `WHERE pro_id = $1 AND (is_archived = false OR is_archived IS NULL)`;

    const countResult = await pool.query(`SELECT COUNT(*) FROM contact_messages ${whereClause}`, [proConnected.pro.id]);
    const totalMessages = parseInt(countResult.rows[0].count);
    const totalPages = Math.ceil(totalMessages / limit);

    const result = await pool.query(`SELECT * FROM contact_messages ${whereClause} ORDER BY created_at DESC LIMIT $2 OFFSET $3`, [proConnected.pro.id, limit, offset]);
    
    const messagesHtml = result.rows.map(m => `
      <div style="background:#f8fafc; padding:12px; border-radius:12px; margin-bottom:12px; border-left:3px solid #3b82f6;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
          <div>
            <strong style="font-size:14px; color:#1e293b;">${escapeHtml(m.name)}</strong>
            <span style="font-size:11px; color:#64748b; margin-left:8px;">${new Date(m.created_at).toLocaleDateString("fr-FR")}</span>
          </div>
          <div style="display:flex; gap:8px;">
            <a href="mailto:${escapeHtml(m.email)}" title="Répondre par email" style="text-decoration:none; font-size:16px;">✉️</a>
            ${m.phone ? `<a href="https://wa.me/229${escapeHtml(m.phone.replace(/\D/g, '').replace(/^(00229|229)/, ''))}" target="_blank" title="Répondre sur WhatsApp" style="text-decoration:none; font-size:16px;">💬</a>` : ''}
            ${!showArchived ? `<form action="/mon-espace-pro/mes-messages/${m.id}/archiver" method="POST" style="margin:0;"><button type="submit" title="Archiver" style="background:none; border:none; cursor:pointer; font-size:16px; padding:0;">📁</button></form>` : ''}
            <form action="/mon-espace-pro/mes-messages/${m.id}/supprimer" method="POST" style="margin:0;" onsubmit="return confirm('⚠️ Voulez-vous supprimer DÉFINITIVEMENT ce message ?');">
              <button type="submit" title="Supprimer" style="background:none; border:none; cursor:pointer; font-size:16px; padding:0;">🗑️</button>
            </form>
          </div>
        </div>
        <div style="font-size:13px; color:#374151; background:white; padding:8px 12px; border-radius:8px;">
          ${escapeHtml(m.message)}
        </div>
      </div>
    `).join("");

    let paginationHtml = "";
    if (totalPages > 1) {
      paginationHtml = `<div style="display:flex; justify-content:center; gap:10px; margin-top:20px;">`;
      if (currentPage > 1) paginationHtml += `<a href="?page=${currentPage - 1}${showArchived ? '&archives=1' : ''}" class="button secondary" style="margin:0;">← Précédent</a>`;
      paginationHtml += `<span style="padding:10px;">Page ${currentPage} / ${totalPages}</span>`;
      if (currentPage < totalPages) paginationHtml += `<a href="?page=${currentPage + 1}${showArchived ? '&archives=1' : ''}" class="button secondary" style="margin:0;">Suivant →</a>`;
      paginationHtml += `</div>`;
    }

    res.send(page("Mes Messages", `
      <div style="max-width: 700px; margin: 0 auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <h1>📩 Mes Messages</h1>
          <div style="display:flex; gap:10px;">
            <a href="/mon-espace-pro/mes-messages${showArchived ? '' : '?archives=1'}" class="button secondary" style="margin:0; font-size:13px;">
              ${showArchived ? '👈 Boîte de réception' : '📁 Voir les archives'}
            </a>
            <a href="/mon-espace-pro" class="button secondary" style="margin:0; font-size:13px;">← Retour</a>
          </div>
        </div>
        ${messagesHtml || "<div class='card' style='text-align:center; padding:40px;'><p style='color:#64748b;'>Aucun message ici.</p></div>"}
        ${paginationHtml}
      </div>
    `, proConnected));
  });

  router.post("/mes-messages/:id/archiver", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    await pool.query(`UPDATE contact_messages SET is_archived = true WHERE id = $1 AND pro_id = $2`, [Number(req.params.id), proConnected.pro.id]);
    res.redirect(303, "/mon-espace-pro/mes-messages");
  });

  router.post("/mes-messages/:id/supprimer", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    await pool.query(`DELETE FROM contact_messages WHERE id = $1 AND pro_id = $2`, [Number(req.params.id), proConnected.pro.id]);
    res.redirect(303, "/mon-espace-pro/mes-messages");
  });

  router.get("/mes-avis", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");

    const result = await pool.query(`SELECT * FROM reviews WHERE pro_id = $1 AND status = 'approved' ORDER BY created_at DESC`, [proConnected.pro.id]);
    
    const avisHtml = result.rows.map(r => `
      <article class="card" style="margin-bottom:16px;">
        <div style="display:flex; justify-content:space-between;">
          <strong>${escapeHtml(r.author_name)}</strong>
          <span style="color:#f59e0b; font-size:18px;">${"★".repeat(r.rating)}${"☆".repeat(5 - r.rating)}</span>
        </div>
        <p style="margin-top:10px; font-style:italic; color:#4b5563;">"${escapeHtml(r.comment || 'Pas de commentaire')}"</p>
        
        ${r.pro_reply ? `
          <div style="background:#f0fdf4; border-left:4px solid #10b981; padding:12px; margin-top:12px; border-radius:4px;">
            <strong style="color:#065f46; font-size:13px;">Votre réponse :</strong>
            <p style="font-size:14px; margin:4px 0 0 0;">${escapeHtml(r.pro_reply)}</p>
          </div>
        ` : `
          <form action="/mon-espace-pro/repondre-avis/${r.id}" method="POST" style="margin-top:12px;">
            <input name="reply" required placeholder="Écrivez votre réponse ici..." style="padding:12px; font-size:14px; margin-bottom:8px; background:#f8fafc;">
            <button type="submit" class="success" style="padding:8px 16px; font-size:13px; border-radius:8px;">Répondre</button>
          </form>
        `}
      </article>
    `).join("");

    res.send(page("Mes Avis", `
      <div style="max-width: 700px; margin: 0 auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <h1>⭐ Mes Avis</h1>
          <a href="/mon-espace-pro" class="button secondary" style="margin:0;">← Retour</a>
        </div>
        ${avisHtml || "<p style='text-align:center; color:#6b7280;'>Vous n'avez pas encore d'avis approuvé.</p>"}
      </div>
    `, proConnected));
  });

  router.post("/repondre-avis/:id", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    
    const id = Number(req.params.id);
    const reply = String(req.body.reply || "").trim().slice(0, 1000);

    if (reply) {
      await pool.query(`UPDATE reviews SET pro_reply = $1, pro_reply_date = NOW() WHERE id = $2 AND pro_id = $3`, [reply, id, proConnected.pro.id]);
    }
    res.redirect(303, "/mon-espace-pro/mes-avis");
  });

  router.post("/demander-retrait", async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, "/mon-espace-pro");

  const pro = connected.pro;
  const amount = parseInt(req.body.amount, 10);
  const phone = String(req.body.phone_number || "").trim();

  // Minimum 1000 FCFA
  if (!Number.isInteger(amount) || amount < 1000) {
    return res.redirect(303, "/mon-espace-pro?retrait=min");
  }

  // Numéro Mobile Money valide
  if (!/^01[0-9]{8}$/.test(phone)) {
    return res.redirect(303, "/mon-espace-pro?retrait=phone");
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // On réserve le montant sur le solde du pro
    const update = await client.query(
      `UPDATE professional_applications 
       SET referral_balance = referral_balance - $1 
       WHERE id = $2 AND referral_balance >= $1 
       RETURNING referral_balance`,
      [amount, pro.id]
    );

    if (!update.rowCount) {
      await client.query("ROLLBACK");
      return res.redirect(303, "/mon-espace-pro?retrait=solde");
    }

    // On enregistre la demande avec expiration dans 24h
    await client.query(
      `INSERT INTO withdrawal_requests 
       (pro_id, amount, phone_number, status, expires_at)
       VALUES ($1, $2, $3, 'pending', NOW() + INTERVAL '24 hours')`,
      [pro.id, amount, phone]
    );

    await client.query("COMMIT");

    // Redirection avec message de succès
    return res.redirect(303, "/mon-espace-pro?retrait=demande");

  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Erreur demande retrait:", e);
    return res.redirect(303, "/mon-espace-pro?retrait=erreur");
  } finally {
    client.release();
  }
});

  // ==========================================
  // 💳 PAIEMENT MULTI-AGENCES
  // ==========================================
  router.get("/payer-abonnement", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");

    try {
      const agenciesRes = await pool.query(
        `SELECT COUNT(*) FROM agencies 
         WHERE parent_pro_id = $1 AND status = 'approved' AND closed_at IS NULL 
         AND (billing_starts_at IS NOT NULL AND billing_starts_at <= NOW())`,
        [proConnected.pro.id]
      );
      
      const agencesPayantes = Number(agenciesRes.rows[0].count) + 1;
      const montantTotal = agencesPayantes * 600;

      res.send(page("Payer mon abonnement", `
        <section class="card" style="max-width: 500px; margin: 40px auto; text-align: center;">
          <h1>💳 Abonnement Mensuel</h1>
          
          <div style="background:#f8fafc; border:1px solid #e2e8f0; padding:20px; border-radius:12px; margin:20px 0; text-align:left;">
            <p><strong>Compte principal :</strong> 600 FCFA</p>
            <p><strong>Agences facturables :</strong> ${agencesPayantes - 1} x 600 FCFA</p>
            <hr style="border:none; border-top:1px solid #cbd5e1; margin:10px 0;">
            <p style="font-size:18px; font-weight:bold; color:#1e3a8a;">Total à payer : ${montantTotal} FCFA</p>
            <p style="font-size:12px; color:#64748b; margin-top:5px;">(Les agences de moins de 6 mois sont gratuites)</p>
          </div>

          <form method="POST" action="/mon-espace-pro/abonnement/payer-solde" style="margin:0;">
            <input type="hidden" name="next" value="/mon-espace-pro">
            <button type="submit" style="padding: 16px; background: #1e3a8a; color: white; font-size: 18px; width: 100%; border-radius: 8px; margin-top:10px; font-weight:bold;">
              💰 Payer avec mon solde (${montantTotal} FCFA)
            </button>
          </form>
          <p style="font-size:12px; color:#64748b; margin:6px 0 0;">Prélevé sur votre solde de parrainage en priorité, puis sur votre solde rechargé.</p>
          <button onclick="payer(${montantTotal})" style="padding: 16px; background: #10b981; color: white; font-size: 18px; width: 100%; border-radius: 8px; margin-top:14px;">
            Payer ${montantTotal} FCFA par Mobile Money
          </button>
          ${saspayBlock({ desc: "RENOUVELLEMENT|" + proConnected.pro.id, amount: montantTotal, pro: proConnected.pro, statusUrl: "/mon-espace-pro/paiement/statut?type=abonnement", successTitle: "Abonnement renouvelé !", successText: "Votre paiement Saspay a été confirmé. Votre profil est visible pour 30 jours.", redirectTo: "/mon-espace-pro" })}
          <p style="margin-top:20px;"><a href="/mon-espace-pro" style="color:#6b7280;">← Retour</a></p>
        </section>
        
        <script src="https://cdn.kkiapay.me/k.js"></script>
        <script>
          function payer(montant) {
            openKkiapayWidget({ 
              amount: montant, 
              api_key: "${process.env.KKIAPAY_PUBLIC_KEY}", 
              sandbox: ${process.env.KKIAPAY_SANDBOX === "true"}, 
              callback: "${APP_URL}/mon-espace-pro/abonnement/verifier", 
              data: "ABO-${proConnected.pro.id}" 
            });
          }
          addSuccessListener(function(response) {
            if (response && response.transactionId) {
              window.location.href = "/mon-espace-pro/abonnement/verifier?transaction_id=" + response.transactionId;
            }
          });
        </script>
      `, proConnected));
    } catch (e) {
      res.redirect(303, "/mon-espace-pro");
    }
  });

  // ==========================================
  // 💰 SOLDE : RENOUVELLEMENT, FONDS INSUFFISANTS, RECHARGE (Saspay / Kkiapay)
  // ==========================================
  const SAFE_NEXT = ["/mon-espace-pro", "/mon-espace-pro/promotions", "/mon-espace-pro/payer-abonnement", "/mon-espace-pro/solde", "/mon-espace-pro/agences"];
  const safeNext = (n) => (SAFE_NEXT.includes(String(n || "")) ? String(n) : "/mon-espace-pro");
  const fcfa = (n) => Number(n || 0).toLocaleString("fr-FR") + " FCFA";

  async function getSubscriptionAmount(queryable, proId) {
    const r = await queryable.query(
      `SELECT COUNT(*)::int AS n FROM agencies
       WHERE parent_pro_id = $1 AND status = 'approved' AND closed_at IS NULL AND billing_starts_at IS NOT NULL AND billing_starts_at <= NOW()`,
      [proId]
    );
    return (r.rows[0].n + 1) * 600;
  }

  function isSubscriptionExpired(pro) {
    return pro.subscription_status === "expired" ||
      (pro.subscription_expires_at && new Date(pro.subscription_expires_at) <= new Date());
  }

  function noticePage(pro, ok, title, text, buttonsHtml) {
    const color = ok ? "#10b981" : "#ef4444";
    return page(title, `
      <section class="card" style="max-width:520px; margin:40px auto; text-align:center; border-top:6px solid ${color}; padding:32px 24px;">
        <div style="width:84px; height:84px; line-height:84px; margin:0 auto 16px; border-radius:50%; background:${color}1a; color:${color}; font-size:44px; font-weight:800;">${ok ? "✓" : "✕"}</div>
        <h1 style="margin:0 0 10px; color:${color}; font-size:24px;">${escapeHtml(title)}</h1>
        <p style="color:#475569; font-size:16px; line-height:1.5; margin:0 0 24px;">${text}</p>
        ${buttonsHtml}
      </section>
      <script>document.addEventListener("DOMContentLoaded",function(){ if(window.Swal){ Swal.fire({icon:"${ok ? "success" : "error"}", title:${JSON.stringify(title)}, confirmButtonColor:"${color}", timer:${ok ? 2500 : 0}, timerProgressBar:${ok}}); } });</script>
    `, pro);
  }

  const btnStyle = "display:block; width:100%; box-sizing:border-box; padding:14px; border-radius:10px; font-weight:bold; font-size:16px; text-decoration:none; margin-top:10px; text-align:center;";

  router.post("/abonnement/payer-solde", async (req, res) => {
    const connected = await getConnectedPro(req);
    if (!connected) return res.redirect(303, "/mon-espace-pro");
    const pro = connected.pro;
    const next = safeNext(req.body.next);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", ["sub-wallet-" + pro.id]);
      const montant = await getSubscriptionAmount(client, pro.id);
      const debit = await debitWallet(client, pro.id, montant, "Réabonnement (30 jours)", "abo-wallet-" + pro.id + "-" + Date.now());
      if (!debit.ok) {
        await client.query("ROLLBACK");
        const back = "/mon-espace-pro/fonds-insuffisants?need=" + montant + "&motif=abonnement&next=" + encodeURIComponent(next);
        return res.redirect(303, back);
      }
      await client.query(
        `UPDATE professional_applications
         SET subscription_status = 'active',
             subscription_expires_at = GREATEST(NOW(), COALESCE(subscription_expires_at, NOW())) + INTERVAL '30 days',
             last_payment_at = NOW()
         WHERE id = $1`,
        [pro.id]
      );
      await client.query(
        `INSERT INTO subscription_payments (pro_id, transaction_id, amount) VALUES ($1, $2, $3)`,
        [pro.id, "wallet-" + pro.id + "-" + Date.now(), montant]
      );
      await client.query("COMMIT");
      req.app.locals.facturer && req.app.locals.facturer({ proId: pro.id, serviceLabel: "Abonnement mensuel TrouveMoi.bj (30 jours)", amount: montant, provider: "wallet", transactionRef: "wallet-" + pro.id + "-" + Date.now() });
      return res.send(noticePage(pro, true, "Abonnement renouvelé !",
        `Votre abonnement de <strong>${fcfa(montant)}</strong> a été prélevé sur votre solde. Votre profil est visible pour 30 jours.`,
        `<a href="${next}" style="${btnStyle} background:#10b981; color:#fff;">Continuer</a>`));
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Erreur renouvellement solde:", e);
      return res.status(500).send(noticePage(pro, false, "Échec du renouvellement",
        "Une erreur technique est survenue. Aucun montant n'a été prélevé.",
        `<a href="/mon-espace-pro/payer-abonnement" style="${btnStyle} background:#1e3a8a; color:#fff;">Réessayer</a>`));
    } finally {
      client.release();
    }
  });

  router.get("/fonds-insuffisants", async (req, res) => {
    const connected = await getConnectedPro(req);
    if (!connected) return res.redirect(303, "/mon-espace-pro");
    const pro = connected.pro;
    const need = Math.max(0, parseInt(req.query.need, 10) || 0);
    const balance = Number(pro.recharge_balance || 0) + Number(pro.referral_balance || 0);
    const missing = Math.max(100, need - balance);
    const next = safeNext(req.query.next);
    const motif = { abonnement: "votre abonnement", promotion: "cette promotion", agence: "l'ajout de l'agence" }[req.query.motif] || "cette opération";
    res.status(402).send(noticePage(pro, false, "Fonds insuffisants",
      `Le montant nécessaire pour ${motif} est de <strong>${fcfa(need)}</strong>.<br>Votre solde disponible : <strong>${fcfa(balance)}</strong> (parrainage + rechargé).<br>Il vous manque <strong>${fcfa(Math.max(0, need - balance))}</strong>.`,
      `<a href="/mon-espace-pro/recharger?montant=${missing}&next=${encodeURIComponent(next)}" style="${btnStyle} background:#10b981; color:#fff;">💳 Recharger votre compte</a>
       <a href="${next}" style="${btnStyle} background:#f1f5f9; color:#334155;">Annuler</a>`));
  });

  router.get("/recharger", async (req, res) => {
    const connected = await getConnectedPro(req);
    if (!connected) return res.redirect(303, "/mon-espace-pro");
    const pro = connected.pro;
    const montant = Math.max(100, parseInt(req.query.montant, 10) || 1000);
    const next = safeNext(req.query.next);
    const networks = [["mtn_bj", "MTN"], ["moov_bj", "Moov"], ["celtiis_bj", "Celtiis"]];

    res.send(page("Recharger mon compte", `
      <section class="card" style="max-width:560px; margin:30px auto;">
        <h1 style="text-align:center; margin-top:0;">💳 Recharger mon compte</h1>
        <label style="font-weight:bold; display:block; margin-bottom:6px;">Recharger le montant voulu (FCFA)</label>
        <input type="number" id="rc-montant" min="100" step="100" value="${montant}" style="width:100%; box-sizing:border-box; padding:14px; font-size:20px; font-weight:bold; border:2px solid #10b981; border-radius:10px; margin-bottom:20px;">

        <div style="font-weight:bold; margin-bottom:10px;">Choisissez votre moyen de paiement</div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:18px;">
          <button type="button" id="m-saspay" onclick="choisir('saspay')" style="padding:18px 10px; border:2px solid #e2e8f0; background:#fff; border-radius:12px; font-weight:bold; cursor:pointer;">📱 Saspay<br><span style="font-size:12px; color:#64748b; font-weight:normal;">Mobile Money</span></button>
          <button type="button" id="m-kkiapay" onclick="choisir('kkiapay')" style="padding:18px 10px; border:2px solid #e2e8f0; background:#fff; border-radius:12px; font-weight:bold; cursor:pointer;">💳 Kkiapay<br><span style="font-size:12px; color:#64748b; font-weight:normal;">Mobile Money / Carte</span></button>
        </div>

        <div id="bloc-saspay" style="display:none; background:#f8fafc; padding:16px; border-radius:12px; margin-bottom:16px;">
          <div style="font-weight:bold; margin-bottom:8px;">Réseau</div>
          <div style="display:flex; gap:10px; margin-bottom:12px;">
            ${networks.map(([v, l], i) => `<label style="flex:1; text-align:center; border:2px solid #e2e8f0; border-radius:10px; padding:10px 4px; cursor:pointer; background:#fff;"><input type="radio" name="rc-network" value="${v}" ${i === 0 ? "checked" : ""}> ${l}</label>`).join("")}
          </div>
          <input type="tel" id="rc-phone" placeholder="Numéro Mobile Money (01XXXXXXXX)" maxlength="10" value="${escapeHtml(String(pro.phone || "").replace(/^\+?229/, ""))}" style="width:100%; box-sizing:border-box; padding:12px; border:1px solid #cbd5e1; border-radius:8px;">
          <button type="button" id="btn-saspay" onclick="payerSaspay()" style="width:100%; margin-top:12px; padding:14px; background:#10b981; color:#fff; border:none; border-radius:10px; font-weight:bold; font-size:16px; cursor:pointer;">Payer avec Saspay</button>
        </div>
        <div id="bloc-kkiapay" style="display:none; margin-bottom:16px;">
          <button type="button" onclick="payerKkiapay()" style="width:100%; padding:14px; background:#1e3a8a; color:#fff; border:none; border-radius:10px; font-weight:bold; font-size:16px; cursor:pointer;">Payer avec Kkiapay</button>
        </div>
        <p style="text-align:center; margin-top:16px;"><a href="${next}" style="color:#64748b;">← Annuler</a></p>
      </section>

      <script src="https://cdn.kkiapay.me/k.js"></script>
      <script>
        var NEXT = ${JSON.stringify(next)};
        var PRO_ID = ${Number(pro.id)};
        var soldeAvant = ${Number(pro.recharge_balance || 0)};
        function montant() { return parseInt(document.getElementById('rc-montant').value, 10) || 0; }
        function choisir(m) {
          ['saspay', 'kkiapay'].forEach(function (k) {
            document.getElementById('bloc-' + k).style.display = k === m ? 'block' : 'none';
            document.getElementById('m-' + k).style.borderColor = k === m ? '#10b981' : '#e2e8f0';
          });
        }
        function montantOk() {
          if (montant() < 100) { Swal.fire({ icon: 'error', title: 'Montant invalide', text: 'Le montant minimum est de 100 FCFA.', confirmButtonColor: '#ef4444' }); return false; }
          return true;
        }
        function payerKkiapay() {
          if (!montantOk()) return;
          openKkiapayWidget({
            amount: montant(),
            api_key: ${JSON.stringify(process.env.KKIAPAY_PUBLIC_KEY || "")},
            sandbox: ${process.env.KKIAPAY_SANDBOX === "true"},
            data: "RECHARGE",
            name: ${JSON.stringify(pro.full_name || "")},
            email: ${JSON.stringify(pro.contact_email || "")},
            phone: ${JSON.stringify(pro.phone || "")}
          });
        }
        addSuccessListener(function (r) { if (r && r.transactionId) location.href = '/mon-espace-pro/solde/verifier?transaction_id=' + encodeURIComponent(r.transactionId); });
        addFailedListener(function () { Swal.fire({ icon: 'error', title: 'Paiement échoué', text: 'Le paiement n\\'a pas abouti. Aucun montant n\\'a été débité.', confirmButtonColor: '#ef4444' }); });
        async function payerSaspay() {
          if (!montantOk()) return;
          var phone = document.getElementById('rc-phone').value.trim();
          if (!/^01[0-9]{8}$/.test(phone)) { Swal.fire({ icon: 'error', title: 'Numéro invalide', text: 'Entrez un numéro au format 01XXXXXXXX.', confirmButtonColor: '#ef4444' }); return; }
          var btn = document.getElementById('btn-saspay'); btn.disabled = true; btn.innerText = '⏳ Traitement...';
          try {
            var r = await fetch('/api/paiement/saspay/initier', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
              montant: montant(), telephone: '+229' + phone, nom: ${JSON.stringify(pro.full_name || "Pro")}, email: ${JSON.stringify(pro.contact_email || "")},
              network: document.querySelector('input[name="rc-network"]:checked').value, description: 'RECHARGE|' + PRO_ID }) });
            var d = await r.json();
            if (!d.ok) throw new Error(d.error || 'Échec');
            Swal.fire({ icon: 'info', title: 'Confirmez sur votre téléphone', text: 'Entrez votre code secret Mobile Money pour valider.', showConfirmButton: false, allowOutsideClick: false, didOpen: function () { Swal.showLoading(); } });
            attendre(0);
          } catch (e) {
            btn.disabled = false; btn.innerText = 'Payer avec Saspay';
            Swal.fire({ icon: 'error', title: 'Paiement échoué', text: e.message || 'Échec de l\\'initiation.', confirmButtonColor: '#ef4444' });
          }
        }
        async function attendre(n) {
          if (n > 40) { Swal.fire({ icon: 'warning', title: 'Paiement non confirmé', text: 'Nous n\\'avons pas reçu la confirmation. Si vous avez été débité, votre solde sera crédité automatiquement.', confirmButtonColor: '#f59e0b' }).then(function () { location.href = '/mon-espace-pro/solde'; }); return; }
          try {
            var r = await fetch('/mon-espace-pro/solde/statut'); var d = await r.json();
            if (d.recharge > soldeAvant) {
              Swal.fire({ icon: 'success', title: 'Recharge réussie !', text: 'Votre solde a été crédité de ' + (d.recharge - soldeAvant).toLocaleString('fr-FR') + ' FCFA.', confirmButtonText: 'Continuer', confirmButtonColor: '#10b981', allowOutsideClick: false }).then(function () { location.href = NEXT; });
              return;
            }
          } catch (e) {}
          setTimeout(function () { attendre(n + 1); }, 4000);
        }
        choisir('saspay');
      </script>
    `, pro));
  });

  router.get("/paiement/statut", async (req, res) => {
    const connected = await getConnectedPro(req);
    if (!connected) return res.status(401).json({ ok: false });
    res.set("Cache-Control", "no-store");
    const since = Math.max(0, parseInt(req.query.since, 10) || 0);
    try {
      if (req.query.type === "abonnement") {
        const r = await pool.query(`SELECT 1 FROM subscription_payments WHERE pro_id = $1 AND created_at >= to_timestamp($2 / 1000.0) LIMIT 1`, [connected.pro.id, since]);
        return res.json({ ok: true, done: r.rows.length > 0 });
      }
      if (req.query.type === "agence") {
        const id = parseInt(req.query.id, 10);
        const r = await pool.query(`SELECT 1 FROM agencies WHERE id = $1 AND parent_pro_id = $2 AND status <> 'pending_payment'`, [id, connected.pro.id]);
        return res.json({ ok: true, done: r.rows.length > 0 });
      }
    } catch (e) { console.error("Erreur statut paiement:", e.message); }
    res.json({ ok: true, done: false });
  });

  router.get("/solde/statut", async (req, res) => {
    const connected = await getConnectedPro(req);
    if (!connected) return res.status(401).json({ ok: false });
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, recharge: Number(connected.pro.recharge_balance || 0), referral: Number(connected.pro.referral_balance || 0) });
  });

  router.get("/abonnement/verifier", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    const transactionId = String(req.query.transaction_id || "").trim();
    if (!proConnected || !transactionId) return res.redirect(303, "/mon-espace-pro");

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [String(transactionId)]);

      const alreadyUsed = await client.query(`SELECT id FROM subscription_payments WHERE transaction_id = $1 LIMIT 1`, [transactionId]);
      if (alreadyUsed.rows.length > 0) {
        await client.query("ROLLBACK");
        return res.send(page("Déjà traité", `
          <section class="card" style="text-align:center; max-width: 500px; margin: 40px auto;">
            <h1 style="color:#f59e0b;">⚠️ Paiement déjà utilisé</h1>
            <p>Cette transaction a déjà été validée.</p>
            <a href="/mon-espace-pro" class="button" style="margin-top:20px;">Retour</a>
          </section>
        `, proConnected));
      }

      const agenciesRes = await client.query(
        `SELECT COUNT(*) FROM agencies 
         WHERE parent_pro_id = $1 AND status = 'approved' AND closed_at IS NULL 
         AND (billing_starts_at IS NOT NULL AND billing_starts_at <= NOW())`,
        [proConnected.pro.id]
      );
      const agencesPayantes = Number(agenciesRes.rows[0].count) + 1;
      const montantAttendu = agencesPayantes * 600;

const verification = await verifyKkiapayTransaction(transactionId, 600);      
      if (verification.success) {
        if (verification.amount < montantAttendu) {
          await client.query("ROLLBACK");
          return res.status(400).send(page("Erreur", `<h2>Paiement insuffisant. Vous devez payer ${montantAttendu} FCFA pour ${agencesPayantes} compte(s)/agence(s).</h2><a href='/contact'>Contact</a>`, proConnected));
        }
         const claimed = await client.query(`INSERT INTO used_transactions (transaction_id, purpose, ref_id) VALUES ($1, 'subscription', $2) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`, [transactionId, proConnected.pro.id]);
if (!claimed.rowCount) {
  await client.query("ROLLBACK");
  return res.status(400).send(page("Erreur", "<h2>Cette transaction a déjà été utilisée.</h2><a href='/mon-espace-pro'>Retour</a>", proConnected));
}
        await client.query(
          `INSERT INTO subscription_payments (pro_id, transaction_id, amount) VALUES ($1, $2, $3)`,
          [proConnected.pro.id, transactionId, verification.amount]
        );

        await client.query(`
          UPDATE professional_applications 
          SET subscription_status = 'active', 
              subscription_expires_at = GREATEST(NOW(), COALESCE(subscription_expires_at, NOW())) + INTERVAL '30 days',
              last_payment_at = NOW() 
          WHERE id = $1
        `, [proConnected.pro.id]);
        
        await client.query("COMMIT");
        req.app.locals.facturer && req.app.locals.facturer({ proId: proConnected.pro.id, serviceLabel: "Abonnement mensuel TrouveMoi.bj (30 jours)", amount: verification.amount, provider: "kkiapay", transactionRef: transactionId, payerEmail: verification.email });
        
        return res.send(page("Succès", `
  <script>
    document.addEventListener("DOMContentLoaded", function() {
      Swal.fire({
        icon: 'success',
        title: 'Abonnement réactivé !',
        text: 'Votre profil et vos agences sont de nouveau visibles pour 30 jours.',
        confirmButtonText: 'Retour à mon espace',
        confirmButtonColor: '#10b981',
        allowOutsideClick: false
      }).then((result) => {
        if (result.isConfirmed) {
          window.location.href = '/mon-espace-pro';
        }
      });
    });
  </script>
`, proConnected));
      }
      
      await client.query("ROLLBACK");
      res.status(402).send(noticePage(proConnected.pro, false, "Paiement échoué", "Votre paiement n'a pas pu être confirmé. Si vous avez été débité, il sera régularisé automatiquement ou contactez-nous.", `<a href="/mon-espace-pro/payer-abonnement" style="${btnStyle} background:#1e3a8a; color:#fff;">Réessayer</a>`));
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Erreur abonnement:", e);
      res.status(500).send(noticePage(proConnected.pro, false, "Paiement échoué", "Une erreur technique est survenue lors de la vérification.", `<a href="/mon-espace-pro/payer-abonnement" style="${btnStyle} background:#1e3a8a; color:#fff;">Réessayer</a>`));
    } finally {
      client.release();
    }
  });
// --- PAGE DE CRÉATION DE PROMOTION ---
router.get("/promotions", async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, "/mon-espace-pro");
  const pro = connected.pro;

  // On vérifie s'il a déjà une promo active
  const activePromo = await pool.query(`SELECT id, status FROM promotions WHERE pro_id = $1 AND status IN ('pending_admin', 'active')`, [pro.id]);
if (activePromo.rows.length > 0) {
  const promo = activePromo.rows[0];
  const isActive = promo.status === 'active';
  return res.send(page("Promotions", `<section class="card" style="text-align:center; max-width:500px; margin:40px auto;">
    <h1 style="color:#f59e0b;">⏳ Promotion en cours</h1>
    <p>Vous avez déjà une promotion active ou en attente de validation.</p>
    
    ${isActive ? `
    <form action="/mon-espace-pro/promotions/annuler" method="POST" style="margin-top:20px;">
      <input type="hidden" name="promo_id" value="${promo.id}">
      <button type="submit" class="danger" style="width:100%;" onclick="return confirm('Êtes-vous sûr de vouloir arrêter cette promotion ? Les jours restants seront perdus.');">🛑 Arrêter cette promotion</button>
    </form>
    ` : ''}
    
    <a href="/mon-espace-pro" class="button secondary" style="margin-top:10px; width:100%;">Retour à mon espace</a>
  </section>`, pro, { title: "Promotions" }));
}

  if (isSubscriptionExpired(pro)) {
    return res.send(noticePage(pro, false, "Abonnement expiré",
      "Votre abonnement est expiré : <strong>vous ne pouvez pas lancer de promotion</strong> tant qu'il n'est pas renouvelé.",
      `<form method="POST" action="/mon-espace-pro/abonnement/payer-solde" style="margin:0;">
         <input type="hidden" name="next" value="/mon-espace-pro/promotions">
         <button type="submit" style="${btnStyle} background:#10b981; color:#fff; border:none; cursor:pointer;">🔄 Renouveler mon abonnement</button>
       </form>
       <a href="/mon-espace-pro" style="${btnStyle} background:#f1f5f9; color:#334155;">Retour à mon espace</a>`));
  }

  // Dernière promotion terminée : proposition de renouvellement
  const lastEnded = await pool.query(
    `SELECT id, title, description, old_price, promo_price, duration_days FROM promotions
     WHERE pro_id = $1 AND status IN ('expired', 'cancelled') ORDER BY id DESC LIMIT 1`, [pro.id]);
  const renewId = parseInt(req.query.renew, 10);
  const prev = Number.isInteger(renewId) ? (await pool.query(
    `SELECT id, title, description, old_price, promo_price, duration_days FROM promotions WHERE id = $1 AND pro_id = $2`, [renewId, pro.id])).rows[0] : null;
  const ended = lastEnded.rows[0];
  const renewBanner = (!prev && ended) ? `
    <div style="background:#fffbeb; border:2px solid #f59e0b; border-radius:12px; padding:16px; margin-bottom:20px; text-align:center;">
      <strong style="color:#92400e;">⏰ Votre promotion « ${escapeHtml(ended.title)} » est terminée.</strong><br>
      <a href="/mon-espace-pro/promotions?renew=${ended.id}" style="display:inline-block; margin-top:10px; padding:12px 22px; background:#f59e0b; color:#fff; border-radius:10px; font-weight:bold; text-decoration:none;">🔁 Renouveler cette promotion</a>
    </div>` : '';
  const v = (x) => escapeHtml(String(x == null ? '' : x));
  const promoAgencies = (await pool.query(`SELECT id, name FROM agencies WHERE parent_pro_id = $1 AND status = 'approved' AND closed_at IS NULL AND deleted_at IS NULL ORDER BY id`, [pro.id])).rows;
  const scopeHtml = promoAgencies.length > 1 ? `
        <label class="fancy-label">Cette promotion concerne *</label>
        <select id="promo-scope" class="fancy-input">
          <option value="all">Toutes mes agences (et mon profil)</option>
          <option value="pro">Mon profil principal uniquement</option>
          ${promoAgencies.map(a => `<option value="${a.id}">Agence : ${escapeHtml(a.name)}</option>`).join("")}
        </select>
        <p style="font-size:12px; color:#64748b; margin-top:-4px;">Le prix ne change pas : la promotion apparaît sur les cartes des agences concernées et sur celle du pro principal.</p>` : "";

  const content = `
    <section class="card" style="max-width: 600px; margin: 40px auto;">
      <h1 style="color: #1e3a8a; text-align: center;">🔥 Lancer une Promotion</h1>
      ${renewBanner}
      <p style="text-align: center; color: #64748b; margin-bottom: 20px;">Mettez votre activité en avant sur la page d'accueil de TrouveMoi !</p>
      
        <form id="form-promo" enctype="multipart/form-data">
        <label class="fancy-label">Titre de la promotion *</label>
        <input type="text" id="promo-title" required placeholder="Ex: Promo spéciale fin d'année" class="fancy-input" value="${prev ? v(prev.title) : ''}">
        
        <label class="fancy-label">Description de l'offre *</label>
        <textarea id="promo-desc" required rows="3" placeholder="Expliquez ce que vous offrez..." class="fancy-input">${prev ? v(prev.description) : ''}</textarea>
        
        <div style="display:grid; grid-template-columns: 1fr 1fr; gap: 15px;">
          <div>
            <label class="fancy-label">Prix normal (FCFA) *</label>
            <input type="number" id="promo-old-price" required placeholder="Ex: 10000" class="fancy-input" value="${prev ? v(prev.old_price) : ''}">
          </div>
          <div>
            <label class="fancy-label">Prix promo (FCFA) *</label>
            <input type="number" id="promo-new-price" required placeholder="Ex: 7500" class="fancy-input" value="${prev ? v(prev.promo_price) : ''}">
          </div>
        </div>

        ${scopeHtml}
        <label class="fancy-label">Photos (Jusqu'à 3 - Optionnel)</label>
        <input type="file" id="promo-photo-1" accept="image/*" class="fancy-input" style="padding:10px;">
        <input type="file" id="promo-photo-2" accept="image/*" class="fancy-input" style="padding:10px;">
        <input type="file" id="promo-photo-3" accept="image/*" class="fancy-input" style="padding:10px;">

        <label class="fancy-label" style="margin-top:10px;">Durée de la promotion *</label>
        <div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px; margin-bottom:20px;">
          <label class="network-card" style="border:2px solid #e2e8f0; border-radius:10px; padding:10px; text-align:center; cursor:pointer;">
            <input type="radio" name="promo-duration" value="3" data-price="2000" onchange="updatePromoPrice(this)" ${prev ? (prev.duration_days === 3 ? 'checked' : '') : 'checked'} style="display:none;">
            <span style="font-weight:bold; font-size:16px;">3 Jours</span><br><span style="color:#10b981; font-weight:bold;">2 000 FCFA</span>
          </label>
          <label class="network-card" style="border:2px solid #e2e8f0; border-radius:10px; padding:10px; text-align:center; cursor:pointer;">
            <input type="radio" name="promo-duration" value="7" data-price="3000" onchange="updatePromoPrice(this)" ${prev ? (prev.duration_days === 7 ? 'checked' : '') : ''} style="display:none;">
            <span style="font-weight:bold; font-size:16px;">7 Jours</span><br><span style="color:#10b981; font-weight:bold;">3 000 FCFA</span>
          </label>
          <label class="network-card" style="border:2px solid #e2e8f0; border-radius:10px; padding:10px; text-align:center; cursor:pointer;">
            <input type="radio" name="promo-duration" value="15" data-price="5000" onchange="updatePromoPrice(this)" ${prev ? (prev.duration_days === 15 ? 'checked' : '') : ''} style="display:none;">
            <span style="font-weight:bold; font-size:16px;">15 Jours</span><br><span style="color:#10b981; font-weight:bold;">5 000 FCFA</span>
          </label>
          <label class="network-card" style="border:2px solid #e2e8f0; border-radius:10px; padding:10px; text-align:center; cursor:pointer;">
            <input type="radio" name="promo-duration" value="30" data-price="8000" onchange="updatePromoPrice(this)" ${prev ? (prev.duration_days === 30 ? 'checked' : '') : ''} style="display:none;">
            <span style="font-weight:bold; font-size:16px;">30 Jours</span><br><span style="color:#10b981; font-weight:bold;">8 000 FCFA</span>
          </label>
        </div>

         <div style="margin-top: 15px; margin-bottom: 15px;">
        </div>
        
        <div style="background:#f8fafc; padding:15px; border-radius:12px; text-align:center; border:1px solid #e2e8f0; margin-bottom:20px;">
          <p style="margin:0; color:#64748b; font-size:14px;">Total à payer pour la visibilité :</p>
          <div style="font-size:28px; font-weight:bold; color:#10b981;" id="total-promo-price">2 000 FCFA</div>
        </div>

        <button type="button" onclick="soumettrePromo()" style="width:100%; padding:16px; font-size:18px; font-weight:bold; border-radius:12px; background:#1e3a8a; color:white;">💳 Payer et lancer la promo</button>
      </form>
    </section>
    
    <script>
      var REUSE_FROM = ${prev ? prev.id : 'null'};
      document.addEventListener('DOMContentLoaded', function () { var c = document.querySelector('input[name="promo-duration"]:checked'); if (c) updatePromoPrice(c); });
      function renouvelerAbonnement() {
        var f = document.createElement('form'); f.method = 'POST'; f.action = '/mon-espace-pro/abonnement/payer-solde';
        var i = document.createElement('input'); i.type = 'hidden'; i.name = 'next'; i.value = '/mon-espace-pro/promotions'; f.appendChild(i);
        document.body.appendChild(f); f.submit();
      }
      ${prev ? `document.addEventListener('DOMContentLoaded', function () {
        Swal.fire({ icon: 'question', title: 'Renouveler la promotion', text: 'Voulez-vous modifier une partie de la promotion avant de la relancer ?',
          showCancelButton: true, confirmButtonText: 'Oui, modifier', cancelButtonText: 'Non, relancer telle quelle',
          confirmButtonColor: '#1e3a8a', cancelButtonColor: '#10b981', allowOutsideClick: false })
          .then(function (r) { if (!r.isConfirmed) soumettrePromo(); });
      });` : ''}
      function updatePromoPrice(radio) {
  document.querySelectorAll('.network-card').forEach(c => c.style.borderColor = '#e2e8f0');
  if (radio.closest('.network-card')) {
    radio.closest('.network-card').style.borderColor = '#10b981';
  }
  document.getElementById('total-promo-price').innerText = Number(radio.dataset.price).toLocaleString('fr-FR') + ' FCFA';
}

function selectPromoNetwork(radio) {
  document.querySelectorAll('input[name="promo-network"]').forEach(r => {
    if (r.closest('.network-card')) r.closest('.network-card').style.borderColor = '#e2e8f0';
  });
  if (radio.closest('.network-card')) {
    radio.closest('.network-card').style.borderColor = '#10b981';
  }
}

  async function soumettrePromo(directPayment) {
  const title = document.getElementById('promo-title').value;
  const desc = document.getElementById('promo-desc').value;
  const oldPrice = document.getElementById('promo-old-price').value;
  const newPrice = document.getElementById('promo-new-price').value;
  const duration = document.querySelector('input[name="promo-duration"]:checked').value;
  
  if(!title || !desc || !oldPrice || !newPrice) { Swal.fire('Erreur', 'Remplissez tous les champs obligatoires.', 'error'); return; }
  if(Number(newPrice) >= Number(oldPrice)) { Swal.fire('Erreur', 'Le prix promo doit être inférieur au prix normal.', 'error'); return; }
  
  const btn = document.getElementById('btn-payer-promo');
  if(btn) { btn.innerText = "Création en cours..."; btn.disabled = true; }

  try {
    const formData = new FormData();
    formData.append('title', title);
    formData.append('desc', desc);
    formData.append('oldPrice', oldPrice);
    formData.append('newPrice', newPrice);
    formData.append('duration', duration);
    var scopeEl = document.getElementById('promo-scope'); formData.append('agency_scope', scopeEl ? scopeEl.value : 'pro');
    formData.append('direct_payment', directPayment === true ? 'true' : 'false');
    if (REUSE_FROM) formData.append('reuse_from', REUSE_FROM);

    if(document.getElementById('promo-photo-1').files[0]) formData.append('photo_1', document.getElementById('promo-photo-1').files[0]);
    if(document.getElementById('promo-photo-2').files[0]) formData.append('photo_2', document.getElementById('promo-photo-2').files[0]);
    if(document.getElementById('promo-photo-3').files[0]) formData.append('photo_3', document.getElementById('promo-photo-3').files[0]);

    const csrfToken = document.cookie.split('; ').find(row => row.startsWith('tm_pro_csrf='))?.split('=')[1];

    const res = await fetch('/mon-espace-pro/promotions/creer?csrfToken=' + csrfToken, {
      method: 'POST',
      body: formData
    });
    const data = await res.json();
    
    if(data.ok) {
  if (data.paid_via === 'wallet') {
    Swal.fire({
      icon: 'success',
      title: 'Promotion lancée !',
      text: 'Votre promotion a été payée depuis votre solde et est en attente de validation admin.',
      confirmButtonText: 'OK',
      confirmButtonColor: '#10b981'
    }).then(() => location.href = '/mon-espace-pro');
  } else {
    Swal.fire({
      icon: 'info',
      title: 'Demande envoyée !',
      text: "Une demande de paiement a été envoyée sur votre téléphone. Veuillez entrer votre code secret Mobile Money pour valider la promotion.",
      confirmButtonText: 'OK',
      confirmButtonColor: '#10b981'
    });
    if(btn) btn.innerText = "⏳ En attente de validation...";
  }

} else if (data.subscription_expired) {
  Swal.fire({ icon: 'error', title: 'Abonnement expiré', text: data.error, showCancelButton: true, confirmButtonText: 'Renouveler mon abonnement', cancelButtonText: 'Fermer', confirmButtonColor: '#10b981' })
    .then(function (r) { if (r.isConfirmed) renouvelerAbonnement(); });
} else if (data.need_recharge) {
  var manque = Math.max(100, (data.montant_requis || 0) - (data.solde_actuel || 0));
  Swal.fire({ icon: 'error', title: 'Fonds insuffisants',
    html: 'Montant de la promotion : <b>' + (data.montant_requis || 0).toLocaleString('fr-FR') + ' FCFA</b><br>Votre solde : <b>' + (data.solde_actuel || 0).toLocaleString('fr-FR') + ' FCFA</b>',
    showCancelButton: true, confirmButtonText: 'Recharger le montant voulu', cancelButtonText: 'Fermer', confirmButtonColor: '#10b981' })
    .then(function (r) { if (r.isConfirmed) location.href = '/mon-espace-pro/recharger?montant=' + manque + '&next=' + encodeURIComponent('/mon-espace-pro/promotions'); });
  if(btn) { btn.innerText = "💳 Payer et lancer la promo"; btn.disabled = false; }
} else {
  Swal.fire({ icon: 'error', title: 'Échec', text: data.error || "Erreur inconnue", confirmButtonColor: '#ef4444' });
  if(btn) { btn.innerText = "💳 Payer et lancer la promo"; btn.disabled = false; }
}
  } catch(e) {
    console.error("Erreur attrapée :", e);
    Swal.fire('Erreur réseau', 'Veuillez réessayer.', 'error');
    if(btn) { btn.innerText = "💳 Payer et lancer la promo"; btn.disabled = false; }
  }
}
    </script>
  `;
  res.send(page("Lancer une promotion", content, pro, { title: "Promotions" }));
});
 // --- ACTION : CRÉER LA PROMO ET PAYER ---
router.post("/promotions/creer", upload.fields([{ name: "photo_1", maxCount: 1 }, { name: "photo_2", maxCount: 1 }, { name: "photo_3", maxCount: 1 }]), async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.status(401).json({ ok: false, error: "Non connecté" });
  const pro = connected.pro;
  if (isSubscriptionExpired(pro)) {
    return res.json({ ok: false, error: "Votre abonnement est expiré : vous ne pouvez pas lancer de promotion.", subscription_expired: true });
  }
  
  // Récupération des données (formData)
 const { title, desc, oldPrice, newPrice, duration, network, phone } = req.body;
  const files = req.files || {};
const directPayment = String(req.body.direct_payment) === 'true';
  // Portée : profil seul, toutes les agences, ou une agence précise
  let promoAgencyId = null, promoAllAgencies = false;
  const scopeRaw = String(req.body.agency_scope || "pro");
  if (scopeRaw === "all") promoAllAgencies = true;
  else if (/^\d+$/.test(scopeRaw)) {
    const own = await pool.query(`SELECT id FROM agencies WHERE id = $1 AND parent_pro_id = $2 AND status = 'approved' AND deleted_at IS NULL`, [Number(scopeRaw), pro.id]);
    if (own.rows.length) promoAgencyId = own.rows[0].id;
  }
  try {
    // 1. Upload des photos sur Cloudinary
    let p1 = null, p2 = null, p3 = null;
    if (files.photo_1) p1 = await uploadToCloudinary(files.photo_1[0].buffer, "trouvemoi/promos", `promo_${Date.now()}_1`);
    if (files.photo_2) p2 = await uploadToCloudinary(files.photo_2[0].buffer, "trouvemoi/promos", `promo_${Date.now()}_2`);
    if (files.photo_3) p3 = await uploadToCloudinary(files.photo_3[0].buffer, "trouvemoi/promos", `promo_${Date.now()}_3`);

    // Renouvellement : on reprend les photos de la promotion précédente si aucune nouvelle n'est envoyée
    const reuseId = parseInt(req.body.reuse_from, 10);
    if (Number.isInteger(reuseId)) {
      const old = await pool.query(`SELECT photo_1, photo_2, photo_3 FROM promotions WHERE id = $1 AND pro_id = $2`, [reuseId, pro.id]);
      if (old.rows.length) {
        if (!p1 && old.rows[0].photo_1) p1 = { secure_url: old.rows[0].photo_1 };
        if (!p2 && old.rows[0].photo_2) p2 = { secure_url: old.rows[0].photo_2 };
        if (!p3 && old.rows[0].photo_3) p3 = { secure_url: old.rows[0].photo_3 };
      }
    }

     // 3. Calcul du prix selon la durée
    let amount = 2000;
    if (duration == "7") amount = 3000;
    if (duration == "15") amount = 5000;
    if (duration == "30") amount = 8000;

    // 💰 Vérification du solde du pro (sauf si paiement direct demandé)
if (!directPayment) {
  const totalBal = Number(pro.recharge_balance || 0) + Number(pro.referral_balance || 0);
  
  if (totalBal >= amount) {
    // Le pro a assez de solde → on débite directement
    const client2 = await pool.connect();
    try {
      await client2.query('BEGIN');
      await client2.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['promo-debit-' + pro.id]);
      
      const cur = await client2.query(
        `SELECT recharge_balance, referral_balance FROM professional_applications WHERE id = $1 FOR UPDATE`,
        [pro.id]
      );
      const curRef = Number(cur.rows[0].referral_balance || 0);
      const curRec = Number(cur.rows[0].recharge_balance || 0);
      
      if (curRef + curRec < amount) {
        await client2.query('ROLLBACK');
        return res.json({ ok: false, error: 'Solde insuffisant', need_recharge: true });
      }
      
      // Débiter parrainage d'abord, puis rechargé
      const fromRef = Math.min(curRef, amount);
      const fromRec = amount - fromRef;
      
      await client2.query(
        `UPDATE professional_applications SET referral_balance = referral_balance - $1, recharge_balance = recharge_balance - $2 WHERE id = $3`,
        [fromRef, fromRec, pro.id]
      );
      
      // Créer la promo en statut pending_admin (déjà payée)
      const result2 = await client2.query(
        `INSERT INTO promotions (pro_id, title, description, old_price, promo_price, duration_days, photo_1, photo_2, photo_3, status, paid_via, agency_id, all_agencies)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending_admin', 'wallet', $10, $11) RETURNING id`,
        [pro.id, title, desc, oldPrice, newPrice, duration, p1?.secure_url || null, p2?.secure_url || null, p3?.secure_url || null, promoAgencyId, promoAllAgencies]
      );
      
      await client2.query(
        `INSERT INTO wallet_transactions (pro_id, type, amount, balance_recharge_after, balance_parrainage_after, description, reference)
         VALUES ($1, 'debit', $2, $3, $4, $5, $6)`,
        [pro.id, amount, curRec - fromRec, curRef - fromRef, `Paiement promotion "${title}"`, 'promo-' + result2.rows[0].id]
      );
      
      await client2.query('COMMIT');
      req.app.locals.facturer && req.app.locals.facturer({ proId: pro.id, serviceLabel: `Promotion « ${title} » sur TrouveMoi.bj`, amount, provider: "wallet", transactionRef: 'promo-' + result2.rows[0].id });
      await logAdminAction('promo_paid_via_wallet', 'promo', result2.rows[0].id, `[Pro #${pro.id}] Promo "${title}" payée via solde (${amount} FCFA)`);
      
      return res.json({ ok: true, paid_via: 'wallet', promo_id: result2.rows[0].id });
    } catch (e) {
      await client2.query('ROLLBACK').catch(() => {});
      console.error('Erreur débit promo solde:', e);
      return res.json({ ok: false, error: 'Erreur technique' });
    } finally {
      client2.release();
    }
  }
  // Si solde insuffisant → on continue vers SasPay ? Non, on demande au pro
  if (totalBal < amount && totalBal > 0) {
    // Il a un peu de solde mais pas assez → on demande ce qu'il veut faire
    return res.json({ ok: false, error: 'Solde insuffisant', need_recharge: true, solde_actuel: totalBal, montant_requis: amount });
  }
}

    // Solde nul ou insuffisant : rien n'est créé, le pro est invité à recharger
    return res.json({ ok: false, error: 'Fonds insuffisants', need_recharge: true, montant_requis: amount, solde_actuel: Number(pro.recharge_balance || 0) + Number(pro.referral_balance || 0) });
  } catch (e) {
    console.error("Erreur création promo:", e);
    return res.json({ ok: false, error: "Erreur serveur" });
  }
});
  // --- ARRÊTER UNE PROMOTION ---
router.post("/promotions/annuler", async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, "/mon-espace-pro");
  
  const promoId = req.body.promo_id;
  // On change le statut en 'cancelled' pour qu'elle disparaisse du site
  await pool.query(`UPDATE promotions SET status = 'cancelled' WHERE id = $1 AND pro_id = $2`, [promoId, connected.pro.id]);
  
  res.redirect(303, "/mon-espace-pro/promotions");
});

  // ==========================================
// WALLET : MON SOLDE, RECHARGE, TRANSFERT
// ==========================================
router.get('/transactions', async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, '/mon-espace-pro');
  const pro = connected.pro;
  try {
    const [inv, wal] = await Promise.all([
      pool.query(`SELECT invoice_number, service_label, amount, provider, transaction_ref, access_token, created_at FROM invoices WHERE pro_id = $1 ORDER BY created_at DESC`, [pro.id]),
      pool.query(`SELECT type, amount, description, reference, created_at FROM wallet_transactions WHERE pro_id = $1 ORDER BY created_at DESC`, [pro.id])
    ]);
    const rows = [
      ...inv.rows.map(i => ({ date: i.created_at, label: i.service_label, amount: i.amount, sign: '−', color: '#ef4444', ref: i.transaction_ref, via: i.provider, link: `/facture/${i.access_token}`, num: i.invoice_number })),
      ...wal.rows.filter(w => w.type === 'recharge' || w.type === 'credit_parrainage').map(w => ({ date: w.created_at, label: w.description, amount: w.amount, sign: '+', color: '#10b981', ref: w.reference, via: w.type === 'recharge' ? 'recharge' : 'parrainage' }))
    ].sort((a, b) => new Date(b.date) - new Date(a.date));
    const body = rows.map(r => `
      <tr style="border-bottom:1px solid #e2e8f0;">
        <td style="padding:10px; font-size:12px; color:#64748b; white-space:nowrap;">${new Date(r.date).toLocaleString('fr-FR', { timeZone: 'Africa/Porto-Novo' })}</td>
        <td style="padding:10px;">${escapeHtml(r.label || '')}<div style="font-size:11px; color:#94a3b8;">${escapeHtml(r.ref || '')}${r.via ? ' · ' + escapeHtml(r.via) : ''}</div></td>
        <td style="padding:10px; font-weight:bold; color:${r.color}; white-space:nowrap;">${r.sign}${Number(r.amount).toLocaleString('fr-FR')} F</td>
        <td style="padding:10px; text-align:right;">${r.link ? `<a href="${r.link}" target="_blank" rel="noopener" style="background:#1e3a8a; color:#fff; padding:6px 10px; border-radius:6px; font-size:12px; text-decoration:none;">🧾 ${escapeHtml(r.num)}</a>` : ''}</td>
      </tr>`).join('');
    res.send(page('Mes transactions', `
      <section class="card" style="max-width:900px; margin:20px auto;">
        <h1 style="margin-top:0;">🧾 Historique de mes transactions</h1>
        <p style="color:#64748b;">Toutes vos opérations financières : paiements, rechargements et factures.</p>
        <div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:14px;">
          <thead><tr style="background:#1e3a8a; color:#fff; text-align:left;"><th style="padding:10px;">Date</th><th style="padding:10px;">Opération</th><th style="padding:10px;">Montant</th><th style="padding:10px;"></th></tr></thead>
          <tbody>${body || '<tr><td colspan="4" style="padding:20px; text-align:center; color:#94a3b8;">Aucune transaction pour le moment.</td></tr>'}</tbody>
        </table></div>
        <p style="margin-top:20px;"><a href="/mon-espace-pro/solde">← Mon solde</a></p>
      </section>`, connected));
  } catch (e) {
    console.error('Erreur transactions:', e.message);
    res.status(500).send('Erreur serveur');
  }
});
router.get('/solde', async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, '/mon-espace-pro');
  const pro = connected.pro;
  
  const recharge = Number(pro.recharge_balance || 0);
  const parrainage = Number(pro.referral_balance || 0);
  const total = recharge + parrainage;
  
  // Historique des 50 derniers mouvements
  const historyRes = await pool.query(`
    SELECT type, amount, balance_recharge_after, balance_parrainage_after, description, created_at
    FROM wallet_transactions 
    WHERE pro_id = $1 
    ORDER BY created_at DESC 
    LIMIT 50
  `, [pro.id]);
  
  const typeLabels = {
    'recharge': { label: '💳 Recharge', color: '#10b981', sign: '+' },
    'debit': { label: '💸 Débit', color: '#ef4444', sign: '−' },
    'credit_parrainage': { label: '🎁 Parrainage', color: '#8b5cf6', sign: '+' },
    'transfert': { label: '🔄 Transfert', color: '#3b82f6', sign: '' }
  };
  
  const historyRows = historyRes.rows.map(t => {
    const tl = typeLabels[t.type] || { label: t.type, color: '#64748b', sign: '' };
    return `
      <tr style="border-bottom:1px solid #e2e8f0;">
        <td style="padding:10px; font-size:12px; color:#64748b;">${new Date(t.created_at).toLocaleString('fr-FR')}</td>
        <td style="padding:10px;"><span style="background:${tl.color}20; color:${tl.color}; padding:3px 8px; border-radius:6px; font-size:11px; font-weight:bold;">${tl.label}</span></td>
        <td style="padding:10px; font-weight:bold; color:${tl.color};">${tl.sign}${t.amount.toLocaleString('fr-FR')} F</td>
        <td style="padding:10px; font-size:12px; color:#475569;">${escapeHtml(t.description || '')}</td>
        <td style="padding:10px; font-size:11px; color:#64748b; text-align:right;">
          R: ${Number(t.balance_recharge_after).toLocaleString('fr-FR')} F<br>P: ${Number(t.balance_parrainage_after).toLocaleString('fr-FR')} F
        </td>
      </tr>
    `;
  }).join('');
  
  const success = req.query.success === '1' ? req.query.amount : null;
  const error = req.query.error ? decodeURIComponent(req.query.error) : '';
  
  const amounts = [600, 1500, 2000, 3000, 5000, 10000];
  const amountButtons = amounts.map(a => `
    <button type="button" onclick="location.href='/mon-espace-pro/recharger?montant=${a}'" style="padding:16px 20px; font-size:16px; font-weight:bold; border:2px solid #10b981; background:white; color:#10b981; border-radius:10px; cursor:pointer;">
      ${a.toLocaleString('fr-FR')} F
    </button>
  `).join('');
  
  res.send(page("Mon Solde", `
    <section class="card" style="max-width:700px; margin:20px auto;">
      
      ${success ? `<div style="background:#f0fdf4; border:2px solid #10b981; padding:15px; border-radius:10px; margin-bottom:15px; text-align:center;"><strong style="color:#065f46;">✅ Recharge réussie ! +${Number(success).toLocaleString('fr-FR')} FCFA ajoutés à votre solde.</strong></div>` : ''}
      ${error ? `<div style="background:#fef2f2; border:2px solid #ef4444; padding:15px; border-radius:10px; margin-bottom:15px; text-align:center;"><strong style="color:#991b1b;">❌ ${escapeHtml(error)}</strong></div>` : ''}
      
      <h1 style="margin-top:0; text-align:center;">💳 Mon Solde</h1>
      
      <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:12px; margin-bottom:20px;">
        <div style="background:#eff6ff; padding:15px; border-radius:12px; text-align:center;">
          <div style="font-size:11px; color:#64748b; text-transform:uppercase;">Rechargé</div>
          <div style="font-size:24px; font-weight:900; color:#1e40af;">${recharge.toLocaleString('fr-FR')} F</div>
        </div>
        <div style="background:#faf5ff; padding:15px; border-radius:12px; text-align:center;">
          <div style="font-size:11px; color:#64748b; text-transform:uppercase;">Parrainage</div>
          <div style="font-size:24px; font-weight:900; color:#8b5cf6;">${parrainage.toLocaleString('fr-FR')} F</div>
        </div>
        <div style="background:#f0fdf4; padding:15px; border-radius:12px; text-align:center; border:2px solid #10b981;">
          <div style="font-size:11px; color:#065f46; text-transform:uppercase; font-weight:bold;">Total utilisable</div> 
          <div style="font-size:26px; font-weight:900; color:#10b981;">${total.toLocaleString('fr-FR')} F</div>
        </div>
      </div>
      
      ${parrainage > 0 ? `
        <div style="background:#faf5ff; padding:15px; border-radius:10px; margin-bottom:20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
          <div>
            <strong>🎁 Solde de parrainage : ${parrainage.toLocaleString('fr-FR')} FCFA</strong>
            <p style="margin:5px 0 0; font-size:12px; color:#64748b;">Basculez-le vers votre solde principal pour l'utiliser.</p>
          </div>
          <form method="POST" action="/mon-espace-pro/solde/transferer" style="margin:0;">
            <button type="submit" class="button" style="background:#8b5cf6; margin:0; padding:10px 20px; font-size:14px;">🔄 Basculer vers rechargé</button>
          </form>
        </div>
      ` : ''}
      
      <div style="background:#f8fafc; padding:20px; border-radius:12px; margin-bottom:20px;">
        <h3 style="margin-top:0;">💳 Recharger mon compte</h3>
        <p style="font-size:13px; color:#64748b; margin-bottom:15px;">Choisissez un montant, puis votre moyen de paiement (Saspay ou Kkiapay), ou <a href="/mon-espace-pro/recharger" style="font-weight:bold;">saisissez le montant de votre choix</a>.</p>
        <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(140px, 1fr)); gap:10px;">
          ${amountButtons}
        </div>
        <p style="font-size:12px; color:#64748b; margin-top:15px; margin-bottom:0;">
          💡 <strong>Astuce :</strong> Rechargez une fois pour plusieurs mois. Le renouvellement de 600 F/mois sera prélevé automatiquement tant qu'il y a du solde.
        </p>
      </div>
      
      <div style="margin-top:30px;">
        <h3>📋 Historique des mouvements <a href="/mon-espace-pro/transactions" style="font-size:13px; font-weight:normal; margin-left:10px;">Toutes mes transactions et factures →</a></h3>
        ${historyRows ? `<div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead><tr style="background:#f8fafc;"><th style="padding:10px; text-align:left;">Date</th><th style="padding:10px; text-align:left;">Type</th><th style="padding:10px; text-align:left;">Montant</th><th style="padding:10px; text-align:left;">Description</th><th style="padding:10px; text-align:right;">Solde après</th></tr></thead>
          <tbody>${historyRows}</tbody>
        </table></div>` : '<p style="color:#64748b;">Aucun mouvement pour le moment.</p>'}
      </div>
      
      <p style="text-align:center; margin-top:20px;"><a href="/mon-espace-pro" style="color:#64748b;">← Retour à mon espace</a></p>
    </section>
    
    <script>
      document.addEventListener('DOMContentLoaded', function () {
        ${success ? `Swal.fire({ icon: 'success', title: 'Recharge réussie !', text: ${JSON.stringify('Votre compte a été crédité de ' + Number(success).toLocaleString('fr-FR') + ' FCFA.')}, confirmButtonColor: '#10b981' });` : ''}
        ${error ? `Swal.fire({ icon: 'error', title: 'Recharge échouée', text: ${JSON.stringify(error).replace(/</g, '\\u003c')}, confirmButtonColor: '#ef4444' });` : ''}
      });
    </script>
    <script src="https://cdn.kkiapay.me/k.js"></script>
    <script>
      function recharger(amount) {
        openKkiapayWidget({
          amount: amount,
          api_key: "${process.env.KKIAPAY_PUBLIC_KEY || ''}",
          sandbox: ${process.env.KKIAPAY_SANDBOX === 'true'},
          data: "RECHARGE",
          name: "${escapeHtml(pro.full_name || '')}",
          email: "${escapeHtml(pro.contact_email || '')}",
          phone: "${escapeHtml(pro.phone || '')}"
        });
      }
      
      addSuccessListener(function(response) {
        if (response && response.transactionId) {
          location.href = '/mon-espace-pro/solde/verifier?transaction_id=' + encodeURIComponent(response.transactionId);
        }
      });
    </script>
  `, pro));
});

// --- VÉRIFICATION DU PAIEMENT KKIAPAY ---
router.get('/solde/verifier', async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, '/mon-espace-pro');
  const pro = connected.pro;
  
  const transactionId = String(req.query.transaction_id || '').trim();
  if (!transactionId) return res.redirect(303, '/mon-espace-pro/solde?error=' + encodeURIComponent('Transaction manquante'));
  
  const verification = await verifyKkiapayTransaction(transactionId, 100);
  if (!verification.success) {
    return res.redirect(303, '/mon-espace-pro/solde?error=' + encodeURIComponent('Paiement non confirmé. Si vous avez été débité, contactez-nous avec la réf : ' + transactionId.slice(0, 20)));
  }
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['recharge-' + transactionId]);
    
    const claimed = await client.query(
      `INSERT INTO used_transactions (transaction_id, purpose, ref_id) VALUES ($1, 'recharge', $2) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`,
      [transactionId, pro.id]
    );
    if (!claimed.rows.length) {
      await client.query('ROLLBACK');
      return res.redirect(303, '/mon-espace-pro/solde?error=' + encodeURIComponent('Cette transaction a déjà été utilisée'));
    }
    
    const amount = Math.floor(Number(verification.amount || 0));
    if (amount < 100) {
      await client.query('ROLLBACK');
      return res.redirect(303, '/mon-espace-pro/solde?error=' + encodeURIComponent('Montant invalide'));
    }
    
    const updated = await client.query(
      `UPDATE professional_applications 
       SET recharge_balance = COALESCE(recharge_balance, 0) + $1 
       WHERE id = $2 
       RETURNING recharge_balance, referral_balance`,
      [amount, pro.id]
    );
    
    await client.query(
      `INSERT INTO wallet_transactions (pro_id, type, amount, balance_recharge_after, balance_parrainage_after, description, reference)
       VALUES ($1, 'recharge', $2, $3, $4, 'Recharge Mobile Money', $5)`,
      [pro.id, amount, updated.rows[0].recharge_balance, updated.rows[0].referral_balance, transactionId]
    );
    
    await client.query('COMMIT');
    return res.redirect(303, '/mon-espace-pro/solde?success=1&amount=' + amount);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Recharge verify error:', e);
    return res.redirect(303, '/mon-espace-pro/solde?error=' + encodeURIComponent('Erreur technique'));
  } finally {
    client.release();
  }
});

// --- TRANSFERT PARRAINAGE → RECHARGÉ ---
router.get('/solde', async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, '/mon-espace-pro');
  const pro = connected.pro;
  
  const recharge = Number(pro.recharge_balance || 0);
  const parrainage = Number(pro.referral_balance || 0);
  const total = recharge + parrainage;
  
  const historyRes = await pool.query(`
    SELECT type, amount, balance_recharge_after, balance_parrainage_after, description, created_at
    FROM wallet_transactions 
    WHERE pro_id = $1 
    ORDER BY created_at DESC 
    LIMIT 50
  `, [pro.id]);
  
  const typeLabels = {
    'recharge': { label: '💳 Recharge', color: '#10b981', sign: '+' },
    'debit': { label: '💸 Débit', color: '#ef4444', sign: '−' },
    'credit_parrainage': { label: '🎁 Parrainage', color: '#8b5cf6', sign: '+' },
    'transfert': { label: '🔄 Transfert', color: '#3b82f6', sign: '' }
  };
  
  const historyRows = historyRes.rows.map(t => {
    const tl = typeLabels[t.type] || { label: t.type, color: '#64748b', sign: '' };
    return `
      <tr style="border-bottom:1px solid #e2e8f0;">
        <td style="padding:10px; font-size:12px; color:#64748b;">${new Date(t.created_at).toLocaleString('fr-FR')}</td>
        <td style="padding:10px;"><span style="background:${tl.color}20; color:${tl.color}; padding:3px 8px; border-radius:6px; font-size:11px; font-weight:bold;">${tl.label}</span></td>
        <td style="padding:10px; font-weight:bold; color:${tl.color};">${tl.sign}${t.amount.toLocaleString('fr-FR')} F</td>
        <td style="padding:10px; font-size:12px; color:#475569;">${escapeHtml(t.description || '')}</td>
        <td style="padding:10px; font-size:11px; color:#64748b; text-align:right;">R: ${Number(t.balance_recharge_after).toLocaleString('fr-FR')} F<br>P: ${Number(t.balance_parrainage_after).toLocaleString('fr-FR')} F</td>
      </tr>
    `;
  }).join('');
  
  const success = req.query.success === '1' ? req.query.amount : null;
  const error = req.query.error ? decodeURIComponent(req.query.error) : '';
  
  const amounts = [1000, 2000, 5000, 10000, 20000, 50000];
  const amountButtons = amounts.map(a => `
    <button type="button" onclick="choisirMontant(${a})" style="padding:16px 20px; font-size:16px; font-weight:bold; border:2px solid #10b981; background:white; color:#10b981; border-radius:10px; cursor:pointer;">
      ${a.toLocaleString('fr-FR')} F
    </button>
  `).join('');
  
  res.send(page("Mon Solde", `
    <section class="card" style="max-width:700px; margin:20px auto;">
      
      ${success ? `<div style="background:#f0fdf4; border:2px solid #10b981; padding:15px; border-radius:10px; margin-bottom:15px; text-align:center;"><strong style="color:#065f46;">✅ Recharge réussie ! +${Number(success).toLocaleString('fr-FR')} FCFA ajoutés à votre solde.</strong></div>` : ''}
      ${error ? `<div style="background:#fef2f2; border:2px solid #ef4444; padding:15px; border-radius:10px; margin-bottom:15px; text-align:center;"><strong style="color:#991b1b;">❌ ${escapeHtml(error)}</strong></div>` : ''}
      
      <h1 style="margin-top:0; text-align:center;">💳 Mon Solde</h1>
      
      <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:12px; margin-bottom:20px;">
        <div style="background:#eff6ff; padding:15px; border-radius:12px; text-align:center;">
          <div style="font-size:11px; color:#64748b; text-transform:uppercase;">Rechargé</div>
          <div style="font-size:24px; font-weight:900; color:#1e40af;">${recharge.toLocaleString('fr-FR')} F</div>
        </div>
        <div style="background:#faf5ff; padding:15px; border-radius:12px; text-align:center;">
          <div style="font-size:11px; color:#64748b; text-transform:uppercase;">Parrainage</div>
          <div style="font-size:24px; font-weight:900; color:#8b5cf6;">${parrainage.toLocaleString('fr-FR')} F</div>
        </div>
        <div style="background:#f0fdf4; padding:15px; border-radius:12px; text-align:center; border:2px solid #10b981;">
          <div style="font-size:11px; color:#065f46; text-transform:uppercase; font-weight:bold;">Total utilisable</div>
          <div style="font-size:26px; font-weight:900; color:#10b981;">${total.toLocaleString('fr-FR')} F</div>
        </div>
      </div>
      
      ${parrainage > 0 ? `
        <div style="background:#faf5ff; padding:15px; border-radius:10px; margin-bottom:20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
          <div>
            <strong>🎁 Solde de parrainage : ${parrainage.toLocaleString('fr-FR')} FCFA</strong>
            <p style="margin:5px 0 0; font-size:12px; color:#64748b;">Basculez-le vers votre solde principal pour l'utiliser.</p>
          </div>
          <form method="POST" action="/mon-espace-pro/solde/transferer" style="margin:0;">
            <button type="submit" class="button" style="background:#8b5cf6; margin:0; padding:10px 20px; font-size:14px;">🔄 Basculer vers rechargé</button>
          </form>
        </div>
      ` : ''}
      
      <div style="background:#f8fafc; padding:20px; border-radius:12px; margin-bottom:20px;">
  <h3 style="margin-top:0;">💳 Recharger mon compte</h3>
  <p style="font-size:13px; color:#64748b; margin-bottom:15px;">Choisissez un montant ou entrez le vôtre.</p>
  
  <!-- Boutons montants fixes -->
  <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:10px; margin-bottom:20px;">
    ${amountButtons}
  </div>
  
  <!-- Montant libre -->
  <div style="background:white; padding:15px; border-radius:10px; border:1px solid #e2e8f0;">
    <label style="display:block; font-weight:bold; margin-bottom:8px; font-size:14px;">Ou entrez un montant libre :</label>
    <div style="display:flex; gap:10px; flex-wrap:wrap;">
      <input type="number" id="customAmount" placeholder="Ex: 800" min="100" max="100000" style="flex:1; min-width:150px; padding:12px; border-radius:8px; border:1px solid #cbd5e1; font-size:16px;">
      <button type="button" onclick="choisirMontantLibre()" style="padding:12px 24px; background:#10b981; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">💳 Recharger</button>
    </div>
    <p style="font-size:11px; color:#64748b; margin:8px 0 0;">Minimum : 100 FCFA · Maximum : 100 000 FCFA</p>
  </div>
</div>
      
      <!-- MODALE DE CHOIX DE MÉTHODE -->
      <div id="methodModal" style="display:none; position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.6); z-index:9999; align-items:center; justify-content:center;">
        <div style="background:white; padding:25px; border-radius:16px; max-width:420px; width:90%; margin:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:15px;">
            <h3 style="margin:0;">Choisir la méthode</h3>
            <button onclick="fermerModale()" style="background:none; border:none; font-size:24px; cursor:pointer;">✕</button>
          </div>
          <p style="font-size:14px; color:#475569; text-align:center; margin-bottom:20px;">Montant : <strong id="montantChoisi" style="font-size:20px; color:#10b981;"></strong></p>
          
          <div style="display:flex; flex-direction:column; gap:12px;">
            <button type="button" onclick="payerSasPay()" style="padding:16px; background:white; border:2px solid #10b981; border-radius:12px; cursor:pointer; display:flex; align-items:center; justify-content:center;">
              <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815264/logo_saspay.png" alt="SasPay" style="height:45px;">
            </button>
            <button type="button" onclick="payerKkiapay()" style="padding:16px; background:white; border:2px solid #2563eb; border-radius:12px; cursor:pointer; display:flex; align-items:center; justify-content:center;">
              <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796814649/logo_kkiapay1.png" alt="Kkiapay" style="height:45px;">
            </button>
          </div>
          
          <div id="saspayForm" style="display:none; margin-top:15px; padding:15px; background:#f8fafc; border-radius:10px;">
            <label style="display:block; font-weight:bold; margin-bottom:6px; font-size:13px;">Votre numéro Mobile Money *</label>
            <input type="tel" id="sasPhone" placeholder="01XXXXXXXX" style="width:100%; padding:12px; border-radius:8px; border:1px solid #ccc; margin-bottom:12px;">
            <label style="display:block; font-weight:bold; margin-bottom:8px; font-size:13px; text-align:center;">Réseau</label>
            <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:8px; margin-bottom:12px;">
              <label class="sas-net" style="border:2px solid #f59e0b; border-radius:8px; padding:8px; text-align:center; cursor:pointer; background:white;">
                <input type="radio" name="sas_network" value="mtn_bj" checked style="display:none;">
                <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815394/logo_MTN.png" alt="MTN" style="height:22px;">
              </label>
              <label class="sas-net" style="border:2px solid #e2e8f0; border-radius:8px; padding:8px; text-align:center; cursor:pointer; background:white;">
                <input type="radio" name="sas_network" value="moov_bj" style="display:none;">
                <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815456/moov_logo.png" alt="Moov" style="height:22px;">
              </label>
              <label class="sas-net" style="border:2px solid #e2e8f0; border-radius:8px; padding:8px; text-align:center; cursor:pointer; background:white;">
                <input type="radio" name="sas_network" value="celtiis_bj" style="display:none;">
                <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815332/celtis_logo.jpg" alt="Celtiis" style="height:22px;">
              </label>
            </div>
            <button type="button" onclick="lancerSasPay()" style="width:100%; padding:12px; background:#10b981; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">📱 Envoyer la demande</button>
          </div>
        </div>
      </div>
      
      <div style="margin-top:30px;">
        <h3>📋 Historique des mouvements</h3>
        ${historyRows ? `<div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead><tr style="background:#f8fafc;"><th style="padding:10px; text-align:left;">Date</th><th style="padding:10px; text-align:left;">Type</th><th style="padding:10px; text-align:left;">Montant</th><th style="padding:10px; text-align:left;">Description</th><th style="padding:10px; text-align:right;">Solde après</th></tr></thead>
          <tbody>${historyRows}</tbody>
        </table></div>` : '<p style="color:#64748b;">Aucun mouvement pour le moment.</p>'}
      </div>
      
      <p style="text-align:center; margin-top:20px;"><a href="/mon-espace-pro" style="color:#64748b;">← Retour à mon espace</a></p>
    </section>
    
    <script src="https://cdn.kkiapay.me/k.js"></script>
    <script>
      var currentAmount = 0;
      
      function choisirMontant(amount) {
        currentAmount = amount;
        document.getElementById('montantChoisi').textContent = amount.toLocaleString('fr-FR') + ' FCFA';
        document.getElementById('methodModal').style.display = 'flex';
        document.getElementById('saspayForm').style.display = 'none';
      }

      function choisirMontantLibre() {
  const input = document.getElementById('customAmount');
  const amount = parseInt(input.value, 10);
  
  if (!amount || amount < 100) {
    Swal.fire('Erreur', 'Le montant minimum est de 100 FCFA.', 'error');
    return;
  }
  if (amount > 100000) {
    Swal.fire('Erreur', 'Le montant maximum est de 100 000 FCFA.', 'error');
    return;
  }
  
  choisirMontant(amount);
}
      
      function fermerModale() {
        document.getElementById('methodModal').style.display = 'none';
      }
      
      function payerSasPay() {
        document.getElementById('saspayForm').style.display = 'block';
      }
      
      function payerKkiapay() {
        fermerModale();
        openKkiapayWidget({
          amount: currentAmount,
          api_key: "${process.env.KKIAPAY_PUBLIC_KEY || ''}",
          sandbox: ${process.env.KKIAPAY_SANDBOX === 'true'},
          data: "RECHARGE",
          name: "${escapeHtml(pro.full_name || '')}",
          email: "${escapeHtml(pro.contact_email || '')}",
          phone: "${escapeHtml(pro.phone || '')}"
        });
      }
      
      document.querySelectorAll('.sas-net').forEach(function(el) {
        el.addEventListener('click', function() {
          document.querySelectorAll('.sas-net').forEach(function(e) { e.style.borderColor = '#e2e8f0'; });
          this.style.borderColor = '#10b981';
          this.querySelector('input').checked = true;
        });
      });
      
      async function lancerSasPay() {
        var phone = document.getElementById('sasPhone').value.trim();
        var network = document.querySelector('input[name="sas_network"]:checked').value;
        
        if (!phone || !/^01[0-9]{8}$/.test(phone)) {
          Swal.fire('Erreur', 'Numéro invalide (ex: 01XXXXXXXX)', 'error');
          return;
        }
        
        try {
          const res = await fetch('/api/paiement/saspay/initier', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              montant: currentAmount,
              telephone: "+229" + phone,
              nom: "Recharge",
              email: "",
              network: network,
              description: "RECHARGE|${pro.id}"
            })
          });
          const data = await res.json();
          
          if (data.ok) {
            fermerModale();
            Swal.fire({
              icon: 'info',
              title: 'Demande envoyée !',
              text: 'Une demande de paiement a été envoyée sur votre téléphone. Confirmez sur votre Mobile Money pour créditer votre solde.',
              confirmButtonText: 'OK',
              confirmButtonColor: '#10b981'
            }).then(() => {
              setTimeout(() => location.reload(), 3000); 
            });
          } else {
            Swal.fire('Erreur', data.error || 'Échec', 'error');
          }
        } catch (e) {
          Swal.fire('Erreur réseau', 'Veuillez réessayer', 'error');
        }
      }
      
      addSuccessListener(function(response) {
        if (response && response.transactionId) {
          location.href = '/mon-espace-pro/solde/verifier?transaction_id=' + encodeURIComponent(response.transactionId);
        }
      });
    </script>
  `, pro));
});

  // ==========================================
// SÉCURITÉ : MOT DE PASSE OPTIONNEL
// ==========================================
router.get('/securite', async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, '/mon-espace-pro');
  const pro = connected.pro;
  
  const hasPassword = !!pro.password_hash;
  const success = req.query.success ? decodeURIComponent(req.query.success) : '';
  const error = req.query.error ? decodeURIComponent(req.query.error) : '';
  
  res.send(page("Sécurité", `
    <section class="card" style="max-width:600px; margin:20px auto;">
      <h1 style="text-align:center;">🔐 Sécurité de mon compte</h1>
      
      ${success ? `<div style="background:#f0fdf4; border:2px solid #10b981; padding:15px; border-radius:10px; margin-bottom:15px; text-align:center;"><strong style="color:#065f46;">✅ ${escapeHtml(success)}</strong></div>` : ''}
      ${error ? `<div style="background:#fef2f2; border:2px solid #ef4444; padding:15px; border-radius:10px; margin-bottom:15px; text-align:center;"><strong style="color:#991b1b;">❌ ${escapeHtml(error)}</strong></div>` : ''}
      
      <div style="background:#eff6ff; padding:15px; border-radius:10px; margin-bottom:20px;">
        <p style="margin:0; font-size:14px; color:#1e40af;">
          <strong>Votre Code Pro :</strong> <code style="background:#1e293b; color:#fbbf24; padding:4px 10px; border-radius:6px; font-size:15px;">${escapeHtml(pro.pro_code || 'N/A')}</code>
        </p>
        <p style="margin:8px 0 0; font-size:12px; color:#3b82f6;">
          C'est votre identifiant principal. Ne le partagez avec personne.
        </p>
      </div>
      
      ${hasPassword ? `
        <div style="background:#f0fdf4; padding:15px; border-radius:10px; margin-bottom:20px; border-left:4px solid #10b981;">
          <p style="margin:0; font-size:14px; color:#065f46;">
            ✅ <strong>Mot de passe activé</strong> — Votre compte est protégé par un mot de passe.
          </p>
        </div>
        
        <form method="POST" action="/mon-espace-pro/securite/desactiver" style="margin-bottom:20px;">
          <button type="submit" class="danger" style="width:100%;" onclick="return confirm('Désactiver le mot de passe ? Vous vous connecterez uniquement avec votre Code Pro.');">
            🔓 Désactiver le mot de passe
          </button>
        </form>
        
        <h3 style="margin-top:20px;">🔑 Modifier le mot de passe</h3>
        <form method="POST" action="/mon-espace-pro/securite/modifier">
          <label style="font-size:13px; font-weight:bold; display:block; margin-bottom:5px;">Mot de passe actuel</label>
          <input type="password" name="current_password" required style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">
          
          <label style="font-size:13px; font-weight:bold; display:block; margin-bottom:5px;">Nouveau mot de passe (min 8 caractères)</label>
          <input type="password" name="new_password" required minlength="8" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">
          
          <label style="font-size:13px; font-weight:bold; display:block; margin-bottom:5px;">Confirmer le nouveau mot de passe</label>
          <input type="password" name="confirm_password" required minlength="8" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">
          
          <button type="submit" class="button" style="width:100%;">💾 Modifier le mot de passe</button>
        </form>
      ` : `
        <div style="background:#fffbeb; padding:15px; border-radius:10px; margin-bottom:20px; border-left:4px solid #f59e0b;">
          <p style="margin:0; font-size:14px; color:#92400e;">
            ⚠️ <strong>Aucun mot de passe configuré</strong> — Votre compte est protégé uniquement par votre Code Pro.
          </p>
          <p style="margin:8px 0 0; font-size:12px; color:#78350f;">
            Pour renforcer la sécurité, définissez un mot de passe. Vous devrez alors saisir Code Pro + Mot de passe pour vous connecter.
          </p>
        </div>
        
        <h3>🔒 Définir un mot de passe</h3>
        <form method="POST" action="/mon-espace-pro/securite/activer">
          <label style="font-size:13px; font-weight:bold; display:block; margin-bottom:5px;">Mot de passe (min 8 caractères)</label>
          <input type="password" name="password" required minlength="8" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">
          
          <label style="font-size:13px; font-weight:bold; display:block; margin-bottom:5px;">Confirmer le mot de passe</label>
          <input type="password" name="confirm" required minlength="8" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">
          
          <button type="submit" class="button success" style="width:100%;">🔐 Activer le mot de passe</button>
        </form>
      `}
      
      <p style="text-align:center; margin-top:20px;"><a href="/mon-espace-pro" style="color:#64748b;">← Retour à mon espace</a></p>
    </section>
  `, pro));
});

// --- ACTIVER LE MOT DE PASSE ---
router.post('/securite/activer', async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, '/mon-espace-pro');
  const pro = connected.pro;
  
  const password = String(req.body.password || '');
  const confirm = String(req.body.confirm || '');
  
  if (password.length < 8) return res.redirect(303, '/mon-espace-pro/securite?error=' + encodeURIComponent('Mot de passe trop court (min 8 caractères)'));
  if (password !== confirm) return res.redirect(303, '/mon-espace-pro/securite?error=' + encodeURIComponent('Les mots de passe ne correspondent pas'));
  
  const bcrypt = require('bcrypt');
  const hash = await bcrypt.hash(password, 12);
  
  await pool.query(`UPDATE professional_applications SET password_hash = $1, password_enabled = true WHERE id = $2`, [hash, pro.id]);
  await logAdminAction('pro_password_enabled', 'pro', pro.id, `[Pro #${pro.id}] Mot de passe activé`);
  
  res.redirect(303, '/mon-espace-pro/securite?success=' + encodeURIComponent('Mot de passe activé avec succès'));
});

// --- MODIFIER LE MOT DE PASSE ---
router.post('/securite/modifier', async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, '/mon-espace-pro');
  const pro = connected.pro;
  
  const current = String(req.body.current_password || '');
  const newPass = String(req.body.new_password || '');
  const confirm = String(req.body.confirm_password || '');
  
  const bcrypt = require('bcrypt');
  const valid = await bcrypt.compare(current, pro.password_hash);
  if (!valid) return res.redirect(303, '/mon-espace-pro/securite?error=' + encodeURIComponent('Mot de passe actuel incorrect'));
  
  if (newPass.length < 8) return res.redirect(303, '/mon-espace-pro/securite?error=' + encodeURIComponent('Nouveau mot de passe trop court'));
  if (newPass !== confirm) return res.redirect(303, '/mon-espace-pro/securite?error=' + encodeURIComponent('Les mots de passe ne correspondent pas'));
  
  const hash = await bcrypt.hash(newPass, 12);
  await pool.query(`UPDATE professional_applications SET password_hash = $1 WHERE id = $2`, [hash, pro.id]);
  
  res.redirect(303, '/mon-espace-pro/securite?success=' + encodeURIComponent('Mot de passe modifié'));
});

// --- DÉSACTIVER LE MOT DE PASSE ---
router.post('/securite/desactiver', async (req, res) => {
  const connected = await getConnectedPro(req);
  if (!connected) return res.redirect(303, '/mon-espace-pro');
  const pro = connected.pro;
  
  await pool.query(`UPDATE professional_applications SET password_hash = NULL, password_enabled = false WHERE id = $1`, [pro.id]);
  await logAdminAction('pro_password_disabled', 'pro', pro.id, `[Pro #${pro.id}] Mot de passe désactivé`);
  
  res.redirect(303, '/mon-espace-pro/securite?success=' + encodeURIComponent('Mot de passe désactivé'));
});
  // --- API : Vérifier si un pro a un mot de passe ---
router.get('/api/check-pro-password', async (req, res) => {
  const code = String(req.query.code || '').trim().toUpperCase();
  if (!code || code.length < 10) return res.json({ hasPassword: false });
  try {
    const r = await pool.query(`SELECT password_enabled FROM professional_applications WHERE pro_code = $1`, [code]);
    res.json({ hasPassword: r.rows.length > 0 && r.rows[0].password_enabled });
  } catch (e) {
    res.json({ hasPassword: false });
  }
});
  // ==========================================
// RÉCUPÉRATION : CODE PRO + MOT DE PASSE
// ==========================================
router.get('/reinitialiser', async (req, res) => {
  const step = req.query.step || 'phone';
  const error = req.query.error ? decodeURIComponent(req.query.error) : '';
  const success = req.query.success ? decodeURIComponent(req.query.success) : '';
  
  res.send(page("Récupération", `
    <section class="card" style="max-width:460px; margin:40px auto;">
      <h1 style="text-align:center;">🔐 Récupération de compte</h1>
      
      ${error ? `<div style="background:#fef2f2; border:2px solid #ef4444; padding:15px; border-radius:10px; margin-bottom:15px; text-align:center;"><strong style="color:#991b1b;">❌ ${escapeHtml(error)}</strong></div>` : ''}
      ${success ? `<div style="background:#f0fdf4; border:2px solid #10b981; padding:15px; border-radius:10px; margin-bottom:15px; text-align:center;"><strong style="color:#065f46;">✅ ${escapeHtml(success)}</strong></div>` : ''}
      
      ${step === 'phone' ? `
        <p style="text-align:center; font-size:14px; color:#64748b; margin-bottom:15px;">
          Entrez votre numéro de téléphone (utilisé à l'inscription) pour recevoir un code de récupération.
        </p>
        <form method="POST" action="/mon-espace-pro/reinitialiser/envoyer-code">
          <label style="font-size:13px; font-weight:bold;">Numéro de téléphone *</label>
          <input name="phone" required maxlength="20" pattern="01[0-9]{8}" placeholder="01XXXXXXXX" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:15px; text-align:center;">
          <button type="submit" class="button" style="width:100%;">📩 Recevoir le code par SMS</button>
        </form>
      ` : step === 'otp' ? `
        <p style="text-align:center; font-size:14px; color:#64748b; margin-bottom:15px;">
          Un code à 6 chiffres a été envoyé au <strong>${escapeHtml(req.query.phone || '')}</strong>.
        </p>
        <form method="POST" action="/mon-espace-pro/reinitialiser/verifier-code">
          <input type="hidden" name="phone" value="${escapeHtml(req.query.phone || '')}">
          <label style="font-size:13px; font-weight:bold;">Code reçu *</label>
          <input name="otp" required maxlength="6" pattern="[0-9]{6}" placeholder="123456" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:15px; text-align:center; font-size:20px; letter-spacing:4px;">
          <button type="submit" class="button" style="width:100%;">✅ Vérifier le code</button>
        </form>
      ` : step === 'result' ? `
        <div style="background:#f0fdf4; border:2px solid #10b981; padding:20px; border-radius:12px; text-align:center;">
          <h2 style="color:#065f46; margin-top:0;">✅ Compte retrouvé !</h2>
          <p style="font-size:14px; color:#374151;">Votre Code Pro :</p>
          <div style="font-size:32px; font-weight:900; font-family:monospace; color:#1e3a8a; background:white; padding:15px; border-radius:8px; letter-spacing:3px; margin:10px 0;">${escapeHtml(req.query.pro_code || '')}</div>
          <p style="font-size:13px; color:#64748b;">Notez-le précieusement.</p>
          <a href="/mon-espace-pro" class="button" style="margin-top:15px; width:100%;">→ Se connecter</a>
        </div>
      ` : ''}
      
      <p style="text-align:center; margin-top:20px; font-size:13px;">
        <a href="/mon-espace-pro" style="color:#64748b;">← Retour à la connexion</a>
      </p>
      <p style="text-align:center; margin-top:10px; font-size:12px; color:#94a3b8;">
        Si vous avez tout perdu (Code Pro + téléphone + email), <a href="/contact" style="color:#3b82f6;">contactez-nous</a>.
      </p>
    </section>
  `, null));
});

// --- ENVOYER LE CODE OTP ---
router.post('/reinitialiser/envoyer-code', async (req, res) => {
  const phone = cleanBeninPhone(req.body.phone);
  if (!phone) return res.redirect(303, '/mon-espace-pro/reinitialiser?error=' + encodeURIComponent('Numéro invalide'));
  
  // Rate limiting
  if (!(await takeRateLimit('reinit_pro_' + phone, 3, 60 * 60 * 1000))) {
    return res.redirect(303, '/mon-espace-pro/reinitialiser?error=' + encodeURIComponent('Trop de tentatives. Réessayez dans 1 heure.'));
  }
  
  // Vérifier que le numéro correspond à un pro
  const r = await pool.query(`SELECT id FROM professional_applications WHERE phone = $1 AND status = 'approved'`, [phone]);
  if (!r.rows.length) {
    // On ne révèle pas si le numéro existe ou pas (anti-énumération)
    return res.redirect(303, '/mon-espace-pro/reinitialiser?step=otp&phone=' + encodeURIComponent(phone));
  }
  
  // Générer et stocker l'OTP
  const otp = crypto.randomInt(100000, 999999).toString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  
  await pool.query(
    `INSERT INTO otp_codes (phone, code, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (phone) DO UPDATE SET code = $2, expires_at = $3, used_at = NULL`,
    [phone, otp, expiresAt]
  );
  
  // Envoyer par SMS
  try {
    await sendSMS(phone, `TrouveMoi: Votre code de récupération est ${otp}. Il expire dans 10 minutes.`);
  } catch (e) {
    console.error('Erreur envoi OTP récupération:', e.message);
  }
  
  res.redirect(303, '/mon-espace-pro/reinitialiser?step=otp&phone=' + encodeURIComponent(phone));
});

// --- VÉRIFIER LE CODE OTP ---
router.post('/reinitialiser/verifier-code', async (req, res) => {
  const phone = cleanBeninPhone(req.body.phone);
  const otp = String(req.body.otp || '').trim();
  
  if (!phone || !/^\d{6}$/.test(otp)) {
    return res.redirect(303, '/mon-espace-pro/reinitialiser?error=' + encodeURIComponent('Code invalide'));
  }
  
  try {
    const r = await pool.query(
      `SELECT code FROM otp_codes WHERE phone = $1 AND expires_at > NOW() AND used_at IS NULL`,
      [phone]
    );
    
    if (!r.rows.length || r.rows[0].code !== otp) {
      return res.redirect(303, '/mon-espace-pro/reinitialiser?step=otp&phone=' + encodeURIComponent(phone) + '&error=' + encodeURIComponent('Code incorrect ou expiré'));
    }
    
    // Marquer OTP utilisé
    await pool.query(`UPDATE otp_codes SET used_at = NOW() WHERE phone = $1`, [phone]);
    
    // Récupérer le Code Pro
    const proRes = await pool.query(`SELECT pro_code FROM professional_applications WHERE phone = $1 AND status = 'approved'`, [phone]);
    if (!proRes.rows.length) {
      return res.redirect(303, '/mon-espace-pro/reinitialiser?error=' + encodeURIComponent('Aucun compte trouvé'));
    }
    
    const proCode = proRes.rows[0].pro_code;
    
    // Proposer aussi de réinitialiser le mot de passe
    res.redirect(303, '/mon-espace-pro/reinitialiser?step=result&pro_code=' + encodeURIComponent(proCode) + '&phone=' + encodeURIComponent(phone));
  } catch (e) {
    console.error('Erreur vérif OTP:', e.message);
    res.redirect(303, '/mon-espace-pro/reinitialiser?error=' + encodeURIComponent('Erreur technique'));
  }
});
  return router;
};
