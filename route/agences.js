const express = require('express');

module.exports = function(pool, page, getConnectedPro, escapeHtml, safeCoord, cleanBeninPhone, upload, uploadToCloudinary, deleteFromCloudinary, BYPASS_PAYMENT, verifyKkiapayTransaction) {
  const router = express.Router();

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
    
    res.send(page("Ajouter une agence", `
      ${horairesCss}
      <section class="card" style="max-width: 700px; margin: 40px auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <h1 style="margin:0;">➕ Ajouter une agence</h1>
          <a href="/mon-espace-pro/agences" class="button secondary" style="margin:0;">← Retour</a>
        </div>
        <div style="background:#f8fafc; padding:20px; border-radius:12px; border:1px solid #e2e8f0;">
          <form action="/mon-espace-pro/agences/nouvelle" method="POST" enctype="multipart/form-data">
            <label>Nom de l'agence *</label><input name="name" required maxlength="200">
            <label>Adresse exacte (optionnel)</label>
<input name="address" id="agency-address" maxlength="300">
<input type="hidden" name="latitude" id="agency-lat"><input type="hidden" name="longitude" id="agency-lng">
<button type="button" onclick="getLocationAgency()" style="background:#3b82f6; width:100%; margin:10px 0;">📍 Utiliser ma position actuelle</button>
<p id="gps-status-agency" style="text-align:center; color:#2563eb; font-weight:bold;"></p>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-top:10px;">
              <div><label>Téléphone (optionnel)</label><input name="agency_phone" type="tel" maxlength="30" placeholder="Ex: 0194010345"></div>
              <div><label>WhatsApp (optionnel)</label><input name="agency_whatsapp" type="tel" maxlength="30" placeholder="Ex: 0194010345"></div>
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
        `INSERT INTO agencies (parent_pro_id, name, address, latitude, longitude, photo_1, photo_2, photo_3, photo_1_desc, photo_2_desc, photo_3_desc, phone, whatsapp_number, status, horaires_json, unavailable_until, billing_starts_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, ${BYPASS_PAYMENT ? "'pending_validation'" : "'pending_payment'"}, $14, $15, $16) RETURNING id`,
        [proConnected.pro.id, name, address, safeCoord(latitude, 90), safeCoord(longitude, 180), p1.secure_url, p2url, p3url, desc1 || null, desc2 || null, desc3 || null, cleanBeninPhone(agency_phone) || null, cleanBeninPhone(agency_whatsapp) || null, horaires_json, unavailable_until, billing_starts_at]
      );
      const agencyId = insertResult.rows[0].id;

      if (BYPASS_PAYMENT) return res.send(page("Succès", "<h1>🎉 Agence créée (Mode Test)</h1><a href='/mon-espace-pro/agences'>Retour</a>", proConnected));

      res.send(page("Paiement Agence", `
        <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;">
          <h1>💳 Finalisez l'ouverture</h1>
          <p>Pour activer votre agence, veuillez régler les frais d'ouverture de <strong>1500 FCFA</strong>.</p>
          <button onclick="openKkiapayWidget({ amount: 1500, api_key: '${process.env.KKIAPAY_PUBLIC_KEY}', sandbox: ${process.env.KKIAPAY_SANDBOX === "true"}, callback: '${process.env.APP_URL}/mon-espace-pro/agences/verifier?agency_id=${agencyId}', data: 'AGENCE-${agencyId}' })" style="padding:16px; background:#10b981; width:100%; margin-top:20px; color:white; border:none; border-radius:12px; font-weight:bold; font-size:16px;">Payer 1500 FCFA</button>
        </section>
        <script src="https://cdn.kkiapay.me/k.js"></script>`, proConnected));
    } catch (e) { 
      console.error(e);
      res.status(500).send(page("Erreur", "<h2>Erreur upload.</h2>", proConnected)); 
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
      if (!BYPASS_PAYMENT) {
        const verification = await verifyKkiapayTransaction(transactionId);
        isPaymentValid = verification.success && verification.amount >= 1500;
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

    let badge = agency.status === 'approved' ? `<span class="badge" style="background:#d1fae5;color:#065f46;">✅ En ligne</span>` : `<span class="badge" style="background:#fef3c7;color:#92400e;">⏳ En attente</span>`;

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

  router.post("/mon-espace-pro/agences/:id/supprimer", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    if (!proConnected) return res.redirect(303, "/mon-espace-pro");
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
