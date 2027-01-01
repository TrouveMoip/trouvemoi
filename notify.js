// Cascade de notification : WhatsApp > E-mail > SMS (le SMS est le dernier recours, car le plus coûteux).
// Chaque canal n'est considéré comme réussi que si son résultat contient success === true.
function createNotifier({ sendWhatsApp, sendEmail, sendSMS, whatsappEnabled }) {
  const ok = (r) => !!(r && r.success === true);

  return async function notify({ phone, whatsapp, email, subject, text, html, smsText }) {
    const wa = whatsapp || phone;

    if (wa && whatsappEnabled()) {
      try {
        if (ok(await sendWhatsApp(wa, text))) return { canal: "whatsapp", success: true };
      } catch (e) { console.error("[NOTIFY] WhatsApp:", e.message); }
    }

    if (email) {
      try {
        const body = html || `<p>${String(text).replace(/</g, "&lt;")}</p>`;
        if (ok(await sendEmail(email, subject || "Notification TrouveMoi", body))) return { canal: "email", success: true };
      } catch (e) { console.error("[NOTIFY] Email:", e.message); }
    }

    if (phone) {
      try {
        if (ok(await sendSMS(phone, smsText || text))) return { canal: "sms", success: true };
      } catch (e) { console.error("[NOTIFY] SMS:", e.message); }
    }

    return { canal: null, success: false };
  };
}

module.exports = { createNotifier };
