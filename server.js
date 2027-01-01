const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;
const compression = require("compression"); 
const fetch = require("node-fetch"); 
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcrypt");
const helmet = require("helmet"); 
const { runDataPurge, startPurgeCron, setPool } = require("./purge");

// --- CONFIGURATION --- 
const app = express(); 
async function journalPaiement({ provider, reference, status, kind, amount, proId, message, clientIp }) {
  try {
    await pool.query(
      `INSERT INTO payment_journal (provider, reference, status, kind, amount, pro_id, message, client_ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (provider, reference, status) DO NOTHING`,
      [provider, String(reference || ("sans-ref-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7))), status, kind || null, Number.isFinite(Number(amount)) ? Math.floor(Number(amount)) : null, proId || null, String(message || "").slice(0, 500), clientIp || null]
    );
  } catch (e) { console.error("Journal paiement :", e.message); }
}

// Finalise un paiement SasPay réussi : journal (initié -> réussi) + intention traitée.
async function finaliserPaiementSaspay(paymentId, verification, description) {
  const kind = String(description || "").split("|")[0];
  const refId = parseInt(String(description || "").split("|")[1], 10);
  // La ligne "initié" de ce paiement devient "réussi" (une seule ligne par paiement)
  const promoted = await pool.query(`UPDATE payment_journal SET status = 'succes', reference = $1, amount = $2, message = $3 WHERE provider = 'saspay' AND reference = $4 AND status = 'initie' AND NOT EXISTS (SELECT 1 FROM payment_journal WHERE provider = 'saspay' AND reference = $1 AND status = 'succes')`, [String(paymentId), Math.floor(Number(verification.amount || 0)), "Paiement confirmé et enregistré (" + kind + ")", "init-" + paymentId]).catch((e) => { console.error("Journal promotion :", e.message); return { rowCount: 0 }; });
  if (!promoted.rowCount) await pool.query(`DELETE FROM payment_journal WHERE provider = 'saspay' AND reference = $1 AND status = 'initie'`, ["init-" + paymentId]).catch(() => {});
  if (!promoted.rowCount) await journalPaiement({ provider: "saspay", reference: paymentId, status: "succes", kind, amount: verification.amount, proId: ["RENOUVELLEMENT", "RECHARGE"].includes(kind) && Number.isInteger(refId) ? refId : null, message: description });
  await pool.query(`UPDATE saspay_intents SET processed = TRUE, status = 'SUCCESS' WHERE payment_id = $1`, [String(paymentId)]).catch(() => {});
}

// Rattrapage : si le webhook n'arrive pas, on interroge Saspay pour chaque paiement en attente
async function reconcileSaspay() {
  try {
    const r = await pool.query(`SELECT payment_id, description FROM saspay_intents WHERE processed = FALSE AND created_at > NOW() - INTERVAL '3 hours' AND created_at < NOW() - INTERVAL '10 seconds' ORDER BY created_at LIMIT 20`);
    for (const row of r.rows) {
      const out = await processSaspayPayment(row.payment_id, row.description);
      if (out && out.verified === false) {
        pool.query(`UPDATE payment_journal SET message = $2 WHERE provider = 'saspay' AND reference = $1 AND status = 'initie'`, ["init-" + row.payment_id, "Paiement initié. Statut Saspay : " + (out.status || "inconnu")]).catch(() => {});
      }
      if (out && out.verified === false && ["FAILED", "CANCELLED", "EXPIRED"].includes(out.status)) {
        await pool.query(`UPDATE saspay_intents SET processed = TRUE, status = $2 WHERE payment_id = $1`, [row.payment_id, out.status]);
        journalPaiement({ provider: "saspay", reference: row.payment_id, status: "echec", kind: String(row.description).split("|")[0], message: "Paiement " + out.status + " chez Saspay" });
      }
    }
  } catch (e) { console.error("Rattrapage Saspay :", e.message); }
}

async function processSaspayPayment(paymentId, descHint, signedHint) {
  let description = String(descHint || "");
  try {
    // Montant de référence : celui enregistré à l'initiation côté serveur.
    // SasPay renvoie `requested_amount` (pas `amount`) dans /payments/{id}/verify/.
    let montantIntention = 0;
    try {
      const it = await pool.query(`SELECT amount FROM saspay_intents WHERE payment_id = $1`, [String(paymentId)]);
      if (it.rows.length && it.rows[0].amount) montantIntention = Number(it.rows[0].amount);
    } catch (e) {}
    let verification = await verifySasPayTransaction(paymentId);
    const montantRetenu = montantIntention > 0
      ? montantIntention
      : (Number(verification.amount || 0) > 0 ? Number(verification.amount) : Number((signedHint && signedHint.amount) || 0));
    if (!verification.success && signedHint && signedHint.success) {
      // Le webhook est signé (HMAC) : on s'y fie quand l'API de vérification répond encore "pending".
      // Le montant retenu est celui enregistré à l'initiation côté serveur, jamais celui du client.
      if (montantRetenu >= 100) verification = { success: true, status: signedHint.status, amount: montantRetenu, description: signedHint.description || "", email: null, method: "mobile_money" };
    }
    // On normalise le montant pour tous les traitements qui suivent (don, recharge, abonnement...).
    verification.amount = montantRetenu;
    if (!verification.success) {
      console.warn("[SASPAY_WEBHOOK] paiement non vérifié:", paymentId, verification.status || "");
      return { received: true, verified: false, status: verification.status };
    }

    if (!description && verification.description) description = String(verification.description);
    // Si Saspay ne renvoie pas la description, on la retrouve via l'intention enregistrée à l'initiation
    if (!/^(INSCRIPTION|DON|RENOUVELLEMENT|RECHARGE|PROMO|AGENCE)\|/.test(description)) {
      try {
        const it = await pool.query(`SELECT description FROM saspay_intents WHERE payment_id = $1`, [String(paymentId)]);
        if (it.rows.length) description = it.rows[0].description;
      } catch (e) { console.error("[SASPAY_WEBHOOK] intent:", e.message); }
    }
    if (!/^(INSCRIPTION|DON|RENOUVELLEMENT|RECHARGE|PROMO|AGENCE)\|/.test(description)) {
      console.warn("[SASPAY_WEBHOOK] description non reconnue pour le paiement", paymentId, JSON.stringify(description).slice(0, 80));
      journalPaiement({ provider: "saspay", reference: paymentId, status: "echec", kind: "INCONNU", amount: verification.amount, message: "Paiement réussi chez Saspay mais description non reconnue : " + String(description).slice(0, 80) });
      return { received: true, unknown: true };
    }

    // --- LOGIQUE SELON LE TYPE ---
    if (description.startsWith("INSCRIPTION|")) {
      const trackingCode = description.split("|")[1];
      const dossierResult = await pool.query(`SELECT id FROM professional_applications WHERE tracking_code = $1`, [trackingCode]);
      if (dossierResult.rows.length) {
        await settlePayment({ dossierId: dossierResult.rows[0].id, transactionId: paymentId, amount: verification.amount, method: "saspay", source: "webhook_saspay" });
        console.log("✅ Inscription validée via SasPay");
      }
    } 
    else if (description.startsWith("DON|")) {
      const donorName = String(description.split("|")[1] || "Anonyme").slice(0, 100);
      const amount = Math.floor(Number(verification.amount || 0));
      if (amount < 100) return { received: true, error: "amount" };
      const claimed = await pool.query(`INSERT INTO used_transactions (transaction_id, purpose) VALUES ($1, 'donation') ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`, [paymentId]);
      if (claimed.rowCount) {
        await pool.query(`INSERT INTO global_donations (amount, donor_name, transaction_id) VALUES ($1, $2, $3) ON CONFLICT (transaction_id) DO NOTHING`, [amount, donorName, paymentId]);
        console.log("✅ Don validé via SasPay");
      }
    }
    else if (description.startsWith("RENOUVELLEMENT|")) {
      const proId = parseInt(description.split("|")[1], 10);
      if (!Number.isInteger(proId)) return { received: true, error: "invalid_pro" };
      const claimed = await pool.query(`INSERT INTO used_transactions (transaction_id, purpose, ref_id) VALUES ($1, 'subscription', $2) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`, [paymentId, proId]);
      if (claimed.rowCount) {
        const ag = await pool.query(`SELECT COUNT(*)::int AS n FROM agencies WHERE parent_pro_id = $1 AND status = 'approved' AND closed_at IS NULL AND billing_starts_at IS NOT NULL AND billing_starts_at <= NOW()`, [proId]);
        const attendu = (ag.rows[0].n + 1) * 600;
        if (Number(verification.amount) < attendu) {
          await pool.query(`UPDATE professional_applications SET recharge_balance = COALESCE(recharge_balance, 0) + $1 WHERE id = $2`, [Math.floor(Number(verification.amount)), proId]);
          await pool.query(`INSERT INTO wallet_transactions (pro_id, type, amount, balance_recharge_after, balance_parrainage_after, description, reference) SELECT id, 'recharge', $1, recharge_balance, COALESCE(referral_balance, 0), 'Paiement abonnement insuffisant : crédité sur le solde (SasPay)', $3 FROM professional_applications WHERE id = $2`, [Math.floor(Number(verification.amount)), proId, paymentId]);
        } else {
          await pool.query(`UPDATE professional_applications SET subscription_expires_at = GREATEST(NOW(), COALESCE(subscription_expires_at, NOW())) + INTERVAL '30 days', last_payment_at = NOW(), subscription_status = 'active' WHERE id = $1`, [proId]);
          await pool.query(`INSERT INTO subscription_payments (pro_id, transaction_id, amount) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [proId, paymentId, Math.floor(Number(verification.amount))]);
          console.log("✅ Renouvellement validé via SasPay");
          facturer({ proId, serviceLabel: "Abonnement mensuel TrouveMoi.bj (30 jours)", amount: verification.amount, provider: "saspay", transactionRef: paymentId, payerEmail: verification.email });
        }
      }
    }
    else if (description.startsWith("AGENCE|")) {
      const agencyId = parseInt(description.split("|")[1], 10);
      if (!Number.isInteger(agencyId)) return { received: true, error: "invalid_agency" };
      const claimed = await pool.query(`INSERT INTO used_transactions (transaction_id, purpose, ref_id) VALUES ($1, 'agency', $2) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`, [paymentId, agencyId]);
      if (claimed.rowCount) {
        if (Number(verification.amount) < 1500) {
          console.error("AGENCE: montant insuffisant", paymentId);
        } else {
          const up = await pool.query(`UPDATE agencies SET status = 'pending_validation' WHERE id = $1 AND status = 'pending_payment' RETURNING parent_pro_id`, [agencyId]);
          if (up.rows.length) {
            const proId = up.rows[0].parent_pro_id;
            await pool.query(`INSERT INTO subscription_payments (pro_id, transaction_id, amount) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [proId, paymentId, 1500]);
            console.log("✅ Agence payée via SasPay");
            facturer({ proId, serviceLabel: "Ajout d'une agence sur TrouveMoi.bj", amount: 1500, provider: "saspay", transactionRef: paymentId, payerEmail: verification.email });
          }
        }
      }
    }
    else if (description.startsWith("PROMO|")) {
      const promoId = parseInt(description.split("|")[1], 10);
      if (!Number.isInteger(promoId)) return { received: true, error: "invalid_promo" };
      const claimed = await pool.query(`INSERT INTO used_transactions (transaction_id, purpose, ref_id) VALUES ($1, 'promo', $2) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`, [paymentId, promoId]);
      if (claimed.rowCount) {
        await pool.query(
          `UPDATE promotions SET status = 'pending_admin'
           WHERE id = $1 AND status = 'pending_payment'
             AND $2 >= CASE duration_days WHEN 3 THEN 2000 WHEN 7 THEN 3000 WHEN 15 THEN 5000 WHEN 30 THEN 8000 ELSE 2000 END`,
          [promoId, Math.floor(Number(verification.amount))]
        );
        console.log("✅ Promotion payée, en attente de validation Admin");
        const pr = await pool.query(`SELECT pro_id, title FROM promotions WHERE id = $1`, [promoId]);
        if (pr.rows.length) facturer({ proId: pr.rows[0].pro_id, serviceLabel: `Promotion « ${pr.rows[0].title} » sur TrouveMoi.bj`, amount: verification.amount, provider: "saspay", transactionRef: paymentId, payerEmail: verification.email });
      }
    }
    else if (description.startsWith("RECHARGE|")) {
  const proId = parseInt(description.split("|")[1], 10);
  if (!Number.isInteger(proId)) {
    console.error("RECHARGE: proId invalide");
    return { received: true, error: "invalid_pro" };
  }
  
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['recharge-' + paymentId]);
    
    const claimed = await client.query(
      `INSERT INTO used_transactions (transaction_id, purpose, ref_id) VALUES ($1, 'recharge', $2) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`,
      [paymentId, proId]
    );
    if (!claimed.rows.length) {
      await client.query("ROLLBACK");
      await finaliserPaiementSaspay(paymentId, verification, description);
      console.log("RECHARGE: transaction déjà utilisée", paymentId);
      return { received: true, already: true };
    }
    
    const amount = Math.floor(Number(verification.amount || 0));
    if (amount < 100) {
      await client.query("ROLLBACK");
      console.log("RECHARGE: montant invalide", amount);
      return { received: true, error: "amount" };
    }
    
    const updated = await client.query(
      `UPDATE professional_applications 
       SET recharge_balance = COALESCE(recharge_balance, 0) + $1 
       WHERE id = $2 
       RETURNING recharge_balance, referral_balance, full_name, contact_email, phone, whatsapp_number`,
      [amount, proId]
    );
    
    if (!updated.rows.length) {
      await client.query("ROLLBACK");
      return { received: true, error: "pro_not_found" };
    }
    
    await client.query(
      `INSERT INTO wallet_transactions (pro_id, type, amount, balance_recharge_after, balance_parrainage_after, description, reference)
       VALUES ($1, 'recharge', $2, $3, $4, 'Recharge Mobile Money (SasPay)', $5)`,
      [proId, amount, updated.rows[0].recharge_balance, updated.rows[0].referral_balance, paymentId]
    );
    
    await client.query("COMMIT");
    
    facturer({ proId, serviceLabel: "Rechargement de solde TrouveMoi.bj", amount, provider: "saspay", transactionRef: paymentId, payerEmail: verification.email });
    console.log(`✅ Recharge SasPay validée: pro #${proId} +${amount} FCFA (nouveau solde: ${updated.rows[0].recharge_balance} FCFA)`);
    
    // Notification au pro
    const pro = updated.rows[0];
    const msg = `Votre recharge de ${amount.toLocaleString('fr-FR')} FCFA a été créditée. Nouveau solde : ${updated.rows[0].recharge_balance.toLocaleString('fr-FR')} FCFA.`;
    await notify({ phone: pro.phone, whatsapp: pro.whatsapp_number, email: pro.contact_email, subject: "Recharge confirmée", text: msg, html: `<p>Bonjour ${pro.full_name},</p><p>${msg}</p>`, smsText: msg }).catch(() => {});
    await finaliserPaiementSaspay(paymentId, verification, description);

    return { received: true, processed: true };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Erreur webhook RECHARGE:", e.message);
    return { received: true, error: "exception" };
  } finally {
    client.release();
  }
}
    await finaliserPaiementSaspay(paymentId, verification, description);
    return { received: true, processed: true, description };
  } catch (error) {
    console.error("Erreur traitement SasPay :", error.message);
    journalPaiement({ provider: "saspay", reference: paymentId, status: "echec", kind: description.split("|")[0], message: "Exception : " + error.message });
    return { received: true, error: true };
  }
}
// --- WEBHOOK SASPAY (SÉCURISÉ) ---
app.post("/webhooks/saspay", express.raw({ type: "application/json" }), async (req, res) => {
  const signature = req.get("X-Webhook-Signature");
  const timestamp = req.get("X-Webhook-Timestamp");
  const rawBody = req.body.toString("utf8");

  const expected = crypto
    .createHmac("sha256", process.env.SASPAY_WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");

  if (!safeEqual(signature, expected)) {
    return res.status(401).send("Signature invalide");
  }

  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    return res.status(401).send("Timestamp expiré");
  }

  try {
    const body = JSON.parse(rawBody);
    const paymentId = body.payment_id || body.transaction_reference || (body.data && (body.data.payment_id || body.data.id));
    let description = body.description || (body.data && body.data.description) || ""; // Récupère "DON|...", "INSCRIPTION|...", etc.
    
    if (!paymentId) return res.status(200).send("OK");

    const evStatus = String(body.status || (body.data && body.data.status) || "").toUpperCase();
    const evName = String(body.event || body.type || "").toLowerCase();
    const okEvent = ["SUCCESS", "SUCCESSFUL", "COMPLETED", "PAID", "APPROVED"].includes(evStatus) || /(success|completed|paid)/.test(evName) && !/fail/.test(evName);
    console.log("[SASPAY_WEBHOOK] reçu", paymentId, evName, evStatus);
    pool.query(`UPDATE payment_journal SET message = $2 WHERE provider = 'saspay' AND reference = $1 AND status = 'initie'`, ["init-" + paymentId, "Paiement initié. Webhook Saspay reçu (" + (evName || "événement") + " / " + (evStatus || "statut non précisé") + ")"]).catch(() => {});
    const result = await processSaspayPayment(paymentId, description, { success: okEvent, status: evStatus || evName, amount: Number(body.amount || body.requested_amount || (body.data && (body.data.requested_amount || body.data.amount)) || 0), description });
    if (!result.processed) {
      pool.query(`UPDATE payment_journal SET message = $2 WHERE provider = 'saspay' AND reference = $1 AND status = 'initie'`, ["init-" + paymentId, "Webhook reçu (" + evStatus + ") mais non traité : " + JSON.stringify({ verified: result.verified, status: result.status, unknown: result.unknown, error: result.error })]).catch(() => {});
    }
    return res.status(200).json(result);
  } catch (error) {
    console.error("Erreur webhook SasPay :", error.message);
    return res.status(200).json({ received: true, error: true });
  } 
});
const PORT = process.env.PORT || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const COOKIE_SECURE = IS_PRODUCTION ? "; Secure" : "";
const APP_URL = process.env.APP_URL || "https://trouvemoi.bj";
const BYPASS_PAYMENT = process.env.BYPASS_PAYMENT === "true";
const REFERRAL_BONUS = 100;
if (IS_PRODUCTION && BYPASS_PAYMENT) {
  console.error("❌ ERREUR CRITIQUE : Le mode BYPASS_PAYMENT est interdit en production. Le serveur s'arrête par sécurité.");
  process.exit(1);
}

// Le dictionnaire complet des quartiers
const QUARTIERS_BENIN = {
  "Abomey": ["Adandokpodji", "Agbloney", "Ahouaga", "Djègbé", "Hounli", "Vidolé", "Agbokpa", "Détohou", "Sèhoun", "Zounzomè", "Gbècon-Houégbo", "Hountondji", "Wankon", "Dossoé", "Houéli", "Kpamè", "Dokpa", "Adjahito", "Logo", "Zohoungo", "Agbloney-Daho", "Agbloney-Lévi", "Tolého-gan", "Awanouto", "Sato-Kpota", "Dakéyégon", "Kodota", "Oussa", "Gbamè", "Malè", "Agouadjí", "Aligoudo", "Ahouassahito", "Agongbo", "Hounya", "Vékpa", "Agondémèdji", "Djognagbo", "Vihondji", "Azali n°1", "Azali n°2", "Doutin", "Alikon-Aplanou", "Houégoudo", "Dokpa-Toyizanli", "Adamè", "Afinzoundji", "Houngoudo", "Gbindo", "Houndossou", "Vanvan", "Samè n°1", "Samè n°2", "Aligbodjito", "Hètchilito", "Dota", "Agnagna", "Zâ", "Timmè"],
  "Abomey-Calavi": ["Agamandin", "Agori", "Aïfa", "Aïtchédji", "Alédjo", "Cité la Victoire", "Cité les Palmiers", "Fandji", "Finafa", "Gbodjo", "Kansounkpa", "Sèmè-Abomey Calavi", "Tankpè", "Tchinangbégbo", "Tokpa-Zoungo", "Tokpa-Zoungo Nord", "Tokpa-Zoungo Sud", "Zogbadjè", "Zopah", "Zoundja", "Abikouholi", "Agbo-Codji-Sèdégbé", "Agonkanmey", "Aïmevo", "Alègléta", "Amanhoun", "Assrossa-Godomey", "Atrokpo-Codji", "Cococodji", "Cocotomey", "Dèkoungbè-Église", "Dèkoungbè-Usine", "Dèkpota", "Dénou-Godomey", "Djoukpa-Togoudo", "Fignonhou", "Ganganzounmè", "Gbèdjè-Womey", "Gbègnigan-Midokpo", "Gninkindji", "Godomey-N'Gbèho", "Godomey-Togoudo", "Hedomè", "Hélouto", "Houakomey", "Hounsa-Agbodokpa", "La Paix", "Lobozounkpa", "Maria-Gléta", "Ningboto", "Nonhouénou", "Ounvènoumèdè", "Plateau", "Salamey", "Sèdjannanko", "Sèdomey", "Sèloli-Fandji", "Sodo", "Togbin-Daho", "Togbin-Fandji", "Togbin-Kpèvi", "Tokpa-Godomey", "Womey Centre", "Yénandjro", "Yolomahouto", "Zounga", "Adjagbo", "Agassa-Godomey", "Agonmé", "Agonsoundja", "Akassato-Centre", "Gbétagbo", "Glo-Tokpa", "Houèkè-Gbo", "Houèkè-Honou", "Kolètin", "Kpodji-les-Monts", "Missessinto", "Zekanmey-Domè", "Zopah Palmeraie", "Adjamè-Golo-Djigbé", "Agongbé", "Agonkessa", "Alladacomè", "Azonsa", "Djissoukpa", "Domey-Gbo", "Glo-Djigbé", "Golo-Fanto", "Golo-Lohoussa", "Missèbo-Espace Saint", "Yékon-Aga", "Yékon-Do", "Zèkanmey", "Adovié-Hêvié", "Akossavié", "Dossounou", "Hêvié Centre", "Houinmè", "Hounyèva", "Hounzèvié", "Sogan", "Zoungo", "Anagbo-Kpanroun", "Avagbé", "Bozoun", "Djigbo", "Hadjanaho"],
  "Adjohoun": ["Adjohoun Centre", "Akpadanou", "Awonou", "Dèkin", "Gangban", "Hozin", "Kpédji", "Togbota", "Kouty", "Ouanho", "Sado"],
  "Adja-Ouèrè": ["Adja-Ouèrè Centre", "Igana", "Ikpinlè", "Kpédékpo", "Massè", "Oko", "Otto", "Taton"],
  "Agbangnizoun": ["Agbangnizoun Centre", "Adahondjigon", "Adingningon", "Kinta", "Lissazounmé", "Sahè", "Siwè", "Tanwè", "Zoungoudo", "Hounli", "Vidolé"],
  "Athiémé": ["Adohoun", "Atchannou", "Athiémé Centre", "Dédékpoé", "Kpinnou", "Adame", "Agbogbomey", "Aguidahoué", "Donon", "Kpodji", "Sèvotinou", "Tchicomey"],
  "Avrankou": ["Atchoukpa", "Avrankou Centre", "Djomon", "Gbozounmè", "Kouty", "Ouanho", "Sado", "Malé", "Ouindodji", "Tanzoun", "Yonhossou"],
  "Banikoara": ["Arbonga", "Aviation", "Batran", "Demanou", "Dérou Garou", "Glégbabi", "Guiguiri", "Kingarou", "Kokiré", "Kommon", "Kori Guiguiri", "Kpagaguèdou", "Orou Gnonrou", "Samanga", "Tokey-Banta", "Wagou", "Wétérou", "Yadikparou", "Bofounou", "Founougo-Boutèra", "Founougo-Gorobani", "Founougo-Gah", "Gama", "Gaméré-Zongo", "Gougnirou", "Gougnirou-Gah", "Iboto", "Igrigou", "Kandérou", "Kandérou-Kotchera", "Koney", "Ppako-Gbabi", "Pogoussorou", "Sampèto", "Sissianganrou", "Yanguéri", "Yinyinpogou", "Bonhanrou", "Gnambanou", "Gomparou-Gokpadou", "Gomparou Goussinrou", "Gomparou", "Gourè-Edé", "Kali", "Kpessanrou", "Niékoubanta", "Pampime", "Sionkpékoka", "Tiganson", "Yossinandé", "Bonni", "Bontè", "Dombouré", "Dombouré-Gah", "Dondagou", "Gbassa", "Ggangbanga", "Goumori-Gbissarou", "Goumori-Bayèdou", "Goumori-Gah", "Mondoukoka", "Mondoukoka-Gah", "Sakassinnou", "Satouba", "Tihourè", "Gamarou", "Kokey-Sinakparou", "Kokey-Filo", "Nimbéré", "Piguiré", "Sonwari", "Yambérou", "Bonkéré", "Kokiborou", "Sounsoun", "Guinningou-Gah", "Sirikou", "Boniki", "Kihouhou", "Kpéborogou", "Ounet-Sinakparou", "Ounet-Sékogbaourou", "Ounet-Gah", "Sonnou", "Sonnou-Gah", "Bonyangou", "Bourin", "Gnandarou", "Kégamorou", "Poto", "Poto-Gah", "Simpérou", "Simpérou-Gah", "Sompéroukou-Gbessara", "Sompéroukou-Yorounon", "Sompéroukou-Gah", "Gbéniki", "Mékrou", "Soroko Yorounon", "Soroko", "Soroko Gah", "Soudou", "Atabénou", "Gnanbourankorou", "Guimbagou", "Kakourogou", "Siwougourou", "Tintinnou", "Tintinnou-Gah", "Toura-Bio N'Worou", "Toura-Yokparou", "Toura Gah"],
  "Bantè": ["Acqua", "Akpassi", "Atokoubé", "Bantè Centre", "Bobè", "Couka", "Lougba", "Pira", "Koko", "Djagbalo"],
  "Bassila": ["Alédjo", "Bassila Centre", "Manigri", "Pénéssoulou", "Copargo", "Djougou", "Barienou", "Boukoumbé"],
  "Bembèrèkè": ["Bembèrèkè Centre", "Béroubouay", "Bouanri", "Gomia", "Ina", "Basso", "Bouca", "Dérassi", "Dunkassa"],
  "Bohicon": ["Agongointo", "Avogbana", "Bohicon I", "Bohicon II", "Gnidjazoun", "Lissèzoun", "Ouassaho", "Passagon", "Saclo", "Sodohomè", "Hounli", "Dridji", "Zounzonmè", "Adandokpodji", "Gbècon", "Womey", "Agbadjagou", "Aïdjèdo", "Aïkpa", "Djègbé", "Dossou", "Fongbo", "Gbèdjè", "Kpota", "Sèdjè", "Tovè", "Zohoun", "Zoungoudo"],
  "Bonou": ["Affamé", "Atchonsa", "Bonou Centre", "Damé-Wognon", "Hounviguè", "Kouty", "Ouanho", "Sado"],
  "Boukoumbé": ["Boukoumbé Centre", "Korontière", "Kpéssou", "Natta", "Tabota", "Tchitchao"],
  "Comè": ["Agatogbo", "Akodéha", "Comè Centre", "Ouèdèmè-Pédah", "Oumako", "Bopa", "Gbakpodji", "Lobogo", "Possotome", "Yégodoe", "Adjido", "Agbédranfo", "Ahouandjigo", "Akodéha-Kpodji", "Dodomè", "Gbècon", "Hounli", "Kpinnou", "Sèdjè-Dénou", "Togbota"],
  "Copargo": ["Anandana", "Copargo Centre", "Fonugou", "Koubénébéné", "Koubokoubore", "Koutchanti", "N'Dam", "Pargoute", "Sétrah", "Babanzaoure", "Dalkpalahou", "Gossina", "Lefendi", "Passabia", "Tani", "Yaka", "Yaoura"],
  "Cotonou": ["Akpakpa", "Cadjehoun", "Fidjrossè", "Ganhi", "Gbégamey", "Sainte-Rita", "Sikècodji", "Zogbo", "Agla", "Aïbatin", "Dantokpa", "Houéyiho", "Ladji", "Vèdoko", "Adjégounlè", "Agbato", "Agbondjèdo", "Ayélawadjè 1", "Ayélawadjè 2", "Fifatin", "Gbénonkpo", "Hlacomey", "Kpankpan", "Midombo", "Sègbeya-Nord", "Sègbeya-Sud", "Ahouassa", "Djèdjèlayé", "Gankpodo", "Irédé", "Kowégbo", "Kpondehou tcheme", "Lom-nava", "Minontchou", "Sènadé", "Sènadé Sekou", "Yénawa", "Yénawa daho"],
  "Dangbo": ["Dangbo Centre", "Gbèko", "Houédomey", "Hozin", "Kessounou", "Zounguè", "Dèkin", "Gangban"],
  "Dassa-Zoumè": ["Akoffodjoulé", "Dassa I", "Dassa II", "Kèrè", "Paouignan", "Soclogbo", "Tré", "Gbaffo"],
  "Djakotomey": ["Djakotomey I", "Djakotomey II", "Djakotomey III", "Djakotomey IV", "Kinkinhoué", "Toviklin"],
  "Djidja": ["Agondji", "Agouna", "Dan", "Djidja Centre", "Dohouimè", "Gobé", "Oungbègamè", "Setto", "Zoukou", "Kpassè", "Hounli", "Adingningon"],
  "Dogbo": ["Dogbo-Tota", "Ayomi", "Dévé", "Honton", "Kpodji", "Totchangni", "Toviklin", "Djidja"],
  "Glazoué": ["Aklamkpa", "Glazoué Centre", "Kpakpaza", "Thio", "Zaffé", "Gomè", "Assanté", "Kpakpaza-Kpodji", "Sokponta"],
  "Gogounou": ["Bagou", "Gogounou Centre", "Gounarou", "Ouara", "Sori", "Zoungou-Pantrossi", "Bensekou", "Donwari", "Kandi I", "Kandi II", "Kandi III", "Kassakou", "Saah", "Sam", "Sonsoro"],
  "Grand-Popo": ["Adjaha", "Agoué", "Avlo", "Djanglanmey", "Gbéhoué", "Grand-Popo Centre", "Hilla-Condji", "Sèmè"],
  "Guilmaro": ["Guilmaro Centre", "Kounadogou", "Oroukayo", "Tchoumi-Tchoumi"],
  "Ifangni": ["Banigbé", "Daagbé", "Ifangni Centre", "Ko-Koumolou", "Lagbè", "Tchaada"],
  "Igolo": ["Igolo Centre", "Kétou", "Iwoye", "Zagnanado"],
  "Kalalé": ["Basso", "Bouka", "Dérassi", "Dunkassa", "Kalalé Centre", "Péonga", "Bessassi", "Danganzi", "Kidaroukpérou", "Lou", "Nassiconzi", "Zambara"],
  "Kandi": ["Angaradébou", "Bensékou", "Donwari", "Kandi I", "Kandi II", "Kandi III", "Kassakou", "Saah", "Sam", "Sonsoro", "Bagou", "Banigoure", "Gandobou", "Kali", "Kerou", "Nafarou", "Damadi", "Dodopanin", "Gando-Kossikana", "Gansosso-Gbiga", "Gansosso-Yirousse", "Kadjèrè", "Kéféri-Hinkanté", "Kéféri-Sinté", "Pédé", "Al Barika", "Alékparé", "Banigourou", "Baobab", "Kossarou", "Madina", "Zerman-Kouré", "Bakpara", "Héboumey", "Kandi-Fô", "Kandi-Fô-Peulh", "Lafiarou", "Podo", "Sinikoussou-Béri"],
  "Karimama": ["Birni-Lafia", "Bogo-Bogo", "Karimama Centre", "Kompa", "Monsey"],
  "Kérou": ["Kérou Centre", "Brignamaro", "Firou", "Kaobagou", "Bagoubagou", "Bambaba", "Bassini", "Bérékossou", "Gando-baka", "Kongourou", "Kossou", "Kossou-ouinra", "Tchoukagnin", "Yakrigorou", "Batinnin", "Djoléni", "Gori", "Gorobani", "Sokongourou", "Kabongourou", "Yiroubara", "Gnampoli", "Yinsiga", "Bakoussarou", "Bipotoko", "Boukoubrou", "Fêtêkou", "Fêtêkou-alaga", "Gamboré", "Gantodo", "Gnangnanou", "Gougninnou", "Pikiré", "Karigourou", "Kédarou", "Kérou-wirou", "Kokokou", "Kparategui", "Sinagourou", "Ouoré", "Manou", "Pikiré-adaga", "Toudakou-banyirou", "Warou-N'gourou", "Yakimotoko"],
  "Kétou": ["Adakplamé", "Idigny", "Kétou Centre", "Kpankou", "Odometa", "Okpometa", "Illara", "Issaba", "Kpédékpo", "Odo-Otin", "Oké-Owo", "Okeho", "Tchikpè"],
  "Klouékanmè": ["Adjan", "Djakotomey", "Klouékanmè Centre", "Kpoba", "Tota"],
  "Kouandé": ["Birni", "Kouandé Centre", "Oroukayo", "Péhunco", "Tchètti", "Guilmaro"],
  "Lalo": ["Ahomadégbé", "Lalo Centre", "Tchi-Ahomadégbé", "Zalli"],
  "Lokossa": ["Lokossa Centre", "Houin", "Ouèssè", "Agamè", "Koudo", "Togba", "Adjakomey", "Agnivèdji", "Agonvè", "Ahouamè", "Akodédjro", "Atikpéta", "Dékanmè", "Djèhadji", "Doukonta", "Fongba", "Gbodédji", "Glo", "Guéhounkon", "Guinkomey", "Saguè", "Takon-Zongo", "Ticomey", "Todoga", "Toguèmè", "Tota-Kindji", "Yènawa", "Zoungamè", "Zounhouè"],
  "Malanville": ["Garou", "Guéné", "Madécali", "Malanville", "Tomboutou", "Tassi-Zenon", "Wouro Hesso", "Tassi-Tédji", "Galiel"],
  "Matéri": ["Dassari", "Gouandé", "Matéri Centre", "Nodi", "Tantéga"],
  "Natitingou": ["Bocoro", "Katangnika", "Koka", "Koubirgou", "Koupeico", "Koussantigou", "Moussansammou", "Onsikoto", "Ourbonna", "Perma", "Tagaye", "Tigninti", "Yetapo", "Kotopounga", "Kouaba", "Kouandata", "Tchoumi-Tchoumi", "Natitingou I", "Natitingou II", "Natitingou III", "Natitingou IV", "Dassari", "Firihoun", "Nagassega", "Ouriyori", "Porga", "Pouri", "Setchindika", "Tankouari", "Tetonga", "Ticninga", "Tihoun", "Coupiani", "Koundri", "Kourou-Koualou", "Niehoun-Laloga", "Nouari", "Tankouayokouhoun", "Tinwega", "Bahoun", "Doga", "Gouande", "Kandeguehoun", "Kouforpissiga", "Sindori-Toni", "Tcharikouanga", "Tiari", "Touboughini", "Kouantieni", "Tassahoun", "Tchassaga"],
  "N'Dali": ["Bori", "Gbégourou", "N'Dali Centre", "Ouénou", "Sirarou", "Banhou", "Sakarou", "Wari"],
  "Nikki": ["Biro", "Gnonkourakali", "Nikki Centre", "Ouénou", "Sérékalé", "Suya", "Tasso", "Bouassi", "Gan Maro", "Gori", "Gourou", "Kali", "Kwawolou", "Maro", "Monnon", "Sakabansi", "Takou", "Tontarou"],
  "Ouaké": ["Bagou", "Bodi", "Ouaké Centre", "Sémèrè", "Tchoumi-Tchoumi"],
  "Ouidah": ["Abata 1", "Abata 2", "Dangbéxwé", "Sogbaji", "Zomayi", "Zungboji", "Ahwanjigo", "Ganvè", "Gbéna", "Gbéto", "Hwéjèdo", "Lebou", "Agbanou", "Fonsaramè", "Gomè", "Minatinkpiton", "Zongo", "Dokomè", "Tivè 1", "Tivè 2", "Womè", "Adounko", "Agwin", "Ahwanji", "Hio", "Agbanzin", "Kpota", "Avlékété", "Ayido", "Dagwè", "Djègbaji", "Kouvènanfidé", "Jonji", "Mèki", "Amounlèxwé", "Finkounmè", "Toxitounou", "Akadjamè", "Adjara-Hounvè", "Adjara-Adovié", "Kpawu", "Awikodji", "Axizòn", "Hounjawa", "Hwanmèdé", "Adjara-Kpèvi", "Azizakwè", "Djègbamè", "Gbexinoun", "Gbèzounmè", "Hwakpè-Daxo", "Hwakpè-Kpèvi", "Asigbénou-Daxo", "Bossouvi", "Dékouénou", "Hwétin", "Hweyixi-Miso", "Wosè"],
  "Ouinhi": ["Dohouimè", "Ouinhi Centre", "Sagon", "Zagnanado", "Zè"],
  "Parakou": ["Zongo", "Titirou", "Ganhi", "Ladji", "Tourou", "1er Arrondissement", "2ème Arrondissement", "3ème Arrondissement", "Albarika", "Ladjifarani", "Wansirou", "Banikani", "Korobororou", "Sinagourou", "Kpéblé", "Wolou"],
  "Pèrèrè": ["Gninsy", "Pèrèrè Centre", "Sébou", "Sontou"],
  "Pobè": ["Igana", "Issaba", "Pobè Centre", "Toyota", "Adja-Ouèrè"],
  "Porto-Novo": ["Djègan-Kpèvi", "Ouando", "Tokpa", "Zongo", "Attakè", "Avrankou", "Accron", "Ahouantikomè", "Avassa", "Dégué-Gare", "Houézoumé", "Iléfié", "Djassin", "Foun-Foun", "Oganla", "Zèbou", "Houimè", "Houssouko", "Zinkomé", "Hassukomé", "Wezamé", "Kosukomé", "Dégukomé", "Akpassa", "Tofinkomé", "Gué-vié", "Gbékon", "Kwobé", "Dora", "Ataké", "Sadoyon", "Houinmè", "Kandévié", "Tokpota", "Hèvié"],
  "Sakété": ["Aguidi", "Ita-Djèbou", "Sakété I", "Sakété II", "Takon", "Yoko"],
  "Savalou": ["Aklankpa", "Djaloukou", "Doumè", "Gobada", "Kpataba", "Lèma", "Logozohè", "Monkpa", "Ottola", "Ouèssè", "Savalou Centre", "Tchetti"],
  "Savè": ["Adido", "Bessè", "Kpataba", "Lèma", "Offè", "Savè Centre", "Tchetti"],
  "Sèmè-Podji": ["Agblangandan", "Aholouyèmè", "Djèrègbé", "Ekpè", "Sèmè-Podji Centre", "Tohouè"],
  "Sinendé": ["Bagou", "Bouanri", "Sinendé Centre", "Sikki", "Guinagourou"],
  "Ségbana": ["Lougou", "Ségbana Centre", "Sokotindji", "Liboussou"],
  "So-Ava": ["Ahomey-Lokpo", "Dékanmey", "Ganvié I", "Ganvié II", "Houédo-Aguékon", "So-Ava", "Vekky", "Ague", "Colli-Agbame", "Coussi", "Dame", "Pahou", "Savi", "Ouidah I", "Ouidah II", "Ouidah III", "Ouidah IV"],
  "Tanguiéta": ["Cotiacou", "Kouandata", "Nodi", "Tanguiéta Centre", "Tanongou", "Tchètti"],
  "Tchaourou": ["Alafiarou", "Bétérou", "Goro", "Kika", "Sanson", "Tchaourou Centre", "Tchatchou", "Badekou", "Kpari", "Soumon-Cah"],
  "Toffo": ["Agué", "Colli-Agbame", "Coussi", "Dame", "Houédo-Aguékon", "Toffo Centre", "Vekky"],
  "Tori-Bossito": ["Avamè", "Azohouè", "Tori-Bossito Centre", "Tori-Cada", "Gbagbada"],
  "Toucountouna": ["Boribansifa", "Datakou", "Fatiya", "Kokokou", "Kpentikou", "Moussitingou", "Tampatou", "Tchakalakou", "Tectibayaou", "Toukountouna Centre", "Tchakifaka"],
  "Zagnanado": ["Agonli", "Dohouimè", "Kpédékpo", "Zagnanado Centre", "Zè"],
  "Za-Kpota": ["Akpérou", "Djègbé", "Za-Kpota Centre", "Zogbodomey"],
  "Zè": ["Djègbé", "Zè Centre", "Zogbodomey", "Za-Kpota", "Dohouimè", "Ouinhi", "Sagon"],
  "Zogbodomey": ["Akpérou", "Kpédékpo", "Zogbodomey Centre", "Za-Kpota", "Zè", "Dohouimè"]
};

const VILLES_BENIN = [
  "Abomey", "Abomey-Calavi", "Adjohoun", "Adja-Ouèrè", "Agbangnizoun", "Athiémé", "Avrankou",
  "Banikoara", "Bantè", "Bassila", "Bembèrèkè", "Bohicon", "Bonou", "Boukoumbé",
  "Comè", "Copargo", "Cotonou",
  "Dangbo", "Dassa-Zoumè", "Djakotomey", "Djidja", "Dogbo",
  "Glazoué", "Gogounou", "Grand-Popo", "Guilmaro",
  "Ifangni", "Igolo",
  "Kalalé", "Kandi", "Karimama", "Kérou", "Kétou", "Klouékanmè", "Kouandé", "Kpomassè",
  "Lalo", "Lokossa",
  "Malanville", "Matéri",
  "Natitingou", "N'Dali", "Nikki",
  "Ouaké", "Ouidah", "Ouinhi",
  "Parakou", "Pèrèrè", "Pobè", "Porto-Novo",
  "Sakété", "Savalou", "Savè", "Sèmè-Podji", "Sinendé", "Ségbana", "So-Ava",
  "Tanguiéta", "Tchaourou", "Toffo", "Tori-Bossito", "Toucountouna", "Toviklin",
  "Zagnanado", "Za-Kpota", "Zè", "Zogbodomey"
];

const METIERS_LOCAL_FIXE = [
  "Restaurant", "Boutique", "Supérette", "Supermarché", "Alimentation générale", "Épicerie", "Pharmacie", "Parapharmacie", "Boulangerie", "Pâtisserie", "Boucherie", "Poissonnerie", "Vente de fruits et légumes", "Vente de produits surgelés", "Dépôt de boissons", "Dépôt de gaz domestique", "Quincaillerie", "Agence immobilière", "Boutique de vente téléphones et accessoires", "Boutique Apple Store", "Distributeur agréé Canal+", "Boutique de vente de mèches", "Compagnie d'assurance", "Compagnie de transport", "Boutique de vente appareils électroménager", "Boutique de vêtements", "Boutique de chaussures", "Boutique de sacs et accessoires de mode", "Boutique de tissus et pagnes", "Boutique de cosmétiques", "Boutique de parfumerie", "Boutique de jouets", "Boutique de vente de produits chinois", "Librairie", "Papeterie", "Bijouterie", "Cave à vin", "Magasin de meubles", "Magasin de décoration intérieure", "Magasin de matériaux de construction", "Magasin de peinture", "Magasin de fournitures scolaires", "Magasin de pièces électroniques", "Magasin de matériel informatique", "Barber shop", "Lavage moto",
  "Fast-food", "Maquis", "Cafétéria", "Glacier", "Pizzeria", "Restaurant africain", "Restaurant gastronomique", "Bar", "Discothèque", "Hôtel", "Auberge", "Résidence meublée", "Maison d'hôtes", "Camping", "Espace événementiel", "Salle de réception", "Salle de jeux", "Salle de sport", "Salle de fitness", "Piscine", "Centre de loisirs",
  "Clinique", "Hôpital", "Cabinet médical", "Cabinet dentaire", "Cabinet ophtalmologique", "Laboratoire d'analyses médicales", "Centre de radiologie", "Centre de soins", "Centre de kinésithérapie", "Centre de vaccination", "Cabinet vétérinaire", "Opticien", "Centre de bien-être", "Institut de massage", "Centre dermatologique",
  "École maternelle", "École primaire", "Collège", "Lycée", "Université", "Établissement d'enseignement supérieur", "Centre de formation professionnelle", "Centre de formation informatique", "Auto-école", "Crèche", "Garderie", "Centre de soutien scolaire", "Centre de langues", "Bibliothèque",
  "Garage", "Garage automobile", "Garage moto", "Station-service", "Centre de lavage automobile", "Vente de véhicules", "Location de véhicules", "Agence de location de motos", "Vente de pneus", "Vente de batteries automobiles", "Vente de lubrifiants", "Centre de vidange", "Centre de diagnostic automobile", "Carrosserie automobile", "Auto-électricité", "Vulcanisateur", "Boutique de vente de pièces détachées de moto", "Boutique de vente de pièces détachées automobiles", "Agence de transport interurbain", "Agence de voyage", "Gare routière", "Compagnie de livraison", "Entreprise de déménagement", "Agence de fret et transit",
  "Cabinet comptable", "Cabinet juridique", "Cabinet d'avocats", "Cabinet de conseil", "Agence de communication", "Agence de publicité", "Agence de marketing digital", "Agence web", "Agence de graphisme", "Agence de création audiovisuelle", "Cabinet d'architecture", "Cabinet de géomètre", "Agence de sécurité privée", "Agence de nettoyage", "Entreprise de gardiennage", "Agence de recrutement", "Cabinet de ressources humaines", "Cabinet d'expertise immobilière", "Agence de décoration événementielle", "Pompes funèbres",
  "Banque", "Institution de microfinance", "Agence de transfert d'argent", "Agence Mobile Money", "Agence de change", "Agence d'assurance", "Agence de paiement électronique", "Agence de télécommunications", "Boutique de vente de cartes SIM", "Centre de services téléphoniques", "Agence de services financiers",
  "Atelier de couture", "Atelier de broderie", "Atelier de menuiserie", "Atelier de soudure", "Atelier de mécanique", "Atelier de réparation de téléphones", "Atelier de réparation informatique", "Atelier de réparation électroménager", "Atelier de réparation électronique", "Atelier de réparation de réfrigérateurs", "Entreprise de plomberie", "Entreprise d'électricité", "Entreprise de construction", "Entreprise de BTP", "Entreprise de carrelage", "Entreprise de peinture bâtiment", "Entreprise de vitrerie", "Entreprise de climatisation", "Entreprise de forage", "Entreprise de forage et installation de pompes", "Entreprise de décoration intérieure", "Entreprise de menuiserie aluminium", "Entreprise de menuiserie bois", "Atelier de fabrication métallique", "Entreprise de paysagisme",
  "Salon de beauté", "Salon de coiffure", "Salon de coiffure mixte", "Institut de beauté", "Salon de manucure", "Salon de pédicure", "Centre de soins capillaires", "Salon de tresses", "Atelier de confection", "Pressing", "Blanchisserie", "Teinturerie", "Photographe professionnel", "Studio photo", "Studio d'enregistrement", "Imprimerie", "Centre de photocopie", "Cybercafé",
  "Service de secrétariat", "Service de traduction", "Service de rédaction", "Service informatique", "Service de dépannage", "Service de livraison à domicile", "Service de jardinage", "Service de décoration", "Service traiteur", "Service de location de matériel", "Service événementiel", "Service de maintenance", "Service de réparation", "Service de nettoyage à domicile", "Autres activités"
];

const METIERS_SENSIBLES = [
  "Médecin", "Pharmacien", "Dentiste", "Infirmier", "Sage-femme", "Kinésithérapeute", "Technicien de laboratoire",
  "Avocat", "Notaire",
  "Architecte", "Géomètre topographe",
  "Agent de sécurité"
];

const PAYMENT_AMOUNT = 1500;
const PRO_IDLE_MINUTES = 10; // espace pro : déconnexion après 10 minutes d'inactivité
const SESSION_COOKIE = "tm_admin_session";
const SESSION_DURATION = 60 * 60 * 1000;
cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET, secure: true });
const pool = new Pool({ 
  connectionString: process.env.DATABASE_URL, 
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false },
  max: 20, // Maximum 20 connexions simultanées (idéal pour un plan de base)
  idleTimeoutMillis: 30000, // Ferme les connexions inactives après 30 secondes
  connectionTimeoutMillis: 5000 // Annule si la base met plus de 5 secondes à répondre
});
const upload = multer({ 
  storage: multer.memoryStorage(), 
  limits: { fileSize: 10 * 1024 * 1024, files: 3 },
  fileFilter: (req, file, cb) => {
    const allowedMimeTypes = ["image/jpeg", "image/png", "image/webp"];
    if (allowedMimeTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Format non supporté. Veuillez utiliser une image JPEG, PNG ou WEBP."));
    }
  }
});

// --- FONCTIONS UTILITAIRES ---
function escapeHtml(value) { return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function safeEqual(a, b) { const b1 = Buffer.from(String(a ?? "")); const b2 = Buffer.from(String(b ?? "")); if (b1.length === 0 || b1.length !== b2.length) return false; return crypto.timingSafeEqual(b1, b2); }
function safeCoord(value, max) { if (value === null || value === undefined || value === "") return null; const num = Number(value); return Number.isFinite(num) && Math.abs(num) <= max ? num : null; }
function cleanBeninPhone(value) { const normalized = String(value || "").trim().replace(/[()\s.-]/g, "").replace(/^(?:\+?229|00229)/, ""); return /^01\d{8}$/.test(normalized) ? normalized : null; }

// --- FONCTION D'ENVOI DE SMS (Infobip - Trial) ---
// --- FONCTION D'ENVOI DE SMS (Infobip) ---
async function sendSMS(telephone, message) {
  if (!process.env.INFOBIP_API_KEY || !process.env.INFOBIP_BASE_URL) {
    console.error("❌ Infobip non configuré");
    return { error: "Configuration manquante" };
  }

  try {
    let cleanPhone = String(telephone).replace(/\D/g, "");
    if (cleanPhone.startsWith("00")) cleanPhone = cleanPhone.substring(2);
    if (!cleanPhone.startsWith("229")) cleanPhone = "229" + cleanPhone;

    const url = `https://${process.env.INFOBIP_BASE_URL}/sms/3/messages`;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `App ${process.env.INFOBIP_API_KEY}`,
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify({
        messages: [{
          sender: "InfoSMS",
          destinations: [{ to: cleanPhone }],
          content: { text: message }
        }]
      })
    });

    const data = await response.json();
    console.log("📱 Infobip SMS réponse brute :", JSON.stringify(data));

    const msg = data.messages && data.messages[0];
    const status = msg && msg.status;
    const groupId = status && status.groupId;

    if (groupId === 1) {
      console.log(`⏳ SMS PENDING → ${cleanPhone} | id=${msg.messageId} | ${status.groupName} (${status.description})`);
      return { success: true, pending: true, messageId: msg.messageId, to: cleanPhone };
    }

    if (groupId === 3) {
      console.log(`✅ SMS DELIVERED → ${cleanPhone} | id=${msg.messageId}`);
      return { success: true, delivered: true, messageId: msg.messageId, to: cleanPhone };
    }

    console.error(`❌ SMS non délivré → ${cleanPhone} | groupId=${groupId} | ${status?.groupName} | ${status?.description}`);
    return { error: status?.description || "Erreur Infobip", groupId, to: cleanPhone };

  } catch (error) {
    console.error("❌ Erreur envoi SMS Infobip :", error.message);
    return { error: true };
  }
}
// --- VÉRIFIER LE STATUT DE LIVRAISON D'UN SMS ---
async function checkSmsDelivery(messageId) {
  if (!messageId || !process.env.INFOBIP_API_KEY || !process.env.INFOBIP_BASE_URL) return null;
  try {
    const url = `https://${process.env.INFOBIP_BASE_URL}/sms/1/reports?messageId=${encodeURIComponent(messageId)}`;
    const response = await fetch(url, {
      method: "GET",
      headers: {
        "Authorization": `App ${process.env.INFOBIP_API_KEY}`,
        "Accept": "application/json"
      }
    });
    const data = await response.json();
    const r = data.results && data.results[0];
    console.log("📊 DLR Infobip :", JSON.stringify(data));
    if (!r) return null;
    return {
      status: r.status?.name,
      groupId: r.status?.groupId,
      description: r.status?.description,
      errorCode: r.error?.id,
      errorDescription: r.error?.description
    };
  } catch (e) {
    console.error("Erreur checkSmsDelivery:", e.message);
    return null;
  }
}
// --- TEST ADMIN DE LIVRAISON SMS (Moov/Celtiis/MTN) ---
app.get("/admin/debug-sms/:phone", requireAdmin, async (req, res) => {
  if (!req.adminSession || req.adminSession.role !== "super_admin") return res.status(403).send("Accès réservé au super administrateur.");
  const phone = cleanBeninPhone(req.params.phone);
  const message = String(req.query.message || "Test TrouveMoi. Votre code est 123456.").slice(0, 160);
  if (!phone) return res.status(400).json({ ok: false, error: "Numéro invalide" });

  const result = await sendSMS(phone, message);
  if (result.error) {
    return res.json({ ok: false, step: "send", result });
  }

  // On attend 15 secondes avant de demander le rapport
  await new Promise(r => setTimeout(r, 15000));
  const dlr = await checkSmsDelivery(result.messageId);

  return res.json({ ok: true, sent: result, deliveryReport: dlr });
});
// --- FONCTION D'ENVOI WHATSAPP (via Infobip) ---

// --- FONCTION D'ENVOI D'EMAIL VIA INFOBIP ---
async function sendEmailInfobip(toEmail, subject, htmlContent) {
  if (!process.env.INFOBIP_API_KEY || !process.env.INFOBIP_BASE_URL) {
    console.error("❌ Infobip Email non configuré");
    return { success: false, error: "Configuration manquante" };
  }

  try {
    const response = await fetch(`https://${process.env.INFOBIP_BASE_URL}/email/4/messages`, {
      method: "POST",
      headers: {
        "Authorization": `App ${process.env.INFOBIP_API_KEY}`,
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify({
        messages: [{
          destinations: [{ to: [{ address: toEmail }] }],
          sender: process.env.EMAIL_SENDER || "no-reply@trouvemoi.bj",
          content: {
            subject: subject,
            html: htmlContent,
            text: htmlContent.replace(/<[^>]*>?/gm, '')
          }
        }]
      })
    });

    const data = await response.json();
    
    if (response.ok) {
      console.log(`✅ Email envoyé à ${toEmail}`);
      return { success: true, data };
    } else {
      console.error(`❌ Échec email à ${toEmail}`, data);
      return { success: false, error: data };
    }
  } catch (error) {
    console.error("❌ Erreur réseau Email :", error.message);
    return { success: false, error: error.message };
  }
}
// --- CASCADE UNIQUE : WhatsApp > Email > SMS ---
const { createNotifier } = require("./notify");
const notify = createNotifier({
  sendWhatsApp: (tel, text) => sendWhatsAppInfobip(tel, text),
  sendEmail: (to, subject, html) => sendEmailInfobip(to, subject, html),
  sendSMS: (tel, text) => sendSMS(tel, text),
  whatsappEnabled: () => process.env.WHATSAPP_NOTIF_ENABLED === "true" || process.env.WHATSAPP_OTP_ENABLED === "true"
});

// --- FACTURES (accusé de réception + conservation) ---
const { createInvoice } = require("./invoice");
const { debitWallet, setJournalPool } = require("./wallet");
setJournalPool(pool);
const DEFAULT_PAYER_EMAIL = "client@trouvemoi.bj";
const validEmail = (e) => (e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e !== DEFAULT_PAYER_EMAIL ? e : null);
// L'adresse e-mail utilisée lors du paiement est prioritaire, sinon l'e-mail du profil
async function facturer(data) {
  let pro = null;
  if (data.proId) {
    try { pro = (await pool.query(`SELECT full_name, company_name, phone, whatsapp_number, contact_email FROM professional_applications WHERE id = $1`, [data.proId])).rows[0] || null; } catch (e) {}
  }
  return createInvoice(pool, notify, {
    ...data,
    payerName: data.payerName || (pro && (pro.company_name || pro.full_name)) || "Client",
    payerPhone: data.payerPhone || (pro && pro.phone) || null,
    payerEmail: validEmail(data.payerEmail) || validEmail(pro && pro.contact_email),
    whatsapp: data.whatsapp || (pro && pro.whatsapp_number) || null
  }, APP_URL);
}
app.locals.sendEmail = sendEmailInfobip;
app.locals.facturer = facturer;

// Consultation / impression d'une facture via son jeton secret
app.get("/facture/:token", async (req, res) => {
  try {
    if (!/^[a-f0-9]{48}$/.test(req.params.token)) return res.status(404).send("Facture introuvable");
    const r = await pool.query(`SELECT html FROM invoices WHERE access_token = $1`, [req.params.token]);
    if (!r.rows.length) return res.status(404).send("Facture introuvable");
    res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }).send(r.rows[0].html);
  } catch (e) { res.status(500).send("Erreur"); }
});

// --- 1. OTP ---
async function envoyerOTP(userPhone, userEmail, otpCode) {
  // Pour l'OTP, WhatsApp suit son propre interrupteur
  const result = await notify({
    phone: userPhone,
    email: userEmail,
    subject: "Code de vérification TrouveMoi",
    text: `Votre code de vérification TrouveMoi est : ${otpCode}`,
    smsText: `Votre code de vérification TrouveMoi est : ${otpCode}, pour votre sécurité, ne le partagez à personne. Le code expire dans 15 minutes.`
  });
  return result.success;
}

// --- 2. BIENVENUE ---
async function envoyerBienvenue(userPhone, userEmail, userName) {
  const text = `Bienvenue ${userName} sur Trouvemoi.bj ! Votre compte est validé.`;
  return notify({ phone: userPhone, email: userEmail, subject: "Bienvenue sur Trouvemoi !", text, html: `<h1>${escapeHtml(text)}</h1>`, smsText: `Trouvemoi: ${text}` });
}
  // --- FONCTION D'ENVOI WHATSAPP (via Infobip) ---
async function sendWhatsAppInfobip(telephone, codeOtp) {
  if (!process.env.INFOBIP_API_KEY || !process.env.INFOBIP_BASE_URL) {
    console.error("❌ Infobip WhatsApp non configuré");
    return { error: "Configuration manquante" };
  }

  try {
    let cleanPhone = String(telephone).replace(/\D/g, "");
    if (cleanPhone.startsWith("00")) cleanPhone = cleanPhone.substring(2);
    if (!cleanPhone.startsWith("229")) cleanPhone = "229" + cleanPhone;

    const url = `https://${process.env.INFOBIP_BASE_URL}/whatsapp/1/message/template`;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `App ${process.env.INFOBIP_API_KEY}`,
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify({
        messages: [{
          from: process.env.WHATSAPP_SENDER || "2290196579102",
          to: cleanPhone,
          content: {
            templateName: process.env.WHATSAPP_TEMPLATE_NAME || "nom_de_votre_template_fr",
            templateData: {
              body: {
                placeholders: [codeOtp]
              }
            },
            language: "fr"
          }
        }]
      })
    });

    const data = await response.json();
    console.log("📱 WhatsApp Infobip réponse :", JSON.stringify(data));

    if (data.messages && data.messages[0] && data.messages[0].status?.groupId === 1) {
      return { success: true };
    } else {
      console.error("❌ WhatsApp erreur :", data.messages?.[0]?.status?.description);
      return { error: true };
    }
  } catch (error) {
    console.error("❌ Erreur WhatsApp Infobip :", error.message);
    return { error: true };
  }
}
async function envoyerMessageIntelligent(telephone, messageTexte, codeOtp = null) {
  // 1. Si on a un code OTP, on tente WhatsApp via Infobip
  if (codeOtp) {
    const waResult = await sendWhatsAppInfobip(telephone, codeOtp);
    if (waResult && waResult.success) {
      console.log(`✅ OTP envoyé à ${telephone} via WhatsApp (Infobip)`);
      return { canal: "whatsapp", success: true };
    }
    console.log(`⚠️ WhatsApp échoué, on bascule sur SMS...`);
  }

  // 2. Fallback : on envoie par SMS
  const smsResult = await sendSMS(telephone, messageTexte);
  
  // On vérifie que la fonction SMS n'a pas renvoyé d'erreur
  if (smsResult && !smsResult.error) {
    console.log(`✅ Message envoyé à ${telephone} via SMS`);
    return { canal: "sms", success: true };
  }

  console.log(`❌ Échec total d'envoi à ${telephone}`);
  return { success: false };
}
// --- FONCTION D'ENVOI DE NOTIFICATIONS PUSH (Désactivée) ---
async function sendPushNotification(title, body) {
  return; // ✅ Firebase retiré
}

function getDisplayName(person) { return (person?.company_name?.trim() || person?.full_name || ""); }
function renderStars(rating) { let html = ""; const full = Math.floor(rating), half = (rating - full) >= 0.5; for (let i = 1; i <= 5; i++) html += (i <= full) ? "★" : (i === full + 1 && half) ? "★" : "☆"; return html; }
function renderKycBadge(person, size) { if (!person || !person.kyc_verified) return ""; return `<span class="kyc-tick ${size === "lg" ? "kyc-tick-lg" : ""}">✓</span>`; }
function readCookie(req, name) { for (const item of (req.headers.cookie || "").split(";")) { const [key, ...val] = item.trim().split("="); if (key === name) return val.join("="); } return null; }
function getOrCreateVisitorId(req, res) { let vid = readCookie(req, "tm_visitor_id"); if (!vid || vid.length < 20) { vid = crypto.randomBytes(16).toString("hex"); res.append("Set-Cookie", `tm_visitor_id=${vid}; HttpOnly${COOKIE_SECURE}; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 60 * 60}`); } return vid; }
async function setProCookie(res, proId) {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  await pool.query(
    `INSERT INTO professional_sessions (token_hash, pro_id, expires_at)
     VALUES ($1, $2, NOW() + ($3 || ' minutes')::interval)`,
    [tokenHash, proId, String(PRO_IDLE_MINUTES)]
  );
  res.append(
    "Set-Cookie",
    `tm_pro_session=${token}; HttpOnly${COOKIE_SECURE}; SameSite=Strict; Path=/; Max-Age=${24 * 60 * 60}`
  );
}
async function clearProCookie(req, res) {
  const token = readCookie(req, "tm_pro_session");
  if (token) {
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    await pool.query(
      `UPDATE professional_sessions SET revoked_at = NOW()
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash]
    );
  }
res.append("Set-Cookie", `tm_pro_session=; HttpOnly${COOKIE_SECURE}; SameSite=Strict; Path=/; Max-Age=0`);
res.append("Set-Cookie", `tm_pro_csrf=${COOKIE_SECURE}; SameSite=Strict; Path=/; Max-Age=0`);
}
function createSessionToken(payload) { const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url"); return `${encoded}.${crypto.createHmac("sha256", process.env.ADMIN_SESSION_SECRET).update(encoded).digest("base64url")}`; }
function verifySessionToken(token) { try { if (!token) return null; const [encoded, signature] = token.split("."); const expected = crypto.createHmac("sha256", process.env.ADMIN_SESSION_SECRET).update(encoded).digest("base64url"); if (!safeEqual(signature, expected)) return null; const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); return (payload.expiresAt > Date.now() && typeof payload.csrf === "string") ? payload : null; } catch { return null; } }
function setSessionCookie(res, token) {
  res.append(
    "Set-Cookie",
    `${SESSION_COOKIE}=${token}; HttpOnly${COOKIE_SECURE}; SameSite=Strict; Path=/; Max-Age=${SESSION_DURATION / 1000}`
  );
}
function clearSessionCookie(res) { res.append("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly${COOKIE_SECURE}; SameSite=Lax; Path=/; Max-Age=0`); }
function getCsrf(req) { return req.adminSession?.csrf || ""; }
async function getConnectedPro(req) {
  const token = readCookie(req, "tm_pro_session");
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  // Fenêtre glissante : chaque activité repousse l'expiration de 10 minutes
  const result = await pool.query(
    `SELECT pa.*
     FROM professional_sessions ps
     JOIN professional_applications pa ON pa.id = ps.pro_id
     WHERE ps.token_hash = $1
       AND ps.revoked_at IS NULL
       AND ps.expires_at > NOW()
       AND pa.status = 'approved'`,
    [tokenHash]
  );
  if (result.rows.length) {
    pool.query(
      `UPDATE professional_sessions SET expires_at = NOW() + ($2 || ' minutes')::interval
       WHERE token_hash = $1 AND expires_at < NOW() + ($3 || ' minutes')::interval`,
      [tokenHash, String(PRO_IDLE_MINUTES), String(PRO_IDLE_MINUTES - 1)]
    ).catch(() => {});
  }
  return result.rows.length ? { pro: result.rows[0], code: result.rows[0].pro_code } : null;
}
async function logFailedLogin(actor, identifier, req) {
  try {
    await pool.query(
      `INSERT INTO failed_logins (actor, identifier, ip, user_agent) VALUES ($1, $2, $3, $4)`,
      [actor, String(identifier || "").slice(0, 255), req.ip || null, String(req.get("user-agent") || "").slice(0, 300)]
    );
  } catch (e) { console.error("[FAILED_LOGIN]", e.message); }
}
app.locals.logFailedLogin = logFailedLogin;
async function logAdminAction(action, targetType, targetId, details) { try { await pool.query(`INSERT INTO admin_logs (action, target_type, target_id, details) VALUES ($1, $2, $3, $4)`, [action, targetType, targetId, details]); } catch (e) {} }
async function verifyRecaptcha(token, ip) {
  const secret = process.env.RECAPTCHA_SECRET_KEY;
  if (!secret) return !IS_PRODUCTION;
  if (!token || typeof token !== "string" || token.length > 4096) return false;
  try {
    const params = new URLSearchParams({ secret, response: token });
    if (ip) params.set("remoteip", ip);
    const response = await fetch("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params
    });
    const data = await response.json();
    return data.success === true;
  } catch (error) {
    console.error("Erreur reCAPTCHA:", error.message);
    return false;
  }
}
async function takeRateLimit(key, max, windowMs) { try { const seconds = Math.max(1, Math.ceil(windowMs / 1000)); const result = await pool.query(`INSERT INTO rate_limits_v2 ("limit_key", count, window_start) VALUES ($1, 1, NOW()) ON CONFLICT ("limit_key") DO UPDATE SET count = CASE WHEN rate_limits_v2.window_start < NOW() - make_interval(secs => $2::double precision) THEN 1 ELSE rate_limits_v2.count + 1 END, window_start = CASE WHEN rate_limits_v2.window_start < NOW() - make_interval(secs => $2::double precision) THEN NOW() ELSE rate_limits_v2.window_start END RETURNING count`, [key, seconds]); return Number(result.rows[0].count) <= max; } catch (error) { return true; } }
async function clearRateLimit(key) { try { await pool.query("DELETE FROM rate_limits_v2 WHERE limit_key = $1", [key]); } catch (error) {} }
function isRealImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP";
  return isJpeg || isPng || isWebp;
}
async function uploadToCloudinary(buffer, folder, publicId, isPrivate = false) {
  if (!isRealImage(buffer)) throw new Error("Fichier invalide : ce n'est pas une vraie image JPEG, PNG ou WEBP.");
  return new Promise((resolve, reject) => {
    const options = {
      folder, public_id: publicId, resource_type: "image",
      incoming_transformation: [ { width: 1000, height: 1000, crop: "limit" }, { quality: "auto:good" }, { fetch_format: "auto" } ]
    };
    if (isPrivate) {
      options.type = "authenticated";
    } else {
      options.transformation = [ { width: 800, height: 800, crop: "limit" }, { quality: "auto" }, { fetch_format: "auto" } ];
    }
    const stream = cloudinary.uploader.upload_stream(options, (error, result) => { if (error) return reject(error); resolve(result); });
    stream.end(buffer);
  });
}
async function deleteFromCloudinary(publicId) {
  if (!publicId) return;
  try {
    const isPrivate = publicId.includes("/image/authenticated/");
    const marker = isPrivate ? "/authenticated/" : "/upload/";
    const urlParts = publicId.split(marker);
    if (urlParts.length < 2) return;
    let path = urlParts[1];
    path = path.replace(/^s--[^/]+--\//, "");
    if (path.startsWith("v")) path = path.replace(/^v\d+\//, "");
    const cleanId = path.replace(/\.[^.]+$/, "");
    await cloudinary.uploader.destroy(cleanId, { invalidate: true, type: isPrivate ? "authenticated" : "upload" });
  } catch (error) {}
}
function generateProCode() { return `TM${crypto.randomInt(10000000, 100000000)}`; }
async function generateUniqueProCode() { let code, exists = true, attempts = 0; while (exists && attempts < 20) { code = generateProCode(); exists = (await pool.query("SELECT id FROM professional_applications WHERE pro_code = $1", [code])).rows.length > 0; attempts++; } return code; }
async function requireAdmin(req, res, next) {
  const session = verifySessionToken(readCookie(req, SESSION_COOKIE));
  if (!session || typeof session.jti !== "string") {
    clearSessionCookie(res);
    return res.redirect(303, "/admin");
  }
  try {
    // Vérifie que la session est active ET que la dernière activité date de moins de 5 minutes
    const active = await pool.query(
      `SELECT 1 FROM admin_sessions 
       WHERE jti = $1 AND revoked_at IS NULL AND expires_at > NOW()
         AND COALESCE(last_activity_at, created_at) > NOW() - INTERVAL '5 minutes'`,
      [session.jti]
    );
    if (!active.rows.length) {
      clearSessionCookie(res);
      return res.redirect(303, "/admin");
    }
    // Met à jour la dernière activité (sliding window)
    await pool.query(`UPDATE admin_sessions SET last_activity_at = NOW() WHERE jti = $1`, [session.jti]);
  } catch (error) {
    return res.status(503).send("Erreur");
  }
  // ✅ CORRECTION : injecter role et email si absents du token
session.role = session.role || "super_admin";
session.email = session.email || "contact@trouvemoi.bj";
req.adminSession = session;
next();
}
function verifyCsrf(req, res, next) {
  const csrf = req.adminSession?.csrf;
  if (!csrf || !req.body.csrfToken || !safeEqual(req.body.csrfToken, csrf)) {
    return res.status(403).send("Erreur CSRF");
  }
  next();
}
function verifyTotp(secret, token) {
  if (!secret || !token) return false;
  try {
    const base32chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    const cleanSecret = secret.toUpperCase().replace(/=+$/, "");
    for (let i = 0; i < cleanSecret.length; i++) {
      const val = base32chars.indexOf(cleanSecret.charAt(i));
      if (val === -1) throw new Error("Secret invalide");
      bits += val.toString(2).padStart(5, "0");
    }
    const secretBuffer = Buffer.alloc(Math.floor(bits.length / 8));
    for (let i = 0; i < secretBuffer.length; i++) {
      secretBuffer[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
    }
    const epoch = Math.floor(Date.now() / 1000);
    const counter = Math.floor(epoch / 30);
    const buffer = Buffer.alloc(8);
    buffer.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
    buffer.writeUInt32BE(counter % 0x100000000, 4);
    const hmac = crypto.createHmac("sha1", secretBuffer);
    hmac.update(buffer);
    const hmacResult = hmac.digest();
    const offset = hmacResult[hmacResult.length - 1] & 0xf;
    const code = (((hmacResult[offset] & 0x7f) << 24) | ((hmacResult[offset + 1] & 0xff) << 16) | ((hmacResult[offset + 2] & 0xff) << 8) | (hmacResult[offset + 3] & 0xff)) % 1000000;
    const validCode = code.toString().padStart(6, "0");
    return safeEqual(validCode, token);
  } catch (e) { return false; }
}

async function verifyKkiapayTransaction(transactionId, minAmount = PAYMENT_AMOUNT) {
try { 
    const res = await fetch(`https://api.kkiapay.me/api/v1/transactions/status`, { 
      method: "POST", 
      headers: { "Content-Type": "application/json", "x-api-key": process.env.KKIAPAY_PUBLIC_KEY, "x-private-key": process.env.KKIAPAY_PRIVATE_KEY }, 
      body: JSON.stringify({ transactionId }) 
    }); 
    if (!res.ok) { journalPaiement({ provider: "kkiapay", reference: transactionId, status: "echec", message: "Vérification HTTP " + res.status }); return { success: false }; } 
    const data = await res.json(); 
    const okK = data.status === "SUCCESS" && Number(data.amount) >= minAmount;
    journalPaiement({ provider: "kkiapay", reference: transactionId, status: okK ? "succes" : "echec", amount: data.amount, message: okK ? "Paiement vérifié" : "Statut Kkiapay : " + data.status + " (montant " + data.amount + ", minimum " + minAmount + ")" });
    return { success: okK, amount: Number(data.amount || 0), reference: data.reference, email: (data.client && data.client.email) || data.email || null }; 
  } catch (e) { journalPaiement({ provider: "kkiapay", reference: transactionId, status: "echec", message: "Erreur vérification : " + e.message }); return { success: false }; } 
}

// --- FONCTION DE VÉRIFICATION SASPAY ---
async function verifySasPayTransaction(paymentId) {
  try {
    const res = await fetch(`https://api.saspay.me/api/v1/payments/${paymentId}/verify/`, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${process.env.SASPAY_SECRET_KEY}`,
        "Accept": "application/json"
      }
    });
    if (!res.ok) { const txt = await res.text().catch(() => ""); console.warn("[SASPAY_VERIFY] HTTP", res.status, paymentId, txt.slice(0, 200)); return { success: false, status: "HTTP_" + res.status }; }
    
    const data = await res.json();
    const transaction = data.data || data; 
    
    return {
      success: ["SUCCESS", "SUCCESSFUL", "COMPLETED", "PAID", "APPROVED"].includes(String(transaction.status || "").toUpperCase()),
      status: transaction.status,
      amount: [transaction.requested_amount, transaction.amount, transaction.net_amount]
        .map((v) => Number(v))
        .find((n) => Number.isFinite(n) && n > 0) || 0,
      reference: transaction.reference || paymentId,
      description: transaction.description || "",
      email: (transaction.customer && transaction.customer.email) || transaction.customer_email || null,
      method: transaction.network || "mobile_money"
    };
  } catch (e) {
    console.error("Erreur vérification SasPay :", e.message);
    return { success: false };
  }
}

// --- FONCTION GÉNÉRIQUE (POUR CHOISIR ENTRE KKIPAY ET SASPAY) ---
async function verifyPayment(provider, transactionId) {
  if (provider === "saspay") return await verifySasPayTransaction(transactionId);
  if (provider === "kkiapay") return await verifyKkiapayTransaction(transactionId);
  return { success: false, error: "Fournisseur inconnu" };
}
async function settlePayment({ dossierId, transactionId, amount, method, source }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [String(transactionId)]);
    const reused = await client.query(`SELECT id FROM professional_applications WHERE payment_ref = $1 AND id <> $2 LIMIT 1`, [transactionId, dossierId]);
    if (reused.rows.length) { await client.query("ROLLBACK"); return { ok: false, reason: "transaction_already_used" }; }
    const updated = await client.query(`
      UPDATE professional_applications SET payment_status = 'paid', payment_ref = $1, payment_amount = $2, payment_date = NOW(), payment_method = $3,
      status = CASE WHEN status = 'payment_pending' THEN 'pending' ELSE status END, updated_at = NOW()
      WHERE id = $4 AND payment_status <> 'paid' RETURNING id, referred_by, tracking_code, phone, contact_email
    `, [transactionId, amount, method, dossierId]);
    if (!updated.rowCount) { await client.query("ROLLBACK"); return { ok: true, alreadyPaid: true }; }
    const dossier = updated.rows[0];
    const claimed = await client.query(`INSERT INTO used_transactions (transaction_id, purpose, ref_id) VALUES ($1, 'registration', $2) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`, [String(transactionId), dossierId]);
if (!claimed.rowCount) { await client.query("ROLLBACK"); return { ok: false, reason: "transaction_already_used" }; }
    if (dossier.referred_by) {
      const parrain = await client.query(`SELECT id FROM professional_applications WHERE LOWER(referral_code) = LOWER($1)`, [dossier.referred_by]);
      if (parrain.rows.length) { await client.query(`UPDATE professional_applications SET referral_balance = referral_balance + $1, updated_at = NOW() WHERE id = $2`, [REFERRAL_BONUS, parrain.rows[0].id]); }
    }
    await client.query("COMMIT");
    await logAdminAction("payment_received", "pro", dossierId, `${source} | Montant: ${amount} FCFA | Ref: ${transactionId}`);
    facturer({ proId: dossierId, serviceLabel: "Inscription professionnel sur TrouveMoi.bj", amount, provider: method === "saspay" ? "saspay" : "kkiapay", transactionRef: transactionId, payerEmail: dossier.contact_email, payerPhone: dossier.phone });
    return { ok: true, alreadyPaid: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error; 
  } finally {
    client.release();
  }
}

async function processNotifications(limit = 10) { return { sent: 0, total: 0 }; }

// --- FONCTION DE CASCADE POUR L'EXPIRATION ---
async function envoyerNotificationExpiration(pro) {
  const message = `Bonjour ${pro.full_name}, votre abonnement TrouveMoi a expiré. Votre profil et vos agences sont masqués. Réglez 600 FCFA pour réactiver votre compte : https://trouvemoi.bj/mon-espace-pro`;
  return notify({ phone: pro.phone, whatsapp: pro.whatsapp_number, email: pro.contact_email, subject: "Votre abonnement TrouveMoi a expiré", text: message });
}
// ✅ Fonction mise à jour : Nettoyage + Relance SMS automatique
async function cleanupExpiredDossiers() {
  try {
    // ==========================================
// AUTO-RENOUVELLEMENT VIA SOLDE
// ==========================================
const autoRenewable = await pool.query(`
  SELECT id, full_name, company_name, phone, whatsapp_number, contact_email, subscription_expires_at
  FROM professional_applications
  WHERE status = 'approved'
    AND subscription_status IN ('active', 'expired')
    AND subscription_expires_at IS NOT NULL
    AND subscription_expires_at <= NOW()
    AND (COALESCE(recharge_balance, 0) + COALESCE(referral_balance, 0)) >= 600
`);

for (const pro of autoRenewable.rows) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['auto-renew-' + pro.id]);

    // Non cumulatif : un seul mois est prélevé, même après plusieurs mois d'expiration
    const lock = await client.query(
      `SELECT subscription_expires_at FROM professional_applications WHERE id = $1 FOR UPDATE`, [pro.id]);
    if (!lock.rows[0].subscription_expires_at || new Date(lock.rows[0].subscription_expires_at) > new Date()) {
      await client.query("ROLLBACK");
      continue;
    }

    // Agences facturables (ouvertes, non supprimées, hors période gratuite)
    const ag = await client.query(
      `SELECT COUNT(*)::int AS n FROM agencies
       WHERE parent_pro_id = $1 AND status = 'approved' AND deleted_at IS NULL AND closed_at IS NULL
         AND billing_starts_at IS NOT NULL AND billing_starts_at <= NOW()`, [pro.id]);
    const amount = (1 + (ag.rows[0].n || 0)) * 600;

    const ref = `auto-renewal-${pro.id}-${Date.now()}`;
    const debit = await debitWallet(client, pro.id, amount, "Renouvellement automatique abonnement (30 jours)", ref);
    if (!debit.ok) {
      await client.query("ROLLBACK");
      continue;
    }

    await client.query(
      `UPDATE professional_applications
       SET subscription_expires_at = GREATEST(NOW(), subscription_expires_at) + INTERVAL '30 days',
           subscription_status = 'active'
       WHERE id = $1`, [pro.id]);
    await client.query(
      `INSERT INTO subscription_payments (pro_id, transaction_id, amount) VALUES ($1, $2, $3)`,
      [pro.id, ref, amount]);
    await client.query(
      `INSERT INTO admin_logs (action, target_type, target_id, details, admin_email)
       VALUES ('auto_renewal', 'pro', $1, $2, 'system')`,
      [pro.id, `Renouvellement auto ${amount} FCFA. Solde restant: ${debit.rechargeAfter + debit.referralAfter} FCFA`]
    ).catch(() => {});
    await client.query("COMMIT");

    const remaining = debit.rechargeAfter + debit.referralAfter;
    const msg = `Votre abonnement TrouveMoi a été renouvelé automatiquement (${amount} FCFA, 30 jours). Solde restant : ${remaining} FCFA.`;
    await notify({ phone: pro.phone, whatsapp: pro.whatsapp_number, email: pro.contact_email,
      subject: "Abonnement renouvelé automatiquement", text: msg, html: `<p>Bonjour ${pro.full_name},</p><p>${msg}</p>`, smsText: msg });
    facturer({ proId: pro.id, serviceLabel: "Renouvellement automatique de l'abonnement TrouveMoi.bj (30 jours)", amount, provider: "wallet", transactionRef: ref });
    console.log(`✅ Auto-renouvellement pro #${pro.id} - ${amount} FCFA, solde restant: ${remaining} FCFA`);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(`Erreur auto-renew pro #${pro.id}:`, e.message);
  } finally {
    client.release();
  }
}
    // 3. On passe en "expired" les abonnements déjà échus
    const expiredResult = await pool.query(`
      UPDATE professional_applications 
SET subscription_status = 'expired' 
WHERE subscription_status = 'active' 
  AND status <> 'suspended'
  AND subscription_expires_at IS NOT NULL 
  AND subscription_expires_at < NOW()
    `);

    // 4. On envoie un SMS aux pros qui viennent d'expirer
    const justExpired = await pool.query(`
     SELECT id, full_name, phone, contact_email, whatsapp_number FROM professional_applications
      WHERE status = 'approved' 
        AND subscription_status = 'expired'
        AND subscription_expires_at >= NOW() - INTERVAL '1 day'
        AND subscription_expires_at < NOW()
    `);

    for (const pro of justExpired.rows) {
  // On utilise la cascade intelligente (WhatsApp > Email > SMS)
  await envoyerNotificationExpiration(pro);
}
    
    // 5. On réactive ceux qui ont payé
    await pool.query(`
      UPDATE professional_applications 
      SET subscription_status = 'active' 
      WHERE subscription_status = 'expired' 
        AND subscription_expires_at > NOW()
    `);
    
await pool.query(`UPDATE promotions SET status = 'expired' WHERE status = 'active' AND end_date < NOW()`);
    
    return expiredResult.rowCount || 0;
  } catch (e) {
    console.error("Erreur cleanup:", e);
    return 0;
  }
}

// --- FONCTION DE RENDU HTML ---
function page(title, content, proConnected, meta = {}) {
  const pageTitle = `${meta.title || title} - TrouveMoi`;
  const canonicalUrl = meta.canonical ? `${APP_URL}${meta.canonical}` : null;
  const metaDesc = String(meta.description || "TrouveMoi : trouvez des professionnels vérifiés au Bénin (artisans, prestataires, services) et contactez-les directement par appel ou WhatsApp.").slice(0, 160);
  return `
    <!DOCTYPE html>
    <html lang="fr">
    <head>
      <meta charset="UTF-8">
      <meta name="facebook-domain-verification" content="587hqi21msmfo6nncgu08mzvsqlvba" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${escapeHtml(pageTitle)}</title>
      <link rel="manifest" href="/manifest.json">
      <script src="https://cdn.jsdelivr.net/npm/sweetalert2@11"></script>
<script>
  function showSuccess(title, text = "") {
    Swal.fire({ icon: 'success', title: title, text: text, confirmButtonText: 'OK', confirmButtonColor: '#10b981' });
  }
  function showError(title, text = "") {
    Swal.fire({ icon: 'error', title: 'Oups...', text: text || title, confirmButtonText: 'Fermer', confirmButtonColor: '#ef4444' });
  }
</script>
      <script>
  (function () {
    var GA_ID = "G-6YQ5R6M4ET";
    function loadAnalytics() {
      if (window.__tmGaLoaded) return;
      window.__tmGaLoaded = true;
      var tag = document.createElement("script");
      tag.async = true;
      tag.src = "https://www.googletagmanager.com/gtag/js?id=" + GA_ID;
      document.head.appendChild(tag);
      window.dataLayer = window.dataLayer || [];
      function gtag() { window.dataLayer.push(arguments); }
      window.gtag = gtag;
      gtag("js", new Date());
      gtag("config", GA_ID);
    }
    var consent = localStorage.getItem("tm_analytics_consent");
    if (consent === "yes") { loadAnalytics(); return; }
    if (consent === "no") return;
    document.addEventListener("DOMContentLoaded", function () {
      var bar = document.createElement("div");
      bar.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#111827;color:#fff;padding:14px 20px;display:flex;gap:12px;align-items:center;justify-content:center;flex-wrap:wrap;font-size:14px;";
      var text = document.createElement("span");
      text.textContent = "Nous utilisons des cookies de mesure d'audience pour améliorer le site.";
      var accept = document.createElement("button");
      accept.textContent = "Accepter";
      accept.style.cssText = "background:#10b981;color:#fff;border:none;padding:8px 16px;border-radius:8px;cursor:pointer;";
      var refuse = document.createElement("button");
      refuse.textContent = "Refuser";
      refuse.style.cssText = "background:#374151;color:#fff;border:none;padding:8px 16px;border-radius:8px;cursor:pointer;";
      accept.onclick = function () { localStorage.setItem("tm_analytics_consent", "yes"); bar.remove(); loadAnalytics(); };
      refuse.onclick = function () { localStorage.setItem("tm_analytics_consent", "no"); bar.remove(); };
      bar.appendChild(text);
      bar.appendChild(accept);
      bar.appendChild(refuse);
      document.body.appendChild(bar);
    });
  })();
</script>
      <meta name="theme-color" content="#0b1f4d">
      <meta name="description" content="${escapeHtml(metaDesc)}">
      <meta property="og:type" content="website">
      <meta property="og:site_name" content="TrouveMoi">
      <meta property="og:title" content="${escapeHtml(pageTitle)}">
      <meta property="og:description" content="${escapeHtml(metaDesc)}">
      <meta property="og:locale" content="fr_FR">
      <link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
      ${canonicalUrl ? `<link rel="canonical" href="${escapeHtml(canonicalUrl)}">` : ""}
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        html { scroll-behavior: smooth; }
::selection { background: #bfdbfe; color: #0f172a; }
img { max-width: 100%; }
        body { 
         font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
          padding: 0; background: #f5f7fb; color: #1e293b; line-height: 1.65; -webkit-font-smoothing: antialiased;
          min-height: 100vh; display: flex; flex-direction: column; 
        }
         header { background: linear-gradient(135deg, #0b1f4d 0%, #1e40af 55%, #2563eb 100%); color: white; padding: 14px 20px; box-shadow: 0 6px 24px rgba(11,31,77,0.25); position: sticky; top: 0; z-index: 100; border-bottom: 3px solid #f59e0b; }
        .header-content { max-width: 1200px; margin: 0 auto; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
        nav { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
        nav a, nav button { color: white; text-decoration: none; padding: 8px 14px; border-radius: 20px; font-size: 14px; font-weight: 600; background: transparent; border: none; cursor: pointer; transition: background 0.2s; }
        nav a:hover, nav button:hover { background: rgba(255,255,255,0.2); }
        .logo { color: white; text-decoration: none; font-size: 26px; font-weight: 800; letter-spacing: -1px; }
        .logo span { color: #fbbf24; }
        nav a.nav-cta { background: #f59e0b; color: #1e1b0b; font-weight: 700; padding: 8px 18px; box-shadow: 0 4px 12px rgba(245,158,11,0.35); }
        nav a.nav-cta:hover { background: #fbbf24; }
        main { max-width: 1200px; width: 100%; margin: 0 auto; padding: 24px 20px; flex: 1; }
        .card { background: white; padding: 28px; margin-bottom: 24px; border-radius: 20px; box-shadow: 0 1px 2px rgba(15,23,42,0.04), 0 8px 24px -8px rgba(15,23,42,0.08); border: 1px solid #eef2f7; transition: box-shadow 0.3s ease; }
        .card:hover { box-shadow: 0 1px 2px rgba(15,23,42,0.04), 0 16px 36px -10px rgba(15,23,42,0.14); }
        h1 { font-size: 32px; margin-bottom: 20px; color: #0f172a; font-weight: 800; letter-spacing: -0.8px; line-height: 1.2; }
        h2 { font-size: 24px; margin-bottom: 16px; color: #1e40af; font-weight: 700; letter-spacing: -0.4px; line-height: 1.3; }
        input, textarea, select, button { font-family: inherit; }
        input, textarea, select { width: 100%; padding: 16px 20px; margin-bottom: 16px; border: 1px solid #e2e8f0; border-radius: 14px; font-size: 15px; background: #f8fafc; color: #1e293b; transition: all 0.2s; }
        input:focus, textarea:focus, select:focus { outline: none; border-color: #3b82f6; background: white; box-shadow: 0 0 0 4px rgba(59,130,246,0.1); }
        button, .button { display: inline-flex; align-items: center; justify-content: center; border: none; background: #2563eb; color: white; padding: 14px 28px; border-radius: 14px; cursor: pointer; text-decoration: none; text-align: center; font-size: 15px; font-weight: 600; transition: all 0.2s; margin-right: 8px; margin-bottom: 8px; }
        button:hover, .button:hover { background: #1d4ed8; transform: translateY(-1px); box-shadow: 0 8px 18px -4px rgba(37, 99, 235, 0.35); }
        button:active, .button:active { transform: translateY(0); }
        a:focus-visible, button:focus-visible { outline: 3px solid #f59e0b; outline-offset: 2px; }
        .danger { background: #ef4444; } .danger:hover { background: #dc2626; box-shadow: 0 10px 15px -3px rgba(239, 68, 68, 0.3); }
        .secondary { background: white; color: #4b5563; border: 1px solid #d1d5db; } .secondary:hover { background: #f3f4f6; color: #111827; }
        .warning { background: #f59e0b; } .warning:hover { background: #d97706; box-shadow: 0 10px 15px -3px rgba(245, 158, 11, 0.3); }
        .success { background: #10b981; } .success:hover { background: #059669; box-shadow: 0 10px 15px -3px rgba(16, 185, 129, 0.3); }
        .button.secondary, button.secondary { font-weight: 600; }
        .button.whatsapp, .whatsapp { color: white; font-weight: 700; }
        button:disabled, .button[disabled] { opacity: .55; cursor: not-allowed; transform: none; box-shadow: none; }
        @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
        .whatsapp { background: #128c4a; } .whatsapp:hover { background: #0b6b37; box-shadow: 0 10px 15px -3px rgba(37, 211, 102, 0.3); }
        .pros-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px; margin-top: 24px; }
        .pro-card { background: white; border-radius: 20px; padding: 24px; border: 1px solid #f1f5f9; box-shadow: 0 4px 15px rgba(0,0,0,0.03); display: flex; flex-direction: column; transition: all 0.3s ease; position: relative; overflow: hidden; }
        @keyframes tmFloat { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-6px); } }
        .pro-card { animation: tmFloat 5s ease-in-out infinite; }
        .pro-card:nth-child(2n) { animation-delay: -1.7s; animation-duration: 5.6s; }
        .pro-card:nth-child(3n) { animation-delay: -3.2s; animation-duration: 6.2s; }
        .pro-card:hover { animation-play-state: paused; }
        @media (prefers-reduced-motion: reduce) { .pro-card { animation: none; } }
        .pro-card:hover { transform: translateY(-4px); box-shadow: 0 18px 36px -10px rgba(30,64,175,0.22); border-color: #bfdbfe; }
        .pro-name { font-size: 18px; font-weight: 800; color: #0f172a; margin-bottom: 4px; }
        .pro-meta { font-size: 13px; color: #64748b; font-weight: 500; }
        .pro-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 16px; }
        .pro-actions a { padding: 10px; font-size: 13px; border-radius: 10px; margin: 0; text-align: center; font-weight: 600; }
        .pro-profile-link { grid-column: span 2; background: #ffffff; color: #1e3a8a; border: 2px solid #1e3a8a; font-weight: 700; }
        .badge { display: inline-block; padding: 6px 12px; border-radius: 30px; font-size: 12px; font-weight: 700; text-transform: uppercase; }
        .kyc-tick { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; background: #3b82f6; color: white; border-radius: 50%; font-size: 11px; font-weight: bold; margin-left: 6px; vertical-align: middle; box-shadow: 0 2px 5px rgba(59,130,246,0.4); }
        .kyc-tick-lg { width: 24px; height: 24px; font-size: 14px; margin-left: 8px; }
        .alert { padding: 16px; border-radius: 12px; margin-bottom: 16px; font-weight: 500; border: 1px solid transparent; }
        .alert-info { background: #eff6ff; color: #1e40af; border-color: #bfdbfe; }
        .alert-success { background: #ecfdf5; color: #065f46; border-color: #a7f3d0; }
        .alert-danger { background: #fef2f2; color: #991b1b; border-color: #fecaca; }
        @keyframes pulse-alert { 0% { transform: scale(1); box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.7); } 50% { transform: scale(1.02); box-shadow: 0 0 0 10px rgba(239, 68, 68, 0); } 100% { transform: scale(1); box-shadow: 0 0 0 0 rgba(239, 68, 68, 0); } }
        .alert-animated { animation: pulse-alert 2s infinite; background-color: #fef2f2 !important; border: 2px solid #ef4444 !important; color: #991b1b !important; font-weight: 700; }
        footer { background: linear-gradient(180deg, #0b1220 0%, #0f172a 100%); color: #94a3b8; padding: 64px 20px 24px; margin-top: 80px; border-top: 3px solid #f59e0b; }
        .footer-content { max-width: 1200px; margin: 0 auto; display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 32px; }
        .footer-col h4 { color: white; margin-bottom: 16px; font-size: 13px; text-transform: uppercase; font-weight: 800; letter-spacing: 1.2px; }
        .footer-brand { color: white; font-size: 24px; font-weight: 800; letter-spacing: -0.8px; margin-bottom: 10px; }
        .footer-brand span { color: #fbbf24; }
        .footer-col a { display: block; color: #cbd5e1; text-decoration: none; padding: 6px 0; font-size: 14px; transition: color 0.2s; }
        .footer-col a:hover { color: white; padding-left: 4px; }
        .footer-bottom { max-width: 1200px; margin: 32px auto 0; padding-top: 24px; border-top: 1px solid #1e293b; text-align: center; font-size: 13px; color: #94a3b8; }
        .desktop-menu { display: flex; gap: 6px; align-items: center; }
        .mobile-menu { display: none; }
        .fancy-label { font-weight: 600; color: #334155; margin-bottom: 6px; display: block; font-size: 14px; }
        .fancy-input { width: 100%; padding: 14px 16px; border-radius: 12px; border: 1px solid #e2e8f0; background: #f8fafc; color: #1e293b; margin-bottom: 18px; transition: all 0.2s; }
        .fancy-input:focus { background: white; border-color: #3b82f6; box-shadow: 0 0 0 4px rgba(59,130,246,0.1); outline: none; }
        @media (max-width: 768px) {
          header { padding: 14px 16px; }
          .header-content { flex-direction: column; text-align: center; }
          .desktop-menu { display: none; }
          .mobile-menu { display: flex; flex-direction: column; width: 100%; position: relative; margin-top: 10px; }
          .main-links { display: flex; justify-content: space-between; align-items: center; width: 100%; }
          .burger-btn { background: transparent; border: none; color: white; font-size: 28px; cursor: pointer; }
          .mobile-dropdown { display: none; flex-direction: column; background: #1e3a8a; position: absolute; top: 100%; left: 0; right: 0; z-index: 1000; padding: 10px; border-radius: 10px; box-shadow: 0 4px 10px rgba(0,0,0,0.3); margin-top: 5px; }
          .mobile-dropdown.show { display: flex; }
          .mobile-dropdown a { padding: 12px; text-align: center; border-bottom: 1px solid rgba(255,255,255,0.1); width: 100%; display: block; }
          .pros-grid { grid-template-columns: 1fr; } 
          .pro-card { padding: 20px; }
          .pro-actions { display: flex; flex-direction: column; }
          .pro-actions a { padding: 12px; font-size: 14px; }
          .footer-content { grid-template-columns: 1fr; text-align: center; }
          .footer-col a { display: inline-block; margin: 0 10px; }
        }
        @media (max-width: 600px) {
          html, body { overflow-x: hidden; }
          .card { padding: 16px; border-radius: 16px; }
          h1 { font-size: 24px; } h2 { font-size: 20px; }
          button, .button { max-width: 100%; box-sizing: border-box; padding: 12px 16px; margin-right: 0; white-space: normal; }
          .actions { grid-template-columns: 1fr !important; }
          section, .card, form { max-width: 100% !important; box-sizing: border-box; }
          table { display: block; overflow-x: auto; max-width: 100%; }
          [style*="display:flex"], [style*="display: flex"] { flex-wrap: wrap; }
          a[style*="display:inline-block"], a.button { max-width: 100%; box-sizing: border-box; }
          input, textarea, select { max-width: 100%; box-sizing: border-box; padding: 13px 14px; }
        }
        img { max-width: 100%; height: auto; content-visibility: auto; }
        /* --- STYLE POUR LE FOOTER ACCORDÉON --- */
.footer-col summary {
  cursor: pointer;
  list-style: none; /* Enlève la flèche par défaut */
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 0;
  border-bottom: 1px solid #1e293b;
  margin-bottom: 10px;
  transition: color 0.2s;
  color: white;
  font-size: 13px;
  text-transform: uppercase;
  font-weight: 800;
  letter-spacing: 1.2px;
}

.footer-col summary::-webkit-details-marker {
  display: none; /* Enlève la flèche sur Safari/Chrome */
}

.footer-col summary::after {
  content: '+'; /* Ajoute un petit + */
  font-size: 20px;
  font-weight: bold;
  color: #fbbf24;
  transition: transform 0.3s;
}

/* Quand c'est ouvert, on change le + en - */
.footer-col[open] summary::after {
  content: '−';
}

.footer-col summary:hover {
  color: #fbbf24;
}

.footer-links {
  padding-top: 10px;
  animation: slideDown 0.3s ease-out;
}

@keyframes slideDown {
  from { opacity: 0; transform: translateY(-10px); }
  to { opacity: 1; transform: translateY(0); }
}

/* Sur ordinateur, on force l'ouverture des menus pour faire comme avant */
@media (min-width: 768px) {
  .footer-col summary {
    pointer-events: none; /* Empêche le clic sur PC */
    cursor: default;
    border-bottom: none;
    margin-bottom: 0;
    padding: 0;
  }
  .footer-col summary::after {
    display: none; /* Cache le + */
  }
  .footer-col .footer-links {
    display: block !important; /* Force l'affichage des liens */
    animation: none;
    padding-top: 0;
  }
}
/* --- BULLE PROMO CLIGNOTANTE --- */
.promo-bubble {
  position: absolute;
  top: 20px;
  right: 20px;
  width: 55px;
  height: 55px;
  background: #10b981; /* Vert */
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 26px;
  text-decoration: none;
  box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.7);
  animation: pulse-green-bubble 2s infinite;
  z-index: 10;
  border: 2px solid #059669;
}

@keyframes pulse-green-bubble {
  0% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.7); transform: scale(1); }
  50% { transform: scale(1.05); }
  70% { box-shadow: 0 0 0 15px rgba(16, 185, 129, 0); }
  100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); transform: scale(1); }
}
      </style>
    </head>
    <body>
      <header>
        <div class="header-content">
       <a href="/" class="logo" aria-label="TrouveMoi - Accueil">Trouve<span>Moi</span></a>
          <nav>
            <div class="desktop-menu">
              <a href="/">Professionnels</a>
              <a href="/emplois">Emploi</a>
              <a href="/billetterie">🎟️ Événements</a>
              ${!proConnected ? `<a href="/devenir-professionnel">Devenir pro</a>` : `<a href="/publier-emploi">Publier une offre</a>`}
              <a href="/mes-favoris">❤️ Favoris</a>
              <a href="/mon-espace-pro" class="nav-cta">Espace pro</a>
              <a href="/mon-compte">Mon compte</a>
              <a href="/contact">Contact</a> 
              <a href="/suivi">Suivi</a>  
              <!-- Notifications retirées -->
            </div>
            <div class="mobile-menu">
  <div class="main-links">
    <a href="/">Professionnels</a>
    <a href="/emplois">Emploi</a>
    <button class="burger-btn" aria-label="Ouvrir le menu" onclick="document.getElementById('mobile-dropdown').classList.toggle('show')">☰</button>
  </div>
  <div id="mobile-dropdown" class="mobile-dropdown">
  <a href="/devenir-professionnel">Devenir pro</a>
  <a href="/billetterie">🎟️ Événements</a>
  <a href="/mes-favoris">❤️ Favoris</a>
  <a href="/mon-compte">Mon compte</a>
  <a href="/mon-espace-pro">Espace pro</a>
  <a href="/suivi">Suivi</a>
  <a href="/contact">Contact</a>
</div>
</div>
          </nav>
        </div>
      </header>
     <main id="contenu">${content}</main>
      
      <footer>
  <div class="footer-content">
    <div class="footer-col" style="display:block; margin-bottom:20px;">
      <div class="footer-brand">Trouve<span>Moi</span></div>
      <p style="color:#94a3b8;font-size:14px; margin-bottom: 14px;">La plateforme béninoise de mise en relation entre clients et professionnels de confiance.</p>
      <a href="https://www.facebook.com/profile.php?id=61595327533405" target="_blank" style="display:inline-flex; align-items:center; justify-content:center; background:#1877F2; color:white; padding:10px 20px; border-radius:8px; text-decoration:none; font-weight:600; font-size:14px;">
        <svg width="18" height="18" fill="currentColor" viewBox="0 0 24 24" style="margin-right: 8px;"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.469h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.469h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>
        Facebook
      </a>
    </div>

    <!-- ACCORDÉON : Navigation -->
    <details class="footer-col">
      <summary class="footer-title">Navigation</summary>
      <div class="footer-links">
        <a href="/">Professionnels</a>
        <a href="/mes-favoris">Mes favoris</a>
        <a href="/emplois">Offres d'emploi</a>
        <a href="/billetterie">🎟️ Événements</a>
        <a href="/devenir-professionnel">Devenir professionnel</a>
        <a href="/mon-espace-pro">Espace pro</a>
      </div>
    </details>

    <!-- ACCORDÉON : Informations -->
    <details class="footer-col">
      <summary class="footer-title">Informations</summary>
      <div class="footer-links">
        <a href="/a-propos">À propos</a>
        <a href="/faq">❓ FAQ / Aide</a>
        <a href="/contact">Contact</a>
        <a href="/suivi">Suivi</a>
        <a href="/blog">Blog</a>
        <a href="/partenariats">Partenariats</a>
        <a href="/conditions">Conditions</a>
        <a href="/mentions-legales">Mentions légales</a>
        <a href="/confidentialite">Politique de confidentialité</a>
      </div>
    </details>

    <!-- ACCORDÉON : Soutenir -->
    <details class="footer-col">
      <summary class="footer-title">Soutenir TrouveMoi</summary>
      <div class="footer-links">
        <p style="color:#94a3b8;font-size:13px; margin:10px 0;">Vous avez été satisfait de nos services ?</p>
        <a href="/soutenir" style="display:inline-block; background:#f59e0b; color:white; padding:10px 20px; border-radius:20px; text-decoration:none; font-weight:bold; font-size:14px;">❤️ Faire un don</a>
      </div>
    </details>

    <!-- ACCORDÉON : Contact -->
    <details class="footer-col">
      <summary class="footer-title">Contact</summary>
      <div class="footer-links">
        <a href="mailto:contact@trouvemoi.bj">contact@trouvemoi.bj</a>
      </div>
    </details>
  </div>
 <div class="footer-bottom">&copy; ${new Date().getFullYear()} TrouveMoi. Tous droits réservés. · Fait avec ❤️ au Bénin 🇧🇯</div>
</footer>
      
      <script>
      async function toggleFav(e, id) { 
        e.preventDefault(); 
        const btn = e.currentTarget; 
        const svg = btn.querySelector('svg');
        const path = svg ? svg.querySelector('path') : null;
        
        if (path) {
            const isCurrentlyRed = svg.getAttribute('fill') === '#ef4444';
            svg.setAttribute('fill', isCurrentlyRed ? 'none' : '#ef4444');
            svg.setAttribute('stroke', isCurrentlyRed ? '#6b7280' : '#ef4444');
        }

        const res = await fetch('/api/favorite/' + id, { method: 'POST' }); 
        const data = await res.json(); 
        
        if (data.ok) { 
            if (path) {
                svg.setAttribute('fill', data.isFav ? '#ef4444' : 'none');
                svg.setAttribute('stroke', data.isFav ? '#ef4444' : '#6b7280');
            }
            if (btn.classList.contains('favorite-btn') && btn.classList.contains('active')) {
                if (!data.isFav) btn.classList.remove('active');
            }
        } else {
            if (path) {
                const isCurrentlyRed = svg.getAttribute('fill') === '#ef4444';
                svg.setAttribute('fill', isCurrentlyRed ? 'none' : '#ef4444');
                svg.setAttribute('stroke', isCurrentlyRed ? '#6b7280' : '#ef4444');
            }
        }
        return data; 
      }
      </script>

<div id="image-modal" style="display:none; position:fixed; z-index:9999; padding-top:50px; left:0; top:0; width:100%; height:100%; overflow:auto; background-color:rgba(0,0,0,0.9);" onclick="if(event.target.id === 'image-modal') this.style.display='none'">
  <span style="position:absolute; top:15px; right:35px; color:#fff; font-size:40px; font-weight:bold; cursor:pointer; z-index:10000;" onclick="document.getElementById('image-modal').style.display='none'">&times;</span>
  <div style="position:absolute; top:15px; left:15px; z-index:10000; display:flex; gap:10px;" onclick="event.stopPropagation()">
    <button onclick="rotateImage(-90)" style="background:#2563eb; color:white; border:none; padding:10px 15px; border-radius:8px; cursor:pointer; font-weight:bold;">↺ Tourner à gauche</button>
    <button onclick="rotateImage(90)" style="background:#2563eb; color:white; border:none; padding:10px 15px; border-radius:8px; cursor:pointer; font-weight:bold;">↻ Tourner à droite</button>
  </div>
  <img id="modal-img" style="margin: auto; display: block; max-width: 90%; max-height: 90vh; border-radius: 12px; transition: transform 0.3s;">
</div>

<script>
  let currentRotation = 0;
  function zoomImage(src) { 
    document.getElementById('image-modal').style.display = 'block'; 
    document.getElementById('modal-img').src = src; 
    currentRotation = 0; 
    document.getElementById('modal-img').style.transform = 'rotate(0deg)';
  }
  function rotateImage(degrees) {
    currentRotation += degrees;
    document.getElementById('modal-img').style.transform = 'rotate(' + currentRotation + 'deg)';
  }
</script>
<script>
  // ✅ SCRIPT ANTI-CSRF : Ajoute le jeton secret à tous les formulaires POST
  document.addEventListener("DOMContentLoaded", function() {
    const cookies = document.cookie.split(";");
    let csrfToken = null;
    for (let c of cookies) {
      const [key, val] = c.trim().split("=");
      if (key === "tm_pro_csrf") csrfToken = val;
    }
    
    if (csrfToken) {
      const forms = document.querySelectorAll('form[method="POST"], form[method="post"]');
      forms.forEach(form => {
        if (!form.querySelector('input[name="csrfToken"]')) {
          const input = document.createElement("input");
          input.type = "hidden";
          input.name = "csrfToken";
          input.value = csrfToken;
  form.appendChild(input);
}
if ((form.getAttribute("enctype") || "").toLowerCase() === "multipart/form-data") {
  const target = new URL(form.getAttribute("action") || window.location.href, window.location.href);
  target.searchParams.set("csrfToken", csrfToken);
  form.setAttribute("action", target.pathname + target.search);
}
      });
    }
  });
</script>
<script>
document.querySelectorAll('input[data-suggest]').forEach(function(inp){
  var box=document.createElement('div');
  box.style.cssText='position:fixed;z-index:99999;background:#fff;border:1px solid #cbd5e1;border-radius:10px;box-shadow:0 10px 25px rgba(0,0,0,.2);display:none;max-height:240px;overflow-y:auto;';
  document.body.appendChild(box);
  var t;
  function hide(){box.style.display='none';}
  function place(){
    var r=inp.getBoundingClientRect();
    box.style.left=r.left+'px';
    box.style.top=(r.bottom+4)+'px';
    box.style.width=Math.max(r.width,180)+'px';
  }
  inp.addEventListener('input',function(){
    clearTimeout(t);
    var q=inp.value.trim();
    if(q.length<3){hide();return;}
    t=setTimeout(function(){
      fetch('/api/suggest?f='+inp.dataset.suggest+'&q='+encodeURIComponent(q))
        .then(function(r){return r.json();})
        .then(function(list){
          if(!list.length){hide();return;}
          box.innerHTML='';
          list.forEach(function(v){
            var o=document.createElement('div');
            o.textContent=v;
            o.style.cssText='padding:12px 14px;cursor:pointer;font-size:15px;color:#0f172a;border-bottom:1px solid #f1f5f9;';
            o.addEventListener('mousedown',function(e){e.preventDefault();inp.value=v;hide();});
            o.addEventListener('touchstart',function(){inp.value=v;hide();},{passive:true});
            box.appendChild(o);
          });
          place();
          box.style.display='block';
        });
    },200);
  });
  inp.addEventListener('blur',function(){setTimeout(hide,150);});
  window.addEventListener('scroll',hide,{passive:true});
});
</script>
<script>
  // ✅ SCRIPT POUR FORCER L'OUVERTURE DU FOOTER SUR PC
  function handleFooterAccordion() {
    const footerDetails = document.querySelectorAll('details.footer-col');
    if (window.innerWidth >= 768) {
      footerDetails.forEach(details => details.setAttribute('open', ''));
    } else {
      footerDetails.forEach(details => details.removeAttribute('open'));
    }
  }
  document.addEventListener("DOMContentLoaded", handleFooterAccordion);
  window.addEventListener('resize', handleFooterAccordion);
</script>
    </body>
    </html>
  `;
}

// --- MIDDLEWARES GLOBAUX ---
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.urlencoded({ extended: true, limit: "20kb" }));
app.use(express.json({ limit: "20kb" }));
app.use(compression());
// 🛡️ CASQUE DE SÉCURITÉ HELMET
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // 👇 "https://cdn.jsdelivr.net" est bien ajouté ici
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://www.gstatic.com", "https://www.googletagmanager.com", "https://cdn.kkiapay.me", "https://www.google.com", "https://cdn.jsdelivr.net"], 
      scriptSrcAttr: ["'unsafe-inline'"],
      connectSrc: ["'self'", "https://*.googleapis.com", "https://*.kkiapay.me", "https://*.esmsafrica.io", "https://www.google-analytics.com", "https://*.google-analytics.com", "https://*.analytics.google.com"],
      imgSrc: ["'self'", "data:", "https://res.cloudinary.com", "https://www.googletagmanager.com", "https://api.qrserver.com"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      frameSrc: ["'self'", "https://*.kkiapay.me", "https://www.google.com"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: IS_PRODUCTION ? [] : null,
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));

// Limite globale : max 100 requêtes par minute par IP (sauf pour les webhooks)
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  message: "Trop de requêtes, veuillez patienter.",
  standardHeaders: true,
  legacyHeaders: false,
});

app.use((req, res, next) => {
  if (req.path.startsWith("/webhooks/")) return next();
  return globalLimiter(req, res, next);
});

// Script partagé : affiche la case reCAPTCHA et fournit le jeton aux pages
app.get("/captcha.js", (req, res) => {
  const siteKey = JSON.stringify(process.env.RECAPTCHA_SITE_KEY || "");
  res.type("application/javascript").set("Cache-Control", "public, max-age=300").send(`
(function () {
  var siteKey = ${siteKey};
  var widgetId = null;
  window.tmCaptchaToken = function () {
    return (widgetId !== null && window.grecaptcha) ? window.grecaptcha.getResponse(widgetId) : "";
  };
  window.tmCaptchaReset = function () {
    if (widgetId !== null && window.grecaptcha) window.grecaptcha.reset(widgetId);
  };
  window.tmCaptchaReady = function () {
    var el = document.getElementById("tm-captcha");
    if (el && siteKey) widgetId = window.grecaptcha.render(el, { sitekey: siteKey });
  };
  var s = document.createElement("script");
  s.src = "https://www.google.com/recaptcha/api.js?onload=tmCaptchaReady&render=explicit";
  s.async = true;
  document.head.appendChild(s);
})();
`);
});
// 1. Route pour ENVOYER le code (WhatsApp > Email > SMS)
app.post("/api/send-otp", express.json(), async (req, res) => {
  const phone = cleanBeninPhone(req.body.phone);
  const email = req.body.email; 

  if (!phone) {
    return res.status(400).json({ ok: false, error: "Numéro invalide (01XXXXXXXX)" });
  }

  if (!(await verifyRecaptcha(req.body.recaptcha, req.ip))) {
    return res.status(400).json({ ok: false, error: "Vérification anti-robot échouée. Cochez la case et réessayez." });
  }

  const ipKey = `otp_ip:${req.ip || 'unknown'}`;
  if (!(await takeRateLimit(ipKey, 5, 15 * 60 * 1000))) {
    return res.status(429).json({ ok: false, error: "Trop de demandes de SMS depuis votre réseau. Patientez 15 minutes." });
  }

  if (!(await takeRateLimit(`otp:send:${phone}`, 1, 60 * 1000))) {
    return res.status(429).json({ ok: false, error: "Patientez 1 minute avant de redemander." });
  }

  try {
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

    const otpEnvoye = await envoyerOTP(phone, email, code);

    if (!otpEnvoye) {
      await pool.query(`DELETE FROM otp_codes WHERE phone = $1`, [phone]);
      return res.status(502).json({ ok: false, error: "Impossible d'envoyer le code (problème technique)." });
    }

    return res.json({ ok: true, message: "Code envoyé avec succès." });
  } catch (e) {
    console.error("Erreur génération OTP:", e.message);
    return res.status(500).json({ ok: false, error: "Erreur lors de l'envoi du code." });
  }
});
// --- API : Vérifier si un pro a un mot de passe activé ---
app.get("/api/check-pro-password", async (req, res) => {
  const code = String(req.query.code || '').trim().toUpperCase();
  if (!code || code.length < 10) return res.json({ hasPassword: false });
  try {
    const r = await pool.query(`SELECT password_enabled FROM professional_applications WHERE pro_code = $1`, [code]);
    res.json({ hasPassword: r.rows.length > 0 && r.rows[0].password_enabled });
  } catch (e) {
    res.json({ hasPassword: false });
  }
});

// --- 2. ROUTE POUR VÉRIFIER LES DOUBLONS (NPI ET TELEPHONE) ---
app.post("/api/check-doublon", express.json(), async (req, res) => {
  const { npi, phone } = req.body;
  
  if (!npi || !phone) return res.json({ ok: true });

  try {
    // On cherche si le NPI OU le téléphone existe déjà
    const result = await pool.query(
      `SELECT tracking_code, status, payment_status FROM professional_applications WHERE npi = $1 OR phone = $2 ORDER BY (payment_status = 'unpaid') DESC, id DESC LIMIT 1`, 
      [npi, phone]
    );

    // S'il n'y a aucun dossier, tout est bon
    if (result.rows.length === 0) {
      return res.json({ ok: true }); 
    }

    const dossier = result.rows[0];

    // Cas 1 : Dossier non payé (Abandon)
    if (dossier.status === 'payment_pending' || dossier.payment_status === 'unpaid') {
      return res.json({ 
        ok: false, 
        code: 'UNPAID', 
        message: "Vous avez déjà commencé une inscription avec ce NPI ou ce numéro. Votre dossier attend le paiement.",
        trackingCode: dossier.tracking_code
      });
    }

    // Cas 2 : Compte déjà actif
    if (dossier.status === 'approved') {
      return res.json({ 
        ok: false, 
        code: 'APPROVED', 
        message: "Ce NPI ou ce numéro est déjà associé à un compte professionnel actif. Veuillez vous connecter à votre Espace Pro.",
      });
    }

    // Cas 3 : Dossier rejeté
    if (dossier.status === 'rejected') {
      return res.json({ 
        ok: false, 
        code: 'REJECTED', 
        message: "Un dossier avec ce NPI ou ce numéro a été rejeté. Veuillez utiliser la page 'Suivi' pour corriger votre dossier." 
      });
    }

    // Autres cas (en cours d'examen)
    return res.json({ 
      ok: false, 
      code: 'PENDING', 
      message: "Un dossier avec ces informations est déjà en cours d'examen par notre équipe." 
    });

  } catch (e) {
    console.error("Erreur check-doublon:", e);
    res.status(500).json({ ok: false, message: "Erreur serveur" });
  }
});
// 2. Route pour VÉRIFIER le code
async function verifyOTP(phone, code) {
  if (!phone || !code) return false;

  const cleanPhone = cleanBeninPhone(phone);
  if (!cleanPhone) return false;

  const cleanCode = String(code).trim();
  if (!/^\d{6}$/.test(cleanCode)) return false;

  const attemptsKey = `otp:verify:${cleanPhone}`;
  if (!(await takeRateLimit(attemptsKey, 5, 10 * 60 * 1000))) return false;

  const result = await pool.query(
    `SELECT code
     FROM otp_codes
     WHERE phone = $1
       AND expires_at > NOW()
       AND used_at IS NULL`,
    [cleanPhone]
  );

  if (!result.rows.length) return false;

  const valid = safeEqual(
    String(result.rows[0].code).trim(),
    cleanCode
  );

  if (valid) {
    const updated = await pool.query(
      `UPDATE otp_codes
       SET used_at = NOW()
       WHERE phone = $1
         AND code = $2
         AND used_at IS NULL
         AND expires_at > NOW()`,
      [cleanPhone, result.rows[0].code]
    );
    if (updated.rowCount !== 1) return false;
    await clearRateLimit(attemptsKey);
    return true;
  }

  return false;
}
app.get("/manifest.json", (req, res) => {
  res.json({
    name: "TrouveMoi",
    short_name: "TrouveMoi",
    description: "Trouvez le professionnel qu'il vous faut.",
    start_url: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#1e40af",
    icons: [
      {
        src: "https://res.cloudinary.com/gxm35ndf/image/upload/v1794045762/TROUVEMOI_PNG.jpg",
        sizes: "192x192",
        type: "image/png",
        purpose: "any maskable"
      },
      {
        src: "https://res.cloudinary.com/gxm35ndf/image/upload/v1794045762/TROUVEMOI_PNG.jpg",
        sizes: "512x512",
        type: "image/png",
        purpose: "any maskable"
      }
    ]
  });
});

// --- ROUTE POUR INITIER UN PAIEMENT SASPAY ---
app.post("/api/paiement/saspay/initier", express.json(), async (req, res) => {
  // 👈 On récupère bien "description" et "network" ici
  const { montant, telephone, nom, email, description, network } = req.body;
    const desc = String(description || "");
  const NETWORKS = ["mtn_bj", "moov_bj", "celtiis_bj"];
  if (network && !NETWORKS.includes(network)) return res.status(400).json({ ok: false, error: "Réseau invalide." });
  if (!/^\+?[0-9]{8,15}$/.test(String(telephone || ""))) return res.status(400).json({ ok: false, error: "Numéro de téléphone invalide." });

  // 🛡️ SÉCURITÉ : le montant est forcé côté serveur selon le type de paiement
  let montantSecurise = parseInt(montant, 10);
  try {
    if (desc.startsWith("INSCRIPTION|")) {
      montantSecurise = 1500;
    } else if (desc.startsWith("RENOUVELLEMENT|") || desc.startsWith("RECHARGE|") || desc.startsWith("PROMO|") || desc.startsWith("AGENCE|")) {
      const connected = await getConnectedPro(req);
      const refId = parseInt(desc.split("|")[1], 10);
      if (!connected) return res.status(401).json({ ok: false, error: "Veuillez vous reconnecter." });
      if (desc.startsWith("AGENCE|")) {
        const agc = await pool.query(`SELECT id FROM agencies WHERE id = $1 AND parent_pro_id = $2 AND status = 'pending_payment'`, [refId, connected.pro.id]);
        if (!agc.rows.length) return res.status(400).json({ ok: false, error: "Agence introuvable." });
        montantSecurise = 1500;
      } else if (desc.startsWith("PROMO|")) {
        const pr = await pool.query(`SELECT duration_days FROM promotions WHERE id = $1 AND pro_id = $2 AND status = 'pending_payment'`, [refId, connected.pro.id]);
        if (!pr.rows.length) return res.status(400).json({ ok: false, error: "Promotion introuvable." });
        montantSecurise = { 3: 2000, 7: 3000, 15: 5000, 30: 8000 }[pr.rows[0].duration_days] || 2000;
      } else {
        if (refId !== Number(connected.pro.id)) { journalPaiement({ provider: "saspay", status: "echec", kind: desc.split("|")[0], message: "Accès refusé : identifiant pro différent", clientIp: req.ip }); console.warn("[SASPAY_INIT] refus: refId", refId, "pro", connected.pro.id); return res.status(403).json({ ok: false, error: "Accès refusé." }); }
        if (desc.startsWith("RENOUVELLEMENT|")) {
          const ag = await pool.query(`SELECT COUNT(*)::int AS n FROM agencies WHERE parent_pro_id = $1 AND status = 'approved' AND closed_at IS NULL AND billing_starts_at IS NOT NULL AND billing_starts_at <= NOW()`, [connected.pro.id]);
          montantSecurise = (ag.rows[0].n + 1) * 600;
        }
      }
    }
  } catch (e) {
    return res.status(500).json({ ok: false, error: "Erreur serveur." });
  }

  if (!Number.isInteger(montantSecurise) || montantSecurise < 100 || montantSecurise > 1000000) {
    return res.status(400).json({ ok: false, error: "Montant invalide (minimum 100 FCFA)." });
  }

  const idempotencyKey = crypto.randomUUID(); 

  try {
    const response = await fetch("https://api.saspay.me/api/v1/payments/softpay/", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.SASPAY_SECRET_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey
      },
      body: JSON.stringify({
        amount: Number(montantSecurise).toFixed(2), 
        currency: "XOF",
        country: "BJ",
        description: desc || "Paiement TrouveMoi",
        customer: {
          email: String(email || "client@trouvemoi.bj"),
          first_name: String(nom || "Donateur"),
          last_name: "TrouveMoi",
          phone: String(telephone) 
        },
        network: network || "mtn_bj" // 👈 On utilise le réseau reçu
      })
    });

    const data = await response.json();

    // Si SasPay a accepté la requête
    if (response.ok) {
      const d0 = data.data || data;
      const pid = d0.payment_id || d0.id || d0.transaction_id || d0.reference || data.payment_id || data.id;
      journalPaiement({ provider: "saspay", reference: pid ? "init-" + pid : null, status: "initie", kind: desc.split("|")[0], amount: montantSecurise, proId: ["RENOUVELLEMENT", "RECHARGE"].includes(desc.split("|")[0]) ? parseInt(desc.split("|")[1], 10) || null : null, message: "Paiement initié (" + (network || "mtn_bj") + ")" + (pid ? "" : " — ATTENTION : identifiant Saspay absent de la réponse (champs : " + Object.keys(d0).join(",") + "), confirmation automatique impossible"), clientIp: req.ip });
      if (pid) {
        await pool.query(`INSERT INTO saspay_intents (payment_id, description, amount) VALUES ($1, $2, $3) ON CONFLICT (payment_id) DO NOTHING`, [String(pid), desc, montantSecurise]).catch((e) => console.error("[SASPAY_INIT] intent:", e.message));
      } else {
        console.warn("[SASPAY_INIT] identifiant de paiement absent de la réponse, champs :", Object.keys(d0).join(","));
      }
      return res.json({ ok: true, status: data.data ? data.data.status : 'PENDING' });
    } else {
      console.error("Erreur initiation SasPay :", response.status, JSON.stringify(data).slice(0, 600));
      const flat = (v) => typeof v === "string" ? v : Array.isArray(v) ? v.map(flat).join(" ") : v && typeof v === "object" ? Object.entries(v).map(([k, x]) => k + " : " + flat(x)).join(" ; ") : String(v || "");
      const detail = flat((data && (data.error || data.detail || data.message || data.errors)) || data).slice(0, 300);
      journalPaiement({ provider: "saspay", status: "echec", kind: desc.split("|")[0], amount: montantSecurise, message: "Initiation refusée (HTTP " + response.status + ") : " + detail, clientIp: req.ip });
      return res.status(400).json({ ok: false, error: detail || "Échec de l'initiation." });
    }

  } catch (error) {
    console.error("Erreur réseau SasPay :", error.message);
    journalPaiement({ provider: "saspay", status: "echec", kind: desc.split("|")[0], message: "Erreur réseau : " + error.message, clientIp: req.ip });
    return res.status(500).json({ ok: false, error: "Erreur serveur." });
  }
});
app.post("/webhooks/kkiapay", express.json({ limit: "100kb" }), async (req, res) => {
  if (BYPASS_PAYMENT) return res.status(200).json({ received: true });
  try {
   const webhookSecret = process.env.KKIAPAY_WEBHOOK_SECRET;

if (!webhookSecret) {
  console.error("KKIAPAY_WEBHOOK_SECRET n'est pas configuré.");
  return res.status(500).json({
    received: false,
    error: "Webhook non configuré"
  });
}

const provided = String(
  req.get("x-webhook-secret") || req.query.token || ""
);

if (!safeEqual(provided, webhookSecret)) {
  return res.status(401).json({ received: false });
}

    const { transactionId } = req.body || {};
    if (!transactionId) return res.status(200).json({ received: true });

    const verification = await verifyKkiapayTransaction(transactionId);
    if (!verification.success) return res.status(200).json({ received: true, verified: false });

    let trackingCode = String(verification.reference || "").trim().toUpperCase();
    if (!trackingCode && !IS_PRODUCTION) {
      trackingCode = String(req.body.data || "").trim().toUpperCase();
    }
    if (!trackingCode) return res.status(200).json({ received: true, verified: false, reason: "reference absente" });

    const dossierResult = await pool.query(`SELECT * FROM professional_applications WHERE tracking_code = $1`, [trackingCode]);
    if (!dossierResult.rows.length) return res.status(200).json({ received: true, verified: true, matched: false });
    const dossier = dossierResult.rows[0];

    const settlement = await settlePayment({
      dossierId: dossier.id,
      transactionId,
      amount: verification.amount,
      method: verification.method,
      source: "webhook"
    });

    return res.status(200).json({ received: true, processed: settlement.ok }); 
  } catch (error) { 
    console.error("Erreur webhook Kkiapay :", error.message);
    return res.status(200).json({ received: true, error: true });
  }
});

// ✅ Le cron job qui déclenche le nettoyage + relance SMS
app.get("/cron/cleanup", async (req, res) => {
  const token = req.query.token || req.headers["x-cron-secret"];
  if (!safeEqual(token || "", process.env.CRON_SECRET || "")) return res.status(401).send("Unauthorized");
  try {
    const cleaned = await cleanupExpiredDossiers();
    const notifications = await processNotifications(20);
    res.json({ ok: true, cleaned, notifications });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get("/robots.txt", (req, res) => { res.type("text/plain"); res.send(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /mon-espace-pro\nDisallow: /paiement\nDisallow: /api\n\nSitemap: ${APP_URL}/sitemap.xml`); });

app.get("/sitemap.xml", async (req, res) => { 
  try {
    const pros = await pool.query("SELECT id FROM professional_applications WHERE status = 'approved' LIMIT 1000");
    let urls = `<url><loc>${APP_URL}/</loc></url>`;
    for (const p of pros.rows) {
      urls += `<url><loc>${APP_URL}/pro/${p.id}</loc></url>`;
    }
    res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`); 
  } catch(e) {
    res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${APP_URL}/</loc></url></urlset>`); 
  }
});

app.get("/soutenir", async (req, res) => {
  const proConnected = await getConnectedPro(req);
  const content = `
  <section class="card" style="max-width: 600px; margin: 40px auto; text-align:center;">
    <h1 style="color:#f59e0b;">❤️ Soutenir TrouveMoi</h1>
    <p style="color:#4b5563; margin-bottom:30px;">Votre expérience sur TrouveMoi a été satisfaisante ? Vous avez trouvé le professionnel qu'il vous fallait ? Faites-nous un don pour soutenir la plateforme et nous aider à l'améliorer chaque jour.</p>
    
    <!-- ÉTAPE 1 : Le montant et le choix du paiement -->
<div id="etape-don-1">
  <label style="display:block; font-weight:bold; margin-bottom:5px;">Entrez le montant de votre don (FCFA) :</label>
  <input type="number" id="custom-amount" placeholder="Ex: 500" min="100" style="width:100%; padding:12px; margin-bottom:20px; border-radius:8px; border:1px solid #ccc; text-align:center; font-size:18px;">

 <div style="display:flex; flex-direction:column; gap:15px;">
  <!-- Bouton SasPay -->
  <button type="button" id="btn-saspay-main" onclick="afficherFormulaireSasPay()" title="Payer avec SasPay" style="width:100%; padding:15px; background:#ffffff; border:2px solid #10b981; border-radius:12px; cursor:pointer; display:flex; align-items:center; justify-content:center; transition: all 0.2s; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
    <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815264/logo_saspay.png" alt="SasPay" style="height:50px; object-fit:contain;">
  </button>
  
  <!-- Bouton Kkiapay -->
  <button type="button" id="btn-kkiapay-main" onclick="payerDonKkiapay()" title="Payer avec Kkiapay" style="width:100%; padding:15px; background:#ffffff; border:2px solid #2563eb; border-radius:12px; cursor:pointer; display:flex; align-items:center; justify-content:center; transition: all 0.2s; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
    <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796814649/logo_kkiapay1.png" alt="Kkiapay" style="height:50px; object-fit:contain;">
  </button>
</div>
</div>

<!-- ÉTAPE 2 : Le formulaire SasPay (qui apparaît après le clic) -->
<div id="etape-don-2-saspay" style="display:none; background:#f8fafc; padding:24px; border-radius:12px; border:1px solid #e2e8f0; text-align:left; margin-top: 15px;">
  <h3 style="margin-top:0; color:#10b981; text-align:center;">Informations pour SasPay</h3>
  <p style="font-size:14px; color:#64748b; text-align:center; margin-bottom:15px;">Vous allez faire un don de <strong id="montant-affiche"></strong> FCFA.</p>

  <div style="margin-bottom:15px; display:flex; align-items:center; gap:10px; justify-content:center;">
    <input type="checkbox" id="is-anonymous" onchange="toggleNameField()" style="width:20px; height:20px;">
    <label for="is-anonymous" style="cursor:pointer; font-weight:500;">Je préfère rester anonyme</label>
  </div>

  <div id="name-field" style="margin-bottom:15px;">
    <label style="display:block; font-weight:bold; margin-bottom:5px;">Votre nom :</label>
    <input type="text" id="donor-name" placeholder="toto" style="width:100%; padding:12px; border-radius:8px; border:1px solid #ccc;">
  </div>

  <div style="margin-bottom:15px;">
    <label style="display:block; font-weight:bold; margin-bottom:5px;">Votre Email (obligatoire pour SasPay) :</label>
    <input type="email" id="donor-email" placeholder="toto@exemple.com" style="width:100%; padding:12px; border-radius:8px; border:1px solid #ccc;">
  </div>

  <div style="margin-bottom:20px;">
    <label style="display:block; font-weight:bold; margin-bottom:5px;">Votre numéro (Mobile Money) :</label>
    <input type="tel" id="donor-phone" placeholder="01XXXXXXXX" style="width:100%; padding:12px; border-radius:8px; border:1px solid #ccc;">
  </div>

 <div style="margin-bottom:20px;">
  <label style="display:block; font-weight:bold; margin-bottom:10px; text-align:center;">Choisissez votre réseau :</label>
  <div style="display:grid; grid-template-columns: 1fr 1fr 1fr; gap:10px;">
    
    <!-- MTN -->
    <label class="network-card" style="border:2px solid #f59e0b; border-radius:10px; padding:12px 5px; text-align:center; cursor:pointer; background:#fff; display:flex; flex-direction:column; align-items:center; justify-content:center; min-height: 70px; box-shadow: 0 2px 4px rgba(0,0,0,0.05);">
      <input type="radio" name="network" value="mtn_bj" checked style="display:none;" onchange="selectNetwork(this)">
      <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815394/logo_MTN.png" alt="MTN" style="height:30px; object-fit:contain;">
    </label>
    
    <!-- Moov -->
    <label class="network-card" style="border:2px solid #e2e8f0; border-radius:10px; padding:12px 5px; text-align:center; cursor:pointer; background:#fff; display:flex; flex-direction:column; align-items:center; justify-content:center; min-height: 70px; box-shadow: 0 2px 4px rgba(0,0,0,0.05);">
      <input type="radio" name="network" value="moov_bj" style="display:none;" onchange="selectNetwork(this)">
      <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815456/moov_logo.png" alt="Moov" style="height:30px; object-fit:contain;">
    </label>

    <!-- Celtiis -->
    <label class="network-card" style="border:2px solid #e2e8f0; border-radius:10px; padding:12px 5px; text-align:center; cursor:pointer; background:#fff; display:flex; flex-direction:column; align-items:center; justify-content:center; min-height: 70px; box-shadow: 0 2px 4px rgba(0,0,0,0.05);">
      <input type="radio" name="network" value="celtiis_bj" style="display:none;" onchange="selectNetwork(this)">
      <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815332/celtis_logo.jpg" alt="Celtiis" style="height:30px; object-fit:contain;">
    </label>

  </div>
</div>
  <div style="display:flex; gap:10px;">
    <button type="button" onclick="retourEtape1()" style="width:30%; padding:15px; background:#e2e8f0; color:#475569; border:none; border-radius:12px; font-weight:bold; cursor:pointer;">Annuler</button>
    <button type="button" id="btn-payer-saspay" onclick="payerDonSasPay(event)" style="width:70%; padding:15px; background:#10b981; color:white; border:none; border-radius:12px; font-weight:bold; cursor:pointer;">💳 Payer maintenant</button>
  </div>
</div>
    <p style="margin-top:20px;"><a href="/" style="color:#6b7280; font-size:14px;">← Retour à l'accueil</a></p>
  </section>

  <script src="https://cdn.kkiapay.me/k.js"></script>
  <script src="https://cdn.kkiapay.me/k.js"></script>
<script src="https://cdn.jsdelivr.net/npm/sweetalert2@11"></script>
  <script>
    function toggleNameField() {
  const isAnon = document.getElementById('is-anonymous').checked;
  document.getElementById('name-field').style.display = isAnon ? 'none' : 'block';
}

function afficherFormulaireSasPay() {
  const amount = document.getElementById('custom-amount').value;
  if (!amount || amount < 100) {
    alert("Veuillez entrer un montant d'au moins 100 FCFA.");
    return;
  }
  document.getElementById('etape-don-1').style.display = 'none';
  document.getElementById('etape-don-2-saspay').style.display = 'block';
  document.getElementById('montant-affiche').innerText = amount;
}

function retourEtape1() {
  document.getElementById('etape-don-2-saspay').style.display = 'none';
  document.getElementById('etape-don-1').style.display = 'block';
}

async function payerDonSasPay() {
  const amount = parseInt(document.getElementById('custom-amount').value);
  const phone = document.getElementById('donor-phone').value.trim();
  const email = document.getElementById('donor-email').value.trim();
  const isAnon = document.getElementById('is-anonymous').checked;

  const networkRadio = document.querySelector('input[name="network"]:checked');
const network = networkRadio ? networkRadio.value : "mtn_bj";
  let donorName = isAnon ? "Anonyme" : document.getElementById('donor-name').value.trim();

  if (!email || !email.includes('@')) { alert("Veuillez entrer une adresse email valide."); return; }
  if (!phone || !/^01[0-9]{8}$/.test(phone)) { alert("Veuillez entrer un numéro de téléphone valide (ex: 01XXXXXXXX)."); return; }
  if (!isAnon && !donorName) { alert("Veuillez entrer votre nom ou cocher 'Anonyme'."); return; }

  const btn = document.getElementById('btn-payer-saspay');
if (btn) { btn.innerText = "⏳ Traitement en cours..."; btn.disabled = true; }
 try {
  const response = await fetch('/api/paiement/saspay/initier', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      montant: amount,
      telephone: "+229" + phone,
      nom: donorName,
      email: email,
      network: network,
      description: "DON|" + donorName
    })
  });
  
  const data = await response.json();
  
  if (data.ok) {
    Swal.fire({
      icon: 'info',
      title: 'Demande envoyée !',
      text: "Une demande de paiement a été envoyée sur votre téléphone. Veuillez entrer votre code secret pour valider.",
      confirmButtonText: 'OK', // 👈 Plus d'apostrophe ici !
      confirmButtonColor: '#10b981'
    });
    if (btn) { btn.style.opacity = "0.5"; btn.disabled = true; }
  } 
  else {
    Swal.fire({
      icon: 'error',
      title: 'Oups...',
      text: "Erreur : " + (data.error || "Echec de l'initiation."),
      confirmButtonText: 'Fermer', // 👈 Plus d'apostrophe ici !
      confirmButtonColor: '#ef4444'
    });
    if (btn) { btn.style.opacity = "1"; btn.disabled = false; }
  }
} catch (error) {
  Swal.fire({
    icon: 'error',
    title: 'Erreur reseau',
    text: "Impossible de contacter le serveur.",
    confirmButtonText: 'Fermer',
    confirmButtonColor: '#ef4444'
  });
  if (btn) { btn.style.opacity = "1"; btn.disabled = false; }
}
}
function selectNetwork(radioElement) {
  // On remet toutes les bordures à gris par défaut
  document.querySelectorAll('.network-card').forEach(card => {
    card.style.borderColor = '#e2e8f0';
    card.style.backgroundColor = 'white';
  });
  
  // On colore la carte qui a été cliquée
  const selectedCard = radioElement.closest('.network-card');
  if (radioElement.value === 'mtn_bj') selectedCard.style.borderColor = '#f59e0b';
  if (radioElement.value === 'moov_bj') selectedCard.style.borderColor = '#0284c7';
  if (radioElement.value === 'celtiis_bj') selectedCard.style.borderColor = '#10b981';
  
  selectedCard.style.backgroundColor = '#f8fafc';
}
// --- FONCTION POUR LE DON VIA KKIPAY ---
function payerDonKkiapay() {
  const amount = parseInt(document.getElementById('custom-amount').value);
  
  if (!amount || amount < 100) { 
    alert("Le montant minimum est de 100 FCFA."); 
    return; 
  }

  const isAnon = document.getElementById('is-anonymous').checked;
  let donorName = isAnon ? "Anonyme" : document.getElementById('donor-name').value.trim();
  
  const kkiapayData = "DON-GLOBAL|" + encodeURIComponent(donorName);

  openKkiapayWidget({ 
    amount: amount, 
    api_key: "${process.env.KKIAPAY_PUBLIC_KEY}", 
    sandbox: ${process.env.KKIAPAY_SANDBOX === "true"}, 
    callback: "${APP_URL}/don/verifier", 
    data: kkiapayData, 
    theme: "#2563eb", 
    position: "center" 
  });
}
  </script>
`;
  res.send(page("Soutenir TrouveMoi", content, proConnected));
});

app.get("/don/verifier", async (req, res) => {
  const transactionId = String(req.query.transaction_id || req.query.transactionId || "").trim();
  if (!transactionId) return res.redirect(303, "/");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [String(transactionId)]);

    const alreadyDonated = await client.query(`SELECT id FROM global_donations WHERE transaction_id = $1 LIMIT 1`, [transactionId]);
    if (alreadyDonated.rows.length > 0) {
      await client.query("ROLLBACK");
      return res.send(page("Merci !", `
        <section class="card" style="text-align:center; margin:60px auto; max-width:500px;">
          <h1 style="color:#10b981;">❤️ Merci infiniment !</h1>
          <p>Ce don a déjà été pris en compte. Merci pour votre soutien !</p>
          <a href="/" class="button success" style="margin-top:20px; width:100%;">Retour à l'accueil</a>
        </section>
      `, null));
    }

const verification = await verifyKkiapayTransaction(transactionId, 100);    
    if (verification.success) {
      const claimed = await client.query(`INSERT INTO used_transactions (transaction_id, purpose) VALUES ($1, 'donation') ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`, [transactionId]);
if (!claimed.rowCount) { await client.query("ROLLBACK"); return res.redirect(303, "/"); }
      await client.query(
        `INSERT INTO global_donations (amount, donor_name, transaction_id) VALUES ($1, $2, $3)`,
        [verification.amount, "Donateur TrouveMoi", transactionId]
      );
      
      await client.query("COMMIT");

      return res.send(page("Merci !", `
        <script>document.addEventListener("DOMContentLoaded",function(){ Swal.fire({icon:"success",title:"Don réussi !",text:"Merci pour votre soutien.",confirmButtonColor:"#10b981",timer:3000,timerProgressBar:true}); });</script>
        <section class="card" style="text-align:center; margin:60px auto; max-width:500px; border-top:6px solid #10b981;">
          <h1 style="color:#10b981;">❤️ Merci infiniment !</h1>
          <p>Votre don de <strong>${verification.amount} FCFA</strong> a bien été reçu.</p>
          <p>Il nous aidera à améliorer TrouveMoi chaque jour.</p>
          <a href="/" class="button success" style="margin-top:20px; width:100%;">Retour à l'accueil</a>
        </section>
      `, null));
    }
    
    await client.query("ROLLBACK");
    res.status(402).send(page("Don non abouti", `
      <section class="card" style="text-align:center; margin:60px auto; max-width:500px; border-top:6px solid #ef4444;">
        <div style="width:84px; height:84px; line-height:84px; margin:0 auto 16px; border-radius:50%; background:#ef44441a; color:#ef4444; font-size:44px; font-weight:800;">✕</div>
        <h1 style="color:#ef4444;">Don non abouti</h1>
        <p>Votre paiement n'a pas pu être confirmé. Aucun montant n'a été pris en compte.</p>
        <a href="/soutenir" class="button" style="margin-top:20px; width:100%;">Réessayer</a>
      </section>
      <script>document.addEventListener("DOMContentLoaded",function(){ Swal.fire({icon:"error",title:"Paiement échoué",text:"Votre don n'a pas été confirmé.",confirmButtonColor:"#ef4444"}); });</script>`, null));
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Erreur don :", e.message);
    res.status(402).send(page("Don non abouti", `
      <section class="card" style="text-align:center; margin:60px auto; max-width:500px; border-top:6px solid #ef4444;">
        <div style="width:84px; height:84px; line-height:84px; margin:0 auto 16px; border-radius:50%; background:#ef44441a; color:#ef4444; font-size:44px; font-weight:800;">✕</div>
        <h1 style="color:#ef4444;">Don non abouti</h1>
        <p>Votre paiement n'a pas pu être confirmé. Aucun montant n'a été pris en compte.</p>
        <a href="/soutenir" class="button" style="margin-top:20px; width:100%;">Réessayer</a>
      </section>
      <script>document.addEventListener("DOMContentLoaded",function(){ Swal.fire({icon:"error",title:"Paiement échoué",text:"Votre don n'a pas été confirmé.",confirmButtonColor:"#ef4444"}); });</script>`, null));
  } finally {
    client.release();
  }
});

app.get("/suivi", async (req, res) => {
  const proConnected = await getConnectedPro(req);
  res.send(page("Suivi de dossier", `
    <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;">
      <h1>📋 Suivre mon dossier</h1>
      <p style="color:#64748b; margin-bottom:20px;">Entrez votre code de suivi reçu lors de l'inscription.</p>
      
      <form action="/suivi" method="POST">
        <input name="tracking_code" required placeholder="Ex: SUIVI-12345678" style="text-align:center; font-size:18px; text-transform:uppercase;">
        <button type="submit" style="width:100%;">Vérifier mon dossier</button>
      </form>
    </section>
  `, proConnected));
});

app.post("/suivi", async (req, res) => {
  const code = String(req.body.tracking_code || "").trim().toUpperCase();
  const proConnected = await getConnectedPro(req);
  
  if (!code) return res.redirect(303, "/suivi");

  try {
    const result = await pool.query(`SELECT * FROM professional_applications WHERE tracking_code = $1`, [code]);
    
    if (!result.rows.length) {
      return res.status(404).send(page("Erreur", `<h2>Code de suivi introuvable.</h2><a href="/suivi">Réessayer</a>`, proConnected));
    }

    const dossier = result.rows[0];
    let statutMessage = "";
    let actionHtml = "";

    if (dossier.payment_status === 'unpaid') {
      statutMessage = "⏳ En attente de paiement";
      actionHtml = `<a href="/paiement/${dossier.tracking_code}" class="button success" style="margin-top:20px;">Payer mon inscription (1500 FCFA)</a>`;
    } 
    else if (dossier.status === 'payment_pending' || dossier.status === 'pending') {
      statutMessage = "⏳ En cours d'examen par l'équipe";
    } 
    else if (dossier.status === 'approved') {
      statutMessage = "✅ Dossier approuvé ! Voici votre code de connexion :";
      actionHtml = `
        <div style="background:#f0fdf4; border:2px dashed #10b981; padding:24px; border-radius:12px; margin:20px 0;">
          <p style="margin:0 0 10px 0; font-weight:bold; color:#065f46;">⚠️ Ce code est très important. Il vous permettra de vous connecter à votre Espace Pro chaque fois.</p>
          <div style="font-size:32px; font-weight:900; font-family:monospace; color:#047857; letter-spacing:3px;" id="pro-code-value">${escapeHtml(dossier.pro_code || "Génération en cours...")}</div>
          <button type="button" onclick="navigator.clipboard.writeText('${escapeHtml(dossier.pro_code || "")}').then(() => alert('✅ Code copié !'))" style="margin-top:15px; padding:10px 20px; font-size:16px; background:#10b981; color:white; border:none; border-radius:8px; cursor:pointer;">📋 Copier le code</button>
        </div>
        <a href="/mon-espace-pro" class="button" style="margin-top:10px;">Aller sur mon espace pro</a>
      `;
    } 
    else if (dossier.status === 'rejected') {
      statutMessage = `❌ Dossier refusé : <span style="color:#ef4444; font-weight:bold;">${escapeHtml(dossier.rejection_reason || "Motif non précisé")}</span>`;
      
      actionHtml = `
        <div style="background:#fef2f2; border:1px solid #fecaca; padding:20px; border-radius:12px; margin-top:20px; text-align:left;">
          <h3 style="color:#991b1b; font-size:16px; margin-bottom:10px;">🛠️ Corriger mon dossier</h3>
          <p style="font-size:13px; color:#7f1d1d; margin-bottom:15px;">Modifiez uniquement les informations qui posent problème et renvoyez votre dossier.</p>
          
          <form action="/suivi/corriger" method="POST" enctype="multipart/form-data">
            <input type="hidden" name="tracking_code" value="${escapeHtml(dossier.tracking_code)}">
            
            <label style="font-size:12px; font-weight:bold; display:block; margin-bottom:5px;">Nom complet *</label>
            <input type="text" name="full_name" value="${escapeHtml(dossier.full_name)}" required style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; margin-bottom:10px;">

            <label style="font-size:12px; font-weight:bold; display:block; margin-bottom:5px;">NPI *</label>
            <input type="text" name="npi" value="${escapeHtml(dossier.npi)}" required style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; margin-bottom:10px;">

            <label style="font-size:12px; font-weight:bold; display:block; margin-bottom:5px;">Téléphone *</label>
            <input type="tel" name="phone" value="${escapeHtml(dossier.phone)}" required style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; margin-bottom:10px;">

            <label style="font-size:12px; font-weight:bold; display:block; margin-bottom:5px;">Ville *</label>
            <input type="text" name="city" value="${escapeHtml(dossier.city)}" required style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; margin-bottom:10px;">

            <label style="font-size:12px; font-weight:bold; display:block; margin-bottom:5px;">Nouvelle photo visage (optionnel)</label>
            <input type="file" name="photo_profil" accept="image/*" style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; margin-bottom:10px; background:white;">

            <label style="font-size:12px; font-weight:bold; display:block; margin-bottom:5px;">Nouvelle photo Pièce d'identité (optionnel)</label>
            <input type="file" name="photo_identite" accept="image/*" style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; margin-bottom:15px; background:white;">

            <label style="font-size:12px; font-weight:bold; display:block; margin-bottom:5px;">Nouvelle photo KYC - Visage + Pièce (optionnel)</label>
            <input type="file" name="photo_kyc" accept="image/*" style="width:100%; padding:8px; border:1px solid #cbd5e1; border-radius:6px; margin-bottom:15px; background:white;">

            <button type="submit" class="warning" style="width:100%; padding:12px; font-weight:bold; border-radius:8px; border:none; color:white; background:#f59e0b; cursor:pointer;">Renvoyer mon dossier pour vérification</button>
          </form>
        </div>
      `;
    }
 
    res.send(page("Résultat du suivi", `
      <section class="card" style="max-width: 550px; margin: 40px auto; text-align:center;">
        <h1>Dossier de ${escapeHtml(dossier.full_name)}</h1>
        <div style="font-size:18px; font-weight:bold; margin:20px 0; padding:16px; background:#f1f5f9; border-radius:12px;">
          ${statutMessage}
        </div>
        ${actionHtml}
        <p style="margin-top:20px;"><a href="/suivi" style="color:#6b7280;">← Vérifier un autre code</a></p>
      </section>
    `, proConnected));
  } catch (e) {
    res.redirect(303, "/suivi");
  }
});

app.post("/suivi/corriger", upload.fields([{ name: "photo_profil", maxCount: 1 }, { name: "photo_identite", maxCount: 1 }, { name: "photo_kyc", maxCount: 1 }]), async (req, res) => {
  const trackingCode = String(req.body.tracking_code || "").trim();
  const full_name = String(req.body.full_name || "").trim();
  const npi = String(req.body.npi || "").trim();
  const phone = cleanBeninPhone(req.body.phone);
  const city = String(req.body.city || "").trim();
  const files = req.files || {};

  if (!trackingCode) return res.redirect(303, "/suivi");

  try {
    const dossierResult = await pool.query(`SELECT id FROM professional_applications WHERE tracking_code = $1`, [trackingCode]);
    if (!dossierResult.rows.length) return res.redirect(303, "/suivi");
    const dossierId = dossierResult.rows[0].id;

    let updateQuery = `UPDATE professional_applications SET full_name = $1, npi = $2, phone = $3, city = $4, status = 'pending', rejection_reason = null, updated_at = NOW()`;
    let values = [full_name, npi, phone, city];

    if (files.photo_profil && files.photo_profil[0]) {
      const p1 = await uploadToCloudinary(files.photo_profil[0].buffer, "trouvemoi/profils", `profil_fix_${Date.now()}`);
      values.push(p1.secure_url);
      updateQuery += `, photo_profil_url = $${values.length}`;
    }
    if (files.photo_identite && files.photo_identite[0]) {
      const p2 = await uploadToCloudinary(files.photo_identite[0].buffer, "trouvemoi/identites", `id_fix_${crypto.randomBytes(24).toString("hex")}`, true);
      values.push(p2.secure_url);
      updateQuery += `, photo_identite_url = $${values.length}`;
    }
    if (files.photo_kyc && files.photo_kyc[0]) {
      const p3 = await uploadToCloudinary(files.photo_kyc[0].buffer, "trouvemoi/kyc", `kyc_fix_${crypto.randomBytes(24).toString("hex")}`, true);
      values.push(p3.secure_url);
      updateQuery += `, photo_kyc_url = $${values.length}`;
    }
    values.push(dossierId);
    updateQuery += ` WHERE id = $${values.length}`;

    await pool.query(updateQuery, values);

    res.send(page("Correction envoyée", `
      <section class="card" style="max-width: 500px; margin: 40px auto; text-align:center;"> 
        <h1 style="color:#10b981;">✅ Correction bien reçue !</h1>
        <p>Votre dossier a été mis à jour et repasse en cours d'examen par notre équipe.</p>
        <p style="margin-top:20px;"><a href="/suivi" class="button">Retour au suivi</a></p>
      </section>
    `, null));

  } catch (e) {
    console.error("Erreur correction:", e);
    res.status(500).send(page("Erreur", "<h2>Erreur lors de la correction.</h2><a href='/suivi'>Retour</a>", null));
  }
});
// --- IMPORTATION DES ROUTES ---
const pagesRoutes = require('./route/pages');
const contactRoutes = require('./route/contact');
const agencesRoutes = require('./route/agences');
const candidaturesRoutes = require('./route/candidatures');
const proRoutes = require('./route/pro');
const emploisRoutes = require('./route/emplois');
const adminRoutes = require('./route/admin');
const billetterieRoutes = require('./route/billetterie');

// --- BRANCHEMENT DES ROUTES ---
const { trackingMiddleware, trafficRouter } = require('./traffic');
app.use(trackingMiddleware(pool));
app.use('/admin', trafficRouter(express, pool, page, requireAdmin, escapeHtml));
app.use((req, res, next) => {
  const MAINTENANCE_MODE = process.env.MAINTENANCE_MODE === "true";

  if (MAINTENANCE_MODE) {
    // 1. On récupère le cookie d'admin
    const sessionToken = readCookie(req, SESSION_COOKIE); 
    
    // 2. On vérifie si le cookie est valide (c'est ta fonction existante)
    const adminSession = verifySessionToken(sessionToken);

    // 3. Si ce n'est pas un admin valide, on bloque
    if (!adminSession) {
      return res.status(503).send(`
        <div style="text-align:center; padding: 50px; font-family: sans-serif;">
          <h1>🚧 TrouveMoi est en maintenance</h1>
          <p>Nous revenons dans quelques minutes.</p>
        </div>
      `);
    }
  }
  
  // Si c'est l'admin, ou si la maintenance est désactivée, on laisse passer
  next();
});
app.use('/', pagesRoutes(pool, page, getConnectedPro, getOrCreateVisitorId, escapeHtml, renderStars, renderKycBadge, getDisplayName, APP_URL, cleanBeninPhone, takeRateLimit, verifyKkiapayTransaction, settlePayment, PAYMENT_AMOUNT, verifyOTP, QUARTIERS_BENIN, verifyRecaptcha));
app.use('/contact', contactRoutes(pool, page, getConnectedPro, takeRateLimit, escapeHtml, sendSMS, verifyRecaptcha));
app.use('/', candidaturesRoutes(pool, page, getConnectedPro, upload, uploadToCloudinary, takeRateLimit, BYPASS_PAYMENT, process.env.KKIAPAY_PUBLIC_KEY, process.env.KKIAPAY_SANDBOX === "true", APP_URL, escapeHtml, cleanBeninPhone, readCookie, PAYMENT_AMOUNT, METIERS_LOCAL_FIXE, METIERS_SENSIBLES, sendSMS, verifyOTP, sendPushNotification, VILLES_BENIN, QUARTIERS_BENIN));

app.use('/mon-espace-pro', proRoutes(pool, page, getConnectedPro, escapeHtml, upload, uploadToCloudinary, clearRateLimit, takeRateLimit, setProCookie, clearProCookie, generateUniqueProCode, logAdminAction, 15, deleteFromCloudinary, cleanBeninPhone, APP_URL, sendSMS, verifyOTP, safeCoord, verifyKkiapayTransaction));

app.use('/', emploisRoutes(pool, page, getConnectedPro, escapeHtml, cleanBeninPhone, ["CDI", "CDD"], logAdminAction, 15));

const directRouter = require('./route/direct')(express, pool, page, escapeHtml, getConnectedPro, requireAdmin, verifyCsrf, getCsrf, logAdminAction, notify, cleanBeninPhone, VILLES_BENIN, COOKIE_SECURE);
app.use('/', directRouter);
app.use('/', require('./route/agence-extras')(pool, page, getConnectedPro, escapeHtml, upload, uploadToCloudinary, takeRateLimit, COOKIE_SECURE));
app.use('/', agencesRoutes(pool, page, getConnectedPro, escapeHtml, safeCoord, cleanBeninPhone, upload, uploadToCloudinary, deleteFromCloudinary, BYPASS_PAYMENT, verifyKkiapayTransaction));

app.use('/', require('./route/prestataires')(express, pool, page, requireAdmin, verifyCsrf, getCsrf, escapeHtml, takeRateLimit, logAdminAction));
app.use('/admin', adminRoutes(pool, page, requireAdmin, verifyCsrf, getCsrf, escapeHtml, null, verifySessionToken, readCookie, clearSessionCookie, createSessionToken, setSessionCookie, safeEqual, process.env.ADMIN_PASSWORD, verifyTotp, process.env.ADMIN_TOTP_SECRET, SESSION_COOKIE, SESSION_DURATION, logAdminAction, takeRateLimit, clearRateLimit, generateUniqueProCode, deleteFromCloudinary, sendSMS, upload, uploadToCloudinary));
app.use('/', billetterieRoutes(pool, page, escapeHtml, requireAdmin, verifyCsrf, getCsrf, logAdminAction, verifyKkiapayTransaction, takeRateLimit, APP_URL, upload, uploadToCloudinary, sendSMS, sendEmailInfobip, notify, facturer));
app.get("/admin/purge", requireAdmin, async (req, res) => {
  if (req.adminSession.role !== "super_admin") return res.status(403).json({ error: "Interdit" });
  try {
    setPool(pool);
    res.json(await runDataPurge());
  } catch (err) {
    console.error("[ADMIN_PURGE]", err);
    res.status(500).json({ error: "Erreur" });
  }
});
// --- PAGE 404 ---
app.use((req, res) => {
  res.status(404).send(page("Page introuvable", `
    <section class="card" style="max-width:560px; margin:40px auto; text-align:center; padding:48px 24px;">
      <div style="font-size:56px;">🧭</div>
      <h1 style="margin:12px 0 8px;">Page introuvable</h1>
      <p style="color:#64748b; margin-bottom:22px;">Cette page n'existe pas ou a été déplacée.</p>
      <a href="/" class="button">← Retour à l'accueil</a>
      <a href="/recherche" class="button secondary">🔍 Rechercher un pro</a>
    </section>
  `, null));
});
// --- GESTION DES ERREURS ---
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).send(page("Erreur", "<h2>Une des photos est trop lourde (max 10 Mo).</h2><p>Astuce : prenez la photo en qualité normale, ou envoyez-la d'abord par WhatsApp à vous-même pour la réduire, puis réessayez.</p><a href='javascript:history.back()'>Réessayer</a>", null));
    }
  }
  console.error("Erreur serveur :", err);
  res.status(500).send("Erreur serveur");
});

// --- DEMARRAGE ---
async function startServer() {
  try {
    await pool.query("SELECT 1");

    // --- INSERTION DES MÉTIERS D'ÉTABLISSEMENTS ---
    const etablissements = [
      { name: "Restaurant", cat: "Établissements" }, { name: "Boutique", cat: "Établissements" }, { name: "Supérette", cat: "Établissements" }, { name: "Pharmacie", cat: "Établissements" }, { name: "Agence immobilière", cat: "Établissements" }, { name: "Garage", cat: "Établissements" }, { name: "Salon de beauté", cat: "Établissements" }, { name: "Hôtel", cat: "Établissements" }
    ];
    for (let e of etablissements) {
      await pool.query(`INSERT INTO professions (name, category) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`, [e.name, e.cat]);
    }

    // --- MÉTIERS INSPIRÉS DES NOMENCLATURES OFFICIELLES DU BÉNIN ---
    const metiersOfficiels = [
      { name: "Maçon", cat: "Bâtiment & TP" }, { name: "Coffreur", cat: "Bâtiment & TP" }, { name: "Ferrailleur", cat: "Bâtiment & TP" }, { name: "Charpentier", cat: "Bâtiment & TP" }, { name: "Couvreur", cat: "Bâtiment & TP" }, { name: "Plombier", cat: "Bâtiment & TP" }, { name: "Électricien Bâtiment", cat: "Bâtiment & TP" }, { name: "Peintre en bâtiment", cat: "Bâtiment & TP" }, { name: "Carreleur", cat: "Bâtiment & TP" }, { name: "Géomètre topographe", cat: "Bâtiment & TP" }, { name: "Technicien d'étude du bâtiment", cat: "Bâtiment & TP" }, { name: "Constructeur d'ouvrages en béton armé", cat: "Bâtiment & TP" },
      { name: "Menuisier bois", cat: "Menuiserie & Bois" }, { name: "Ébéniste", cat: "Menuiserie & Bois" }, { name: "Menuisier aluminium", cat: "Menuiserie & Bois" }, { name: "Vitrier", cat: "Menuiserie & Bois" }, { name: "Technicien constructeur ouvrage bois", cat: "Menuiserie & Bois" },
      { name: "Soudeur", cat: "Métal & Métallurgie" }, { name: "Métallier", cat: "Métal & Métallurgie" }, { name: "Ferronnier d'art", cat: "Métal & Métallurgie" }, { name: "Fondeur de bronze", cat: "Métal & Métallurgie" }, { name: "Bijoutier", cat: "Métal & Métallurgie" }, { name: "Orfèvre", cat: "Métal & Métallurgie" },
      { name: "Sculpteur sur bois", cat: "Artisanat d'Art" }, { name: "Potier", cat: "Artisanat d'Art" }, { name: "Céramiste", cat: "Artisanat d'Art" }, { name: "Vannier", cat: "Artisanat d'Art" }, { name: "Maroquinier d'art", cat: "Artisanat d'Art" }, { name: "Tisserand", cat: "Artisanat d'Art" }, { name: "Brodeur", cat: "Artisanat d'Art" }, { name: "Teinturier", cat: "Artisanat d'Art" }, { name: "Décorateur floral", cat: "Artisanat d'Art" }, { name: "Créateur de parfums", cat: "Artisanat d'Art" }, { name: "Paysagiste", cat: "Artisanat d'Art" }, { name: "Créateur d'espaces verts", cat: "Artisanat d'Art" },
      { name: "Mécanicien automobile", cat: "Automobile & Mécanique" }, { name: "Électricien automobile", cat: "Automobile & Mécanique" }, { name: "Tôlier", cat: "Automobile & Mécanique" }, { name: "Technicien diagnostic auto", cat: "Automobile & Mécanique" }, { name: "Contrôleur technique automobile", cat: "Automobile & Mécanique" }, { name: "Mécanicien moto", cat: "Automobile & Mécanique" },
      { name: "Technicien en énergies renouvelables", cat: "Énergie & Froid" }, { name: "Installateur photovoltaïque", cat: "Énergie & Froid" }, { name: "Technicien froid et climatisation", cat: "Énergie & Froid" }, { name: "Ascensoriste", cat: "Énergie & Froid" }, { name: "Domoticien", cat: "Énergie & Froid" },
      { name: "Aviculteur", cat: "Agriculture & Élevage" }, { name: "Cuniculteur", cat: "Agriculture & Élevage" }, { name: "Éleveur de bovins", cat: "Agriculture & Élevage" }, { name: "Éleveur de porcins", cat: "Agriculture & Élevage" }, { name: "Pisciculteur", cat: "Agriculture & Élevage" }, { name: "Aquaculteur", cat: "Agriculture & Élevage" }, { name: "Horticulteur", cat: "Agriculture & Élevage" }, { name: "Maraîcher", cat: "Agriculture & Élevage" }, { name: "Pépiniériste", cat: "Agriculture & Élevage" }, { name: "Producteur céréalier", cat: "Agriculture & Élevage" }, { name: "Producteur de racines et tubercules", cat: "Agriculture & Élevage" }, { name: "Arboriculteur fruitier", cat: "Agriculture & Élevage" }, { name: "Exploitant palmier à huile", cat: "Agriculture & Élevage" },
      { name: "Technicien Canal+ / Installateur parabole", cat: "Numérique & Tech" }, { name: "Technicien réseau / Câblage", cat: "Numérique & Tech" }, { name: "Développeur web", cat: "Numérique & Tech" }, { name: "Développeur mobile", cat: "Numérique & Tech" }, { name: "Cybersécurité", cat: "Numérique & Tech" }, { name: "Data Analyst", cat: "Numérique & Tech" }, { name: "Expert IA / Big Data", cat: "Numérique & Tech" }, { name: "Marketing digital", cat: "Numérique & Tech" }, { name: "Graphiste", cat: "Numérique & Tech" }, { name: "Community Manager", cat: "Numérique & Tech" }, { name: "Technicien maintenance informatique", cat: "Numérique & Tech" },
      { name: "Infirmier", cat: "Santé" }, { name: "Sage-femme", cat: "Santé" }, { name: "Technicien de laboratoire", cat: "Santé" }, { name: "Aide-soignant", cat: "Santé" }, { name: "Kinésithérapeute", cat: "Santé" }, { name: "Secrétaire médical", cat: "Santé" }, { name: "Dentiste", cat: "Santé" }, { name: "Pharmacien", cat: "Santé" },
      { name: "Cuisinier", cat: "Hôtellerie & Restauration" }, { name: "Pâtissier", cat: "Hôtellerie & Restauration" }, { name: "Boulanger", cat: "Hôtellerie & Restauration" }, { name: "Serveur", cat: "Hôtellerie & Restauration" }, { name: "Réceptionniste d'hôtel", cat: "Hôtellerie & Restauration" }, { name: "Guide touristique", cat: "Hôtellerie & Restauration" }, { name: "Agent d'entretien hôtelier", cat: "Hôtellerie & Restauration" }, { name: "Traiteur", cat: "Hôtellerie & Restauration" },
      { name: "Comptable", cat: "Services & Administration" }, { name: "Secrétaire administratif", cat: "Services & Administration" }, { name: "Agent administratif", cat: "Services & Administration" }, { name: "Juriste", cat: "Services & Administration" }, { name: "Assistant RH", cat: "Services & Administration" }, { name: "Agent de sécurité", cat: "Sécurité & Gardiennage" }, { name: "Gardien", cat: "Services & Administration" }, { name: "Femme de ménage", cat: "Services & Administration" }, { name: "Jardinier", cat: "Services & Administration" }, { name: "Chauffeur", cat: "Services & Administration" }, { name: "Livreur", cat: "Services & Administration" },
      { name: "Professeur", cat: "Éducation & Formation" }, { name: "Instituteur", cat: "Éducation & Formation" }, { name: "Répétiteur", cat: "Éducation & Formation" }, { name: "Formateur professionnel", cat: "Éducation & Formation" },
      { name: "Restaurant", cat: "Commerce & Boutiques" }, { name: "Boutique", cat: "Commerce & Boutiques" }, { name: "Supérette", cat: "Commerce & Boutiques" }, { name: "Supermarché", cat: "Commerce & Boutiques" }, { name: "Alimentation générale", cat: "Commerce & Boutiques" }, { name: "Épicerie", cat: "Commerce & Boutiques" }, { name: "Pharmacie", cat: "Commerce & Boutiques" }, { name: "Parapharmacie", cat: "Commerce & Boutiques" }, { name: "Boulangerie", cat: "Commerce & Boutiques" }, { name: "Pâtisserie", cat: "Commerce & Boutiques" }, { name: "Boucherie", cat: "Commerce & Boutiques" }, { name: "Poissonnerie", cat: "Commerce & Boutiques" }, { name: "Vente de fruits et légumes", cat: "Commerce & Boutiques" }, { name: "Vente de produits surgelés", cat: "Commerce & Boutiques" }, { name: "Dépôt de boissons", cat: "Commerce & Boutiques" }, { name: "Dépôt de gaz domestique", cat: "Commerce & Boutiques" }, { name: "Quincaillerie", cat: "Commerce & Boutiques" }, { name: "Agence immobilière", cat: "Commerce & Boutiques" }, { name: "Boutique de vente de téléphones et accessoires", cat: "Commerce & Boutiques" }, { name: "Boutique Apple Store", cat: "Commerce & Boutiques" }, { name: "Distributeur agréé Canal+", cat: "Commerce & Boutiques" }, { name: "Boutique de vente de mèches", cat: "Commerce & Boutiques" }, { name: "Compagnie d'assurance", cat: "Commerce & Boutiques" }, { name: "Compagnie de transport", cat: "Commerce & Boutiques" }, { name: "Boutique de vente d'appareils électroménagers", cat: "Commerce & Boutiques" }, { name: "Boutique de vêtements", cat: "Commerce & Boutiques" }, { name: "Boutique de chaussures", cat: "Commerce & Boutiques" }, { name: "Boutique de sacs et accessoires de mode", cat: "Commerce & Boutiques" }, { name: "Boutique de tissus et pagnes", cat: "Commerce & Boutiques" }, { name: "Boutique de cosmétiques", cat: "Commerce & Boutiques" }, { name: "Boutique de parfumerie", cat: "Commerce & Boutiques" }, { name: "Boutique de jouets", cat: "Commerce & Boutiques" }, { name: "Boutique de vente de produits chinois", cat: "Commerce & Boutiques" }, { name: "Librairie", cat: "Commerce & Boutiques" }, { name: "Papeterie", cat: "Commerce & Boutiques" }, { name: "Bijouterie", cat: "Commerce & Boutiques" }, { name: "Cave à vin", cat: "Commerce & Boutiques" }, { name: "Magasin de meubles", cat: "Commerce & Boutiques" }, { name: "Magasin de décoration intérieure", cat: "Commerce & Boutiques" }, { name: "Magasin de matériaux de construction", cat: "Commerce & Boutiques" }, { name: "Magasin de peinture", cat: "Commerce & Boutiques" }, { name: "Magasin de fournitures scolaires", cat: "Commerce & Boutiques" }, { name: "Magasin de pièces électroniques", cat: "Commerce & Boutiques" }, { name: "Magasin de matériel informatique", cat: "Commerce & Boutiques" }, { name: "Barber shop", cat: "Commerce & Boutiques" }, { name: "Lavage moto", cat: "Commerce & Boutiques" },
      { name: "Fast-food", cat: "Restauration & Loisirs" }, { name: "Maquis", cat: "Restauration & Loisirs" }, { name: "Cafétéria", cat: "Restauration & Loisirs" }, { name: "Glacier", cat: "Restauration & Loisirs" }, { name: "Pizzeria", cat: "Restauration & Loisirs" }, { name: "Restaurant africain", cat: "Restauration & Loisirs" }, { name: "Restaurant gastronomique", cat: "Restauration & Loisirs" }, { name: "Bar", cat: "Restauration & Loisirs" }, { name: "Discothèque", cat: "Restauration & Loisirs" }, { name: "Hôtel", cat: "Restauration & Loisirs" }, { name: "Auberge", cat: "Restauration & Loisirs" }, { name: "Résidence meublée", cat: "Restauration & Loisirs" }, { name: "Maison d'hôtes", cat: "Restauration & Loisirs" }, { name: "Camping", cat: "Restauration & Loisirs" }, { name: "Espace événementiel", cat: "Restauration & Loisirs" }, { name: "Salle de réception", cat: "Restauration & Loisirs" }, { name: "Salle de jeux", cat: "Restauration & Loisirs" }, { name: "Salle de sport", cat: "Restauration & Loisirs" }, { name: "Salle de fitness", cat: "Restauration & Loisirs" }, { name: "Piscine", cat: "Restauration & Loisirs" }, { name: "Centre de loisirs", cat: "Restauration & Loisirs" },
      { name: "Clinique", cat: "Santé & Bien-être" }, { name: "Hôpital", cat: "Santé & Bien-être" }, { name: "Cabinet médical", cat: "Santé & Bien-être" }, { name: "Cabinet dentaire", cat: "Santé & Bien-être" }, { name: "Cabinet ophtalmologique", cat: "Santé & Bien-être" }, { name: "Laboratoire d'analyses médicales", cat: "Santé & Bien-être" }, { name: "Centre de radiologie", cat: "Santé & Bien-être" }, { name: "Centre de soins", cat: "Santé & Bien-être" }, { name: "Centre de kinésithérapie", cat: "Santé & Bien-être" }, { name: "Centre de vaccination", cat: "Santé & Bien-être" }, { name: "Cabinet vétérinaire", cat: "Santé & Bien-être" }, { name: "Opticien", cat: "Santé & Bien-être" }, { name: "Centre de bien-être", cat: "Santé & Bien-être" }, { name: "Institut de massage", cat: "Santé & Bien-être" }, { name: "Centre dermatologique", cat: "Santé & Bien-être" },
      { name: "École maternelle", cat: "Éducation & Formation" }, { name: "École primaire", cat: "Éducation & Formation" }, { name: "Collège", cat: "Éducation & Formation" }, { name: "Lycée", cat: "Éducation & Formation" }, { name: "Université", cat: "Éducation & Formation" }, { name: "Établissement d'enseignement supérieur", cat: "Éducation & Formation" }, { name: "Centre de formation professionnelle", cat: "Éducation & Formation" }, { name: "Centre de formation informatique", cat: "Éducation & Formation" }, { name: "Auto-école", cat: "Éducation & Formation" }, { name: "Crèche", cat: "Éducation & Formation" }, { name: "Garderie", cat: "Éducation & Formation" }, { name: "Centre de soutien scolaire", cat: "Éducation & Formation" }, { name: "Centre de langues", cat: "Éducation & Formation" }, { name: "Bibliothèque", cat: "Éducation & Formation" },
      { name: "Garage", cat: "Automobile & Transport" }, { name: "Garage automobile", cat: "Automobile & Transport" }, { name: "Garage moto", cat: "Automobile & Transport" }, { name: "Station-service", cat: "Automobile & Transport" }, { name: "Centre de lavage automobile", cat: "Automobile & Transport" }, { name: "Vente de véhicules", cat: "Automobile & Transport" }, { name: "Location de véhicules", cat: "Automobile & Transport" }, { name: "Agence de location de motos", cat: "Automobile & Transport" }, { name: "Vente de pneus", cat: "Automobile & Transport" }, { name: "Vente de batteries automobiles", cat: "Automobile & Transport" }, { name: "Vente de lubrifiants", cat: "Automobile & Transport" }, { name: "Centre de vidange", cat: "Automobile & Transport" }, { name: "Centre de diagnostic automobile", cat: "Automobile & Transport" }, { name: "Carrosserie automobile", cat: "Automobile & Transport" }, { name: "Auto-électricité", cat: "Automobile & Transport" }, { name: "Vulcanisateur", cat: "Automobile & Transport" }, { name: "Boutique de vente de pièces détachées de moto", cat: "Automobile & Transport" }, { name: "Boutique de vente de pièces détachées automobiles", cat: "Automobile & Transport" }, { name: "Agence de transport interurbain", cat: "Automobile & Transport" }, { name: "Agence de voyage", cat: "Automobile & Transport" }, { name: "Gare routière", cat: "Automobile & Transport" }, { name: "Compagnie de livraison", cat: "Automobile & Transport" }, { name: "Entreprise de déménagement", cat: "Automobile & Transport" }, { name: "Agence de fret et transit", cat: "Automobile & Transport" },
      { name: "Cabinet comptable", cat: "Services & Administration" }, { name: "Cabinet juridique", cat: "Services & Administration" }, { name: "Cabinet d'avocats", cat: "Services & Administration" }, { name: "Cabinet de conseil", cat: "Services & Administration" }, { name: "Agence de communication", cat: "Services & Administration" }, { name: "Agence de publicité", cat: "Services & Administration" }, { name: "Agence de marketing digital", cat: "Services & Administration" }, { name: "Agence web", cat: "Services & Administration" }, { name: "Agence de graphisme", cat: "Services & Administration" }, { name: "Agence de création audiovisuelle", cat: "Services & Administration" }, { name: "Cabinet d'architecture", cat: "Services & Administration" }, { name: "Cabinet de géomètre", cat: "Services & Administration" }, { name: "Agence de sécurité privée", cat: "Services & Administration" }, { name: "Agence de nettoyage", cat: "Services & Administration" }, { name: "Entreprise de gardiennage", cat: "Services & Administration" }, { name: "Agence de recrutement", cat: "Services & Administration" }, { name: "Cabinet de ressources humaines", cat: "Services & Administration" }, { name: "Cabinet d'expertise immobilière", cat: "Services & Administration" }, { name: "Agence de décoration événementielle", cat: "Services & Administration" }, { name: "Pompes funèbres", cat: "Services & Administration" },
      { name: "Banque", cat: "Finance & Télécoms" }, { name: "Institution de microfinance", cat: "Finance & Télécoms" }, { name: "Agence de transfert d'argent", cat: "Finance & Télécoms" }, { name: "Agence Mobile Money", cat: "Finance & Télécoms" }, { name: "Agence de change", cat: "Finance & Télécoms" }, { name: "Agence d'assurance", cat: "Finance & Télécoms" }, { name: "Agence de paiement électronique", cat: "Finance & Télécoms" }, { name: "Agence de télécommunications", cat: "Finance & Télécoms" }, { name: "Boutique de vente de cartes SIM", cat: "Finance & Télécoms" }, { name: "Centre de services téléphoniques", cat: "Finance & Télécoms" }, { name: "Agence de services financiers", cat: "Finance & Télécoms" },
      { name: "Atelier de couture", cat: "Artisanat & Construction" }, { name: "Atelier de broderie", cat: "Artisanat & Construction" }, { name: "Atelier de menuiserie", cat: "Artisanat & Construction" }, { name: "Atelier de soudure", cat: "Artisanat & Construction" }, { name: "Atelier de mécanique", cat: "Artisanat & Construction" }, { name: "Atelier de réparation de téléphones", cat: "Artisanat & Construction" }, { name: "Atelier de réparation informatique", cat: "Artisanat & Construction" }, { name: "Atelier de réparation électroménager", cat: "Artisanat & Construction" }, { name: "Atelier de réparation électronique", cat: "Artisanat & Construction" }, { name: "Atelier de réparation de réfrigérateurs", cat: "Artisanat & Construction" }, { name: "Entreprise de plomberie", cat: "Artisanat & Construction" }, { name: "Entreprise d'électricité", cat: "Artisanat & Construction" }, { name: "Entreprise de construction", cat: "Artisanat & Construction" }, { name: "Entreprise de BTP", cat: "Artisanat & Construction" }, { name: "Entreprise de carrelage", cat: "Artisanat & Construction" }, { name: "Entreprise de peinture bâtiment", cat: "Artisanat & Construction" }, { name: "Entreprise de vitrerie", cat: "Artisanat & Construction" }, { name: "Entreprise de climatisation", cat: "Artisanat & Construction" }, { name: "Entreprise de forage", cat: "Artisanat & Construction" }, { name: "Entreprise de forage et installation de pompes", cat: "Artisanat & Construction" }, { name: "Entreprise de décoration intérieure", cat: "Artisanat & Construction" }, { name: "Entreprise de menuiserie aluminium", cat: "Artisanat & Construction" }, { name: "Entreprise de menuiserie bois", cat: "Artisanat & Construction" }, { name: "Atelier de fabrication métallique", cat: "Artisanat & Construction" }, { name: "Entreprise de paysagisme", cat: "Artisanat & Construction" },
      { name: "Salon de beauté", cat: "Beauté & Mode" }, { name: "Salon de coiffure", cat: "Beauté & Mode" }, { name: "Salon de coiffure mixte", cat: "Beauté & Mode" }, { name: "Institut de beauté", cat: "Beauté & Mode" }, { name: "Salon de manucure", cat: "Beauté & Mode" }, { name: "Salon de pédicure", cat: "Beauté & Mode" }, { name: "Centre de soins capillaires", cat: "Beauté & Mode" }, { name: "Salon de tresses", cat: "Beauté & Mode" }, { name: "Atelier de confection", cat: "Beauté & Mode" }, { name: "Pressing", cat: "Beauté & Mode" }, { name: "Blanchisserie", cat: "Beauté & Mode" }, { name: "Teinturerie", cat: "Beauté & Mode" }, { name: "Photographe professionnel", cat: "Beauté & Mode" }, { name: "Studio photo", cat: "Beauté & Mode" }, { name: "Studio d'enregistrement", cat: "Beauté & Mode" }, { name: "Imprimerie", cat: "Beauté & Mode" }, { name: "Centre de photocopie", cat: "Beauté & Mode" }, { name: "Cybercafé", cat: "Beauté & Mode" },
      { name: "Service de secrétariat", cat: "Autres Services" }, { name: "Service de traduction", cat: "Autres Services" }, { name: "Service de rédaction", cat: "Autres Services" }, { name: "Service informatique", cat: "Autres Services" }, { name: "Service de dépannage", cat: "Autres Services" }, { name: "Service de livraison à domicile", cat: "Autres Services" }, { name: "Service de jardinage", cat: "Autres Services" }, { name: "Service de décoration", cat: "Autres Services" }, { name: "Service traiteur", cat: "Autres Services" }, { name: "Service de location de matériel", cat: "Autres Services" }, { name: "Service événementiel", cat: "Autres Services" }, { name: "Service de maintenance", cat: "Autres Services" }, { name: "Service de réparation", cat: "Autres Services" }, { name: "Service de nettoyage à domicile", cat: "Autres Services" }, { name: "Autres activités", cat: "Autres Services" },
      // ✅ ASSAINISSEMENT & ENVIRONNEMENT
{ name: "Déménageur", cat: "Assainissement & Environnement" },
{ name: "Désinsectiseur", cat: "Assainissement & Environnement" },
{ name: "Dératiseur", cat: "Assainissement & Environnement" },
{ name: "Fumigateur", cat: "Assainissement & Environnement" },
{ name: "Collecteur de déchets", cat: "Assainissement & Environnement" },
{ name: "Agent d'assainissement", cat: "Assainissement & Environnement" },
{ name: "Vidangeur de fosses septiques", cat: "Assainissement & Environnement" },
{ name: "Nettoyeur de réservoirs d'eau", cat: "Assainissement & Environnement" },

// ✅ PROPRETÉ & DOMICILE
{ name: "Laveur de tapis et moquettes", cat: "Propreté & Domicile" },
{ name: "Nettoyeur de canapés", cat: "Propreté & Domicile" },
{ name: "Nettoyeur de vitres", cat: "Propreté & Domicile" },
{ name: "Plieur de linge", cat: "Propreté & Domicile" },
{ name: "Garde d'enfants à domicile", cat: "Propreté & Domicile" },
{ name: "Aide à domicile", cat: "Propreté & Domicile" },
{ name: "Auxiliaire de vie", cat: "Propreté & Domicile" },

// ✅ ANIMAUX
{ name: "Pet-sitter", cat: "Animaux" },
{ name: "Toiletteur pour animaux", cat: "Animaux" },

// ✅ ÉVÉNEMENTIEL
{ name: "Organisateur de cérémonies", cat: "Événementiel" },
{ name: "Loueur de chaises et bâches", cat: "Événementiel" },
{ name: "Loueur de sonorisation", cat: "Événementiel" },
{ name: "Loueur de matériel audiovisuel", cat: "Événementiel" },
{ name: "DJ", cat: "Événementiel" },
{ name: "Animateur événementiel", cat: "Événementiel" },
{ name: "Maître de cérémonie", cat: "Événementiel" },
{ name: "Décorateur de fêtes", cat: "Événementiel" },
    ];

    for (let m of metiersOfficiels) {
      await pool.query(`INSERT INTO professions (name, category) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`, [m.name, m.cat]);
    }

    // ═══════════════════════════════════════════════════════════════
    // PHASE A — TABLES INDÉPENDANTES (créées en premier)
    // ═══════════════════════════════════════════════════════════════

    // admin_users (référencée par plusieurs FK plus bas)
    await pool.query(`CREATE TABLE IF NOT EXISTS admin_users (
      id SERIAL PRIMARY KEY,
      email VARCHAR(255) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role VARCHAR(50) DEFAULT 'moderator',
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMP DEFAULT NOW(),
      last_login TIMESTAMP
    )`);

    // events (référencée par ticket_categories, ticket_orders, tickets, scan_logs, event_agents, event_days)
    await pool.query(`CREATE TABLE IF NOT EXISTS events (id SERIAL PRIMARY KEY, image_url TEXT, name VARCHAR(150) NOT NULL, description TEXT, venue VARCHAR(150) NOT NULL, event_date TIMESTAMPTZ NOT NULL, ticket_price INTEGER NOT NULL, capacity INTEGER NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'draft', organizer_token VARCHAR(64) UNIQUE NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW())`);

    // subscription_payments (FK → professional_applications)
    await pool.query(`CREATE TABLE IF NOT EXISTS subscription_payments (
      id SERIAL PRIMARY KEY, 
      pro_id INTEGER REFERENCES professional_applications(id), 
      transaction_id VARCHAR(255) UNIQUE NOT NULL, 
      amount INTEGER, 
      created_at TIMESTAMP DEFAULT NOW()
    )`);

    // promotions
    await pool.query(`CREATE TABLE IF NOT EXISTS promotions (
      id SERIAL PRIMARY KEY, 
      pro_id INTEGER REFERENCES professional_applications(id) ON DELETE CASCADE, 
      title VARCHAR(255) NOT NULL, 
      description TEXT,
      old_price INTEGER NOT NULL, 
      promo_price INTEGER NOT NULL, 
      duration_days INTEGER NOT NULL,
      photo_1 TEXT, photo_2 TEXT, photo_3 TEXT,
      status VARCHAR(50) DEFAULT 'pending_payment', 
      start_date TIMESTAMP, 
      end_date TIMESTAMP, 
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    // --- PROMO VIA SOLDE ---
    await pool.query(`ALTER TABLE promotions ADD COLUMN IF NOT EXISTS paid_via VARCHAR(20) DEFAULT 'mobile_money'`);
    console.log("✅ Colonne paid_via prête");

    // global_donations
    await pool.query(`CREATE TABLE IF NOT EXISTS global_donations (
      id SERIAL PRIMARY KEY, 
      amount INTEGER, 
      donor_name VARCHAR(255), 
      transaction_id VARCHAR(255) UNIQUE, 
      created_at TIMESTAMP DEFAULT NOW()
    )`);

    // otp_codes
    await pool.query(`CREATE TABLE IF NOT EXISTS otp_codes (
      phone VARCHAR(50) PRIMARY KEY,
      code VARCHAR(10),
      expires_at TIMESTAMP
    )`);
    await pool.query(`ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS used_at TIMESTAMP`);
    const otpColumnCheck = await pool.query(`
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'otp_codes'
          AND column_name = 'used_at'
      ) AS column_exists
    `);
    if (!otpColumnCheck.rows[0].column_exists) {
      throw new Error("La colonne used_at n'a pas été créée.");
    }
    console.log("✅ Colonne otp_codes.used_at vérifiée");

    // professional_sessions
    await pool.query(`
      CREATE TABLE IF NOT EXISTS professional_sessions (
        id BIGSERIAL PRIMARY KEY,
        token_hash CHAR(64) UNIQUE NOT NULL,
        pro_id INTEGER NOT NULL
          REFERENCES professional_applications(id)
          ON DELETE CASCADE, 
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        revoked_at TIMESTAMPTZ
      )
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_professional_sessions_pro_id
      ON professional_sessions(pro_id)
    `);

    // rate_limits_v2
    await pool.query(`CREATE TABLE IF NOT EXISTS rate_limits_v2 (
      limit_key VARCHAR(255) PRIMARY KEY,
      count INTEGER DEFAULT 1,
      window_start TIMESTAMP DEFAULT NOW()
    )`);

    // withdrawal_requests
    await pool.query(`CREATE TABLE IF NOT EXISTS withdrawal_requests (
      id SERIAL PRIMARY KEY, pro_id INTEGER, amount INTEGER, phone_number VARCHAR(50), status VARCHAR(50) DEFAULT 'pending', created_at TIMESTAMP DEFAULT NOW()
    )`);

    // contact_events
    await pool.query(`CREATE TABLE IF NOT EXISTS contact_events (
      id SERIAL PRIMARY KEY, pro_id INTEGER, visitor_id VARCHAR(100), type VARCHAR(50), created_at TIMESTAMP DEFAULT NOW()
    )`);

    // client_codes
    await pool.query(`CREATE TABLE IF NOT EXISTS client_codes (
      visitor_id VARCHAR(100) PRIMARY KEY, code VARCHAR(50), full_name VARCHAR(255), phone VARCHAR(50), password_hash TEXT, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`ALTER TABLE client_codes ADD COLUMN IF NOT EXISTS password_hash TEXT`);
    await pool.query(`ALTER TABLE client_codes ADD COLUMN IF NOT EXISTS email VARCHAR(254)`);
    await pool.query(`ALTER TABLE client_codes ADD COLUMN IF NOT EXISTS id SERIAL`);
    await pool.query(`CREATE TABLE IF NOT EXISTS saspay_intents (payment_id VARCHAR(120) PRIMARY KEY, description TEXT, amount INTEGER, created_at TIMESTAMP DEFAULT NOW())`);
    await pool.query(`ALTER TABLE saspay_intents ADD COLUMN IF NOT EXISTS processed BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE saspay_intents ADD COLUMN IF NOT EXISTS status VARCHAR(30)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS payment_journal (
      id SERIAL PRIMARY KEY, provider VARCHAR(20) NOT NULL, reference VARCHAR(200) NOT NULL, status VARCHAR(20) NOT NULL,
      kind VARCHAR(30), amount INTEGER, pro_id INTEGER, message TEXT, client_ip VARCHAR(60), created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (provider, reference, status))`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_payment_journal_created ON payment_journal (created_at DESC)`);
    // Nettoyage : une ligne "initié" est supprimée si le même paiement a déjà une ligne "réussi"
    await pool.query(`DELETE FROM payment_journal i USING payment_journal s WHERE i.status = 'initie' AND s.status = 'succes' AND i.provider = s.provider AND i.reference = 'init-' || s.reference`);
    await pool.query(`CREATE TABLE IF NOT EXISTS service_requests (
      id SERIAL PRIMARY KEY, client_id INTEGER, client_first_name VARCHAR(100), client_phone VARCHAR(50),
      city VARCHAR(100), quartier VARCHAR(80), category VARCHAR(80), description VARCHAR(200),
      status VARCHAR(30) NOT NULL DEFAULT 'pending_moderation',
      consent_given BOOLEAN DEFAULT false, consent_given_at TIMESTAMP,
      moderated_by INTEGER, moderated_at TIMESTAMP, rejection_reason TEXT, expires_at TIMESTAMP,
      taken_by INTEGER, taken_at TIMESTAMP, closed_at TIMESTAMP,
      client_confirmed_contact BOOLEAN DEFAULT false, client_reported_no_contact BOOLEAN DEFAULT false,
      client_reported_no_contact_at TIMESTAMP, pro_penalty_applied BOOLEAN DEFAULT false,
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_service_requests_feed ON service_requests (status, city, expires_at)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS pro_daily_demand_quota (
      pro_id INTEGER NOT NULL, day DATE NOT NULL, taken_count INTEGER NOT NULL DEFAULT 0, penalty_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pro_id, day)
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS pro_penalty_notices (
      id SERIAL PRIMARY KEY, pro_id INTEGER NOT NULL, request_id INTEGER NOT NULL, client_first_name VARCHAR(100), quartier VARCHAR(80),
      read_at TIMESTAMP, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_penalty_notices_pro ON pro_penalty_notices (pro_id, request_id)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS notifications_log (
      id SERIAL PRIMARY KEY, kind VARCHAR(40), pro_id INTEGER, request_id INTEGER, channel VARCHAR(20), note TEXT, day DATE, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`ALTER TABLE notifications_log ADD COLUMN IF NOT EXISTS day DATE`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_notif_daily_reminder ON notifications_log (pro_id, day) WHERE kind = 'daily_reminder'`);
    await pool.query(`CREATE TABLE IF NOT EXISTS staff_agents (
      id SERIAL PRIMARY KEY, name VARCHAR(100) NOT NULL, phone VARCHAR(20), kind VARCHAR(10) NOT NULL DEFAULT 'terrain',
      code VARCHAR(20) UNIQUE NOT NULL, admin_user_id INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
      is_active BOOLEAN DEFAULT true, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS kyc_decisions (
      id SERIAL PRIMARY KEY, pro_id INTEGER NOT NULL REFERENCES professional_applications(id) ON DELETE CASCADE,
      admin_id INTEGER REFERENCES admin_users(id) ON DELETE SET NULL, decision VARCHAR(20) NOT NULL, reason TEXT, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_kyc_decisions_admin ON kyc_decisions (admin_id, created_at)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS agent_code VARCHAR(20)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pro_apps_agent ON professional_applications (agent_code, created_at)`);
    await pool.query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS personal_email VARCHAR(254)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS admin_login_codes (
      id VARCHAR(64) PRIMARY KEY, admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
      code_hash VARCHAR(64) NOT NULL, attempts INTEGER DEFAULT 0, expires_at TIMESTAMP NOT NULL
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS site_visits (
      id BIGSERIAL PRIMARY KEY, created_at TIMESTAMP DEFAULT NOW(), visit_day DATE NOT NULL, country CHAR(2) DEFAULT 'ZZ',
      path VARCHAR(120), fingerprint VARCHAR(24)
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_site_visits_created ON site_visits (created_at)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP`);
    await pool.query(`CREATE TABLE IF NOT EXISTS blog_posts (
      id SERIAL PRIMARY KEY, title VARCHAR(255) NOT NULL, slug VARCHAR(300) UNIQUE NOT NULL, content TEXT NOT NULL,
      published BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT NOW()
    )`);

    // wallet_transactions
    await pool.query(`CREATE TABLE IF NOT EXISTS wallet_transactions (
      id SERIAL PRIMARY KEY,
      pro_id INTEGER NOT NULL REFERENCES professional_applications(id) ON DELETE CASCADE,
      type VARCHAR(30) NOT NULL,
      amount INTEGER NOT NULL,
      balance_recharge_after INTEGER NOT NULL DEFAULT 0,
      balance_parrainage_after INTEGER NOT NULL DEFAULT 0,
      description TEXT,
      reference VARCHAR(255),
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_wallet_transactions_pro ON wallet_transactions(pro_id, created_at DESC)`);
    console.log("✅ Tables Wallet prépayé prêtes");

    // treasury_snapshots (FK → admin_users)
    await pool.query(`CREATE TABLE IF NOT EXISTS treasury_snapshots (
      id SERIAL PRIMARY KEY,
      kkiapay_balance INTEGER NOT NULL DEFAULT 0,
      bank_balance INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      created_by INTEGER REFERENCES admin_users(id),
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`ALTER TABLE treasury_snapshots ADD COLUMN IF NOT EXISTS saspay_balance INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_treasury_snapshots_created ON treasury_snapshots(created_at DESC)`);
    console.log("✅ Table treasury_snapshots prête");

    // used_transactions
    await pool.query(`CREATE TABLE IF NOT EXISTS used_transactions (transaction_id VARCHAR(255) PRIMARY KEY, purpose VARCHAR(30) NOT NULL, ref_id INTEGER, created_at TIMESTAMPTZ DEFAULT NOW())`);

    // ═══════════════════════════════════════════════════════════════
    // PHASE B — TABLES BILLETTERIE (dans l'ordre des dépendances)
    // ═══════════════════════════════════════════════════════════════

    // 🆕 MULTI-JOURS : event_days (FK → events)
    await pool.query(`CREATE TABLE IF NOT EXISTS event_days (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      day_date DATE NOT NULL,
      name VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(event_id, day_date)
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_event_days_event ON event_days(event_id, day_date)`);
    console.log("✅ Table event_days prête");

    // ticket_categories (FK → events)
    await pool.query(`CREATE TABLE IF NOT EXISTS ticket_categories (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      name VARCHAR(100) NOT NULL,
      price INTEGER NOT NULL CHECK (price >= 0),
      quantity_total INTEGER NOT NULL CHECK (quantity_total >= 0),
      quantity_sold INTEGER NOT NULL DEFAULT 0 CHECK (quantity_sold >= 0),
      color VARCHAR(20) DEFAULT '#2563eb',
      description TEXT,
      display_order INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ticket_categories_event ON ticket_categories(event_id)`);

    // ticket_orders (FK → events, ticket_categories)
    await pool.query(`CREATE TABLE IF NOT EXISTS ticket_orders (id SERIAL PRIMARY KEY, order_code VARCHAR(20) UNIQUE NOT NULL, event_id INTEGER NOT NULL REFERENCES events(id), buyer_name VARCHAR(100) NOT NULL, buyer_email VARCHAR(120) NOT NULL, buyer_phone VARCHAR(20) NOT NULL, quantity INTEGER NOT NULL, amount INTEGER NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'pending', transaction_id VARCHAR(255), access_token VARCHAR(64) UNIQUE NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), paid_at TIMESTAMPTZ)`);

    // tickets (FK → ticket_orders, events)
    await pool.query(`CREATE TABLE IF NOT EXISTS tickets (id SERIAL PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES ticket_orders(id), event_id INTEGER NOT NULL REFERENCES events(id), ticket_code VARCHAR(64) UNIQUE NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'valid', used_at TIMESTAMPTZ, used_by VARCHAR(150))`);

    // scan_logs (FK → tickets, events)
    await pool.query(`CREATE TABLE IF NOT EXISTS scan_logs (
      id SERIAL PRIMARY KEY,
      ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      scanned_at TIMESTAMP DEFAULT NOW(),
      agent_id INTEGER,
      agent_code VARCHAR(20),
      agent_name VARCHAR(150),
      device_info TEXT,
      location VARCHAR(255),
      result VARCHAR(20) NOT NULL,
      ip_address VARCHAR(64)
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_scan_logs_event ON scan_logs(event_id, scanned_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_scan_logs_ticket ON scan_logs(ticket_id)`);

    // 🆕 MULTI-JOURS : ticket_entries (1 scan max par jour par billet)
    await pool.query(`CREATE TABLE IF NOT EXISTS ticket_entries (
      id BIGSERIAL PRIMARY KEY,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      day_id INTEGER NOT NULL REFERENCES event_days(id) ON DELETE CASCADE,
      entry_date DATE NOT NULL,
      scanned_at TIMESTAMPTZ DEFAULT NOW(),
      agent_code VARCHAR(20),
      UNIQUE(ticket_id, entry_date)
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ticket_entries_event ON ticket_entries(event_id, day_id)`);
    console.log("✅ Table ticket_entries prête");

    // ticket_scans, scanner_agents (pas de FK vers tickets)
    await pool.query(`CREATE TABLE IF NOT EXISTS ticket_scans (id SERIAL PRIMARY KEY, event_id INTEGER NOT NULL, ticket_id INTEGER, code VARCHAR(64), result VARCHAR(20) NOT NULL, admin_email VARCHAR(150), scanned_at TIMESTAMPTZ DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS scanner_agents (event_id INTEGER NOT NULL, admin_id VARCHAR(100) NOT NULL, admin_email VARCHAR(150), first_seen TIMESTAMPTZ DEFAULT NOW(), last_seen TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (event_id, admin_id))`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ticket_orders_event ON ticket_orders(event_id, status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_tickets_event ON tickets(event_id, status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ticket_scans_event ON ticket_scans(event_id, result)`);

    // event_agents (FK → events, admin_users)
    await pool.query(`CREATE TABLE IF NOT EXISTS event_agents (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      name VARCHAR(150),
      code VARCHAR(20) UNIQUE NOT NULL,
      is_active BOOLEAN DEFAULT true,
      created_by INTEGER REFERENCES admin_users(id),
      created_at TIMESTAMP DEFAULT NOW(),
      last_activity_at TIMESTAMP,
      session_token_hash VARCHAR(64),
      session_expires_at TIMESTAMP
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_event_agents_event ON event_agents(event_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_event_agents_code ON event_agents(code)`);

    // ═══════════════════════════════════════════════════════════════
    // PHASE C — ALTERS SUR TABLES NOUVELLEMENT CRÉÉES
    // ═══════════════════════════════════════════════════════════════

    // ALTER events (toutes les colonnes)
    // --- VUES DES ÉVÉNEMENTS ---
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS view_count INTEGER DEFAULT 0`);
    await pool.query(`CREATE TABLE IF NOT EXISTS event_views (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      visitor_id VARCHAR(100) NOT NULL,
      view_date DATE DEFAULT CURRENT_DATE,
      viewed_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_event_views_unique ON event_views(event_id, visitor_id, view_date)`);
    console.log("✅ Système de vues événements prêt");

    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP`);
    console.log("✅ Colonne archived_at prête");
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS is_private BOOLEAN DEFAULT false`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS is_public_visible BOOLEAN DEFAULT false`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS cancelled_reason TEXT`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS postponed_to TIMESTAMP`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS postpone_message TEXT`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS notification_sent_at TIMESTAMP`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS invitation_quota INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS invitation_token VARCHAR(64)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_events_invitation_token ON events(invitation_token) WHERE invitation_token IS NOT NULL`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS contact_mode VARCHAR(20) DEFAULT 'whatsapp'`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS contact_whatsapp VARCHAR(50)`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS contact_email VARCHAR(255)`);
    console.log("✅ Colonnes événements privés publics prêtes");
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS ticket_template_url TEXT`);
    console.log("✅ Colonne ticket_template_url prête");
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS scan_opens_at TIMESTAMP`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS scan_grace_hours INTEGER DEFAULT 0`);
    console.log("✅ Colonne scan_grace_hours prête");

    // 🆕 MULTI-JOURS : slugs personnalisés (liens courts)
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS organizer_slug VARCHAR(64)`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS invitation_slug VARCHAR(64)`);
    try {
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_events_organizer_slug ON events(organizer_slug) WHERE organizer_slug IS NOT NULL`);
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_events_invitation_slug ON events(invitation_slug) WHERE invitation_slug IS NOT NULL`);
    } catch (e) { console.error("⚠️ Index slugs:", e.message); }
    console.log("✅ Colonnes slugs personnalisés prêtes");

    // ALTER tickets
    await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS is_revoked BOOLEAN DEFAULT false`);
    await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMP`);
    await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS revoked_reason TEXT`);
    await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS valid_from TIMESTAMP`);
    await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS category_id INTEGER REFERENCES ticket_categories(id)`);
    await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS used_by VARCHAR(150)`);
    // 🆕 MULTI-JOURS
    await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS day_id INTEGER REFERENCES event_days(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS valid_until TIMESTAMPTZ`);
    console.log("✅ Colonnes multi-jours sur tickets prêtes");

    // ALTER ticket_orders
    await pool.query(`ALTER TABLE ticket_orders ADD COLUMN IF NOT EXISTS category_id INTEGER REFERENCES ticket_categories(id)`);
    await pool.query(`ALTER TABLE ticket_orders ADD COLUMN IF NOT EXISTS order_type VARCHAR(20) DEFAULT 'purchase'`);
    // 🆕 MULTI-JOURS
    await pool.query(`ALTER TABLE ticket_orders ADD COLUMN IF NOT EXISTS day_id INTEGER REFERENCES event_days(id) ON DELETE SET NULL`);

    // 🆕 MULTI-JOURS : day_id sur ticket_categories et scan_logs
    await pool.query(`ALTER TABLE ticket_categories ADD COLUMN IF NOT EXISTS day_id INTEGER REFERENCES event_days(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE scan_logs ADD COLUMN IF NOT EXISTS day_id INTEGER REFERENCES event_days(id) ON DELETE SET NULL`);
    console.log("✅ Colonnes multi-jours sur categories + scan_logs prêtes");

    console.log("✅ Tables billetterie professionnelle prêtes");

    // ═══════════════════════════════════════════════════════════════
    // PHASE D — ALTERS SUR TABLES DE BASE
    // ═══════════════════════════════════════════════════════════════

    // professional_applications — colonnes pro
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS company_name VARCHAR(255)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS phone_public BOOLEAN DEFAULT false`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS neighborhood VARCHAR(255)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS experience VARCHAR(255)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS service_area VARCHAR(255)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS availability VARCHAR(255)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS contact_preference VARCHAR(50)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS contact_email VARCHAR(255)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS whatsapp_number VARCHAR(50)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS referred_by VARCHAR(50)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS type_lieu VARCHAR(50)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS adresse_exacte TEXT`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS horaires_json TEXT`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS referral_code VARCHAR(50)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS referral_balance INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS unavailable_until DATE`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_activite_url TEXT`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_4 TEXT`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_4_desc TEXT`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_5 TEXT`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_5_desc TEXT`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_1_name VARCHAR(80)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_1_price INTEGER`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_2_name VARCHAR(80)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_2_price INTEGER`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_3_name VARCHAR(80)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_3_price INTEGER`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_4_name VARCHAR(80)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_4_price INTEGER`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_5_name VARCHAR(80)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS photo_galerie_5_price INTEGER`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS kyc_verified BOOLEAN DEFAULT false`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS subscription_expires_at TIMESTAMP`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS subscription_status VARCHAR(50) DEFAULT 'active'`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS last_payment_at TIMESTAMP`);
    // Wallet / assignation
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS recharge_balance INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS assigned_to INTEGER REFERENCES admin_users(id)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS processed_by INTEGER REFERENCES admin_users(id)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ`);
    // --- SÉCURITÉ ESPACE PRO : MOT DE PASSE OPTIONNEL ---
   await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS password_hash TEXT`);
   await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS password_enabled BOOLEAN DEFAULT false`);
   console.log("✅ Colonnes password_hash + password_enabled prêtes");

    // reviews
    await pool.query(`ALTER TABLE reviews ADD COLUMN IF NOT EXISTS pro_reply TEXT`);
    await pool.query(`ALTER TABLE reviews ADD COLUMN IF NOT EXISTS pro_reply_date TIMESTAMP`);

    // agencies
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS horaires_json TEXT`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS unavailable_until DATE`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS billing_starts_at TIMESTAMP`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS closed_at TIMESTAMP`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS closed_visible_until TIMESTAMP`);
    // Agences : type (métier/agence), description, photo de profil, catalogue, ID personnel
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS kind VARCHAR(10) DEFAULT 'agence'`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS profession VARCHAR(120)`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS description TEXT`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS profile_photo TEXT`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS catalog_json TEXT`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS personal_code VARCHAR(20)`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS personal_code VARCHAR(20)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agencies_personal_code ON agencies(personal_code) WHERE personal_code IS NOT NULL`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pro_personal_code ON professional_applications(personal_code) WHERE personal_code IS NOT NULL`);
    // Accès employé délégué (révocable par le pro principal)
    await pool.query(`CREATE TABLE IF NOT EXISTS agency_employee_access (
      id SERIAL PRIMARY KEY, agency_id INTEGER NOT NULL, parent_pro_id INTEGER NOT NULL, label VARCHAR(100),
      code_hash VARCHAR(64) NOT NULL UNIQUE, revoked_at TIMESTAMP, last_used_at TIMESTAMP, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS agency_employee_sessions (
      token_hash VARCHAR(64) PRIMARY KEY, access_id INTEGER NOT NULL, expires_at TIMESTAMP NOT NULL
    )`);
    // Promotions : portée agence + interactions façon réseau social
    await pool.query(`ALTER TABLE promotions ADD COLUMN IF NOT EXISTS agency_id INTEGER`);
    await pool.query(`ALTER TABLE promotions ADD COLUMN IF NOT EXISTS all_agencies BOOLEAN DEFAULT FALSE`);
    await pool.query(`CREATE TABLE IF NOT EXISTS promotion_likes (
      promo_id INTEGER NOT NULL, visitor_id VARCHAR(100) NOT NULL, created_at TIMESTAMP DEFAULT NOW(), PRIMARY KEY (promo_id, visitor_id)
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS promotion_comments (
      id SERIAL PRIMARY KEY, promo_id INTEGER NOT NULL, visitor_id VARCHAR(100), author_name VARCHAR(60) NOT NULL,
      body VARCHAR(500) NOT NULL, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_promo_comments_promo ON promotion_comments(promo_id)`);
    // ID personnel : attribué aux pros/agences existants sans code
    await pool.query(`UPDATE professional_applications SET personal_code = 'P' || LPAD(id::text, 6, '0') WHERE personal_code IS NULL`);
    // Attribution automatique à chaque nouvelle inscription (l'id est déjà généré dans un trigger BEFORE INSERT)
    await pool.query(`CREATE OR REPLACE FUNCTION tm_assign_personal_code() RETURNS trigger AS $$
      BEGIN
        IF NEW.personal_code IS NULL THEN NEW.personal_code := TG_ARGV[0] || LPAD(NEW.id::text, 6, '0'); END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql`);
    await pool.query(`DROP TRIGGER IF EXISTS trg_pro_personal_code ON professional_applications`);
    await pool.query(`CREATE TRIGGER trg_pro_personal_code BEFORE INSERT ON professional_applications FOR EACH ROW EXECUTE FUNCTION tm_assign_personal_code('P')`);
    await pool.query(`DROP TRIGGER IF EXISTS trg_agency_personal_code ON agencies`);
    await pool.query(`CREATE TRIGGER trg_agency_personal_code BEFORE INSERT ON agencies FOR EACH ROW EXECUTE FUNCTION tm_assign_personal_code('A')`);
    await pool.query(`UPDATE agencies SET personal_code = 'A' || LPAD(id::text, 6, '0') WHERE personal_code IS NULL`);

    // admin_sessions
    await pool.query(`ALTER TABLE admin_sessions ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMP`);

    // contact_messages
    await pool.query(`ALTER TABLE contact_messages ADD COLUMN IF NOT EXISTS pro_id INTEGER`);
    await pool.query(`ALTER TABLE contact_messages ADD COLUMN IF NOT EXISTS report_id INTEGER`);
    await pool.query(`ALTER TABLE contact_messages ALTER COLUMN subject DROP NOT NULL`);
    await pool.query(`ALTER TABLE contact_messages ADD COLUMN IF NOT EXISTS pro_is_read BOOLEAN DEFAULT false`);
    await pool.query(`ALTER TABLE contact_messages ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT false`);

    // job_offers
    await pool.query(`ALTER TABLE job_offers ADD COLUMN IF NOT EXISTS required_documents TEXT`);

    // admin_logs
    await pool.query(`ALTER TABLE admin_logs ADD COLUMN IF NOT EXISTS admin_email VARCHAR(255)`);

    // ═══════════════════════════════════════════════════════════════
    // PHASE E — SEED ADMIN
    // ═══════════════════════════════════════════════════════════════
    const adminCheck = await pool.query(`SELECT COUNT(*) FROM admin_users WHERE role = 'super_admin'`);
    if (Number(adminCheck.rows[0].count) === 0) {
      if (process.env.ADMIN_PASSWORD) {
        const hashedPassword = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
        await pool.query(`INSERT INTO admin_users (email, password_hash, role) VALUES ($1, $2, 'super_admin')`, ['contact@trouvemoi.bj', hashedPassword]);
        console.log("👑 Compte Super Admin initialisé (contact@trouvemoi.bj)");
      } else {
        console.log("⚠️ ADMIN_PASSWORD non défini. Impossible de créer le Super Admin.");
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // PHASE F — MIGRATIONS (index unique + populate used_transactions + multi-jours)
    // ═══════════════════════════════════════════════════════════════
    try {
      await pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uniq_professional_payment_ref
        ON professional_applications(payment_ref)
        WHERE payment_ref IS NOT NULL AND payment_ref <> ''
      `);
    } catch (e) {
      console.error("⚠️ Index unique payment_ref non créé (doublons existants ?) :", e.message);
    }

    await pool.query(`INSERT INTO used_transactions (transaction_id, purpose) SELECT payment_ref, 'registration' FROM professional_applications WHERE payment_ref IS NOT NULL ON CONFLICT DO NOTHING`);
    await pool.query(`INSERT INTO used_transactions (transaction_id, purpose) SELECT transaction_id, 'subscription' FROM subscription_payments ON CONFLICT DO NOTHING`);
    await pool.query(`INSERT INTO used_transactions (transaction_id, purpose) SELECT transaction_id, 'donation' FROM global_donations WHERE transaction_id IS NOT NULL ON CONFLICT DO NOTHING`);

    // 🆕 MULTI-JOURS : migration — créer 1 event_day pour chaque événement sans jour
    try {
      const eventsWithoutDay = await pool.query(`
        SELECT e.id, e.event_date FROM events e
        WHERE NOT EXISTS (SELECT 1 FROM event_days d WHERE d.event_id = e.id)
      `);
      let migratedCount = 0;
      for (const ev of eventsWithoutDay.rows) {
        const dayRes = await pool.query(
          `INSERT INTO event_days (event_id, day_date, name)
           VALUES ($1, ($2 AT TIME ZONE 'Africa/Porto-Novo')::date, 'Jour 1')
           ON CONFLICT (event_id, day_date) DO NOTHING
           RETURNING id`,
          [ev.id, ev.event_date]);
        const dayId = dayRes.rows[0]?.id;
        if (dayId) {
          await pool.query(`UPDATE ticket_categories SET day_id = $1 WHERE event_id = $2 AND day_id IS NULL`, [dayId, ev.id]);
          await pool.query(`UPDATE ticket_orders SET day_id = $1 WHERE event_id = $2 AND day_id IS NULL`, [dayId, ev.id]);
          await pool.query(
            `UPDATE tickets 
             SET day_id = $1, 
                 valid_until = (SELECT (day_date + INTERVAL '1 day')::timestamptz FROM event_days WHERE id = $1)
             WHERE event_id = $2 AND day_id IS NULL`,
            [dayId, ev.id]);
          migratedCount++;
        }
      }
      console.log(`✅ Multi-jours : ${migratedCount} événement(s) migré(s) (${eventsWithoutDay.rows.length} à traiter)`);
    } catch (e) {
      console.error("⚠️ Migration multi-jours échouée (non bloquant) :", e.message);
    }

    // 🆕 Vérifier que le package jsqr est installé (pour le scanner caméra)
    try { require.resolve('jsqr'); }
    catch (e) { console.warn("⚠️ Package jsqr manquant — exécuter : npm install jsqr"); }

    // ═══════════════════════════════════════════════════════════════
    // PHASE G — INDEX sur tables de base
    // ═══════════════════════════════════════════════════════════════
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pro_status ON professional_applications(status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pro_city ON professional_applications(city)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pro_profession ON professional_applications(profession)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pro_sub_status ON professional_applications(subscription_status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_reviews_pro_id ON reviews(pro_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_favorites_visitor ON client_favorites(visitor_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_pro_id ON contact_messages(pro_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_agencies_parent ON agencies(parent_pro_id, status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_jobs_status ON job_offers(status, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_jobs_pro ON job_offers(pro_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_reviews_pro_status ON reviews(pro_id, status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pro_created ON professional_applications(created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_favorites_pro ON client_favorites(pro_id, visitor_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_logs_created ON admin_logs(created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pro_homepage ON professional_applications(status, subscription_status, created_at DESC)`);
    // ═══════════════════════════════════════════════════════════════
// NOUVELLES MIGRATIONS — Templates par catégorie + guichet + superviseur
// ═══════════════════════════════════════════════════════════════

// Template par catégorie
await pool.query(`ALTER TABLE ticket_categories ADD COLUMN IF NOT EXISTS template_url TEXT`);
await pool.query(`ALTER TABLE event_days ADD COLUMN IF NOT EXISTS template_url TEXT`);

// Activités par jour + quota par jour
await pool.query(`ALTER TABLE event_days ADD COLUMN IF NOT EXISTS schedule TEXT`);
await pool.query(`ALTER TABLE event_days ADD COLUMN IF NOT EXISTS invitation_quota INTEGER DEFAULT 0`);

// Migration : copier le quota global vers les jours existants
await pool.query(`
  UPDATE event_days d
  SET invitation_quota = e.invitation_quota
  FROM events e
  WHERE d.event_id = e.id 
    AND (d.invitation_quota IS NULL OR d.invitation_quota = 0)
    AND e.invitation_quota > 0
`);

// Migration : day_id sur scan_logs (pour les scans legacy)
await pool.query(`
  UPDATE scan_logs sl
  SET day_id = t.day_id
  FROM tickets t
  WHERE sl.ticket_id = t.id 
    AND sl.day_id IS NULL 
    AND t.day_id IS NOT NULL
`);

// Guichet fermé (cash register)
await pool.query(`CREATE TABLE IF NOT EXISTS event_cash_agents (
  id SERIAL PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name VARCHAR(150) NOT NULL,
  password_hash TEXT NOT NULL,
  is_active BOOLEAN DEFAULT true,
  session_token_hash VARCHAR(64),
  session_expires_at TIMESTAMP,
  last_activity_at TIMESTAMP,
  created_by INTEGER REFERENCES admin_users(id),
  created_at TIMESTAMP DEFAULT NOW()
)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cash_agents_event ON event_cash_agents(event_id)`);
    await pool.query(`ALTER TABLE event_cash_agents ADD COLUMN IF NOT EXISTS code VARCHAR(20) UNIQUE`);

// Superviseur (super-agent)
await pool.query(`CREATE TABLE IF NOT EXISTS event_supervisors (
  id SERIAL PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name VARCHAR(150) NOT NULL,
  code VARCHAR(20) UNIQUE NOT NULL,
  is_active BOOLEAN DEFAULT true,
  session_token_hash VARCHAR(64),
  session_expires_at TIMESTAMP,
  last_activity_at TIMESTAMP,
  created_by INTEGER REFERENCES admin_users(id),
  created_at TIMESTAMP DEFAULT NOW()
)`);
await pool.query(`CREATE INDEX IF NOT EXISTS idx_supervisors_event ON event_supervisors(event_id)`);

// Suivi paiement cash
await pool.query(`ALTER TABLE ticket_orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(30) DEFAULT 'kkiapay'`);
await pool.query(`ALTER TABLE ticket_orders ADD COLUMN IF NOT EXISTS cash_agent_id INTEGER REFERENCES event_cash_agents(id) ON DELETE SET NULL`);
await pool.query(`ALTER TABLE ticket_orders ADD COLUMN IF NOT EXISTS cash_reference VARCHAR(30)`);

console.log("✅ Migrations templates par catégorie + guichet + superviseur prêtes");

    // ═══════════════════════════════════════════════════════════════
    // PHASE H — FIN
    // ═══════════════════════════════════════════════════════════════
    console.log("✅ Base de données connectée");
    // ✅ Cleanup des commandes pending expirées (toutes les 5 min)
setInterval(async () => {
  try {
    const res = await pool.query(`
      UPDATE ticket_orders 
      SET status = 'expired' 
      WHERE status = 'pending' 
        AND created_at < NOW() - INTERVAL '20 minutes'
    `);
    if (res.rowCount > 0) console.log(`🧹 ${res.rowCount} commande(s) pending expirée(s)`);
  } catch (e) { console.error('cleanup pending:', e.message); }
}, 5 * 60 * 1000);

console.log("✅ Cron cleanup pending activé (5 min)");

    await pool.query(`CREATE TABLE IF NOT EXISTS purge_logs (id SERIAL PRIMARY KEY, table_name VARCHAR(100), action VARCHAR(20), rows_affected INTEGER, purged_at TIMESTAMP DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS failed_logins (id SERIAL PRIMARY KEY, actor VARCHAR(10) NOT NULL, identifier VARCHAR(255), ip VARCHAR(64), user_agent TEXT, created_at TIMESTAMP DEFAULT NOW())`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_failed_logins_created ON failed_logins(created_at)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS invoices (
      id SERIAL PRIMARY KEY,
      invoice_number VARCHAR(40) UNIQUE NOT NULL,
      pro_id INTEGER,
      client_id INTEGER,
      service_label TEXT NOT NULL,
      amount INTEGER NOT NULL,
      payer_name VARCHAR(255),
      payer_phone VARCHAR(50),
      payer_email VARCHAR(255),
      provider VARCHAR(20),
      transaction_ref VARCHAR(255),
      html TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS access_token VARCHAR(64) UNIQUE`);
    await pool.query(`CREATE SEQUENCE IF NOT EXISTS invoice_seq START 1`);
    await pool.query(`ALTER TABLE ticket_orders ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMP`);
    await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMP`);
    await pool.query(`ALTER TABLE ticket_orders ALTER COLUMN buyer_email DROP NOT NULL`);
    await pool.query(`ALTER TABLE ticket_orders ALTER COLUMN buyer_phone DROP NOT NULL`);
    await pool.query(`ALTER TABLE professional_applications ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP`);
    await pool.query(`ALTER TABLE agencies ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP`);
    await pool.query(`ALTER TABLE reviews ADD COLUMN IF NOT EXISTS rejection_reason TEXT`);
    await pool.query(`UPDATE admin_users SET email = 'contact@trouvemoi.bj' WHERE email = 'admin@trouvemoi.bj' AND role = 'super_admin'`);
    startPurgeCron(pool);
    directRouter.startJobs();
    setInterval(reconcileSaspay, 30 * 1000).unref();
    app.listen(PORT, "0.0.0.0", () => { console.log(`🚀 TrouveMoi démarré sur le port ${PORT}.`); });
  } catch (error) { console.error("❌ Erreur au démarrage :", error); process.exit(1); }
}

startServer();
