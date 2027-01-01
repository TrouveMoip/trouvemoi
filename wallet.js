// Prélèvement sur le solde d'un pro : parrainage en priorité, puis solde rechargé.
// À appeler dans une transaction ouverte (client = connexion pg avec BEGIN).
let journalPool = null;
function setJournalPool(p) { journalPool = p; }
function journal(executor, status, proId, amount, description, reference, message) {
  return executor.query(
    `INSERT INTO payment_journal (provider, reference, status, kind, amount, pro_id, message) VALUES ('solde', $1, $2, $3, $4, $5, $6) ON CONFLICT (provider, reference, status) DO NOTHING`,
    [String(reference || ("solde-" + proId + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7))), status, String(description || "").split(" ")[0].slice(0, 30), amount, proId, String(message || description || "").slice(0, 500)]
  ).catch((e) => console.error("Journal solde :", e.message));
}

async function debitWallet(client, proId, amount, description, reference) {
  amount = Math.floor(Number(amount));
  if (!Number.isInteger(amount) || amount <= 0) throw new Error("Montant invalide");

  const cur = await client.query(
    `SELECT COALESCE(recharge_balance, 0) AS recharge, COALESCE(referral_balance, 0) AS referral
     FROM professional_applications WHERE id = $1 FOR UPDATE`,
    [proId]
  );
  if (!cur.rows.length) return { ok: false, reason: "not_found" };

  const recharge = Number(cur.rows[0].recharge);
  const referral = Number(cur.rows[0].referral);
  const total = recharge + referral;
  if (total < amount) {
    if (journalPool) await journal(journalPool, "echec", proId, amount, description, null, "Fonds insuffisants : " + description + " (solde " + total + " F, manque " + (amount - total) + " F)");
    return { ok: false, reason: "insufficient", balance: total, missing: amount - total };
  }

  const fromReferral = Math.min(referral, amount);
  const fromRecharge = amount - fromReferral;

  await client.query(
    `UPDATE professional_applications
     SET referral_balance = COALESCE(referral_balance, 0) - $1,
         recharge_balance = COALESCE(recharge_balance, 0) - $2
     WHERE id = $3`,
    [fromReferral, fromRecharge, proId]
  );
  await client.query(
    `INSERT INTO wallet_transactions (pro_id, type, amount, balance_recharge_after, balance_parrainage_after, description, reference)
     VALUES ($1, 'debit', $2, $3, $4, $5, $6)`,
    [proId, amount, recharge - fromRecharge, referral - fromReferral, description, reference || null]
  );

  await journal(client, "succes", proId, amount, description, reference, description + " (parrainage " + fromReferral + " F, rechargé " + fromRecharge + " F)");
  return {
    ok: true,
    fromReferral,
    fromRecharge,
    rechargeAfter: recharge - fromRecharge,
    referralAfter: referral - fromReferral
  };
}

module.exports = { debitWallet, setJournalPool };
