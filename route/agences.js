const express = require('express');
const { debitWallet } = require('../wallet');
const { saspayBlock } = require('../saspay-widget');

module.exports = function(pool, page, getConnectedPro, escapeHtml, safeCoord, cleanBeninPhone, upload, uploadToCloudinary, deleteFromCloudinary, BYPASS_PAYMENT, verifyKkiapayTransaction) {
  const router = express.Router();

  // Vérification CSRF (double soumission du cookie tm_pro_csrf)
  function csrfOk(req) {
    let cookieToken = null;
    for (const item of (req.headers.cookie || "").split(";")) {
      const [key, ...val] = item.trim().split("=");
      if (key === "tm_pro_csrf") cookieToken = val.join("=");
    }
    const submitted = (req.body && req.body.csrfToken) || "";
    return !!(cookieToken && submitted && cookieToken === submitted);
  }
  const csrfFail = (res) => res.status(403).send(page("Erreur de sécurité", "<section class='card' style='text-align:center;'><h1>🔒 Session expirée</h1><a href='/mon-espace-pro/agences'>Retour</a></section>", null));

  // ✅ CSS pour rendre le tableau des horaires joli sur mobile
  const horairesCss = `
    <style>
      .horaires-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      .horaire-row { display: flex; align-items: center; gap: 8px; font-size: 14px; }
      .horaire-jour { width: 80px; font-weight: 600; text-transform: capitalize; }
      .horaire-time { flex: 1; padding: 8px; border: 1px solid #cbd5e1; border-radius: 6px; margin: 0; font-size: 13px; background: white; }
      .horaire-sep { color: #94a3b8; font-size: 12px; }
      @media (max-width: 600px) {
        .horaires-grid { grid-template-columns: 1fr; }
        .horaire-jour { width: 70px; font-size: 13px; }
        .horaire-time { padding: 6px; }
      }
    </style>
  `;

  // --- 1. LISTE DES AGENCES DU PRO ---
  router.get("/mon-espace-pro/agences", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");

    const agenciesResult = await pool.query("SELECT * FROM agencies WHERE parent_pro_id = $1 ORDER BY created_at DESC", [proConnected.pro.id]);
    
    const listHtml = agenciesResult.rows.map(a => {
      let badge = "";
      if (a.status === "pending_payment") badge = `<span class="badge" style="background:#fef3c7;color:#92400e;">⏳ Attente paiement</span>`;
      else if (a.status === "pending_validation") badge = `<span class="badge" style="background:#dbeafe;color:#1e40af;">⏳ Attente validation</span>`;
      else if (a.status === "approved" && a.closed_at) badge = `<span class="badge" style="background:#e5e7eb;color:#374151;">🔒 Fermée temporairement</span>`;
      else if (a.status === "approved") badge = `<span class="badge" style="background:#d1fae5;color:#065f46;">✅ En ligne</span>`;
      else badge = `<span class="badge" style="background:#fee2e2;color:#991b1b;">❌ Refusée</span>`;

      return `
        <a href="/mon-espace-pro/agences/${a.id}" style="text-decoration:none; color:inherit; display:block; margin-bottom:12px;" onmouseover="this.style.opacity='0.8'" onmouseout="this.style.opacity='1'">
          <div style="padding:16px; border:1px solid #e5e7eb; border-radius:12px; background:white; display:flex; justify-content:space-between; align-items:center;">
            <div><strong style="font-size:16px; color:#1e40af;">${escapeHtml(a.name)}</strong><br><span style="font-size:13px; color:#6b7280;">📍 ${escapeHtml(a.address)}</span></div>
            <div>${badge}</div>
          </div>
        </a>`;
    }).join("");

    res.send(page("Mes Agences", `
      <section class="card" style="max-width: 700px; margin: 40px auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <h1 style="margin:0;">📋 Mes Agences</h1>
          <a href="/mon-espace-pro" class="button secondary" style="margin:0;">← Retour</a>
        </div>
        ${agenciesResult.rows.length ? `<div style="display:flex; gap:10px; flex-wrap:wrap; margin-bottom:16px;">
          <form method="POST" action="/mon-espace-pro/agences/fermer-toutes" style="margin:0;" onsubmit="return confirm('Fermer temporairement toutes vos agences ?');"><button type="submit" style="padding:10px 16px; background:#475569; color:#fff; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">🔒 Fermer toutes</button></form>
          <form method="POST" action="/mon-espace-pro/agences/rouvrir-toutes" style="margin:0;"><button type="submit" style="padding:10px 16px; background:#0f766e; color:#fff; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">🔓 Rouvrir toutes</button></form>
          <form method="POST" action="/mon-espace-pro/agences/supprimer-toutes" style="margin:0;" onsubmit="return confirm('Supprimer DÉFINITIVEMENT toutes vos agences ? Cette action est irréversible.');"><button type="submit" style="padding:10px 16px; background:#b91c1c; color:#fff; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">🗑️ Supprimer toutes</button></form>
        </div>` : ""}
        ${listHtml || `<div style="text-align:center; padding:40px; background:#f9fafb; border-radius:12px; border:1px dashed #cbd5e0;"><p style="color:#6b7280;">Vous n'avez pas encore d'agence.</p></div>`}
      </section>`, proConnected));
  });

  // --- 2. AJOUTER UNE AGENCE (GET) ---
  router.get("/mon-espace-pro/agences/nouvelle", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");

    if (proConnected.pro.subscription_status === 'expired' || (proConnected.pro.subscription_expires_at && new Date(proConnected.pro.subscription_expires_at) < new Date())) {
      return res.redirect(303, "/mon-espace-pro/payer-abonnement");
    }
    
    if (!["agence", "metier"].includes(req.query.type)) return res.redirect(303, "/mon-espace-pro/agences/ajouter");
    const kind = req.query.type;
    const kindLabel = kind === "metier" ? "un métier" : "une agence";
    res.send(page("Ajouter " + kindLabel, `
      ${horairesCss}
      <section class="card" style="max-width: 700px; margin: 40px auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <h1 style="margin:0;">➕ Ajouter ${kindLabel}</h1>
          <a href="/mon-espace-pro/agences" class="button secondary" style="margin:0;">← Retour</a>
        </div>
        <div style="background:#f8fafc; padding:20px; border-radius:12px; border:1px solid #e2e8f0;">
          <form action="/mon-espace-pro/agences/nouvelle" method="POST" enctype="multipart/form-data">
            <input type="hidden" name="kind" value="${kind}">
            <label>Nom ${kind === "metier" ? "de l'activité" : "de l'agence"} *</label><input name="name" required maxlength="200">
            ${kind === "metier" ? '<label>Métier exercé *</label><input name="profession" required maxlength="120" placeholder="Ex. Menuisier">' : ""}
            <label>Description (optionnel)</label><textarea name="description" maxlength="800" rows="3" style="width:100%; box-sizing:border-box;"></textarea>
            <label>Adresse exacte (optionnel)</label>
<input name="address" id="agency-address" maxlength="300">
<input type="hidden" name="latitude" id="agency-lat"><input type="hidden" name="longitude" id="agency-lng">
<button type="button" onclick="getLocationAgency()" style="background:#3b82f6; width:100%; margin:10px 0;">📍 Utiliser ma position actuelle</button>
<p id="gps-status-agency" style="text-align:center; color:#2563eb; font-weight:bold;"></p>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-top:10px;">
              <div><label>Téléphone (optionnel)</label><input name="agency_phone" type="tel" maxlength="30" placeholder="01XXXXXXXX"></div>
              <div><label>WhatsApp (optionnel)</label><input name="agency_whatsapp" type="tel" maxlength="30" placeholder="01XXXXXXXX"></div>
            </div>
            
            <label style="margin-top:15px; display:block;">Fermeture temporaire (optionnel)</label>
            <input type="date" name="unavailable_until" style="margin-bottom:15px;" title="Si l'agence est fermée pour une période">

            <div style="background:#f8fafc; padding:15px; border-radius:12px; border:1px solid #e2e8f0; margin-bottom:15px;">
              <label style="font-weight:bold; margin-bottom:10px; display:block; color:#1e40af;">🕒 Horaires d'ouverture (laisser vide si fermé ce jour-là)</label>
              <div class="horaires-grid">
                ${['lundi','mardi','mercredi','jeudi','vendredi','samedi','dimanche'].map(j => `
                  <div class="horaire-row">
                    <span class="horaire-jour">${j}</span>
                    <input type="time" name="h_${j}_o" class="horaire-time">
                    <span class="horaire-sep">à</span>
                    <input type="time" name="h_${j}_f" class="horaire-time">
                  </div>
                `).join('')}
              </div>
            </div>

            <label>Photo 1 *</label><input name="photo_1" type="file" accept="image/*" required>
            <input name="desc1" maxlength="150" placeholder="Description photo 1" style="margin-top:-10px; margin-bottom:10px;">
            <label>Photo 2</label><input name="photo_2" type="file" accept="image/*">
            <input name="desc2" maxlength="150" placeholder="Description photo 2" style="margin-top:-10px; margin-bottom:10px;">
            <label>Photo 3</label><input name="photo_3" type="file" accept="image/*">
            <input name="desc3" maxlength="150" placeholder="Description photo 3" style="margin-top:-10px; margin-bottom:15px;">
            <button type="submit" style="width:100%; padding:14px;">Payer 1500 FCFA et créer</button>
          </form>
        </div>
      </section>
      <script>
       function getLocationAgency() {
  const status = document.getElementById('gps-status-agency');
  const lat = document.getElementById('agency-lat');
  const lng = document.getElementById('agency-lng');
  if (!confirm("Êtes-vous actuellement sur le lieu de l'agence que vous ajoutez ?")) {
    lat.value = ""; lng.value = "";
    status.innerText = "Saisissez l'adresse exacte de l'agence.";
    document.getElementById('agency-address').focus();
    return;
  }
  if (!navigator.geolocation) { status.innerText = "❌ Localisation non disponible."; return; }
  navigator.geolocation.getCurrentPosition(
    (position) => { lat.value = position.coords.latitude; lng.value = position.coords.longitude; status.innerText = "✅ Position GPS enregistrée !"; },
    () => { status.innerText = "❌ Impossible de vous localiser. Saisissez l'adresse."; },
    { enableHighAccuracy: true, timeout: 10000 }
  );
}
      </script>`, proConnected));
  });

  // --- 3. AJOUTER UNE AGENCE (POST + KKIAPAY) ---
  router.post("/mon-espace-pro/agences/nouvelle", upload.fields([{ name: "photo_1", maxCount: 1 }, { name: "photo_2", maxCount: 1 }, { name: "photo_3", maxCount: 1 }]), async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");

    if (proConnected.pro.subscription_status === 'expired' || (proConnected.pro.subscription_expires_at && new Date(proConnected.pro.subscription_expires_at) < new Date())) {
      return res.status(403).send(page("Erreur", "<h2>Votre abonnement a expiré. Vous ne pouvez pas créer d'agence.</h2><a href='/mon-espace-pro/payer-abonnement'>Payer mon abonnement</a>", proConnected));
    }

    const { name, address, latitude, longitude, agency_phone, agency_whatsapp } = req.body;
    const kind = req.body.kind === "metier" ? "metier" : "agence";
    const profession = kind === "metier" ? String(req.body.profession || "").trim().slice(0, 120) : null;
    const description = String(req.body.description || "").trim().slice(0, 800) || null;
    const desc1 = String(req.body.desc1 || "").trim().slice(0, 150);
    const desc2 = String(req.body.desc2 || "").trim().slice(0, 150);
    const desc3 = String(req.body.desc3 || "").trim().slice(0, 150);
    const files = req.files || {};

    try {
      const p1 = await uploadToCloudinary(files.photo_1[0].buffer, "trouvemoi/agences", `agence_${Date.now()}_1`);
      let p2url = null; let p3url = null;
      if (files.photo_2?.[0]) { const r = await uploadToCloudinary(files.photo_2[0].buffer, "trouvemoi/agences", `agence_${Date.now()}_2`); p2url = r.secure_url; }
      if (files.photo_3?.[0]) { const r = await uploadToCloudinary(files.photo_3[0].buffer, "trouvemoi/agences", `agence_${Date.now()}_3`); p3url = r.secure_url; }

      const horaires = {};
      ['lundi','mardi','mercredi','jeudi','vendredi','samedi','dimanche'].forEach(j => {
        const o = req.body[`h_${j}_o`]; const f = req.body[`h_${j}_f`];
        if (o && f) horaires[j] = { o, f };
      });
      const horaires_json = Object.keys(horaires).length > 0 ? JSON.stringify(horaires) : null;
      const unavailable_until = req.body.unavailable_until || null;

      // ✅ Calcul de la date de fin des 6 mois gratuits
      const billing_starts_at = new Date();
      billing_starts_at.setMonth(billing_starts_at.getMonth() + 6);

      const insertResult = await pool.query(
        `INSERT INTO agencies (parent_pro_id, name, address, latitude, longitude, photo_1, photo_2, photo_3, photo_1_desc, photo_2_desc, photo_3_desc, phone, whatsapp_number, status, horaires_json, unavailable_until, billing_starts_at, kind, profession, description) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, ${BYPASS_PAYMENT ? "'pending_validation'" : "'pending_payment'"}, $14, $15, $16, $17, $18, $19) RETURNING id`,
        [proConnected.pro.id, name, address, safeCoord(latitude, 90), safeCoord(longitude, 180), p1.secure_url, p2url, p3url, desc1 || null, desc2 || null, desc3 || null, cleanBeninPhone(agency_phone) || null, cleanBeninPhone(agency_whatsapp) || null, horaires_json, unavailable_until, billing_starts_at, kind, profession, description]
      );
      const agencyId = insertResult.rows[0].id;

      if (BYPASS_PAYMENT) return res.send(page("Succès", "<h1>🎉 Agence créée (Mode Test)</h1><a href='/mon-espace-pro/agences'>Retour</a>", proConnected));

      res.send(page("Paiement Agence", `
        <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;">
          <h1>💳 Finalisez l'ouverture</h1>
          <p>Pour activer votre agence, veuillez régler les frais d'ouverture de <strong>1500 FCFA</strong>.</p>
          <form method="POST" action="/mon-espace-pro/agences/${agencyId}/payer-solde" style="margin:0 0 14px;">
            <button type="submit" style="width:100%; padding:14px; background:#1e3a8a; color:#fff; border:none; border-radius:10px; font-weight:bold; font-size:16px; cursor:pointer;">💰 Payer avec mon solde (1500 FCFA)</button>
            <p style="font-size:12px; color:#64748b; margin:6px 0 0;">Solde de parrainage d'abord, puis solde rechargé.</p>
          </form>
          <button onclick="openKkiapayWidget({ amount: 1500, api_key: '${process.env.KKIAPAY_PUBLIC_KEY}', sandbox: ${process.env.KKIAPAY_SANDBOX === "true"}, callback: '${process.env.APP_URL}/mon-espace-pro/agences/verifier?agency_id=${agencyId}', data: 'AGENCE-${agencyId}' })" style="padding:16px; background:#10b981; width:100%; margin-top:20px; color:white; border:none; border-radius:12px; font-weight:bold; font-size:16px;">Payer 1500 FCFA</button>
          ${saspayBlock({ desc: "AGENCE|" + agencyId, amount: 1500, pro: proConnected.pro, statusUrl: "/mon-espace-pro/paiement/statut?type=agence&id=" + agencyId, successTitle: "Paiement réussi !", successText: "Votre agence sera visible dès validation par notre équipe.", redirectTo: "/mon-espace-pro/agences" })}
        </section>
        <script src="https://cdn.kkiapay.me/k.js"></script>`, proConnected));
    } catch (e) { 
      console.error(e);
      res.status(500).send(page("Erreur", "<h2>Erreur upload.</h2>", proConnected)); 
    }
  });

  // --- 3 bis. PAIEMENT DE L'AGENCE AVEC LE SOLDE ---
  router.post("/mon-espace-pro/agences/:id/payer-solde", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");

    let cookieToken = null;
    for (const item of (req.headers.cookie || "").split(";")) {
      const [key, ...val] = item.trim().split("=");
      if (key === "tm_pro_csrf") cookieToken = val.join("=");
    }
    const submitted = (req.body && req.body.csrfToken) || "";
    if (!cookieToken || !submitted || cookieToken !== submitted) return res.status(403).send(page("Erreur de sécurité", "<section class='card' style='text-align:center;'><h1>🔒 Session expirée</h1><a href='/mon-espace-pro' class='button'>Se reconnecter</a></section>", null));

    const pro = proConnected.pro;
    const agencyId = Number(req.params.id);
    const FEE = 1500;

    if (pro.subscription_status === 'expired' || (pro.subscription_expires_at && new Date(pro.subscription_expires_at) < new Date())) {
      return res.redirect(303, "/mon-espace-pro/payer-abonnement");
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", ["agency-wallet-" + agencyId]);
      const ag = await client.query(`SELECT id FROM agencies WHERE id = $1 AND parent_pro_id = $2 AND status = 'pending_payment' FOR UPDATE`, [agencyId, pro.id]);
      if (!ag.rows.length) {
        await client.query("ROLLBACK");
        return res.redirect(303, "/mon-espace-pro/agences");
      }
      const debit = await debitWallet(client, pro.id, FEE, "Ajout d'une agence", "agence-" + agencyId);
      if (!debit.ok) {
        await client.query("ROLLBACK");
        return res.redirect(303, "/mon-espace-pro/fonds-insuffisants?need=" + FEE + "&motif=agence&next=" + encodeURIComponent("/mon-espace-pro/agences"));
      }
      await client.query(`INSERT INTO subscription_payments (pro_id, transaction_id, amount) VALUES ($1, $2, $3)`, [pro.id, "wallet-agence-" + agencyId + "-" + Date.now(), FEE]);
      await client.query(`UPDATE agencies SET status = 'pending_validation' WHERE id = $1`, [agencyId]);
      await client.query("COMMIT");
      req.app.locals.facturer && req.app.locals.facturer({ proId: pro.id, serviceLabel: "Ajout d'une agence sur TrouveMoi.bj", amount: FEE, provider: "wallet", transactionRef: "agence-" + agencyId });
      res.send(page("Succès", `
        <section class="card" style="text-align:center; max-width: 500px; margin: 40px auto; border-top:6px solid #10b981;">
          <div style="width:84px; height:84px; line-height:84px; margin:0 auto 16px; border-radius:50%; background:#10b9811a; color:#10b981; font-size:44px; font-weight:800;">✓</div>
          <h1 style="color:#10b981; margin-bottom:10px;">Paiement réussi !</h1>
          <p>1 500 FCFA ont été prélevés sur votre solde. Votre agence sera visible dès validation par notre équipe.</p>
          <a href="/mon-espace-pro/agences" class="button" style="margin-top:20px; width:100%;">Retour à mes agences</a>
        </section>
        <script>document.addEventListener("DOMContentLoaded",function(){ if(window.Swal) Swal.fire({icon:"success",title:"Paiement réussi !",confirmButtonColor:"#10b981",timer:2500,timerProgressBar:true}); });</script>`, proConnected));
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Erreur paiement agence solde:", e);
      res.status(500).send(page("Échec du paiement", "<section class='card' style='text-align:center; max-width:500px; margin:40px auto; border-top:6px solid #ef4444;'><h1 style='color:#ef4444;'>Échec du paiement</h1><p>Une erreur est survenue. Aucun montant n'a été prélevé.</p><a href='/mon-espace-pro/agences' class='button'>Retour</a></section>", proConnected));
    } finally {
      client.release();
    }
  });

  // --- 4. VERIFICATION DU PAIEMENT DE L'AGENCE ---
  router.get("/mon-espace-pro/agences/verifier", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    const agencyId = Number(req.query.agency_id);
    const transactionId = String(req.query.transaction_id || "");

    if (!proConnected || !agencyId || !transactionId) return res.redirect(303, "/mon-espace-pro");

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
            <p>Cette transaction a déjà été validée. Votre agence a bien été prise en compte.</p>
            <a href="/mon-espace-pro/agences" class="button" style="margin-top:20px;">Retour à mes agences</a>
          </section>
        `, proConnected));
      }

      let isPaymentValid = BYPASS_PAYMENT;
      let payerEmail = null;
      if (!BYPASS_PAYMENT) {
        const verification = await verifyKkiapayTransaction(transactionId);
        isPaymentValid = verification.success && verification.amount >= 1500;
        payerEmail = verification.email || null;
      }

      if (!isPaymentValid) {
        await client.query("ROLLBACK");
        return res.status(400).send(page("Erreur", "<h2>Paiement non confirmé. Si vous avez été débité, contactez-nous.</h2><a href='/contact'>Contact</a>", proConnected));
      }
      const claimed = await client.query(`INSERT INTO used_transactions (transaction_id, purpose, ref_id) VALUES ($1, 'agency', $2) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`, [transactionId, proConnected.pro.id]);
if (!claimed.rowCount) {
  await client.query("ROLLBACK");
  return res.status(400).send(page("Erreur", "<h2>Cette transaction a déjà été utilisée.</h2><a href='/mon-espace-pro/agences'>Retour</a>", proConnected));
}
      await client.query(
        `INSERT INTO subscription_payments (pro_id, transaction_id, amount) VALUES ($1, $2, $3)`,
        [proConnected.pro.id, transactionId, 1500]
      );

      await client.query(`UPDATE agencies SET status = 'pending_validation' WHERE id = $1 AND parent_pro_id = $2`, [agencyId, proConnected.pro.id]);
      
      await client.query("COMMIT");
      req.app.locals.facturer && req.app.locals.facturer({ proId: proConnected.pro.id, serviceLabel: "Ajout d'une agence sur TrouveMoi.bj", amount: 1500, provider: "kkiapay", transactionRef: transactionId, payerEmail });
      
      res.send(page("Succès", `
        <section class="card" style="text-align:center; max-width: 500px; margin: 40px auto;">
          <h1 style="color:#10b981; margin-bottom:10px;">🎉 Paiement réussi !</h1>
          <p>Votre agence a bien été enregistrée.</p>
          <p style="margin-top:10px; color:#6b7280; font-size:14px;">Elle sera visible en ligne dès que notre équipe l'aura validée.</p>
          <a href="/mon-espace-pro/agences" class="button" style="margin-top:20px; width:100%;">Retour à mes agences</a>
        </section>
      `, proConnected));

    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Erreur verif agence:", e);
      res.redirect(303, "/mon-espace-pro/agences");
    } finally {
      client.release();
    }
  });

  // --- 5. DETAILS D'UNE AGENCE (PRIVÉ) ---
  router.get("/mon-espace-pro/agences/:id", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const id = Number(req.params.id);
    const result = await pool.query(`SELECT * FROM agencies WHERE id = $1 AND parent_pro_id = $2`, [id, proConnected.pro.id]);
    if (!result.rows.length) return res.redirect(303, "/mon-espace-pro/agences");
    const agency = result.rows[0];

    const statsRes = await pool.query(`SELECT SUM(views) as v, SUM(phone_clicks) as p, SUM(wa_clicks) as w FROM agency_stats WHERE agency_id = $1`, [id]);
    const stats = { views: Number(statsRes.rows[0]?.v || 0), phone: Number(statsRes.rows[0]?.p || 0), wa: Number(statsRes.rows[0]?.w || 0) };

    let badge = agency.status === 'approved' && agency.closed_at ? `<span class="badge" style="background:#e5e7eb;color:#374151;">🔒 Fermée temporairement</span>` : agency.status === 'approved' ? `<span class="badge" style="background:#d1fae5;color:#065f46;">✅ En ligne</span>` : `<span class="badge" style="background:#fef3c7;color:#92400e;">⏳ En attente</span>`;

    res.send(page("Détails de l'agence", `
      <section class="card" style="max-width: 700px; margin: 40px auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <h1 style="margin:0;">🏢 ${escapeHtml(agency.name)}</h1>
          <div style="display:flex; gap:10px;"><a href="/mon-espace-pro/agences/${agency.id}/modifier" class="button" style="background:#f59e0b; margin:0;">✏️ Modifier</a><a href="/mon-espace-pro/agences" class="button secondary" style="margin:0;">← Retour</a></div>
        </div>
        <div style="margin-bottom:20px;">${badge}</div>
        <div style="background:#f9fafb; padding:20px; border-radius:12px; margin-bottom:20px;">
          <p><strong>Adresse :</strong> ${escapeHtml(agency.address)}</p>
          <p><strong>Téléphone :</strong> ${escapeHtml(agency.phone || "Numéro du compte principal")}</p>
          <p><strong>WhatsApp :</strong> ${escapeHtml(agency.whatsapp_number || "Numéro du compte principal")}</p>
        </div>
        <div style="background:#f8fafc; padding:16px; border-radius:12px; border:1px solid #e2e8f0; margin-bottom:20px;">
          <h3 style="font-size:16px; color:#1e40af; margin-bottom:12px;">📊 Statistiques de cette agence</h3>
          <div style="display:flex; justify-content:space-between; margin-bottom:6px;"><span>Vues de la page :</span> <strong>${stats.views}</strong></div>
          <div style="display:flex; justify-content:space-between; margin-bottom:6px;"><span>Clics "Appeler" :</span> <strong>${stats.phone}</strong></div>
          <div style="display:flex; justify-content:space-between;"><span>Clics "WhatsApp" :</span> <strong>${stats.wa}</strong></div>
        </div>
        <div style="display:flex; gap:10px; flex-wrap:wrap; margin-bottom:20px;">
          <a href="/mon-espace-pro/agences/${agency.id}/catalogue" class="button" style="margin:0; background:#1e3a8a; color:#fff;">🛍️ Description, photo et catalogue</a>
          <a href="/mon-espace-pro/agences/${agency.id}/acces" class="button" style="margin:0; background:#0f766e; color:#fff;">👥 Accès employés</a>
        </div>
        <p style="font-size:13px; color:#64748b; margin:0 0 16px;">🆔 ID personnel : <strong>${escapeHtml(agency.personal_code || "")}</strong> (visible uniquement par vous et les administrateurs)</p>
        <div style="background:#fff7ed; border:1px solid #fed7aa; padding:16px; border-radius:12px; margin-bottom:20px;">
          <h3 style="font-size:16px; color:#9a3412; margin:0 0 10px;">⚙️ Fermeture et suppression</h3>
          ${agency.status === 'approved' ? (agency.closed_at
            ? `<p style="font-size:13px; color:#7c2d12; margin:0 0 10px;">Cette agence est fermée temporairement et n'est plus comptée dans votre abonnement. ${agency.closed_visible_until && new Date(agency.closed_visible_until) > new Date() ? "Elle reste visible jusqu'au " + new Date(agency.closed_visible_until).toLocaleDateString('fr-FR') + " (fin de l'abonnement en cours)." : "Elle n'est plus visible."}</p>
               <form method="POST" action="/mon-espace-pro/agences/${agency.id}/rouvrir" style="display:inline;"><button type="submit" style="padding:10px 16px; background:#0f766e; color:#fff; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">🔓 Rouvrir l'agence</button></form>`
            : `<form method="POST" action="/mon-espace-pro/agences/${agency.id}/fermer" style="display:inline;" onsubmit="return confirm('Fermer temporairement cette agence ?');"><button type="submit" style="padding:10px 16px; background:#475569; color:#fff; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">🔒 Fermer temporairement</button></form>`) : ""}
          <form method="POST" action="/mon-espace-pro/agences/${agency.id}/supprimer" style="display:inline; margin-left:8px;" onsubmit="return confirm('Supprimer définitivement cette agence ? Cette action est irréversible.');"><button type="submit" style="padding:10px 16px; background:#b91c1c; color:#fff; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">🗑️ Supprimer définitivement</button></form>
        </div>
        <h3 style="font-size:16px; margin-bottom:10px;">Photos de l'agence</h3>
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          ${agency.photo_1 ? `<img src="${escapeHtml(agency.photo_1)}" style="width:100px; height:100px; object-fit:cover; border-radius:8px;">` : ""}
          ${agency.photo_2 ? `<img src="${escapeHtml(agency.photo_2)}" style="width:100px; height:100px; object-fit:cover; border-radius:8px;">` : ""}
          ${agency.photo_3 ? `<img src="${escapeHtml(agency.photo_3)}" style="width:100px; height:100px; object-fit:cover; border-radius:8px;">` : ""}
        </div>
      </section>`, proConnected));
  });

  // --- 6. MODIFIER UNE AGENCE (GET + POST) ---
  router.get("/mon-espace-pro/agences/:id/modifier", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const result = await pool.query(`SELECT * FROM agencies WHERE id = $1 AND parent_pro_id = $2`, [Number(req.params.id), proConnected.pro.id]);
    if (!result.rows.length) return res.redirect(303, "/mon-espace-pro/agences");
    const agency = result.rows[0];

    res.send(page("Modifier l'agence", `
      ${horairesCss}
      <section class="card" style="max-width: 700px; margin: 40px auto;">
        <form action="/mon-espace-pro/agences/${agency.id}/modifier" method="POST" enctype="multipart/form-data">
          <label>Nom de l'agence *</label><input name="name" required value="${escapeHtml(agency.name)}">
          <label>Adresse exacte (optionnel)</label>
<input name="address" id="agency-address" maxlength="300" value="${escapeHtml(agency.address || '')}">
<input type="hidden" name="latitude" id="agency-lat" value="${agency.latitude ?? ''}">
<input type="hidden" name="longitude" id="agency-lng" value="${agency.longitude ?? ''}">
<button type="button" onclick="getLocationAgency()" style="background:#3b82f6; width:100%; margin:10px 0;">📍 Utiliser ma position actuelle</button>
<p id="gps-status-agency" style="text-align:center; color:#2563eb; font-weight:bold;">${agency.latitude ? "✅ Position GPS déjà enregistrée" : ""}</p>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;"><div><label>Téléphone</label><input name="agency_phone" value="${escapeHtml(agency.phone || '')}"></div><div><label>WhatsApp</label><input name="agency_whatsapp" value="${escapeHtml(agency.whatsapp_number || '')}"></div></div>
          
          <label style="margin-top:15px; display:block;">Fermeture temporaire (optionnel)</label>
          <input type="date" name="unavailable_until" value="${agency.unavailable_until ? new Date(agency.unavailable_until).toISOString().split('T')[0] : ''}" style="margin-bottom:15px;">

          <div style="background:#f8fafc; padding:15px; border-radius:12px; border:1px solid #e2e8f0; margin-bottom:15px;">
            <label style="font-weight:bold; margin-bottom:10px; display:block; color:#1e40af;">🕒 Horaires d'ouverture</label>
            <div class="horaires-grid">
              ${['lundi','mardi','mercredi','jeudi','vendredi','samedi','dimanche'].map(j => {
                let h = {}; try { h = JSON.parse(agency.horaires_json || '{}'); } catch(e){}
                const horaire = h[j] || {};
                return `
                  <div class="horaire-row">
                    <span class="horaire-jour">${j}</span>
                    <input type="time" name="h_${j}_o" value="${horaire.o || ''}" class="horaire-time">
                    <span class="horaire-sep">à</span>
                    <input type="time" name="h_${j}_f" value="${horaire.f || ''}" class="horaire-time">
                  </div>
                `;
              }).join('')}
            </div>
          </div>
          <button type="submit" style="width:100%; margin-top:20px;">Enregistrer</button>
        </form>
      </section>
<script>
  function getLocationAgency() {
    const status = document.getElementById('gps-status-agency');
    const lat = document.getElementById('agency-lat');
    const lng = document.getElementById('agency-lng');
    if (!confirm("Êtes-vous actuellement sur le lieu de cette agence ?")) {
      status.innerText = "Saisissez l'adresse exacte de l'agence.";
      document.getElementById('agency-address').focus();
      return;
    }
    if (!navigator.geolocation) { status.innerText = "❌ Localisation non disponible."; return; }
    navigator.geolocation.getCurrentPosition(
      (position) => { lat.value = position.coords.latitude; lng.value = position.coords.longitude; status.innerText = "✅ Nouvelle position GPS enregistrée !"; },
      () => { status.innerText = "❌ Impossible de vous localiser. Saisissez l'adresse."; },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }
</script>`, proConnected));
  });

  router.post("/mon-espace-pro/agences/:id/modifier", upload.fields([{ name: "photo_1", maxCount: 1 }, { name: "photo_2", maxCount: 1 }, { name: "photo_3", maxCount: 1 }]), async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    const id = Number(req.params.id);
    const { name, address, latitude, longitude, agency_phone, agency_whatsapp } = req.body;
    const kind = req.body.kind === "metier" ? "metier" : "agence";
    const profession = kind === "metier" ? String(req.body.profession || "").trim().slice(0, 120) : null;
    const description = String(req.body.description || "").trim().slice(0, 800) || null;
    const files = req.files || {};
    const current = await pool.query(`SELECT photo_1, photo_2, photo_3, billing_starts_at FROM agencies WHERE id = $1 AND parent_pro_id = $2`, [id, proConnected.pro.id]);
    if (!current.rows.length) return res.redirect(303, "/mon-espace-pro/agences");
    
    let p1 = current.rows[0].photo_1; let p2 = current.rows[0].photo_2; let p3 = current.rows[0].photo_3;
    if (files.photo_1?.[0]) { const r = await uploadToCloudinary(files.photo_1[0].buffer, "trouvemoi/agences", `agence_${Date.now()}_1`); p1 = r.secure_url; }
    
    const horaires = {};
    ['lundi','mardi','mercredi','jeudi','vendredi','samedi','dimanche'].forEach(j => {
      const o = req.body[`h_${j}_o`]; const f = req.body[`h_${j}_f`];
      if (o && f) horaires[j] = { o, f };
    });
    const horaires_json = Object.keys(horaires).length > 0 ? JSON.stringify(horaires) : null;
    const unavailable_until = req.body.unavailable_until || null;

    // ✅ Sécurité : si la date de facturation n'existe pas (anciennes agences), on la crée
    let billing_starts_at = current.rows[0].billing_starts_at;
    if (!billing_starts_at) {
      billing_starts_at = new Date();
      billing_starts_at.setMonth(billing_starts_at.getMonth() + 6);
    }

    await pool.query(`UPDATE agencies SET name = $1, address = $2, photo_1 = $3, photo_2 = $4, photo_3 = $5, latitude = $6, longitude = $7, phone = $8, whatsapp_number = $9, horaires_json = $10, unavailable_until = $11, billing_starts_at = $12, status = 'pending_validation' WHERE id = $13 AND parent_pro_id = $14`, 
    [name, address, p1, p2, p3, safeCoord(latitude, 90), safeCoord(longitude, 180), cleanBeninPhone(agency_phone) || null, cleanBeninPhone(agency_whatsapp) || null, horaires_json, unavailable_until, billing_starts_at, id, proConnected.pro.id]);
    
    res.redirect(303, `/mon-espace-pro/agences/${id}`);
  });

  // --- 7. STATS API & SUPPRESSION ---
  router.post("/api/track-agency/:id/:type", async (req, res) => {
    const id = Number(req.params.id); const type = req.params.type;
    let col = type === "phone" ? "phone_clicks" : (type === "wa" ? "wa_clicks" : null);
    if (!col) return res.json({ ok: false });
    await pool.query(`INSERT INTO agency_stats (agency_id, date, ${col}) VALUES ($1, CURRENT_DATE, 1) ON CONFLICT (agency_id, date) DO UPDATE SET ${col} = agency_stats.${col} + 1`, [id]);
    res.json({ ok: true });
  });

  // Fermeture temporaire : l'agence n'est plus comptée à l'abonnement suivant, mais reste visible jusqu'à la fin de l'abonnement en cours
  async function closeAgencies(proId, agencyId) {
    await pool.query(
      `UPDATE agencies a SET closed_at = NOW(),
         closed_visible_until = CASE WHEN p.subscription_expires_at > NOW() AND p.subscription_status = 'active' THEN p.subscription_expires_at ELSE NOW() END
       FROM professional_applications p
       WHERE p.id = a.parent_pro_id AND a.parent_pro_id = $1 AND a.status = 'approved' AND a.closed_at IS NULL
         AND ($2::int IS NULL OR a.id = $2::int)`,
      [proId, agencyId]
    );
  }
  async function reopenAgencies(proId, agencyId) {
    await pool.query(
      `UPDATE agencies SET closed_at = NULL, closed_visible_until = NULL
       WHERE parent_pro_id = $1 AND closed_at IS NOT NULL AND ($2::int IS NULL OR id = $2::int)`,
      [proId, agencyId]
    );
  }
  async function deleteAgencies(proId, agencyId) {
    const rows = await pool.query(
      `SELECT id, photo_1, photo_2, photo_3 FROM agencies WHERE parent_pro_id = $1 AND ($2::int IS NULL OR id = $2::int)`,
      [proId, agencyId]
    );
    for (const ag of rows.rows) {
      for (const ph of [ag.photo_1, ag.photo_2, ag.photo_3]) {
        if (ph) { try { await deleteFromCloudinary(ph); } catch (e) {} }
      }
      await pool.query(`DELETE FROM agency_stats WHERE agency_id = $1`, [ag.id]);
      await pool.query(`DELETE FROM agencies WHERE id = $1 AND parent_pro_id = $2`, [ag.id, proId]);
    }
  }

  const bulk = { "fermer-toutes": closeAgencies, "rouvrir-toutes": reopenAgencies, "supprimer-toutes": deleteAgencies };
  for (const [slug, fn] of Object.entries(bulk)) {
    router.post("/mon-espace-pro/agences/" + slug, async (req, res) => {
      const proConnected = await getConnectedPro(req);
      if (!proConnected) return res.redirect(303, "/mon-espace-pro");
      if (!csrfOk(req)) return csrfFail(res);
      try { await fn(proConnected.pro.id, null); } catch (e) { console.error("[AGENCES]", slug, e.message); }
      res.redirect(303, "/mon-espace-pro/agences");
    });
  }
  for (const [slug, fn] of [["fermer", closeAgencies], ["rouvrir", reopenAgencies]]) {
    router.post("/mon-espace-pro/agences/:id/" + slug, async (req, res) => {
      const proConnected = await getConnectedPro(req);
      if (!proConnected) return res.redirect(303, "/mon-espace-pro");
      if (!csrfOk(req)) return csrfFail(res);
      const id = Number(req.params.id);
      if (Number.isSafeInteger(id)) { try { await fn(proConnected.pro.id, id); } catch (e) { console.error("[AGENCES]", slug, e.message); } }
      res.redirect(303, "/mon-espace-pro/agences/" + (Number.isSafeInteger(id) ? id : ""));
    });
  }

  router.post("/mon-espace-pro/agences/:id/supprimer", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
    if (!csrfOk(req)) return csrfFail(res);
    const id = Number(req.params.id);
    try {
      const current = await pool.query(`SELECT photo_1, photo_2, photo_3 FROM agencies WHERE id = $1 AND parent_pro_id = $2`, [id, proConnected.pro.id]);
      if (current.rows.length) {
        const ag = current.rows[0];
        for (let p of [ag.photo_1, ag.photo_2, ag.photo_3]) {
          if (p) { try { await deleteFromCloudinary(p); } catch (e) {} }
        }
      }

      await pool.query(`DELETE FROM agency_stats WHERE agency_id = $1`, [id]);
      await pool.query(`DELETE FROM agencies WHERE id = $1 AND parent_pro_id = $2`, [id, proConnected.pro.id]);
    } catch(e) {
      console.error("Erreur suppression agence:", e);
    }
    res.redirect(303, "/mon-espace-pro/agences");
  });

  return router;
};
