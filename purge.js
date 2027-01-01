const cron = require("node-cron");

let pool = null;

async function tableExists(name) {
  const r = await pool.query("SELECT to_regclass($1) AS t", ["public." + name]);
  return !!r.rows[0].t;
}

async function step(summary, table, action, sql) {
  const key = `${table}:${action}`;
  try {
    if (!(await tableExists(table))) {
      console.log(`[PURGE] ${table} : table non trouvée, skip`);
      summary[key] = "skip";
      return;
    }
    const r = await pool.query(sql);
    const n = r.rowCount || 0;
    summary[key] = n;
    await pool.query(
      `INSERT INTO purge_logs (table_name, action, rows_affected) VALUES ($1, $2, $3)`,
      [table, action, n]
    );
    console.log(`[PURGE] ${table} ${action} : ${n} ligne(s)`);
  } catch (err) {
    summary[key] = "erreur";
    console.error(`[PURGE] ${table} ${action} :`, err.message);
  }
}

async function ensurePurgeTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS purge_logs (
    id SERIAL PRIMARY KEY,
    table_name VARCHAR(100),
    action VARCHAR(20),
    rows_affected INTEGER,
    purged_at TIMESTAMP DEFAULT NOW()
  )`);
}

async function runDataPurge() {
  const s = {};
  await ensurePurgeTable();

  // Comptes clients inactifs depuis 3 ans, sauf ceux ayant des factures
  await step(s, "client_codes", "DELETE",
    `DELETE FROM client_codes
     WHERE created_at < NOW() - INTERVAL '3 years'
       AND id NOT IN (SELECT DISTINCT client_id FROM invoices WHERE client_id IS NOT NULL)`);

  // Sessions expirées depuis 30 jours
  await step(s, "professional_sessions", "DELETE",
    `DELETE FROM professional_sessions WHERE expires_at < NOW() - INTERVAL '30 days'`);
  await step(s, "admin_sessions", "DELETE",
    `DELETE FROM admin_sessions WHERE expires_at < NOW() - INTERVAL '30 days'`);

  // Codes OTP / récupération : 3 mois
  await step(s, "otp_codes", "DELETE",
    `DELETE FROM otp_codes WHERE expires_at < NOW() - INTERVAL '3 months'`);

  // Connexions échouées : 6 mois ; logs admin : 1 an
  await step(s, "failed_logins", "DELETE",
    `DELETE FROM failed_logins WHERE created_at < NOW() - INTERVAL '6 months'`);
  await step(s, "admin_logs", "DELETE",
    `DELETE FROM admin_logs WHERE created_at < NOW() - INTERVAL '1 year'`);

  // Pros et agences supprimés : 5 ans
  await step(s, "professional_applications", "DELETE",
    `DELETE FROM professional_applications
     WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL '5 years'`);
  await step(s, "agencies", "DELETE",
    `DELETE FROM agencies
     WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL '5 years'`);

  // Avis
  await step(s, "reviews", "ANONYMIZE",
    `UPDATE reviews SET status = 'rejected', rejection_reason = 'Délai de modération dépassé'
     WHERE status = 'pending' AND created_at < NOW() - INTERVAL '6 months'`);
  await step(s, "reviews", "DELETE",
    `DELETE FROM reviews WHERE status = 'rejected' AND created_at < NOW() - INTERVAL '1 year'`);

  // Dons : 10 ans
  await step(s, "global_donations", "DELETE",
    `DELETE FROM global_donations WHERE created_at < NOW() - INTERVAL '10 years'`);

  // Événements privés : invités, billets et scans 1 an après l'événement
  await step(s, "ticket_entries", "DELETE",
    `DELETE FROM ticket_entries WHERE event_id IN
       (SELECT id FROM events WHERE is_private = true AND event_date < NOW() - INTERVAL '1 year')`);
  await step(s, "tickets", "DELETE",
    `DELETE FROM tickets WHERE event_id IN
       (SELECT id FROM events WHERE is_private = true AND event_date < NOW() - INTERVAL '1 year')`);
  await step(s, "ticket_orders", "DELETE",
    `DELETE FROM ticket_orders WHERE event_id IN
       (SELECT id FROM events WHERE is_private = true AND event_date < NOW() - INTERVAL '1 year')`);

  // Événements publics : anonymisation à 3 ans
  await step(s, "ticket_orders", "ANONYMIZE",
    `UPDATE ticket_orders
     SET buyer_name = 'Anonyme', buyer_phone = NULL, buyer_email = NULL, anonymized_at = NOW()
     WHERE anonymized_at IS NULL AND event_id IN
       (SELECT id FROM events WHERE COALESCE(is_private, false) = false AND event_date < NOW() - INTERVAL '3 years')`);
  await step(s, "tickets", "ANONYMIZE",
    `UPDATE tickets SET used_by = 'Anonyme', anonymized_at = NOW()
     WHERE anonymized_at IS NULL AND event_id IN
       (SELECT id FROM events WHERE COALESCE(is_private, false) = false AND event_date < NOW() - INTERVAL '3 years')`);

  // Statuts et journaux de scan : 1 an après l'événement
  await step(s, "scan_logs", "DELETE",
    `DELETE FROM scan_logs WHERE event_id IN
       (SELECT id FROM events WHERE event_date < NOW() - INTERVAL '1 year')`);
  await step(s, "ticket_scans", "DELETE",
    `DELETE FROM ticket_scans WHERE scanned_at < NOW() - INTERVAL '1 year'`);

  // Demandes de droits : 3 ans
  await step(s, "gdpr_requests", "DELETE",
    `DELETE FROM gdpr_requests WHERE created_at < NOW() - INTERVAL '3 years'`);

  // Factures : jamais avant 10 ans
  await step(s, "invoices", "DELETE",
    `DELETE FROM invoices WHERE created_at < NOW() - INTERVAL '10 years'`);

  return s;
}

function startPurgeCron(p) {
  if (p) pool = p;
  cron.schedule("0 3 * * *", async () => {
    const t0 = Date.now();
    console.log("PURGE: début", new Date().toISOString());
    try { await runDataPurge(); } catch (err) { console.error("[PURGE]", err.message); }
    console.log("PURGE: terminé", Date.now() - t0, "ms");
  }, { timezone: "Africa/Porto-Novo" });
  console.log("PURGE: cron démarré (3h du matin)");
}

function setPool(p) { pool = p; }

module.exports = { runDataPurge, startPurgeCron, setPool };
