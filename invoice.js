const crypto = require("crypto");

const COMPANY = {
  name: "ADK Services",
  brand: "TrouveMoi",
  address: "Cotonou, Bénin",
  email: "contact@trouvemoi.bj",
  rccm: "RB/COT/18 A 40963",
  ifu: "0201810443413",
  logoUrl: process.env.INVOICE_LOGO_URL || ""
};

const esc = (v) => String(v == null ? "" : v)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const PROVIDERS = { kkiapay: "Kkiapay", saspay: "Saspay", wallet: "Solde du compte TrouveMoi" };

// Génère la facture HTML complète (A4, styles en ligne uniquement).
function generateInvoiceHtml({ invoiceNumber, date, client = {}, service = {}, paymentRef, provider, company = COMPANY }) {
  const d = date ? new Date(date) : new Date();
  const dateStr = d.toLocaleDateString("fr-FR", { timeZone: "Africa/Porto-Novo" }) + " à " +
    d.toLocaleTimeString("fr-FR", { timeZone: "Africa/Porto-Novo", hour: "2-digit", minute: "2-digit" });
  const amount = Number(service.amount || 0).toLocaleString("fr-FR") + " FCFA";
  const provLabel = PROVIDERS[String(provider || "").toLowerCase()] || esc(provider || "");
  const logo = company.logoUrl
    ? `<img src="${esc(company.logoUrl)}" alt="TrouveMoi" style="height:56px; width:auto; display:block; margin-bottom:10px;">`
    : `<div style="height:56px; width:56px; margin-bottom:10px; border:1px dashed #cbd5e1; border-radius:8px;"></div>`;
  const main = "#1e3a8a";
  const sec = "#6b7280";

  return `<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Facture ${esc(invoiceNumber)}</title>
<style>@page { size: A4; margin: 0; } @media print { body { margin: 0 !important; } }</style></head>
<body style="margin:0; background:#f1f5f9; font-family:system-ui,-apple-system,'Segoe UI',Arial,sans-serif; color:#111827;">
<div style="width:210mm; min-height:297mm; box-sizing:border-box; margin:0 auto; background:#ffffff; padding:18mm 16mm; position:relative;">

  <table style="width:100%; border-collapse:collapse;" role="presentation"><tr>
    <td style="vertical-align:top; width:55%;">
      ${logo}
      <div style="font-size:28px; font-weight:800; color:${main}; line-height:1.1;">${esc(company.brand)}</div>
      <div style="font-size:13px; color:${sec}; margin-top:2px;">Exploité par ${esc(company.name)}</div>
      <div style="font-size:11px; color:${sec}; margin-top:10px; line-height:1.6;">
        ${esc(company.address)}<br>${esc(company.email)}<br>RCCM : ${esc(company.rccm)}<br>IFU : ${esc(company.ifu)}
      </div>
    </td>
    <td style="vertical-align:top; text-align:right;">
      <div style="font-size:44px; font-weight:900; color:${main}; letter-spacing:2px; line-height:1;">FACTURE</div>
      <div style="font-size:14px; color:#111827; margin-top:12px; font-weight:600;">N° ${esc(invoiceNumber)}</div>
      <div style="font-size:12px; color:${sec}; margin-top:4px;">Émise le ${esc(dateStr)}</div>
    </td>
  </tr></table>

  <div style="height:3px; background:${main}; margin:22px 0 26px;"></div>

  <div style="margin-bottom:28px;">
    <div style="font-size:11px; text-transform:uppercase; letter-spacing:1.5px; color:${sec}; margin-bottom:6px;">Facturé à</div>
    <div style="font-size:16px; font-weight:700;">${esc(client.name || "Client")}</div>
    ${client.phone ? `<div style="font-size:13px; color:#374151; margin-top:3px;">Tél : ${esc(client.phone)}</div>` : ""}
    ${client.email ? `<div style="font-size:13px; color:#374151; margin-top:2px;">Email : ${esc(client.email)}</div>` : ""}
  </div>

  <table style="width:100%; border-collapse:collapse; font-size:14px;">
    <thead><tr>
      <th style="background:${main}; color:#ffffff; text-align:left; padding:12px 14px; font-weight:600;">Description</th>
      <th style="background:${main}; color:#ffffff; text-align:right; padding:12px 14px; font-weight:600; width:150px;">Montant</th>
    </tr></thead>
    <tbody><tr>
      <td style="padding:16px 14px; border-bottom:1px solid #e5e7eb;">${esc(service.label)}</td>
      <td style="padding:16px 14px; border-bottom:1px solid #e5e7eb; text-align:right; font-weight:600;">${esc(amount)}</td>
    </tr></tbody>
  </table>

  <div style="margin:24px 0 0 auto; width:300px; border:2px solid ${main}; border-radius:10px; padding:14px 18px; text-align:right;">
    <div style="font-size:12px; font-weight:700; color:${sec}; letter-spacing:1.5px;">TOTAL À PAYER</div>
    <div style="font-size:32px; font-weight:900; color:${main}; margin-top:4px;">${esc(amount)}</div>
  </div>

  <div style="margin-top:32px; background:#f8fafc; border:1px solid #e5e7eb; border-radius:10px; padding:14px 18px;">
    <div style="font-size:11px; text-transform:uppercase; letter-spacing:1.5px; color:${sec};">Référence de paiement</div>
    <div style="font-family:ui-monospace,Menlo,Consolas,monospace; font-size:14px; font-weight:700; margin-top:4px; word-break:break-all;">${esc(paymentRef || "-")}</div>
    <div style="font-size:12px; color:${sec}; margin-top:6px;">Paiement traité par ${provLabel}</div>
  </div>

  <table style="width:100%; border-collapse:collapse; position:absolute; left:16mm; right:16mm; bottom:14mm; width:calc(100% - 32mm);" role="presentation"><tr>
    <td style="vertical-align:bottom; border-top:1px solid #e5e7eb; padding-top:12px;">
      <div style="font-size:13px; font-weight:800; color:${main};">${esc(company.name)}</div>
      <div style="font-size:9px; color:${sec}; margin-top:4px;">RCCM : ${esc(company.rccm)} — IFU : ${esc(company.ifu)}</div>
    </td>
    <td style="vertical-align:bottom; text-align:right; border-top:1px solid #e5e7eb; padding-top:12px; font-size:12px; color:${sec};">Merci de votre confiance — trouvemoi.bj</td>
  </tr></table>
</div></body></html>`;
}

// Crée, conserve et envoie la facture. Ne lève jamais d'exception : un échec de facturation ne doit pas annuler un paiement.
async function createInvoice(pool, notify, data, appUrl) {
  try {
    const {
      proId = null, clientId = null, serviceLabel, amount, payerName, payerPhone, payerEmail,
      provider, transactionRef, whatsapp
    } = data;
    if (!serviceLabel || !Number.isFinite(Number(amount))) return null;

    if (transactionRef) {
      const dup = await pool.query(`SELECT id FROM invoices WHERE transaction_ref = $1 AND service_label = $2 LIMIT 1`, [transactionRef, serviceLabel]);
      if (dup.rows.length) return null;
    }

    const seq = await pool.query(`SELECT nextval('invoice_seq') AS n`);
    const now = new Date();
    const invoiceNumber = `FAC-${now.getFullYear()}-${String(seq.rows[0].n).padStart(6, "0")}`;
    const token = crypto.randomBytes(24).toString("hex");
    const html = generateInvoiceHtml({
      invoiceNumber, date: now,
      client: { name: payerName, phone: payerPhone, email: payerEmail },
      service: { label: serviceLabel, amount }, paymentRef: transactionRef, provider
    });

    await pool.query(
      `INSERT INTO invoices (invoice_number, pro_id, client_id, service_label, amount, payer_name, payer_phone, payer_email, provider, transaction_ref, html, access_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [invoiceNumber, proId, clientId, serviceLabel, Math.floor(Number(amount)), payerName || null, payerPhone || null, payerEmail || null, provider || null, transactionRef || null, html, token]
    );

    const link = `${appUrl || ""}/facture/${token}`;
    const text = `TrouveMoi : nous accusons réception de votre commande (${serviceLabel}, ${Number(amount).toLocaleString("fr-FR")} FCFA). Votre facture ${invoiceNumber} : ${link}`;
    const emailHtml = `<p>Bonjour ${esc(payerName || "")},</p>
      <p>Nous accusons réception de votre commande : <strong>${esc(serviceLabel)}</strong> — <strong>${Number(amount).toLocaleString("fr-FR")} FCFA</strong>.</p>
      <p>Votre facture n° <strong>${esc(invoiceNumber)}</strong> est disponible ici : <a href="${esc(link)}">${esc(link)}</a></p>
      <hr style="border:none; border-top:1px solid #e5e7eb;">${html}`;

    await notify({
      phone: payerPhone, whatsapp, email: payerEmail,
      subject: `Accusé de réception et facture ${invoiceNumber}`,
      text, html: emailHtml, smsText: text
    });
    return { invoiceNumber, token };
  } catch (e) {
    console.error("[FACTURE] Erreur :", e.message);
    return null;
  }
}

module.exports = { generateInvoiceHtml, createInvoice, COMPANY };
