const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');

module.exports = function(pool, page, escapeHtml, requireAdmin, verifyCsrf, getCsrf, logAdminAction, verifyKkiapayTransaction, takeRateLimit, APP_URL, upload, uploadToCloudinary, sendSMS, sendEmailInfobip) {
const router = express.Router();
  const e = escapeHtml; 
  const MAX_QTY = 10;
  const HOLD_MINUTES = 20;
  const ORGANIZER_GRACE_HOURS = 48;
  const AGENT_ONLINE_SECONDS = 60;

  const fmtDate = (d) => new Date(d).toLocaleString('fr-FR', { timeZone: 'Africa/Porto-Novo', dateStyle: 'full', timeStyle: 'short' });
  const fmtMoney = (n) => Number(n || 0).toLocaleString('fr-FR') + ' FCFA';
  const newCode = (bytes) => crypto.randomBytes(bytes).toString('hex').toUpperCase();
  const clientIp = (req) => String(req.ip || req.headers['x-forwarded-for'] || 'x');
  const noStore = (res) => { res.set('Cache-Control', 'no-store'); res.set('X-Robots-Tag', 'noindex, nofollow'); };
  const evImg = (url, w) => String(url || '').replace('/upload/', `/upload/f_auto,q_auto,w_${w}/`);
  const adminBack = `<p><a href="/admin/dashboard">← Dashboard admin</a> · <a href="/admin/billetterie">🎟️ Billetterie</a> · <a href="/admin/scanner">📷 Scanner</a></p>`;

  function requireSuperAdmin(req, res, next) {
    if (req.adminSession?.role !== 'super_admin') {
      return res.status(403).send(page("Accès refusé", "<section class='card'><h2>Accès refusé</h2><p>Réservé au Super Administrateur.</p></section>", null));
    }
    next();
  }

  async function soldCount(client, eventId) {
    const r = await client.query(
      `SELECT COALESCE(SUM(quantity),0)::int AS n FROM ticket_orders
       WHERE event_id = $1 AND (status = 'paid' OR (status = 'pending' AND created_at > NOW() - INTERVAL '${HOLD_MINUTES} minutes'))`, [eventId]);
    return r.rows[0].n;
  }

  // Marque la commande payée et crée les billets (idempotent, transaction unique)
  async function finalizeOrder(order, transactionId) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['ticket-order-' + order.id]);
      const cur = await client.query(`SELECT * FROM ticket_orders WHERE id = $1 FOR UPDATE`, [order.id]);
      if (cur.rows[0].status === 'paid') { await client.query('COMMIT'); return { ok: true, already: true }; }
      const claimed = await client.query(
        `INSERT INTO used_transactions (transaction_id, purpose, ref_id) VALUES ($1, 'ticket', $2) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`,
        [String(transactionId), order.id]);
      if (!claimed.rows.length) { await client.query('ROLLBACK'); return { ok: false, reason: 'used' }; }
      await client.query(`UPDATE ticket_orders SET status = 'paid', transaction_id = $1, paid_at = NOW() WHERE id = $2`, [String(transactionId), order.id]);
      if (order.category_id) {
        await client.query(
          `UPDATE ticket_categories SET quantity_sold = quantity_sold + $1 WHERE id = $2`,
          [order.quantity, order.category_id]
        );
      }
      for (let i = 0; i < order.quantity; i++) {
        await client.query(
          `INSERT INTO tickets (order_id, event_id, ticket_code, category_id) VALUES ($1, $2, $3, $4)`,
          [order.id, order.event_id, 'TM-' + newCode(10), order.category_id || null]
        );
      }
      await client.query('COMMIT');
      return { ok: true };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('finalizeOrder error:', err.message);
      return { ok: false, reason: 'error' };
    } finally { client.release(); }
  }

  const msgPage = (title, body) => page(title, `<section class="card" style="max-width:560px;margin:30px auto;text-align:center;"><h2>${e(title)}</h2>${body}<p><a class="button" href="/billetterie">Voir la billetterie</a></p></section>`, null);

  // ==========================================
  // PUBLIC : liste et achat
  // ==========================================
  router.get('/billetterie', async (req, res) => {
    try {
      const r = await pool.query(`SELECT * FROM events WHERE status = 'published' AND event_date > NOW() - INTERVAL '6 hours' AND COALESCE(is_private, false) = false ORDER BY event_date ASC`);
      const cards = r.rows.map(ev => `
        <article class="card" style="margin-bottom:14px;">
          ${ev.image_url ? `<img src="${e(evImg(ev.image_url, 700))}" alt="${e(ev.name)}" loading="lazy" style="width:100%;max-height:300px;object-fit:cover;border-radius:10px;margin-bottom:10px;">` : ''}
          <h3 style="margin:0 0 6px;">${e(ev.name)}</h3>
          <p style="margin:0 0 4px;">📅 ${e(fmtDate(ev.event_date))}</p>
          <p style="margin:0 0 10px;">📍 ${e(ev.venue)} · 🎟️ <strong>${e(fmtMoney(ev.ticket_price))}</strong></p>
          <a class="button" href="/billetterie/${ev.id}">Acheter mon billet</a>
        </article>`).join('') || `<p>Aucun événement à venir pour le moment.</p>`;
      res.send(page("Événements", `<section style="max-width:720px;margin:0 auto;"><h1>🎟️ Événements</h1>${cards}<p><a href="/mes-billets">Retrouver mes billets</a></p></section>`, null, { canonical: '/billetterie' }));
    } catch (err) { console.error(err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); }
  });

  router.get('/billetterie/:id(\\d+)', async (req, res) => {
  try {
    const r = await pool.query(`
  SELECT * FROM events 
  WHERE id = $1 
    AND status = 'published' 
    AND (
      COALESCE(is_private, false) = false 
      OR (is_private = true AND is_public_visible = true)
    )
`, [req.params.id]);
    const ev = r.rows[0];
    if (!ev) return res.status(404).send(msgPage('Événement introuvable', '<p>Cet événement n\'existe pas ou n\'est plus en vente.</p>'));
     // 📊 Compter la vue (1 vue par visiteur par jour)
try {
  const visitorId = (() => {
    // Récupérer ou créer un visitor_id
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.match(/tm_visitor_id=([^;]+)/);
    if (match) return match[1];
    return 'anon_' + crypto.randomBytes(8).toString('hex');
  })();
  
  // Vérifier si ce visiteur n'a pas déjà vu cet événement aujourd'hui
  const existing = await pool.query(
    `SELECT 1 FROM event_views WHERE event_id = $1 AND visitor_id = $2 AND view_date = CURRENT_DATE`,
    [ev.id, visitorId]
  );
  
  if (!existing.rows.length) {
    await pool.query(
      `INSERT INTO event_views (event_id, visitor_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [ev.id, visitorId]
    );
    await pool.query(`UPDATE events SET view_count = COALESCE(view_count, 0) + 1 WHERE id = $1`, [ev.id]);
  }
} catch (e) {
  console.error('Erreur tracking vue:', e.message);
}
    const cats = await pool.query(
      `SELECT id, name, price, quantity_total, quantity_sold, color, description
       FROM ticket_categories WHERE event_id = $1 ORDER BY display_order, id`, [ev.id]
    );

    // Calcul des places restantes globales (si pas de catégories, on utilise la capacité de l'événement)
    let remainingTotal;
    if (cats.rows.length > 0) {
      remainingTotal = cats.rows.reduce((sum, c) => sum + (c.quantity_total - c.quantity_sold), 0);
    } else {
      remainingTotal = ev.capacity - await soldCount(pool, ev.id);
    }

    const err = req.query.err ? `<p style="color:#b91c1c;font-weight:bold;">${e(String(req.query.err).slice(0, 200))}</p>` : '';
    const success = req.query.success ? `<p style="color:#065f46;font-weight:bold;background:#f0fdf4;padding:10px;border-radius:8px;">✅ ${e(String(req.query.success).slice(0, 200))}</p>` : '';

    // Construction des blocs de catégories avec barre de progression
    let categoriesHtml = '';
    if (cats.rows.length > 0) {
      categoriesHtml = cats.rows.map(cat => {
        const sold = cat.quantity_sold;
        const total = cat.quantity_total;
        const remaining = Math.max(total - sold, 0);
        const percent = total > 0 ? Math.round((sold / total) * 100) : 0;
        const isSoldOut = remaining <= 0;
        
        return `
          <div style="border:2px solid ${e(cat.color)}; border-radius:12px; padding:15px; margin-bottom:12px; background:${isSoldOut ? '#f3f4f6' : 'white'};">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <strong style="font-size:18px; color:${e(cat.color)};">${e(cat.name)}</strong>
              <strong style="font-size:18px;">${e(fmtMoney(cat.price))}</strong>
            </div>
            ${cat.description ? `<p style="font-size:13px; color:#64748b; margin:4px 0;">${e(cat.description)}</p>` : ''}
            
            <!-- Barre de progression -->
            <div style="background:#e2e8f0; border-radius:20px; height:14px; overflow:hidden; margin:10px 0;">
              <div style="width:${percent}%; height:100%; background:linear-gradient(90deg, #10b981, #059669); border-radius:20px; transition:width 0.5s;"></div>
            </div>
            <p style="font-size:13px; color:#475569; margin:5px 0;">
              <strong style="color:#10b981;">${percent}%</strong> vendus · 
              ${isSoldOut ? '<strong style="color:#ef4444;">🚫 Complet</strong>' : `<strong>${remaining}</strong> place(s) restante(s)`}
            </p>
            
            ${!isSoldOut ? `
              <button type="button" onclick="selectCategory(${cat.id}, '${e(cat.name)}', ${cat.price})" style="width:100%; padding:12px; background:${e(cat.color)}; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer; margin-top:8px;">
                Choisir cette catégorie
              </button>
            ` : ''}
          </div>
        `;
      }).join('');
    }

    // Formulaire d'achat (caché au début, s'affiche après choix de catégorie)
    const form = remainingTotal <= 0 ? `<p style="color:#b91c1c;font-weight:bold;">🚫 Complet</p>` : `
      <div id="purchaseForm" style="display:none; margin-top:20px; padding:20px; background:#f8fafc; border-radius:12px;">
        <h3 id="selectedCategoryLabel" style="margin-top:0;"></h3>
        <form method="POST" action="/billetterie/${ev.id}/commander">
          <input type="hidden" name="category_id" id="category_id_input" value="">
          <label>Nom complet</label><input name="buyer_name" required maxlength="100" autocomplete="name">
          <label>Téléphone</label><input name="buyer_phone" required maxlength="20" inputmode="tel" autocomplete="tel">
          <label>Email (pour retrouver vos billets)</label><input name="buyer_email" type="email" required maxlength="120" autocomplete="email">
          <label>Nombre de billets (max ${MAX_QTY})</label><input name="quantity" type="number" min="1" max="${MAX_QTY}" value="1" required>
          <button class="button" type="submit" style="margin-top:12px;">Continuer vers le paiement</button>
        </form>
      </div>
    `;

    res.send(page(ev.name, `<section class="card" style="max-width:560px;margin:20px auto;">
      ${ev.image_url ? `<img src="${e(evImg(ev.image_url, 900))}" alt="${e(ev.name)}" style="width:100%;max-height:360px;object-fit:cover;border-radius:10px;margin-bottom:12px;">` : ''}
      <h1 style="margin-top:0;">${e(ev.name)}</h1>
      ${ev.postponed_to ? `
  <div style="background:#fef3c7; border:2px solid #f59e0b; padding:15px; border-radius:12px; margin:15px 0; text-align:center;">
    <p style="margin:0; font-size:16px; font-weight:bold; color:#92400e;">
      ⚠️ Événement reporté au <strong>${e(fmtDate(ev.postponed_to))}</strong>
    </p>
    <p style="margin:8px 0 0; font-size:14px; color:#92400e;">
      Les billets restent valides. Aucun remboursement n'est nécessaire.
    </p>
    ${ev.postpone_message ? `<p style="margin:8px 0 0; font-size:13px; color:#78350f; font-style:italic;">"${e(ev.postpone_message)}"</p>` : ''}
  </div>
` : ''}
      <p>📅 ${e(fmtDate(ev.event_date))}</p><p>📍 ${e(ev.venue)}</p>
      ${ev.description ? `<p>${e(ev.description).replace(/\n/g, '<br>')}</p>` : ''}
      
      ${categoriesHtml ? `<h3>🎟️ Choisissez votre catégorie</h3>${categoriesHtml}` : `<p>🎟️ Prix : <strong>${e(fmtMoney(ev.ticket_price))}</strong> / billet · Places restantes : <strong>${Math.max(remainingTotal, 0)}</strong></p>`}
      
      ${err}
     ${ev.is_private && ev.is_public_visible ? `
  <div style="background:#f0f9ff; border:2px solid #0ea5e9; padding:20px; border-radius:12px; margin:20px 0;">
    <div style="text-align:center;">
      <div style="font-size:40px; margin-bottom:10px;">💌</div>
      <h3 style="margin:0 0 10px; color:#0c4a6e;">Événement sur invitation</h3>
      <p style="font-size:14px; color:#475569; margin-bottom:15px;">
        Cet événement est privé. Pour recevoir une invitation, veuillez contacter l'organisateur.
      </p>
    </div>
    
    ${ev.contact_mode === 'form' ? `
      <form method="POST" action="/billetterie/${ev.id}/demande-invitation" style="background:white; padding:20px; border-radius:12px;">
        <h4 style="margin-top:0;">Demander une invitation</h4>
        <label style="font-size:13px;font-weight:bold;">Votre nom *</label>
        <input name="name" required maxlength="150" placeholder="Ex: Jean Dupont" style="width:100%;padding:12px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:10px;">
        <label style="font-size:13px;font-weight:bold;">Votre téléphone *</label>
        <input name="phone" required maxlength="20" pattern="01[0-9]{8}" placeholder="01XXXXXXXX" style="width:100%;padding:12px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:10px;">
        <label style="font-size:13px;font-weight:bold;">Message (optionnel)</label>
        <textarea name="message" rows="3" maxlength="500" placeholder="Expliquez pourquoi vous souhaitez participer..." style="width:100%;padding:12px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:10px;"></textarea>
        <button type="submit" class="button" style="width:100%; background:#0ea5e9;">📩 Envoyer ma demande</button>
      </form>
    ` : ev.contact_whatsapp ? `
      <div style="text-align:center;">
        <a href="https://wa.me/${ev.contact_whatsapp.replace(/[^0-9]/g, '')}?text=${encodeURIComponent('Bonjour, je souhaite recevoir une invitation pour : ' + ev.name)}" target="_blank" class="button whatsapp" style="display:inline-block; background:#25d366; color:white; text-decoration:none; padding:14px 28px; border-radius:10px; font-weight:bold;">
          💬 Contacter l'organisateur sur WhatsApp
        </a>
      </div>
    ` : '<p style="text-align:center; color:#64748b; font-size:13px;">Contact : veuillez contacter l\'organisateur directement.</p>'}
  </div>
 ` : `${err}${success}${form}`}
    </section>
    
    <script>
      function selectCategory(id, name, price) {
        document.getElementById('category_id_input').value = id;
        document.getElementById('selectedCategoryLabel').innerHTML = '🎟️ Catégorie sélectionnée : <strong>' + name + '</strong> — ' + price.toLocaleString('fr-FR') + ' FCFA';
        document.getElementById('purchaseForm').style.display = 'block';
        document.getElementById('purchaseForm').scrollIntoView({ behavior: 'smooth' });
      }
    </script>
    `, null, { canonical: '/billetterie/' + ev.id }));
  } catch (err) { console.error(err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); }
});

  // --- RÉCEPTION DEMANDE D'INVITATION (par formulaire) ---
router.post('/billetterie/:id(\\d+)/demande-invitation', async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const name = String(req.body.name || '').trim().slice(0, 150);
  const phone = String(req.body.phone || '').replace(/[^\d]/g, '').slice(0, 20);
  const message = String(req.body.message || '').trim().slice(0, 500);
  
  if (name.length < 2 || !/^01[0-9]{8}$/.test(phone)) {
    return res.redirect(303, '/billetterie/' + eventId + '?err=' + encodeURIComponent('Informations invalides'));
  }
  
  const evRes = await pool.query(`SELECT * FROM events WHERE id = $1 AND is_private = true AND is_public_visible = true AND contact_mode = 'form'`, [eventId]);
  const ev = evRes.rows[0];
  if (!ev) return res.redirect(303, '/billetterie/' + eventId + '?err=' + encodeURIComponent('Événement introuvable'));
  
  // Envoyer email à l'organisateur
  if (ev.contact_email) {
    try {
      const html = `
        <h2>💌 Nouvelle demande d'invitation</h2>
        <p><strong>Événement :</strong> ${ev.name}</p>
        <p><strong>Nom :</strong> ${name}</p>
        <p><strong>Téléphone :</strong> ${phone}</p>
        ${message ? `<p><strong>Message :</strong> ${message}</p>` : ''}
        <hr>
        <p style="color:#64748b;font-size:13px;">Pour envoyer une invitation à cette personne, utilisez votre lien d'organisation : <a href="${process.env.APP_URL || 'https://trouvemoi.bj'}/organisateur/${ev.organizer_token}">Espace organisateur</a></p>
      `;
      await sendEmailInfobip(ev.contact_email, `💌 Demande d'invitation - ${ev.name}`, html);
    } catch (e) {
      console.error("Erreur envoi demande invitation:", e);
    }
  }
  
  res.redirect(303, '/billetterie/' + eventId + '?success=' + encodeURIComponent('Votre demande a été envoyée. L\'organisateur vous contactera bientôt.'));
});
  // --- COMMANDER (avec blocage si événement privé) ---
router.post('/billetterie/:id(\\d+)/commander', async (req, res) => {
  const back = (m) => res.redirect(303, `/billetterie/${req.params.id}?err=${encodeURIComponent(m)}`);
  if (!(await takeRateLimit('ticket_order_' + clientIp(req), 8, 15 * 60 * 1000))) return back('Trop de tentatives. Réessayez dans quelques minutes.');
  
  const name = String(req.body.buyer_name || '').trim().slice(0, 100);
  const phone = String(req.body.buyer_phone || '').replace(/[^\d+]/g, '').slice(0, 20);
  const email = String(req.body.buyer_email || '').trim().toLowerCase().slice(0, 120);
  const qty = parseInt(req.body.quantity, 10);
  const categoryId = req.body.category_id ? parseInt(req.body.category_id, 10) : null;
  
  if (name.length < 2 || phone.length < 8 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return back('Vérifiez vos informations.');
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return back(`Quantité invalide (1 à ${MAX_QTY}).`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['ticket-event-' + req.params.id]);
    
    // ✅ CORRECTION : bloquer les événements privés
    const r = await client.query(
      `SELECT * FROM events WHERE id = $1 AND status = 'published' AND event_date > NOW() AND COALESCE(is_private, false) = false`,
      [req.params.id]
    );
    const ev = r.rows[0];
    if (!ev) { await client.query('ROLLBACK'); return back('Événement indisponible.'); }
    if (ev.is_private) { await client.query('ROLLBACK'); return back('Cet événement est privé. Il faut une invitation pour s\'inscrire.'); }

    let categoryPrice = ev.ticket_price;
    
    if (categoryId) {
      const cat = await client.query(
        `SELECT * FROM ticket_categories WHERE id = $1 AND event_id = $2 FOR UPDATE`,
        [categoryId, ev.id]
      );
      if (!cat.rows.length) { await client.query('ROLLBACK'); return back('Catégorie invalide.'); }
      const c = cat.rows[0];
      const remainingInCat = c.quantity_total - c.quantity_sold;
      if (remainingInCat < qty) { await client.query('ROLLBACK'); return back(`Pas assez de places dans "${c.name}" (reste ${remainingInCat}).`); }
      categoryPrice = c.price;
    } else {
      // Si aucune catégorie choisie, vérifier qu'il n'y a pas de catégories
      const catCheck = await client.query(`SELECT COUNT(*) FROM ticket_categories WHERE event_id = $1`, [ev.id]);
      if (Number(catCheck.rows[0].count) > 0) { await client.query('ROLLBACK'); return back('Veuillez choisir une catégorie.'); }
      // Sinon, vérifier la capacité globale
      if (ev.capacity - await soldCount(client, ev.id) < qty) { await client.query('ROLLBACK'); return back('Pas assez de places disponibles.'); }
    }

    const code = newCode(4);
    await client.query(
      `INSERT INTO ticket_orders (order_code, event_id, buyer_name, buyer_email, buyer_phone, quantity, amount, access_token, category_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [code, ev.id, name, email, phone, qty, categoryPrice * qty, newCode(24), categoryId]
    );
    await client.query('COMMIT');
    res.redirect(303, '/billetterie/paiement/' + code);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err); back('Erreur, réessayez.');
  } finally { client.release(); }
});

  router.get('/billetterie/paiement/:code', async (req, res) => {
    noStore(res);
    try {
      const r = await pool.query(`SELECT o.*, ev.name AS event_name FROM ticket_orders o JOIN events ev ON ev.id = o.event_id WHERE o.order_code = $1`, [String(req.params.code).toUpperCase()]);
      const o = r.rows[0];
      if (!o) return res.status(404).send(msgPage('Commande introuvable', ''));
      if (o.status === 'paid') return res.redirect(303, '/mes-billets/' + o.access_token);
      res.send(page("Paiement", `<section class="card" style="max-width:560px;margin:30px auto;text-align:center;">
        <h2>Paiement de vos billets</h2>
        <p><strong>${e(o.event_name)}</strong></p>
        <p>${o.quantity} billet(s) · Total : <strong>${e(fmtMoney(o.amount))}</strong></p>
        <p>Commande n° <strong>${e(o.order_code)}</strong></p>
        <button class="button" id="payBtn" type="button">Payer maintenant</button>
        <p style="font-size:13px;color:#6b7280;">Après le paiement, vous recevrez un lien personnel contenant vos billets (QR codes). Gardez-le précieusement.</p>
        </section>
        <script src="https://cdn.kkiapay.me/k.js"></script>
        <script>
          var code = ${JSON.stringify(o.order_code)};
          function pay() {
            openKkiapayWidget({ amount: ${Number(o.amount)}, api_key: ${JSON.stringify(process.env.KKIAPAY_PUBLIC_KEY || '')}, sandbox: ${process.env.KKIAPAY_SANDBOX === 'true'}, data: code, phone: ${JSON.stringify(o.buyer_phone)}, name: ${JSON.stringify(o.buyer_name)}, email: ${JSON.stringify(o.buyer_email)} });
          }
          document.getElementById('payBtn').addEventListener('click', pay);
          addSuccessListener(function(r) { location.href = '/billetterie/verifier?order=' + encodeURIComponent(code) + '&transaction_id=' + encodeURIComponent(r.transactionId); });
        </script>`, null));
    } catch (err) { console.error(err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); }
  });

  router.get('/billetterie/verifier', async (req, res) => {
    noStore(res);
    try {
      if (!(await takeRateLimit('ticket_verify_' + clientIp(req), 20, 15 * 60 * 1000))) return res.status(429).send(msgPage('Trop de tentatives', '<p>Réessayez dans quelques minutes.</p>'));
      const code = String(req.query.order || '').toUpperCase();
      const tid = String(req.query.transaction_id || '').trim();
      if (!code || !tid || tid.length > 100) return res.status(400).send(msgPage('Requête invalide', ''));
      const r = await pool.query(`SELECT * FROM ticket_orders WHERE order_code = $1`, [code]);
      const order = r.rows[0];
      if (!order) return res.status(404).send(msgPage('Commande introuvable', ''));
      if (order.status === 'paid') return res.redirect(303, '/mes-billets/' + order.access_token);
      // ✅ On passe order.amount en 2ᵉ argument (avec la nouvelle signature côté server.js)
      const v = await verifyKkiapayTransaction(tid, order.amount);
      if (!v.success) return res.status(402).send(msgPage('Paiement non confirmé', `<p>Nous n'avons pas pu confirmer votre paiement. Si vous avez été débité, contactez-nous avec votre numéro de commande <strong>${e(order.order_code)}</strong> et l'identifiant de transaction <strong>${e(tid)}</strong>.</p>`));
      const f = await finalizeOrder(order, tid);
      if (!f.ok) return res.status(409).send(msgPage('Transaction déjà utilisée', `<p>Contactez-nous avec la commande <strong>${e(order.order_code)}</strong>.</p>`));
      res.redirect(303, '/mes-billets/' + order.access_token);
    } catch (err) { console.error(err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue. Contactez-nous avec votre numéro de commande.</p>')); }
  });

  // ==========================================
  // PUBLIC : mes billets (lien personnel)
  // ==========================================
  router.get('/mes-billets', (req, res) => {
    const err = req.query.err ? `<p style="color:#b91c1c;">${e(String(req.query.err).slice(0, 150))}</p>` : '';
    res.send(page("Retrouver mes billets", `<section class="card" style="max-width:460px;margin:30px auto;"><h2>Retrouver mes billets</h2>${err}
      <form method="POST" action="/mes-billets/retrouver">
        <label>Numéro de commande</label><input name="order_code" required maxlength="20">
        <label>Email utilisé à l'achat</label><input name="email" type="email" required maxlength="120">
        <button class="button" type="submit" style="margin-top:12px;">Afficher mes billets</button>
      </form></section>`, null));
  });

  router.post('/mes-billets/retrouver', async (req, res) => {
    const fail = (m) => res.redirect(303, '/mes-billets?err=' + encodeURIComponent(m));
    if (!(await takeRateLimit('ticket_find_' + clientIp(req), 8, 15 * 60 * 1000))) return fail('Trop de tentatives, réessayez plus tard.');
    const r = await pool.query(`SELECT access_token FROM ticket_orders WHERE order_code = $1 AND LOWER(buyer_email) = $2 AND status = 'paid'`,
      [String(req.body.order_code || '').trim().toUpperCase(), String(req.body.email || '').trim().toLowerCase()]);
    if (!r.rows.length) return fail('Aucune commande payée trouvée avec ces informations.');
    res.redirect(303, '/mes-billets/' + r.rows[0].access_token);
  });

  router.get('/mes-billets/:token', async (req, res) => {
    noStore(res);
    try {
      const token = String(req.params.token);
      if (!/^[A-F0-9]{48}$/.test(token)) return res.status(404).send(msgPage('Lien invalide', ''));
      const r = await pool.query(`SELECT o.*, ev.name AS event_name, ev.event_date, ev.venue, ev.ticket_template_url 
  FROM ticket_orders o JOIN events ev ON ev.id = o.event_id 
  WHERE o.access_token = $1 AND o.status = 'paid'`, [token]);
      const o = r.rows[0];
      if (!o) return res.status(404).send(msgPage('Lien invalide', '<p>Aucune commande payée pour ce lien.</p>'));
      const t = await pool.query(`SELECT * FROM tickets WHERE order_id = $1 ORDER BY id`, [o.id]);
      const items = [];
      let n = 0;
      for (const tk of t.rows) {
  n++;
  const qr = await QRCode.toDataURL(tk.ticket_code, { width: 280, margin: 2, errorCorrectionLevel: 'M' });
  const revoked = tk.is_revoked;
  const used = tk.status === 'used';
  
  // Récupérer la catégorie si applicable
  let categoryName = 'Standard';
  if (tk.category_id) {
    const catRes = await pool.query(`SELECT name FROM ticket_categories WHERE id = $1`, [tk.category_id]);
    if (catRes.rows.length) categoryName = catRes.rows[0].name;
  }
  const typeAcces = o.order_type === 'invitation' ? 'Sur invitation' : categoryName;
  
  // Si un template est configuré, on utilise la version stylisée
  // ✅ CORRECTION : o.ticket_template_url (pas ev.ticket_template_url)
  if (o.ticket_template_url) {
    items.push(`
      <div id="ticket-${n}" style="position:relative; width:100%; max-width:600px; margin:0 auto 16px; aspect-ratio:3/2; ${used || revoked ? 'opacity:0.55;' : ''}">
        <img src="${e(evImg(o.ticket_template_url, 1536))}" alt="Ticket" style="width:100%; height:100%; border-radius:8px; display:block;">
        
        <!-- Case 1: Nom (top 16%, right 12%, width 22%, height 6%) -->
        <div style="position:absolute; top:16.5%; right:13%; width:21%; height:5.5%; display:flex; align-items:center; justify-content:center; font-size:13px; font-weight:bold; color:#0f172a; padding:0 4px; text-align:center; overflow:hidden;">
          ${e(o.buyer_name)}
        </div>
        
        <!-- Case 2: Code (top 30%, right 12%, width 22%, height 6%) -->
        <div style="position:absolute; top:30.5%; right:13%; width:21%; height:5.5%; display:flex; align-items:center; justify-content:center; font-size:12px; font-weight:bold; font-family:monospace; color:#0f172a; overflow:hidden;">
          ${e(tk.ticket_code)}
        </div>
        
        <!-- Case 3: Type d'accès (top 45%, right 12%, width 22%, height 6%) -->
        <div style="position:absolute; top:45%; right:13%; width:21%; height:5.5%; display:flex; align-items:center; justify-content:center; font-size:13px; font-weight:bold; color:#0f172a; overflow:hidden;">
          ${e(typeAcces)}
        </div>
        
        <!-- Case 4: QR code (bottom right) -->
        <div style="position:absolute; bottom:8%; right:12%; width:22%; aspect-ratio:1; display:flex; align-items:center; justify-content:center;">
          <img src="${qr}" alt="QR" style="width:100%; height:100%; object-fit:contain;">
        </div>
        
        ${revoked ? '<div style="position:absolute; top:50%; left:50%; transform:translate(-50%,-50%) rotate(-15deg); background:#dc2626; color:white; padding:8px 20px; font-size:20px; font-weight:bold; border-radius:8px;">RÉVOQUÉ</div>' : ''}
        ${used ? '<div style="position:absolute; top:50%; left:50%; transform:translate(-50%,-50%) rotate(-15deg); background:#64748b; color:white; padding:8px 20px; font-size:20px; font-weight:bold; border-radius:8px;">DÉJÀ UTILISÉ</div>' : ''}
      </div>
      
      <div style="text-align:center; margin-bottom:24px;">
        <p style="margin:6px 0; font-family:monospace; font-size:12px; color:#64748b;">${e(tk.ticket_code)}</p>
        <p style="margin:0; font-weight:bold; color:${revoked ? '#dc2626' : used ? '#b91c1c' : '#15803d'};">
          ${revoked ? '❌ Révoqué' : used ? '❌ Déjà utilisé' : '✅ Valide'}
        </p>
        <button onclick="downloadTicket(${n})" style="margin-top:10px; padding:10px 20px; background:#10b981; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">📥 Télécharger mon billet</button>
      </div>
    `);
  } else {
    // Version HTML par défaut (sans template)
    items.push(`<div class="card" style="text-align:center;margin-bottom:16px;${used || revoked ? 'opacity:.55;' : ''}">
      <h3 style="margin:0 0 6px;">Billet ${n} / ${t.rows.length}</h3>
      <img src="${qr}" alt="QR code du billet ${n}" width="240" height="240" style="max-width:100%;height:auto;">
      <p style="margin:6px 0;font-family:monospace;font-size:13px;">${e(tk.ticket_code)}</p>
      <p style="margin:0;font-weight:bold;color:${revoked ? '#dc2626' : used ? '#b91c1c' : '#15803d'};">${revoked ? '❌ Révoqué' : used ? '❌ Déjà utilisé' : '✅ Valide'}</p></div>`);
  }
}
      res.send(page("Mes billets", `<section style="max-width:420px;margin:20px auto;">
        <h1 style="font-size:22px;">🎟️ ${e(o.event_name)}</h1>
        <p>📅 ${e(fmtDate(o.event_date))}<br>📍 ${e(o.venue)}<br>👤 ${e(o.buyer_name)} · Commande ${e(o.order_code)}</p>
        <p style="background:#fef3c7;padding:10px;border-radius:8px;font-size:14px;">⚠️ <strong>Enregistrez ce lien</strong> (favoris, capture d'écran, message à vous-même). Il est votre seul accès aux billets. Ne le partagez pas : chaque QR code n'est valable qu'une seule fois.</p>
     ${items.join('')}
  </section>
  
  <script src="https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js"></script>
  <script>
    async function downloadTicket(n) {
      const el = document.getElementById('ticket-' + n);
      if (!el) { alert('Ticket introuvable'); return; }
      try {
        const canvas = await html2canvas(el, { scale: 2, backgroundColor: null, useCORS: true });
        const link = document.createElement('a');
        link.download = 'ticket-trouvemoi-' + n + '.png';
        link.href = canvas.toDataURL('image/png');
        link.click();
      } catch (e) {
        alert('Erreur lors du téléchargement. Faites une capture d\'écran.');
      }
    }
  </script>
`, null));
    } catch (err) { console.error(err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); }
  });
  // ==========================================
// BLOC 3 : SCANNER AGENTS SÉCURISÉS
// ==========================================
const SCAN_COOKIE = "tm_scan_agent";
const SCAN_DURATION_MS = 5 * 60 * 1000; // 5 minutes d'inactivité

function genAgentCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // pas de I, O, 0, 1 pour éviter la confusion
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[crypto.randomInt(0, chars.length)];
  return code;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function getScanAgent(req) {
  const raw = (() => {
    for (const item of (req.headers.cookie || '').split(';')) {
      const [k, ...v] = item.trim().split('=');
      if (k === SCAN_COOKIE) return v.join('=');
    }
    return null;
  })();
  if (!raw) return null;
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const agentId = parseInt(parts[0], 10);
  const token = parts[1];
  if (!Number.isInteger(agentId) || !/^[a-f0-9]{64}$/.test(token)) return null;
  const hash = hashToken(token);
  const r = await pool.query(
    `SELECT a.*, e.status AS event_status, e.event_date 
     FROM event_agents a JOIN events e ON e.id = a.event_id 
     WHERE a.id = $1 AND a.is_active = true AND a.session_token_hash = $2 
       AND a.session_expires_at > NOW()`,
    [agentId, hash]
  );
  if (!r.rows.length) return null;
  const agent = r.rows[0];
  if (agent.event_status !== 'published' && agent.event_status !== 'closed') return null;
  await pool.query(
    `UPDATE event_agents SET session_expires_at = NOW() + INTERVAL '5 minutes', last_activity_at = NOW() WHERE id = $1`,
    [agentId]
  );
  return agent;
}

async function requireScanAgent(req, res, next) {
  const agent = await getScanAgent(req);
  if (!agent) {
    res.append('Set-Cookie', `${SCAN_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    return res.redirect(303, '/scan');
  }
  req.scanAgent = agent;
  next();
}

async function clearScanSession(req, res, agentId) {
  if (agentId) {
    await pool.query(`UPDATE event_agents SET session_token_hash = NULL, session_expires_at = NULL WHERE id = $1`, [agentId]).catch(() => {});
  }
  res.append('Set-Cookie', `${SCAN_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

// --- PAGE LOGIN AGENT ---
router.get('/scan', async (req, res) => {
  noStore(res);
  const err = req.query.err ? `<p style="color:#b91c1c;font-weight:bold;">${e(String(req.query.err).slice(0, 150))}</p>` : '';
  res.send(page("Scanner - Connexion", `<section class="card" style="max-width:420px;margin:40px auto;text-align:center;">
    <h1>📷 Scanner un billet</h1>
    <p style="color:#64748b;font-size:14px;">Entrez votre code agent pour accéder au scanner.</p>
    ${err}
    <form method="POST" action="/scan/login">
      <label>Code agent (8 caractères)</label>
      <input name="code" required maxlength="20" style="text-align:center;font-size:20px;letter-spacing:3px;text-transform:uppercase;font-family:monospace;" autocomplete="off">
      <button class="button" type="submit" style="margin-top:12px;width:100%;">Se connecter</button>
    </form>
  </section>`, null));
});

// --- LOGIN AGENT ---
router.post('/scan/login', async (req, res) => {
  const ip = clientIp(req);
  if (!(await takeRateLimit('scan_login_' + ip, 10, 15 * 60 * 1000))) {
    return res.redirect(303, '/scan?err=' + encodeURIComponent('Trop de tentatives. Réessayez dans 15 minutes.'));
  }
  const code = String(req.body.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(code)) {
    return res.redirect(303, '/scan?err=' + encodeURIComponent('Code invalide.'));
  }
  const r = await pool.query(
    `SELECT a.*, e.status AS event_status, e.event_date 
     FROM event_agents a JOIN events e ON e.id = a.event_id 
     WHERE a.code = $1 AND a.is_active = true`,
    [code]
  );
  const agent = r.rows[0];
  if (!agent || (agent.event_status !== 'published' && agent.event_status !== 'closed')) {
    return res.redirect(303, '/scan?err=' + encodeURIComponent('Code invalide ou accès révoqué.'));
  }
  const expTime = new Date(agent.event_date).getTime() + ORGANIZER_GRACE_HOURS * 3600 * 1000;
  if (Date.now() > expTime) {
    return res.redirect(303, '/scan?err=' + encodeURIComponent('Cet événement est terminé.'));
  }
  const token = crypto.randomBytes(32).toString('hex');
  const hash = hashToken(token);
  await pool.query(
    `UPDATE event_agents SET session_token_hash = $1, session_expires_at = NOW() + INTERVAL '5 minutes', last_activity_at = NOW() WHERE id = $2`,
    [hash, agent.id]
  );
  res.append('Set-Cookie', `${SCAN_COOKIE}=${agent.id}.${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SCAN_DURATION_MS / 1000}`);
  await logAdminAction('scan_agent_login', 'event', agent.event_id, `[Agent ${agent.code}] ${agent.name || ''} connecté depuis ${ip}`);
  res.redirect(303, '/scan/board');
});

// --- LOGOUT AGENT ---
router.post('/scan/logout', async (req, res) => {
  const agent = await getScanAgent(req).catch(() => null);
  await clearScanSession(req, res, agent?.id);
  res.redirect(303, '/scan');
});

// --- SCANNER BOARD (agent connecté) ---
router.get('/scan/board', requireScanAgent, async (req, res) => {
  noStore(res);
  const agent = req.scanAgent;
  const evRes = await pool.query(`SELECT name, event_date, venue FROM events WHERE id = $1`, [agent.event_id]);
  const ev = evRes.rows[0];
  res.send(page("Scanner", `<section class="card" style="max-width:520px;margin:20px auto;text-align:center;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <div style="text-align:left;">
        <div style="font-size:12px;color:#64748b;">Agent</div>
        <div style="font-weight:bold;">${e(agent.name || 'Agent')} (${e(agent.code)})</div>
      </div>
      <form method="POST" action="/scan/logout" style="margin:0;">
        <button type="submit" class="danger" style="padding:8px 14px;">Déconnexion</button>
      </form>
    </div>
    <h2 style="margin:0 0 4px;">📷 ${e(ev.name)}</h2>
    <p style="font-size:13px;color:#64748b;margin:0 0 14px;">${e(fmtDate(ev.event_date))} · ${e(ev.venue)}</p>
    
    <button class="button" id="startBtn" type="button" style="margin:12px 0;">📷 Activer la caméra</button>
    <div id="camBox" style="display:none;position:relative;"><video id="video" playsinline muted style="width:100%;border-radius:10px;background:#000;"></video></div>
    <canvas id="canvas" style="display:none;"></canvas>
    <div id="result" style="margin:14px 0;padding:22px 10px;border-radius:12px;font-size:22px;font-weight:bold;background:#f3f4f6;color:#374151;">En attente d'un scan…</div>
    <details><summary>Saisie manuelle du code</summary>
      <input id="manual" placeholder="TM-XXXXXXXXXXXXXXXXXXXX" style="width:100%;margin:8px 0;text-transform:uppercase;"><button class="button" id="manualBtn" type="button">Vérifier</button></details>
    <p id="stats" style="font-size:14px;color:#6b7280;"></p>
  </section>
  <script src="/vendor/jsqr.js"></script>
  <script>
  (function(){
    var video = document.getElementById('video'), canvas = document.getElementById('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
    var box = document.getElementById('result'), busy = false, last = '', lastAt = 0, running = false;
    function show(kind, title, sub) {
      var colors = { ok: ['#16a34a','#fff'], dup: ['#dc2626','#fff'], bad: ['#7f1d1d','#fff'], err: ['#f59e0b','#000'] };
      var c = colors[kind]; box.style.background = c[0]; box.style.color = c[1]; box.textContent = '';
      var t = document.createElement('div'); t.textContent = title; box.appendChild(t);
      if (sub) { var s = document.createElement('div'); s.style.cssText = 'font-size:15px;font-weight:normal;margin-top:6px;'; s.textContent = sub; box.appendChild(s); }
      if (navigator.vibrate) navigator.vibrate(kind === 'ok' ? 120 : [200,100,200]);
    }
    function post(url, body) {
      return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) })
        .then(function(r){ if (r.redirected || r.status === 401 || r.status === 403) { location.href = '/scan'; throw new Error('session'); } return r.json(); });
    }
    function verify(code) {
      if (busy) return; busy = true;
      post('/scan/verify', { code: code, device_info: navigator.userAgent || 'unknown' }).then(function(d){
        if (d.result === 'valid') show('ok', '✅ ENTRÉE VALIDE', d.buyer + ' · Billet ' + d.n + '/' + d.total);
       else if (d.result === 'duplicate') show('dup', '❌ DÉJÀ UTILISÉ', 'Scanné le ' + d.used_at);
       else if (d.result === 'too_early') show('err', '⏰ TROP TÔT', d.message || 'Le scan n\'est pas encore ouvert');
       else if (d.result === 'revoked') show('bad', '🚫 BILLET RÉVOQUÉ', d.message || 'Ce billet a été révoqué');
       else show('bad', '🚫 BILLET INVALIDE', 'Code inconnu ou autre événement');
        if (d.stats) document.getElementById('stats').textContent = d.stats.validated + ' entrées validées sur ' + d.stats.sold + ' billets vendus';
      }).catch(function(err){ show('err', err.message === 'session' ? 'Session expirée, reconnectez-vous' : 'Erreur réseau'); })
        .then(function(){ setTimeout(function(){ busy = false; }, 1200); });
    }
    function tick() {
      if (!running) return;
      if (video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.width = video.videoWidth; canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        var q = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (q && q.data && !busy) {
          var now = Date.now();
          if (q.data !== last || now - lastAt > 2500) { last = q.data; lastAt = now; verify(q.data); }
        }
      }
      requestAnimationFrame(tick);
    }
    document.getElementById('startBtn').addEventListener('click', function(){
      navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }).then(function(stream){
        video.srcObject = stream; video.play(); document.getElementById('camBox').style.display = 'block'; running = true; tick();
      }).catch(function(){ show('err', 'Caméra refusée ou indisponible'); });
    });
    document.getElementById('manualBtn').addEventListener('click', function(){
      var v = document.getElementById('manual').value.trim(); if (v) verify(v);
    });
  })();
  </script>`, null));
});

// --- VERIFY AGENT ---
router.post('/scan/verify', requireScanAgent, async (req, res) => {
  const eventId = req.scanAgent.event_id;
  const code = String(req.body.code || '').trim().slice(0, 64);
  const deviceInfo = String(req.body.device_info || '').slice(0, 500);
  const ip = String(req.ip || req.headers['x-forwarded-for'] || '').slice(0, 64);
  const agent = req.scanAgent;

  if (!code) return res.status(400).json({ result: 'invalid' });

  try {
    const evRes = await pool.query(`SELECT scan_opens_at FROM events WHERE id = $1`, [eventId]);
    const scanOpensAt = evRes.rows[0]?.scan_opens_at;
    if (scanOpensAt && new Date() < new Date(scanOpensAt)) {
      await pool.query(
        `INSERT INTO scan_logs (event_id, agent_id, agent_code, agent_name, device_info, result, ip_address)
         VALUES ($1,$2,$3,$4,$5,'too_early',$6)`,
        [eventId, agent.id, agent.code, agent.name, deviceInfo, ip]
      );
      return res.json({ result: 'too_early', message: 'Trop tôt : le scan ouvre le ' + fmtDate(scanOpensAt) });
    }

    let result, extra = {}, ticketId = null;
    const ticketCheck = await pool.query(
      `SELECT id, order_id, status, used_at, valid_from, is_revoked, revoked_reason FROM tickets WHERE ticket_code = $1 AND event_id = $2`,
      [code, eventId]
    );

    if (!ticketCheck.rows.length) {
      result = 'invalid';
    } else {
      const tk = ticketCheck.rows[0];
      if (tk.is_revoked) {
        result = 'revoked';
        ticketId = tk.id;
        extra = { message: 'Ce billet a été révoqué' + (tk.revoked_reason ? ': ' + tk.revoked_reason : '') };
      } else if (tk.status === 'used') {
        result = 'duplicate';
        ticketId = tk.id;
        extra = { used_at: fmtDate(tk.used_at) };
      } else if (tk.valid_from && new Date() < new Date(tk.valid_from)) {
        result = 'too_early';
        ticketId = tk.id;
        extra = { message: 'Trop tôt : valable à partir du ' + fmtDate(tk.valid_from) };
      } else {
        const upd = await pool.query(
          `UPDATE tickets SET status = 'used', used_at = NOW(), used_by = $1 WHERE id = $2 AND status = 'valid' AND is_revoked = false RETURNING id, order_id`,
          ['agent:' + agent.code, tk.id]
        );
        if (upd.rows.length) {
          result = 'valid'; ticketId = upd.rows[0].id;
          const info = await pool.query(
            `SELECT o.buyer_name, o.quantity, (SELECT COUNT(*)::int FROM tickets t2 WHERE t2.order_id = o.id AND t2.id <= $2) AS n FROM ticket_orders o WHERE o.id = $1`,
            [upd.rows[0].order_id, ticketId]
          );
          extra = { buyer: info.rows[0].buyer_name, n: info.rows[0].n, total: info.rows[0].quantity };
        } else { result = 'duplicate'; ticketId = tk.id; }
      }
    }

    await pool.query(
      `INSERT INTO scan_logs (ticket_id, event_id, agent_id, agent_code, agent_name, device_info, result, ip_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ticketId, eventId, agent.id, agent.code, agent.name, deviceInfo, result, ip]
    );
    await pool.query(
      `INSERT INTO ticket_scans (event_id, ticket_id, code, result, admin_email) VALUES ($1,$2,$3,$4,$5)`,
      [eventId, ticketId, code, result, 'agent:' + agent.code]
    );

    const s = await eventStats(eventId);
    res.json({ result, ...extra, stats: { sold: s.sold, validated: s.validated } });
  } catch (err) {
    console.error('scan agent error:', err.message);
    res.status(500).json({ result: 'error' });
  }
});

// --- VENDOR JSQR ---
router.get('/vendor/jsqr.js', (req, res) => {
  res.set('Cache-Control', 'public, max-age=604800');
  res.type('application/javascript').sendFile(require.resolve('jsqr/dist/jsQR.js'));
});

// --- SCANNER ADMIN ---
router.get('/admin/scanner', requireAdmin, requireSuperAdmin, async (req, res) => {
  noStore(res);
  const csrf = getCsrf(req);
  const evs = await pool.query(`SELECT id, name, event_date FROM events WHERE status IN ('published','closed') AND event_date > NOW() - INTERVAL '${ORGANIZER_GRACE_HOURS} hours' ORDER BY event_date ASC`);
  const options = evs.rows.map(ev => `<option value="${ev.id}">${e(ev.name)} — ${e(fmtDate(ev.event_date))}</option>`).join('');
  res.send(page("Scanner", `<section class="card" style="max-width:520px;margin:20px auto;text-align:center;">
    <p style="text-align:left;"><a href="/admin/dashboard">← Dashboard admin</a></p>
    <h2>📷 Scanner d'entrée</h2>
    ${options ? `<select id="ev" style="width:100%;font-size:16px;padding:10px;">${options}</select>
    <button class="button" id="startBtn" type="button" style="margin:12px 0;">📷 Activer la caméra</button>
    <div id="camBox" style="display:none;position:relative;"><video id="video" playsinline muted style="width:100%;border-radius:10px;background:#000;"></video></div>
    <canvas id="canvas" style="display:none;"></canvas>
    <div id="result" style="margin:14px 0;padding:22px 10px;border-radius:12px;font-size:22px;font-weight:bold;background:#f3f4f6;color:#374151;">En attente d'un scan…</div>
    <details><summary>Saisie manuelle du code</summary>
      <input id="manual" placeholder="TM-XXXXXXXXXXXXXXXXXXXX" style="width:100%;margin:8px 0;"><button class="button" id="manualBtn" type="button">Vérifier</button></details>
    <p id="stats" style="font-size:14px;color:#6b7280;"></p>` : `<p>Aucun événement actif.</p>`}
  </section>
  <script src="/vendor/jsqr.js"></script>
  <script>
  (function(){
    var csrf = ${JSON.stringify(csrf)};
    var ev = document.getElementById('ev'); if (!ev) return;
    var video = document.getElementById('video'), canvas = document.getElementById('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
    var box = document.getElementById('result'), busy = false, last = '', lastAt = 0, running = false;
    function show(kind, title, sub) {
      var colors = { ok: ['#16a34a','#fff'], dup: ['#dc2626','#fff'], bad: ['#7f1d1d','#fff'], err: ['#f59e0b','#000'] };
      var c = colors[kind];
      box.style.background = c[0]; box.style.color = c[1];
      box.textContent = '';
      var t = document.createElement('div'); t.textContent = title; box.appendChild(t);
      if (sub) { var s = document.createElement('div'); s.style.cssText = 'font-size:15px;font-weight:normal;margin-top:6px;'; s.textContent = sub; box.appendChild(s); }
      if (navigator.vibrate) navigator.vibrate(kind === 'ok' ? 120 : [200,100,200]);
    }
    function post(url, body) {
      body.csrfToken = csrf;
      return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) })
        .then(function(r){ if (r.redirected || r.status === 401 || r.status === 403) throw new Error('session'); return r.json(); });
    }
    function verify(code) {
      if (busy) return; busy = true;
      post('/admin/scanner/verify', { 
        code: code, 
        event_id: ev.value,
        device_info: navigator.userAgent || 'unknown',
        location: '' 
      }).then(function(d){
        if (d.result === 'valid') show('ok', '✅ ENTRÉE VALIDE', d.buyer + ' · Billet ' + d.n + '/' + d.total);
       else if (d.result === 'duplicate') show('dup', '❌ DÉJÀ UTILISÉ', 'Scanné le ' + d.used_at);
       else if (d.result === 'too_early') show('err', '⏰ TROP TÔT', d.message || 'Le scan n\'est pas encore ouvert');
       else if (d.result === 'revoked') show('bad', '🚫 BILLET RÉVOQUÉ', d.message || 'Ce billet a été révoqué');
       else show('bad', '🚫 BILLET INVALIDE', 'Code inconnu ou autre événement');
        if (d.stats) document.getElementById('stats').textContent = d.stats.validated + ' entrées validées sur ' + d.stats.sold + ' billets vendus';
      }).catch(function(err){ show('err', err.message === 'session' ? 'Session expirée, reconnectez-vous' : 'Erreur réseau, réessayez'); })
        .then(function(){ setTimeout(function(){ busy = false; }, 1200); });
    }
    function tick() {
      if (!running) return;
      if (video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.width = video.videoWidth; canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        var q = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (q && q.data && !busy) {
          var now = Date.now();
          if (q.data !== last || now - lastAt > 2500) { last = q.data; lastAt = now; verify(q.data); }
        }
      }
      requestAnimationFrame(tick);
    }
    document.getElementById('startBtn').addEventListener('click', function(){
      navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }).then(function(stream){
        video.srcObject = stream; video.play(); document.getElementById('camBox').style.display = 'block'; running = true; tick();
      }).catch(function(){ show('err', 'Caméra refusée ou indisponible'); });
    });
    document.getElementById('manualBtn').addEventListener('click', function(){
      var v = document.getElementById('manual').value.trim(); if (v) verify(v);
    });
    function ping() { post('/admin/scanner/ping', { event_id: ev.value }).catch(function(){}); }
    ping(); setInterval(ping, 20000);
    ev.addEventListener('change', ping);
  })();
  </script>`, null));
});

// --- NOTIFICATION DES ACHETEURS ---
async function notifyAllBuyers(eventId, subject, messageText) {
  const buyers = await pool.query(
    `SELECT DISTINCT buyer_name, buyer_email, buyer_phone FROM ticket_orders 
     WHERE event_id = $1 AND status = 'paid'`,
    [eventId]
  );

  let sent = 0, failed = 0;
  const results = [];

  for (const b of buyers.rows) {
    let buyerSent = false;
    let channel = null;

    if (b.buyer_email && sendEmailInfobip) {
      try {
        const html = `<p>Bonjour <strong>${b.buyer_name}</strong>,</p><p>${messageText}</p><p style="margin-top:20px;color:#64748b;font-size:13px;">— L'équipe TrouveMoi</p>`;
        const r = await sendEmailInfobip(b.buyer_email, subject, html);
        if (r && r.success) { buyerSent = true; channel = 'email'; }
      } catch (e) { console.error(`Erreur email à ${b.buyer_email}:`, e.message); }
    }

    if (!buyerSent && b.buyer_phone && sendSMS) {
      try {
        const r = await sendSMS(b.buyer_phone, `TrouveMoi: ${messageText}`);
        if (r && !r.error) { buyerSent = true; channel = 'sms'; }
      } catch (e) { console.error(`Erreur SMS à ${b.buyer_phone}:`, e.message); }
    }

    if (buyerSent) sent++; else failed++;
    results.push({ name: b.buyer_name, channel, ok: buyerSent });
  }

  return { total: buyers.rows.length, sent, failed, results };
}

async function eventStats(eventId) {
  const r = await pool.query(`SELECT
    (SELECT COALESCE(SUM(quantity),0)::int FROM ticket_orders WHERE event_id = $1 AND status = 'paid') AS sold,
    (SELECT COUNT(*)::int FROM tickets WHERE event_id = $1 AND status = 'used') AS validated,
    (SELECT COUNT(*)::int FROM ticket_scans WHERE event_id = $1 AND result = 'duplicate') AS duplicates,
    (SELECT COUNT(*)::int FROM ticket_scans WHERE event_id = $1 AND result = 'invalid') AS invalids,
    (SELECT COALESCE(SUM(amount),0)::int FROM ticket_orders WHERE event_id = $1 AND status = 'paid') AS revenue`, [eventId]);
  return r.rows[0];
}

// ✅ CORRECTION : utiliser admin.jti au lieu de admin.adminId
async function touchAgent(eventId, admin) {
  const adminKey = String(admin.jti || admin.email || 'unknown');
  await pool.query(
    `INSERT INTO scanner_agents (event_id, admin_id, admin_email, last_seen) VALUES ($1,$2,$3,NOW())
     ON CONFLICT (event_id, admin_id) DO UPDATE SET last_seen = NOW()`,
    [eventId, adminKey, admin.email || null]
  );
}

router.post('/admin/scanner/ping', requireAdmin, verifyCsrf, async (req, res) => {
  const id = parseInt(req.body.event_id, 10);
  if (!Number.isInteger(id)) return res.json({ ok: false });
  try { await touchAgent(id, req.adminSession); res.json({ ok: true }); } catch (err) { res.json({ ok: false }); }
});

router.post('/admin/scanner/verify', requireAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.body.event_id, 10);
  const code = String(req.body.code || '').trim().slice(0, 64);
  const deviceInfo = String(req.body.device_info || '').slice(0, 500);
  const location = String(req.body.location || '').slice(0, 255);
  const ip = String(req.ip || req.headers['x-forwarded-for'] || '').slice(0, 64);

  if (!Number.isInteger(eventId) || !code) return res.status(400).json({ result: 'invalid' });
  const adm = req.adminSession;

  try {
    await touchAgent(eventId, adm);

    const evRes = await pool.query(`SELECT scan_opens_at FROM events WHERE id = $1`, [eventId]);
    const scanOpensAt = evRes.rows[0]?.scan_opens_at;
    if (scanOpensAt && new Date() < new Date(scanOpensAt)) {
      await pool.query(
        `INSERT INTO scan_logs (event_id, agent_id, agent_code, agent_name, device_info, location, result, ip_address)
         VALUES ($1,$2,$3,$4,$5,$6,'too_early',$7)`,
        [eventId, adm.jti || null, 'admin', adm.email || null, deviceInfo, location, ip]
      );
      return res.json({ result: 'too_early', message: 'Trop tôt : le scan ouvre le ' + fmtDate(scanOpensAt) });
    }

    let result, extra = {}, ticketId = null;

    const ticketCheck = await pool.query(
      `SELECT id, order_id, status, used_at, valid_from, is_revoked, revoked_reason FROM tickets WHERE ticket_code = $1 AND event_id = $2`,
      [code, eventId]
    );

    if (!ticketCheck.rows.length) {
      result = 'invalid';
    } else {
      const tk = ticketCheck.rows[0];
      if (tk.is_revoked) {
        result = 'revoked';
        ticketId = tk.id;
        extra = { message: 'Ce billet a été révoqué' + (tk.revoked_reason ? ': ' + tk.revoked_reason : '') };
      } else if (tk.status === 'used') {
        result = 'duplicate';
        ticketId = tk.id;
        extra = { used_at: fmtDate(tk.used_at) };
      } else if (tk.valid_from && new Date() < new Date(tk.valid_from)) {
        result = 'too_early';
        ticketId = tk.id;
        extra = { message: 'Trop tôt : valable à partir du ' + fmtDate(tk.valid_from) };
      } else {
        // ✅ CORRECTION : 'agent:' + agent.code → 'admin:' + adm.jti (agent n'existait pas)
        const upd = await pool.query(
          `UPDATE tickets SET status = 'used', used_at = NOW(), used_by = $1 WHERE id = $2 AND status = 'valid' AND is_revoked = false RETURNING id, order_id`,
          ['admin:' + (adm.jti || 'unknown'), tk.id]
        );
        if (upd.rows.length) {
          result = 'valid'; ticketId = upd.rows[0].id;
          const info = await pool.query(
            `SELECT o.buyer_name, o.quantity, (SELECT COUNT(*)::int FROM tickets t2 WHERE t2.order_id = o.id AND t2.id <= $2) AS n FROM ticket_orders o WHERE o.id = $1`,
            [upd.rows[0].order_id, ticketId]
          );
          extra = { buyer: info.rows[0].buyer_name, n: info.rows[0].n, total: info.rows[0].quantity };
        } else { result = 'duplicate'; ticketId = tk.id; }
      }
    }

    // ✅ CORRECTION : adm.jti au lieu de adm.adminId, 'admin' au lieu de adm.code
    await pool.query(
      `INSERT INTO scan_logs (ticket_id, event_id, agent_id, agent_code, agent_name, device_info, location, result, ip_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [ticketId, eventId, adm.jti || null, 'admin', adm.email || null, deviceInfo, location, result, ip]
    );

    await pool.query(
      `INSERT INTO ticket_scans (event_id, ticket_id, code, result, admin_email) VALUES ($1,$2,$3,$4,$5)`,
      [eventId, ticketId, code, result, 'admin:' + (adm.jti || 'unknown')]
    );

    const s = await eventStats(eventId);
    res.json({ result, ...extra, stats: { sold: s.sold, validated: s.validated } });

  } catch (err) {
    console.error('scan error:', err.message);
    res.status(500).json({ result: 'error' });
  }
});
  // ==========================================
  // SUPER ADMIN : gestion des événements
  // ==========================================
  router.get('/admin/billetterie', requireAdmin, requireSuperAdmin, async (req, res) => {
    noStore(res);
    const csrf = getCsrf(req);
    const filter = String(req.query.filter || 'all');
    
    const evs = await pool.query(`SELECT * FROM events ORDER BY event_date DESC`);
    
    const eventsWithStats = [];
    for (const ev of evs.rows) {
      const s = await eventStats(ev.id);
      eventsWithStats.push({ ...ev, stats: s });
    }
    
    // Filtres
const now = new Date();
const isArchived = (ev) => !!ev.archived_at;
const isPast = (ev) => !ev.archived_at && (new Date(ev.event_date) < now || ev.status === 'closed' || ev.status === 'cancelled');
const isLive = (ev) => !ev.archived_at && ev.status === 'published' && new Date(ev.event_date) >= now;
const isDraft = (ev) => !ev.archived_at && ev.status === 'draft';

const filtered = eventsWithStats.filter(ev => {
  if (filter === 'all') return !ev.archived_at;
  if (filter === 'draft') return isDraft(ev);
  if (filter === 'published') return isLive(ev);
  if (filter === 'past') return isPast(ev);
  if (filter === 'archives') return isArchived(ev);
  return true;
});

const counts = {
  all: eventsWithStats.filter(ev => !ev.archived_at).length,
  draft: eventsWithStats.filter(isDraft).length,
  published: eventsWithStats.filter(isLive).length,
  past: eventsWithStats.filter(isPast).length,
  archives: eventsWithStats.filter(isArchived).length
};
    
    const statusBadge = (ev) => {
      if (ev.status === 'cancelled') return '<span style="background:#dc2626;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">🚫 Annulé</span>';
      if (ev.status === 'closed') return '<span style="background:#64748b;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">⚫ Clôturé</span>';
      if (isPast(ev)) return '<span style="background:#64748b;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">⚫ Terminé</span>';
      if (ev.status === 'draft') return '<span style="background:#f59e0b;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">🟡 Brouillon</span>';
      if (ev.postponed_to) return '<span style="background:#f59e0b;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">📅 Reporté</span>';
      return '<span style="background:#10b981;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">🟢 En ligne</span>';
    };
    
    const typeBadge = (ev) => ev.is_private 
      ? '<span style="background:#8b5cf6;color:white;padding:2px 8px;border-radius:4px;font-size:10px;font-weight:bold;">🔒 PRIVÉ</span>' 
      : '<span style="background:#0ea5e9;color:white;padding:2px 8px;border-radius:4px;font-size:10px;font-weight:bold;">🌐 PUBLIC</span>';
    
    const cards = filtered.map(ev => {
      const s = ev.stats;
      const percent = ev.capacity > 0 ? Math.round((s.sold / ev.capacity) * 100) : 0;
      const canPublish = ev.status === 'draft';
      
      return `
        <div style="background:white; border-radius:14px; padding:14px; margin-bottom:12px; border:1px solid #e2e8f0; box-shadow:0 2px 8px rgba(0,0,0,0.04); display:flex; gap:14px; align-items:flex-start;">
          ${ev.image_url 
            ? `<img src="${e(evImg(ev.image_url, 200))}" alt="" style="width:80px;height:80px;object-fit:cover;border-radius:10px;flex-shrink:0;">` 
            : `<div style="width:80px;height:80px;background:linear-gradient(135deg,#8b5cf6,#6366f1);border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:32px;flex-shrink:0;">🎟️</div>`
          }
          
          <div style="flex:1; min-width:0;">
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
              ${typeBadge(ev)}
              ${statusBadge(ev)}
            </div>
            <a href="/admin/billetterie/${ev.id}" style="text-decoration:none; color:#0f172a;">
              <div style="font-weight:bold; font-size:15px; margin-bottom:3px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${e(ev.name)}</div>
            </a>
            <div style="font-size:12px; color:#64748b; margin-bottom:4px;">📅 ${e(fmtDate(ev.event_date))}</div>
            <div style="font-size:12px; color:#64748b; margin-bottom:8px;">📍 ${e(ev.venue)}</div>
            
            <div style="display:flex; gap:12px; font-size:12px; color:#475569; margin-bottom:8px; flex-wrap:wrap;">
              <span>🎟️ <strong>${s.sold}/${ev.capacity}</strong></span>
              <span>✅ <strong>${s.validated}</strong></span>
              <span>👁️ <strong>${ev.view_count || 0}</strong></span>
              ${!ev.is_private ? `<span>💰 <strong>${e(fmtMoney(s.revenue))}</strong></span>` : ''}
            </div>
            
            <div style="background:#e2e8f0; border-radius:20px; height:6px; overflow:hidden; margin-bottom:10px;">
              <div style="width:${percent}%; height:100%; background:linear-gradient(90deg,#10b981,#059669);"></div>
            </div>
            
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <a href="/admin/billetterie/${ev.id}" style="padding:7px 14px; font-size:12px; background:#1e40af; color:white; border-radius:8px; text-decoration:none; font-weight:bold;">👁️ Gérer</a>
            ${canPublish ? `<form method="POST" action="/admin/billetterie/${ev.id}/statut" style="margin:0;"><input type="hidden" name="csrfToken" value="${e(csrf)}"><input type="hidden" name="status" value="published"><button type="submit" style="padding:7px 14px; font-size:12px; background:#10b981; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">🚀 Publier</button></form>` : ''}
            ${ev.archived_at ? `
           <form method="POST" action="/admin/billetterie/${ev.id}/desarchiver" style="margin:0;"><input type="hidden" name="csrfToken" value="${e(csrf)}"><button type="submit" style="padding:7px 14px; font-size:12px; background:#3b82f6; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">↩️ Désarchiver</button></form>
           ` : (isPast(ev) ? `
           <form method="POST" action="/admin/billetterie/${ev.id}/archiver" style="margin:0;"><input type="hidden" name="csrfToken" value="${e(csrf)}"><button type="submit" style="padding:7px 14px; font-size:12px; background:#64748b; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;" onclick="return confirm('Archiver cet événement ? Il disparaîtra de la liste principale mais restera dans les archives.');">📦 Archiver</button></form>
           ` : '')}
          </div>
          </div>
        </div>
      `;
    }).join('');
    
    const tabBtn = (key, label, count) => {
      const active = filter === key;
      return `<a href="/admin/billetterie?filter=${key}" style="flex:1; min-width:100px; text-align:center; padding:10px 8px; border-radius:10px; text-decoration:none; font-size:13px; font-weight:bold; ${active ? 'background:#1e40af; color:white;' : 'background:#f1f5f9; color:#64748b;'}">
        ${label} <span style="opacity:0.8;">(${count})</span>
      </a>`;
    };
    
    res.send(page("Billetterie admin", `<section class="card">${adminBack}
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; flex-wrap:wrap; gap:10px;">
        <h2 style="margin:0;">🎟️ Billetterie</h2>
        <a href="/admin/billetterie/nouveau" class="button" style="margin:0; background:#1e40af;">➕ Nouvel événement</a>
      </div>
      
      <div style="display:flex; gap:8px; margin-bottom:20px; flex-wrap:wrap;">
  ${tabBtn('all', '📋 Tous', counts.all)}
  ${tabBtn('draft', '🟡 Brouillons', counts.draft)}
  ${tabBtn('published', '🟢 En ligne', counts.published)}
  ${tabBtn('past', '⚫ Passés', counts.past)}
  ${tabBtn('archives', '📦 Archives', counts.archives)}
</div>
      
      ${cards || `<div style="text-align:center; padding:40px 20px; background:#f8fafc; border-radius:12px;">
        <div style="font-size:40px; margin-bottom:10px;">🎟️</div>
        <p style="color:#64748b; margin-bottom:15px;">Aucun événement dans cette catégorie.</p>
        <a href="/admin/billetterie/nouveau" class="button">➕ Créer un événement</a>
      </div>`}
    </section>`, null));
  });

  // ==========================================
  // PAGE CRÉATION NOUVEL ÉVÉNEMENT
  // ==========================================
  router.get('/admin/billetterie/nouveau', requireAdmin, requireSuperAdmin, async (req, res) => {
    noStore(res);
    const csrf = getCsrf(req);
    
    res.send(page("Nouvel événement", `<section class="card" style="max-width:700px; margin:20px auto;">
      <div style="margin-bottom:20px;">
        <a href="/admin/billetterie" style="color:#64748b; text-decoration:none; font-size:14px;">← Retour à la billetterie</a>
      </div>
      
      <h1 style="margin-top:0;">➕ Créer un nouvel événement</h1>
      
      <form method="POST" action="/admin/billetterie/creer" enctype="multipart/form-data" id="eventForm">
        <input type="hidden" name="csrfToken" value="${e(csrf)}">
        
        <div style="margin-bottom:24px;">
          <label style="display:block; font-weight:bold; margin-bottom:10px; color:#0f172a;">1. Type d'événement</label>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
            <label style="cursor:pointer; padding:16px; border:2px solid #0ea5e9; border-radius:12px; background:#f0f9ff; display:block;" id="labelPublic">
              <input type="radio" name="is_private" value="false" checked onchange="toggleEventType()" style="margin-right:8px;">
              <strong style="font-size:15px;">🌐 Public</strong>
              <p style="font-size:12px; color:#64748b; margin:6px 0 0;">Payant, visible sur /billetterie</p>
            </label>
            <label style="cursor:pointer; padding:16px; border:2px solid #e2e8f0; border-radius:12px; background:#f8fafc; display:block;" id="labelPrivate">
              <input type="radio" name="is_private" value="true" onchange="toggleEventType()" style="margin-right:8px;">
              <strong style="font-size:15px;">🔒 Privé</strong>
              <p style="font-size:12px; color:#64748b; margin:6px 0 0;">Gratuit, sur invitation uniquement</p>
            </label>
          </div>
        </div>
        
        <div style="margin-bottom:24px;">
          <label style="display:block; font-weight:bold; margin-bottom:10px; color:#0f172a;">2. Informations</label>
          
          <label style="font-size:13px; font-weight:600;">Nom de l'événement *</label>
          <input name="name" required maxlength="150" placeholder="Ex: Concert Afro 2026" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:12px;">
          
          <label style="font-size:13px; font-weight:600;">Description</label>
          <textarea name="description" maxlength="1000" rows="3" placeholder="Décrivez votre événement..." style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:12px;"></textarea>
          
          <label style="font-size:13px; font-weight:600;">Lieu *</label>
          <input name="venue" required maxlength="150" placeholder="Ex: Place de l'Amazone, Cotonou" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:12px;">
          
          <label style="font-size:13px; font-weight:600;">Date et heure *</label>
          <input name="event_date" type="datetime-local" required style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:12px;">
        </div>
        
        <div style="margin-bottom:24px;">
          <label style="display:block; font-weight:bold; margin-bottom:10px; color:#0f172a;">3. Tarification</label>
          
          <div id="publicFields">
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
              <div>
                <label style="font-size:13px; font-weight:600;">Prix par billet (FCFA) *</label>
                <input name="ticket_price" type="number" min="100" value="1000" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1;">
              </div>
              <div>
                <label style="font-size:13px; font-weight:600;">Nombre de places *</label>
                <input name="capacity" type="number" min="1" max="100000" value="100" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1;">
              </div>
            </div>
          </div>
          
          <div id="privateFields" style="display:none;">
            <label style="font-size:13px; font-weight:600;">Quota d'invitations *</label>
            <input name="invitation_quota" type="number" min="1" max="10000" value="100" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1;">
            <p style="font-size:12px; color:#64748b; margin-top:6px;">Un lien d'invitation unique sera généré après création.</p>
          </div>
        </div>
        
        <div style="margin-bottom:24px;">
          <label style="display:block; font-weight:bold; margin-bottom:10px; color:#0f172a;">4. Image / Affiche (optionnel)</label>
          <input name="image" type="file" accept="image/jpeg,image/png,image/webp" id="imageInput" style="width:100%; padding:10px; border:2px dashed #cbd5e1; border-radius:8px; background:#f8fafc; cursor:pointer;">
          <div id="imagePreview" style="margin-top:10px; display:none;">
            <img id="previewImg" style="width:100%; max-height:200px; object-fit:cover; border-radius:8px;">
          </div>
        </div>
        
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          <button type="submit" class="button" style="flex:1; min-width:200px; padding:14px; font-size:16px;">💾 Créer en brouillon</button>
          <a href="/admin/billetterie" style="padding:14px 20px; background:#f1f5f9; color:#475569; border-radius:8px; text-decoration:none; font-weight:bold;">Annuler</a>
        </div>
      </form>
    </section>
    
    <script>
      function toggleEventType() {
        var isPrivate = document.querySelector('input[name="is_private"]:checked').value === 'true';
        document.getElementById('publicFields').style.display = isPrivate ? 'none' : 'block';
        document.getElementById('privateFields').style.display = isPrivate ? 'block' : 'none';
        
        document.getElementById('labelPublic').style.borderColor = isPrivate ? '#e2e8f0' : '#0ea5e9';
        document.getElementById('labelPublic').style.background = isPrivate ? '#f8fafc' : '#f0f9ff';
        document.getElementById('labelPrivate').style.borderColor = isPrivate ? '#8b5cf6' : '#e2e8f0';
        document.getElementById('labelPrivate').style.background = isPrivate ? '#faf5ff' : '#f8fafc';
      }
      
      document.getElementById('imageInput').addEventListener('change', function() {
        const file = this.files[0];
        if (file) {
          const reader = new FileReader();
          reader.onload = function(e) {
            document.getElementById('previewImg').src = e.target.result;
            document.getElementById('imagePreview').style.display = 'block';
          };
          reader.readAsDataURL(file);
        }
      });
      
      toggleEventType();
    </script>`, null));
  });

  router.post('/admin/billetterie/creer', requireAdmin, requireSuperAdmin, upload.single('image'), verifyCsrf, async (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 150);
    const venue = String(req.body.venue || '').trim().slice(0, 150);
    const description = String(req.body.description || '').trim().slice(0, 1000);
    const isPrivate = String(req.body.is_private) === 'true';
    const dateStr = String(req.body.event_date || '');
    
    if (!name || !venue || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(dateStr)) {
      return res.status(400).send(page("Erreur", `<section class="card"><p>Champs invalides.</p>${adminBack}</section>`, null));
    }
    
    let price, cap, invitationToken = null;
    
    if (isPrivate) {
      const quota = parseInt(req.body.invitation_quota, 10);
      if (!(quota >= 1)) {
        return res.status(400).send(page("Erreur", `<section class="card"><p>Quota d'invitations invalide.</p>${adminBack}</section>`, null));
      }
      price = 0;
      cap = quota;
      invitationToken = newCode(24);
    } else {
      price = parseInt(req.body.ticket_price, 10);
      cap = parseInt(req.body.capacity, 10);
      if (!(price >= 100) || !(cap >= 1)) {
        return res.status(400).send(page("Erreur", `<section class="card"><p>Prix ou capacité invalide.</p>${adminBack}</section>`, null));
      }
    }
    
    let imageUrl = null;
    if (req.file) {
      try { imageUrl = (await uploadToCloudinary(req.file.buffer, 'trouvemoi/evenements', `event_${Date.now()}_${newCode(4)}`)).secure_url; }
      catch (err) { return res.status(400).send(page("Erreur", `<section class="card"><p>Photo refusée : ${e(err.message)}</p>${adminBack}</section>`, null)); }
    }
    
    const r = await pool.query(
      `INSERT INTO events (name, description, venue, event_date, ticket_price, capacity, organizer_token, image_url, is_private, invitation_quota, invitation_token) 
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [name, description, venue, dateStr + ':00+01:00', price, cap, newCode(24), imageUrl, isPrivate, isPrivate ? cap : 0, invitationToken]
    );
    await logAdminAction('event_created', 'event', r.rows[0].id, `[Par: ${req.adminSession.email || req.adminSession.jti}] ${name} (${isPrivate ? 'privé' : 'public'})`);
    res.redirect(303, '/admin/billetterie/' + r.rows[0].id);
  });

  router.get('/admin/billetterie/:id(\\d+)', requireAdmin, requireSuperAdmin, async (req, res) => {
    noStore(res);
    const csrf = getCsrf(req);
    const r = await pool.query(`SELECT * FROM events WHERE id = $1`, [req.params.id]);
    const ev = r.rows[0];
    if (!ev) return res.status(404).send(page("Introuvable", `<section class="card">${adminBack}<p>Événement introuvable.</p></section>`, null));
    const s = await eventStats(ev.id);
    const orders = await pool.query(`SELECT * FROM ticket_orders WHERE event_id = $1 ORDER BY id DESC LIMIT 200`, [ev.id]);
    const orderRows = orders.rows.map(o => `<tr><td>${e(o.order_code)}</td><td>${e(o.buyer_name)}<br><small>${e(o.buyer_phone)} · ${e(o.buyer_email)}</small></td><td>${o.quantity}</td><td>${e(fmtMoney(o.amount))}</td><td>${e(o.status)}</td><td><small>${e(o.transaction_id || '')}</small></td></tr>`).join('');
    const orgUrl = `${APP_URL}/organisateur/${ev.organizer_token}`;
    const next = ev.status === 'draft' ? ['published', 'Publier'] : ev.status === 'published' ? ['closed', 'Clôturer la vente'] : ev.status === 'cancelled' ? [null, null] : ['published', 'Rouvrir la vente'];
    res.send(page(ev.name, `<section class="card">${adminBack}<h2>${e(ev.name)}</h2>
      <p>📅 ${e(fmtDate(ev.event_date))} · 📍 ${e(ev.venue)} · Statut : <strong>${e(ev.status)}</strong></p>
      ${next[0] ? `<form method="POST" action="/admin/billetterie/${ev.id}/statut" style="display:inline;"><input type="hidden" name="csrfToken" value="${e(csrf)}"><input type="hidden" name="status" value="${next[0]}"><button class="button" type="submit">${next[1]}</button></form>` : ''}
      <h3>📊 Bilan</h3>
      <ul><li>Billets vendus : <strong>${s.sold}</strong> / ${ev.capacity}</li><li>Entrées validées : <strong>${s.validated}</strong></li><li>Absents (vendus non entrés) : <strong>${s.sold - s.validated}</strong></li>
      <li>Tentatives en doublon : <strong>${s.duplicates}</strong></li><li>Scans invalides : <strong>${s.invalids}</strong></li><li>Recette : <strong>${e(fmtMoney(s.revenue))}</strong></li></ul>
      <h3>🔗 Lien organisateur</h3>
      <p style="font-size:13px;">Valable jusqu'à 48 h après l'événement. Ne montre aucun montant d'argent.</p>
      <input readonly value="${e(orgUrl)}" onclick="this.select()" style="width:100%;">
      <h3>👤 Agents de scan</h3>
${(await pool.query(`SELECT * FROM event_agents WHERE event_id = $1 AND is_active = true ORDER BY id DESC`, [ev.id])).rows.map(a => `
  <div style="background:#f8fafc; padding:12px; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">
    <div>
      <strong>${e(a.name || 'Agent')}</strong> — <code style="background:#1e293b;color:#fbbf24;padding:2px 8px;border-radius:4px;font-size:14px;">${e(a.code)}</code>
      <div style="font-size:11px;color:#64748b;">${a.last_activity_at ? 'Dernière activité : ' + fmtDate(a.last_activity_at) : 'Jamais connecté'}</div>
    </div>
    <form method="POST" action="/admin/billetterie/${ev.id}/agents/${a.id}/supprimer" style="margin:0;">
      <input type="hidden" name="csrfToken" value="${e(csrf)}">
      <button type="submit" class="danger" style="padding:6px 12px;font-size:12px;" onclick="return confirm('Révoquer cet agent ? Il ne pourra plus scanner.');">🚫 Révoquer</button>
    </form>
  </div>
`).join('') || '<p style="color:#64748b;">Aucun agent. Créez-en ci-dessous.</p>'}

<form method="POST" action="/admin/billetterie/${ev.id}/agents" style="background:#f8fafc; padding:12px; border-radius:8px;">
  <input type="hidden" name="csrfToken" value="${e(csrf)}">
  <label>Nom de l'agent (pour identification)</label>
  <input name="name" required maxlength="100" placeholder="Ex: Jean Dupont">
  <button class="button" type="submit" style="margin-top:8px;">➕ Créer un agent de scan</button>
  <p style="font-size:12px; color:#64748b; margin-top:5px;">Un code alphanumérique de 8 caractères sera généré automatiquement. Le code est affiché une seule fois : notez-le immédiatement.</p>
</form>
     ${ev.status !== 'cancelled' ? `
  <div style="background:#fef2f2; padding:15px; border-radius:8px; margin:15px 0; border-left:4px solid #ef4444;">
    <h3 style="margin:0 0 8px; color:#991b1b;">⚠️ Actions critiques</h3>
    
    <details style="margin-bottom:10px;">
      <summary style="cursor:pointer; font-weight:bold; color:#92400e;">📅 Reporter l'événement à une nouvelle date</summary>
      <form method="POST" action="/admin/billetterie/${ev.id}/reporter" style="margin-top:10px; background:#fffbeb; padding:12px; border-radius:8px;">
        <input type="hidden" name="csrfToken" value="${e(csrf)}">
        <label>Nouvelle date et heure</label>
        <input type="datetime-local" name="new_date" required>
        <label>Message pour les acheteurs (optionnel)</label>
        <textarea name="message" maxlength="500" rows="2" placeholder="Ex: L'événement est reporté pour des raisons météo."></textarea>
        <button type="submit" class="button" style="background:#f59e0b; margin-top:8px;">📢 Reporter et notifier</button>
      </form>
    </details>

    <details>
      <summary style="cursor:pointer; font-weight:bold; color:#991b1b;">🚫 Annuler l'événement (remboursement)</summary>
      <form method="POST" action="/admin/billetterie/${ev.id}/annuler" style="margin-top:10px; background:#fee2e2; padding:12px; border-radius:8px;">
        <input type="hidden" name="csrfToken" value="${e(csrf)}">
        <label>Raison de l'annulation (visible par les acheteurs)</label>
        <textarea name="reason" required maxlength="500" rows="2"></textarea>
        <p style="font-size:12px; color:#7f1d1d; margin:8px 0;">
          ⚠️ Cette action est <strong>irréversible</strong>. 
          Tous les acheteurs recevront un message automatique. 
          Un fichier CSV sera généré pour les remboursements.
        </p>
        <button type="submit" class="danger" style="margin-top:8px;" onclick="return confirm('⚠️ Confirmer l\\'annulation ? Cette action est irréversible.');">
          🚫 Confirmer l'annulation
        </button>
      </form>
    </details>
  </div>
` : `
  <div style="background:#fee2e2; padding:15px; border-radius:8px; margin:15px 0; border-left:4px solid #ef4444;">
    <h3 style="margin:0 0 8px; color:#991b1b;">🚫 Événement annulé ${ev.cancelled_at ? 'le ' + e(fmtDate(ev.cancelled_at)) : ''}</h3>
    <p style="margin:0; font-size:14px;"><strong>Raison :</strong> ${e(ev.cancelled_reason || '')}</p>
    <p style="margin:8px 0 0; font-size:13px; color:#7f1d1d;">CSV des acheteurs à télécharger ci-dessous pour les remboursements.</p>
    <a href="/admin/billetterie/${ev.id}/remboursements.csv" class="button" style="background:#dc2626; margin-top:10px;">📥 Télécharger le CSV des remboursements</a>
  </div>
`}
<h3>🎨 Modèle de ticket (optionnel)</h3>
<div style="background:#faf5ff; padding:15px; border-radius:8px; margin-bottom:15px; border-left:4px solid #8b5cf6;">
  ${ev.ticket_template_url ? `
    <p style="font-size:13px; margin-bottom:8px;">Modèle actuel :</p>
    <img src="${e(ev.ticket_template_url)}" alt="Modèle" style="width:100%; max-width:400px; border-radius:8px; margin-bottom:10px;">
  ` : '<p style="font-size:13px; color:#64748b; margin-bottom:8px;">Aucun modèle configuré. Le ticket utilisera le format HTML par défaut.</p>'}
  
  <form method="POST" action="/admin/billetterie/${ev.id}/template" enctype="multipart/form-data">
    <input type="hidden" name="csrfToken" value="${e(csrf)}">
    <label style="font-size:13px; font-weight:bold;">Uploader un nouveau modèle (1536×1024 paysage, PNG/JPG)</label>
    <input name="template" type="file" accept="image/jpeg,image/png,image/webp" required style="width:100%; padding:10px; border:2px dashed #cbd5e1; border-radius:8px; background:white; margin:8px 0;">
    <button type="submit" class="button" style="background:#8b5cf6;">📤 Uploader le modèle</button>
  </form>
</div>
<h3>⏰ Heure d'ouverture des scans (Time-Lock)</h3>
<form method="POST" action="/admin/billetterie/${ev.id}/scan-opens-at" style="background:#f8fafc; padding:12px; border-radius:8px; margin-bottom:15px;">
  <input type="hidden" name="csrfToken" value="${e(csrf)}">
  <label>Les scans sont autorisés à partir de :</label>
  <input type="datetime-local" name="scan_opens_at" value="${ev.scan_opens_at ? new Date(ev.scan_opens_at).toISOString().slice(0,16) : ''}">
  <button class="button" type="submit" style="margin-top:8px;">Enregistrer</button>
  <p style="font-size:12px; color:#64748b; margin-top:5px;">Laissez vide pour autoriser les scans à tout moment.</p>
</form>
      <h3>🛠️ Récupérer une commande bloquée</h3>
      <p style="font-size:13px;">Client débité sans billets : saisissez la commande et l'identifiant de transaction Kkiapay (vérifié auprès de Kkiapay).</p>
      <form method="POST" action="/admin/billetterie/${ev.id}/recuperer"><input type="hidden" name="csrfToken" value="${e(csrf)}">
        <input name="order_code" placeholder="Numéro de commande" required><input name="transaction_id" placeholder="ID transaction Kkiapay" required>
        <button class="button" type="submit">Vérifier et émettre les billets</button></form>
     ${ev.is_private ? `
  <div style="background:#f3e8ff;padding:15px;border-radius:8px;margin:15px 0;border-left:4px solid #8b5cf6;">
    <div style="background:#f0f9ff;padding:15px;border-radius:8px;margin:15px 0;border-left:4px solid #0ea5e9;">
      <h3 style="margin:0 0 8px;">🌐 Visibilité publique (optionnel)</h3>
      <p style="font-size:13px;color:#475569;margin-bottom:10px;">Si activé, l'événement apparaît sur /billetterie avec un bouton de contact pour demander une invitation.</p>
      <form method="POST" action="/admin/billetterie/${ev.id}/visible-public">
        <input type="hidden" name="csrfToken" value="${e(csrf)}">
        <label style="display:flex;align-items:center;gap:8px;font-weight:bold;margin-bottom:12px;">
          <input type="checkbox" name="visible" value="true" ${ev.is_public_visible ? 'checked' : ''}> Rendre visible publiquement
        </label>
        
        <label style="font-size:13px;font-weight:bold;display:block;margin-bottom:5px;">Mode de contact</label>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px;">
          <label style="display:flex;align-items:center;gap:6px;padding:10px;border:2px solid ${ev.contact_mode !== 'form' ? '#10b981' : '#e2e8f0'};border-radius:8px;cursor:pointer;background:white;">
            <input type="radio" name="contact_mode" value="whatsapp" ${ev.contact_mode !== 'form' ? 'checked' : ''}> 💬 WhatsApp
          </label>
          <label style="display:flex;align-items:center;gap:6px;padding:10px;border:2px solid ${ev.contact_mode === 'form' ? '#10b981' : '#e2e8f0'};border-radius:8px;cursor:pointer;background:white;">
            <input type="radio" name="contact_mode" value="form" ${ev.contact_mode === 'form' ? 'checked' : ''}> 📝 Formulaire
          </label>
        </div>
        
        <label style="font-size:13px;font-weight:bold;display:block;margin-bottom:5px;">Numéro WhatsApp de l'organisateur</label>
        <input type="tel" name="contact_whatsapp" value="${e(ev.contact_whatsapp || '')}" placeholder="Ex: 2290196579102" style="width:100%;padding:10px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:10px;">
        
        <label style="font-size:13px;font-weight:bold;display:block;margin-bottom:5px;">Email de l'organisateur (pour formulaire)</label>
        <input type="email" name="contact_email" value="${e(ev.contact_email || '')}" placeholder="Ex: org@example.com" style="width:100%;padding:10px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:10px;">
        
        <button type="submit" class="button" style="background:#0ea5e9;">💾 Enregistrer</button>
      </form>
    </div>
    <h3 style="margin:0 0 8px;">🔒 Événement privé (sur invitation)</h3>
    <p style="font-size:13px;margin:0 0 8px;">Lien à partager aux invités :</p>
    <input readonly value="${APP_URL}/invitation/${e(ev.invitation_token || '')}" onclick="this.select()" style="width:100%;font-size:13px;">
    <p style="font-size:12px;color:#64748b;margin:8px 0 0;">Quota : ${ev.invitation_quota || 0} invitations max</p>
  </div>
` : ''}
      <h3>🎟️ Catégories de tickets</h3>
${(await pool.query(`SELECT * FROM ticket_categories WHERE event_id = $1 ORDER BY display_order, id`, [ev.id])).rows.map(cat => `
  <div style="background:#f8fafc; padding:12px; border-radius:8px; margin-bottom:8px; border-left:4px solid ${e(cat.color)};">
    <strong>${e(cat.name)}</strong> — ${e(fmtMoney(cat.price))} · ${cat.quantity_sold}/${cat.quantity_total} vendus
    <form method="POST" action="/admin/billetterie/${ev.id}/categories/${cat.id}/supprimer" style="display:inline; float:right;">
      <input type="hidden" name="csrfToken" value="${e(csrf)}">
      <button type="submit" style="background:#ef4444; color:white; border:none; padding:4px 8px; border-radius:6px; cursor:pointer;" onclick="return confirm('Supprimer cette catégorie ?');">🗑️</button>
    </form>
  </div>
`).join('') || '<p style="color:#64748b;">Aucune catégorie. Créez-en une ci-dessous.</p>'}

<h3>➕ Ajouter une catégorie</h3>
<form method="POST" action="/admin/billetterie/${ev.id}/categories" style="background:#f8fafc; padding:15px; border-radius:8px;">
  <input type="hidden" name="csrfToken" value="${e(csrf)}">
  <label>Nom de la catégorie (ex: VIP, Standard, Étudiant)</label>
  <input name="name" required maxlength="100">
  <div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px;">
    <div>
      <label>Prix (FCFA)</label>
      <input name="price" type="number" min="0" required>
    </div>
    <div>
      <label>Nombre de places</label>
      <input name="quantity_total" type="number" min="1" required>
    </div>
  </div>
  <label>Couleur (hex)</label>
  <input name="color" type="color" value="#2563eb" style="width:60px; height:40px;">
  <label>Description (optionnel)</label>
  <textarea name="description" maxlength="500" rows="2"></textarea>
  <button class="button" type="submit" style="margin-top:10px;">Créer la catégorie</button>
</form>

<div style="margin:15px 0;">
  <a href="/admin/billetterie/${ev.id}/participants.csv" class="button" style="background:#10b981;">📥 Exporter les participants (CSV)</a>
</div>
      <h3>Commandes (200 dernières)</h3>
      <div style="overflow-x:auto;"><table style="width:100%;font-size:13px;"><tr><th>Code</th><th>Client</th><th>Qté</th><th>Montant</th><th>Statut</th><th>Transaction</th></tr>${orderRows || '<tr><td colspan="6">Aucune commande</td></tr>'}</table></div>
      </section>`, null));
  });

  // ✅ CORRECTION : bloquer la réouverture d'un événement annulé
  router.post('/admin/billetterie/:id(\\d+)/statut', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const st = String(req.body.status);
    if (!['published', 'closed'].includes(st)) return res.status(400).send('Statut invalide');
    const cur = await pool.query(`SELECT status FROM events WHERE id = $1`, [req.params.id]);
    if (cur.rows[0]?.status === 'cancelled' && st === 'published') {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>❌ Un événement annulé ne peut pas être rouvert.</p></section>`, null));
    }
    await pool.query(`UPDATE events SET status = $1 WHERE id = $2`, [st, req.params.id]);
    await logAdminAction('event_status', 'event', req.params.id, `[Par: ${req.adminSession.email || req.adminSession.jti}] statut → ${st}`);
    res.redirect(303, '/admin/billetterie/' + req.params.id);
  });
  // --- ARCHIVER UN ÉVÉNEMENT ---
router.post('/admin/billetterie/:id(\\d+)/archiver', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const evRes = await pool.query(`SELECT name, event_date FROM events WHERE id = $1`, [eventId]);
  if (!evRes.rows.length) return res.redirect(303, '/admin/billetterie');
  
  await pool.query(`UPDATE events SET archived_at = NOW() WHERE id = $1`, [eventId]);
  await logAdminAction('event_archived', 'event', eventId, `[Par: ${req.adminSession.email}] ${evRes.rows[0].name} archivé`);
  res.redirect(303, '/admin/billetterie?filter=past');
});

// --- DÉSARCHIVER UN ÉVÉNEMENT ---
router.post('/admin/billetterie/:id(\\d+)/desarchiver', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  await pool.query(`UPDATE events SET archived_at = NULL WHERE id = $1`, [eventId]);
  await logAdminAction('event_unarchived', 'event', eventId, `[Par: ${req.adminSession.email}] désarchivé`);
  res.redirect(303, '/admin/billetterie?filter=archives');
});

  // --- TOGGLE VISIBLE PUBLIQUEMENT + MODE CONTACT ---
  router.post('/admin/billetterie/:id(\\d+)/visible-public', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    const visible = String(req.body.visible) === 'true';
    const contactMode = String(req.body.contact_mode || 'whatsapp') === 'form' ? 'form' : 'whatsapp';
    const whatsapp = String(req.body.contact_whatsapp || '').trim().slice(0, 50);
    const email = String(req.body.contact_email || '').trim().slice(0, 255);
    
    await pool.query(
      `UPDATE events SET is_public_visible = $1, contact_mode = $2, contact_whatsapp = $3, contact_email = $4 WHERE id = $5 AND is_private = true`,
      [visible, contactMode, whatsapp || null, email || null, eventId]
    );
    
    await logAdminAction('event_visibility_changed', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Visible: ${visible} · Mode: ${contactMode}`);
    res.redirect(303, '/admin/billetterie/' + eventId);
  });

  // --- ANNULER UN ÉVÉNEMENT ---
  router.post('/admin/billetterie/:id(\\d+)/annuler', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    if (!reason) return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Raison obligatoire.</p></section>`, null));

    const evRes = await pool.query(`SELECT name FROM events WHERE id = $1`, [eventId]);
    if (!evRes.rows.length) return res.status(404).send(page("Introuvable", `<section class="card">${adminBack}<p>Événement introuvable.</p></section>`, null));
    const evName = evRes.rows[0].name;

    await pool.query(
      `UPDATE events SET status = 'cancelled', cancelled_at = NOW(), cancelled_reason = $1 WHERE id = $2`,
      [reason, eventId]
    );

    const buyers = await pool.query(
      `SELECT DISTINCT buyer_name, buyer_email, buyer_phone FROM ticket_orders WHERE event_id = $1 AND status = 'paid'`,
      [eventId]
    );

    await logAdminAction('event_cancelled', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Annulation : ${reason} (${buyers.rows.length} acheteurs à notifier)`);

    if (buyers.rows.length > 0) {
      const notifyResult = await notifyAllBuyers(
        eventId,
        `⚠️ Événement annulé : ${evName}`,
        `L'événement "${evName}" a malheureusement été annulé. Raison : ${reason}. Vous serez remboursé sous 48h. Nous vous prions de nous excuser pour la gêne occasionnée.`
      );
      console.log(`📧 Notifications annulation : ${notifyResult.sent}/${notifyResult.total} envoyées (${notifyResult.failed} échecs)`);
      await pool.query(`UPDATE events SET notification_sent_at = NOW() WHERE id = $1`, [eventId]);
    }

    res.redirect(303, '/admin/billetterie/' + eventId);
  });

  // ✅ CORRECTION : event_date = postponed_to aussi + fuseau horaire dans notification
  router.post('/admin/billetterie/:id(\\d+)/reporter', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    const dateStr = String(req.body.new_date || '');
    const message = String(req.body.message || '').trim().slice(0, 500);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(dateStr)) {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Date invalide.</p></section>`, null));
    }

    const newDateFull = dateStr + ':00+01:00';
    // ✅ On met à jour postponed_to ET event_date (pour que l'événement reste visible sur /billetterie)
    await pool.query(
      `UPDATE events SET postponed_to = $1, event_date = $1, postpone_message = $2 WHERE id = $3`,
      [newDateFull, message, eventId]
    );

    await logAdminAction('event_postponed', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Reporté au ${dateStr}`);

    const evNameRes = await pool.query(`SELECT name FROM events WHERE id = $1`, [eventId]);
    const evName = evNameRes.rows[0]?.name || 'Événement';
    // ✅ Fuseau horaire Africa/Porto-Novo dans le formatage
    const dateFmt = new Date(newDateFull).toLocaleDateString('fr-FR', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Africa/Porto-Novo' });

    const notifyResult = await notifyAllBuyers(
      eventId,
      `📅 Événement reporté : ${evName}`,
      `L'événement "${evName}" a été reporté au ${dateFmt}. Vos billets restent valides. ${message ? "Message de l'organisateur : " + message : ""}`
    );
    console.log(`📧 Notifications report : ${notifyResult.sent}/${notifyResult.total} envoyées (${notifyResult.failed} échecs)`);
    await pool.query(`UPDATE events SET notification_sent_at = NOW() WHERE id = $1`, [eventId]);

    res.redirect(303, '/admin/billetterie/' + eventId);
  });

  // --- CSV DES REMBOURSEMENTS ---
  router.get('/admin/billetterie/:id(\\d+)/remboursements.csv', requireAdmin, requireSuperAdmin, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    const evRes = await pool.query(`SELECT name FROM events WHERE id = $1`, [eventId]);
    if (!evRes.rows.length) return res.status(404).send('Événement introuvable');

    const orders = await pool.query(
      `SELECT o.order_code, o.buyer_name, o.buyer_phone, o.buyer_email, o.quantity, o.amount, o.transaction_id, o.paid_at
       FROM ticket_orders o WHERE o.event_id = $1 AND o.status = 'paid' ORDER BY o.paid_at`,
      [eventId]
    );

    // ✅ CORRECTION : ajout du ';' dans la regex
    const escCsv = (v) => {
      const s = String(v || '').replace(/"/g, '""');
      return /[",;\n]/.test(s) ? `"${s}"` : s;
    };

    const header = 'Code commande;Nom;Téléphone;Email;Quantité;Montant (FCFA);ID Transaction;Date paiement\n';
    const rows = orders.rows.map(o => [
      escCsv(o.order_code),
      escCsv(o.buyer_name),
      escCsv(o.buyer_phone),
      escCsv(o.buyer_email),
      o.quantity,
      o.amount,
      escCsv(o.transaction_id || ''),
      o.paid_at ? new Date(o.paid_at).toISOString() : ''
    ].join(';')).join('\n');

    const csv = '\uFEFF' + header + rows;
    const filename = `remboursements_${evRes.rows[0].name.replace(/[^a-zA-Z0-9]/g, '_')}_${eventId}.csv`;
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  });

  // --- CSV DES PARTICIPANTS D'UN ÉVÉNEMENT ---
  router.get('/admin/billetterie/:id(\\d+)/participants.csv', requireAdmin, requireSuperAdmin, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    const evRes = await pool.query(`SELECT name FROM events WHERE id = $1`, [eventId]);
    if (!evRes.rows.length) return res.status(404).send('Événement introuvable');

    const orders = await pool.query(
      `SELECT o.buyer_name, o.buyer_phone, o.buyer_email, o.quantity, o.amount, o.order_type, o.order_code,
              TO_CHAR(o.paid_at, 'YYYY-MM-DD HH24:MI') AS paid_at,
              (SELECT COUNT(*)::int FROM tickets t WHERE t.order_id = o.id AND t.status = 'used') AS entered
       FROM ticket_orders o
       WHERE o.event_id = $1 AND o.status = 'paid'
       ORDER BY o.paid_at`,
      [eventId]
    );

    const escCsv = (v) => {
      const s = String(v == null ? '' : v).replace(/"/g, '""');
      return /[",\n;]/.test(s) ? `"${s}"` : s;
    };

    const header = 'Nom;Téléphone;Email;Quantité;Montant (FCFA);Type;Code commande;Date paiement;Entré (O/N)\n';
    const rows = orders.rows.map(o => [
      escCsv(o.buyer_name), escCsv(o.buyer_phone), escCsv(o.buyer_email), o.quantity, o.amount,
      o.order_type === 'invitation' ? 'Invitation' : 'Achat', escCsv(o.order_code),
      escCsv(o.paid_at), o.entered > 0 ? 'Oui' : 'Non'
    ].join(';')).join('\n');

    const csv = '\uFEFF' + header + rows;
    const safeName = evRes.rows[0].name.replace(/[^a-zA-Z0-9]/g, '_');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="participants_${safeName}_${eventId}.csv"`);
    res.send(csv);
  });

  router.post('/admin/billetterie/:id(\\d+)/scan-opens-at', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const val = String(req.body.scan_opens_at || '').trim();
    const dateVal = val ? val + ':00+01:00' : null;
    await pool.query(`UPDATE events SET scan_opens_at = $1 WHERE id = $2`, [dateVal, req.params.id]);
    res.redirect(303, '/admin/billetterie/' + req.params.id);
  });

  router.post('/admin/billetterie/:id(\\d+)/template', requireAdmin, requireSuperAdmin, upload.single('template'), verifyCsrf, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    if (!req.file) return res.redirect(303, '/admin/billetterie/' + eventId);
    
    try {
      const uploaded = await uploadToCloudinary(req.file.buffer, 'trouvemoi/templates', `template_${eventId}_${Date.now()}`, false);
      await pool.query(`UPDATE events SET ticket_template_url = $1 WHERE id = $2`, [uploaded.secure_url, eventId]);
      await logAdminAction('ticket_template_uploaded', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}]`);
    } catch (e) {
      console.error('Erreur upload template:', e);
    }
    res.redirect(303, '/admin/billetterie/' + eventId);
  });

  // GESTION DES CATÉGORIES DE TICKETS
  router.post('/admin/billetterie/:id(\\d+)/categories', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    const name = String(req.body.name || '').trim().slice(0, 100);
    const price = parseInt(req.body.price, 10);
    const quantityTotal = parseInt(req.body.quantity_total, 10);
    const color = String(req.body.color || '#2563eb').slice(0, 20);
    const description = String(req.body.description || '').trim().slice(0, 500);

    if (!name || !(price >= 0) || !(quantityTotal >= 1)) {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Champs invalides.</p></section>`, null));
    }

    try {
      await pool.query(
        `INSERT INTO ticket_categories (event_id, name, price, quantity_total, color, description)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [eventId, name, price, quantityTotal, color, description]
      );
      await logAdminAction('ticket_category_created', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Catégorie "${name}" (${price} F, ${quantityTotal} places)`);
      res.redirect(303, '/admin/billetterie/' + eventId);
    } catch (err) {
      console.error('Erreur création catégorie:', err);
      res.status(500).send(page("Erreur", `<section class="card">${adminBack}<p>Erreur technique.</p></section>`, null));
    }
  });

  router.post('/admin/billetterie/:id(\\d+)/categories/:catId(\\d+)/supprimer', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    const catId = parseInt(req.params.catId, 10);
    try {
      const check = await pool.query(`SELECT quantity_sold FROM ticket_categories WHERE id = $1 AND event_id = $2`, [catId, eventId]);
      if (!check.rows.length) {
        return res.redirect(303, '/admin/billetterie/' + eventId);
      }
      if (check.rows[0].quantity_sold > 0) {
        return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>❌ Impossible de supprimer : des tickets ont déjà été vendus dans cette catégorie.</p></section>`, null));
      }
      await pool.query(`DELETE FROM ticket_categories WHERE id = $1 AND event_id = $2`, [catId, eventId]);
      res.redirect(303, '/admin/billetterie/' + eventId);
    } catch (err) {
      console.error('Erreur suppression catégorie:', err);
      res.redirect(303, '/admin/billetterie/' + eventId);
    }
  });

  router.post('/admin/billetterie/:id(\\d+)/recuperer', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const back = (m) => res.status(400).send(page("Récupération", `<section class="card">${adminBack}<p>${e(m)}</p><p><a href="/admin/billetterie/${e(req.params.id)}">Retour</a></p></section>`, null));
    const r = await pool.query(`SELECT * FROM ticket_orders WHERE order_code = $1 AND event_id = $2`, [String(req.body.order_code || '').trim().toUpperCase(), req.params.id]);
    const order = r.rows[0];
    if (!order) return back('Commande introuvable pour cet événement.');
    if (order.status === 'paid') return back('Cette commande est déjà payée.');
    const tid = String(req.body.transaction_id || '').trim();
    const v = await verifyKkiapayTransaction(tid, order.amount);
    if (!v.success) return back('Kkiapay ne confirme pas cette transaction (inexistante, non réussie ou montant insuffisant).');
    const f = await finalizeOrder(order, tid);
    if (!f.ok) return back('Transaction déjà utilisée ou erreur.');
    await logAdminAction('ticket_order_recovered', 'ticket_order', order.id, `[Par: ${req.adminSession.email || req.adminSession.jti}] commande ${order.order_code}, transaction ${tid}`);
    res.redirect(303, '/admin/billetterie/' + req.params.id);
  });

  // --- AGENTS DE SCAN (création + révocation) ---
  router.post('/admin/billetterie/:id(\\d+)/agents', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    const name = String(req.body.name || '').trim().slice(0, 100);
    if (!name) return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Nom requis.</p></section>`, null));
    
    let code, attempts = 0;
    while (attempts < 10) {
      code = genAgentCode();
      const exists = await pool.query(`SELECT 1 FROM event_agents WHERE code = $1`, [code]);
      if (!exists.rows.length) break;
      attempts++;
    }
    if (attempts >= 10) {
      return res.status(500).send(page("Erreur", `<section class="card">${adminBack}<p>Impossible de générer un code unique. Réessayez.</p></section>`, null));
    }
    
    // ✅ CORRECTION : adminSession.jti au lieu de adminSession.adminId (qui n'existe pas)
    await pool.query(
      `INSERT INTO event_agents (event_id, name, code, created_by) VALUES ($1,$2,$3,$4)`,
      [eventId, name, code, req.adminSession.jti || null]
    );
    await logAdminAction('scan_agent_created', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Agent "${name}" créé (${code})`);
    
    res.send(page("Agent créé", `<section class="card" style="max-width:500px;margin:40px auto;text-align:center;">
      ${adminBack}
      <h2>✅ Agent créé !</h2>
      <p>Communiquez ce code à <strong>${e(name)}</strong> :</p>
      <div style="font-size:40px; font-weight:900; font-family:monospace; color:#1e293b; background:#fef3c7; padding:20px; border-radius:12px; letter-spacing:6px; margin:20px 0;">${e(code)}</div>
      <p style="font-size:13px;color:#b91c1c;"><strong>⚠️ Ce code ne sera plus jamais affiché.</strong> Notez-le immédiatement.</p>
      <p><a href="/admin/billetterie/${eventId}" class="button">Retour à l'événement</a></p>
    </section>`, null));
  });

  router.post('/admin/billetterie/:id(\\d+)/agents/:aid(\\d+)/supprimer', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
    const eventId = parseInt(req.params.id, 10);
    const agentId = parseInt(req.params.aid, 10);
    await pool.query(
      `UPDATE event_agents SET is_active = false, session_token_hash = NULL, session_expires_at = NULL WHERE id = $1 AND event_id = $2`,
      [agentId, eventId]
    );
    await logAdminAction('scan_agent_revoked', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Agent ${agentId} révoqué`);
    res.redirect(303, '/admin/billetterie/' + eventId);
  });
  // ==========================================
  // ORGANISATEUR (lien secret, expire 48 h après l'événement)
  // ==========================================
  async function loadOrganizerEvent(token) {
    if (!/^[A-F0-9]{48}$/.test(String(token))) return { code: 404 };
    const r = await pool.query(`SELECT * FROM events WHERE organizer_token = $1`, [token]);
    const ev = r.rows[0];
    if (!ev) return { code: 404 };
    if (Date.now() > new Date(ev.event_date).getTime() + ORGANIZER_GRACE_HOURS * 3600 * 1000) return { code: 410 };
    return { ev };
  }

  async function categoriesStats(eventId) {
    const r = await pool.query(`
      SELECT id, name, price, quantity_total, quantity_sold, color
      FROM ticket_categories WHERE event_id = $1 ORDER BY display_order, id
    `, [eventId]);
    return r.rows;
  }

  async function salesByDay(eventId) {
    const r = await pool.query(`
      SELECT TO_CHAR(paid_at, 'YYYY-MM-DD') AS day, 
             SUM(quantity)::int AS tickets, 
             SUM(amount)::int AS revenue
      FROM ticket_orders 
      WHERE event_id = $1 AND status = 'paid'
      GROUP BY day ORDER BY day
    `, [eventId]);
    return r.rows;
  }

  async function organizerData(ev) {
    const s = await eventStats(ev.id);
    const ag = await pool.query(`SELECT admin_id, last_seen, ROW_NUMBER() OVER (ORDER BY first_seen, admin_id) AS n FROM scanner_agents WHERE event_id = $1 ORDER BY first_seen, admin_id`, [ev.id]);
    const agents = ag.rows.map(a => ({ n: Number(a.n), online: (Date.now() - new Date(a.last_seen).getTime()) < AGENT_ONLINE_SECONDS * 1000 }));
    const categories = await categoriesStats(ev.id);
    const daily = await salesByDay(ev.id);

    let guests = [];
    if (ev.is_private) {
      // ✅ CORRECTION : ajout de la sous-requête is_revoked
      const gRes = await pool.query(`
        SELECT o.id, o.buyer_name, o.buyer_phone, o.order_code, o.created_at,
               (SELECT COUNT(*)::int FROM tickets t WHERE t.order_id = o.id AND t.status = 'used') AS used_count,
               (SELECT COUNT(*)::int FROM tickets t WHERE t.order_id = o.id) AS total_tickets,
               (SELECT MIN(used_at) FROM tickets t WHERE t.order_id = o.id AND t.status = 'used') AS used_at,
               EXISTS(SELECT 1 FROM tickets t WHERE t.order_id = o.id AND t.is_revoked = true) AS is_revoked
        FROM ticket_orders o 
        WHERE o.event_id = $1 AND o.order_type = 'invitation'
        ORDER BY o.created_at DESC
      `, [ev.id]);
      // ✅ CORRECTION : ajout de id et is_revoked au map
      guests = gRes.rows.map(g => ({
        id: g.id,
        name: g.buyer_name,
        phone: g.buyer_phone,
        order_code: g.order_code,
        invited_at: g.created_at,
        entered: g.used_count > 0,
        used_at: g.used_at,
        is_revoked: g.is_revoked || false
      }));
    }

    return { 
      sold: s.sold, 
      validated: s.validated, 
      duplicates: s.duplicates, 
      remaining: Math.max(s.sold - s.validated, 0), 
      agents, categories, daily,
      is_private: ev.is_private || false,
      invitation_quota: ev.invitation_quota || 0,
      guests,
      view_count: ev.view_count || 0
    };
  }

  router.get('/organisateur/:token', async (req, res) => {
    noStore(res);
    try {
      const o = await loadOrganizerEvent(req.params.token);
      if (o.code === 410) return res.status(410).send(msgPage('Lien expiré', '<p>Ce lien organisateur n\'est plus valide.</p>'));
      if (!o.ev) return res.status(404).send(msgPage('Lien invalide', ''));
      const ev = o.ev;
      const d = await organizerData(ev);
      const box = (id, label, val, color) => `<div class="card" style="text-align:center;"><div id="${id}" style="font-size:38px;font-weight:bold;color:${color};">${val}</div><div style="font-size:14px;">${label}</div></div>`;
      
      const catRows = d.categories.map(c => {
        const sold = c.quantity_sold;
        const total = c.quantity_total;
        const remaining = Math.max(total - sold, 0);
        const percent = total > 0 ? Math.round((sold / total) * 100) : 0;
        return `
          <div style="border:2px solid ${e(c.color)}; border-radius:10px; padding:12px; margin-bottom:10px;">
            <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
              <strong>${e(c.name)}</strong>
              <span>${sold}/${total} · ${remaining} restant(s)</span>
            </div>
            <div style="background:#e2e8f0; border-radius:20px; height:12px; overflow:hidden;">
              <div style="width:${percent}%; height:100%; background:linear-gradient(90deg, #10b981, #059669);"></div>
            </div>
          </div>
        `;
      }).join('') || '<p>Aucune catégorie définie.</p>';

      // ✅ CORRECTION : ajout de la 5e colonne (Action) dans le rendu serveur
      const guestRows = d.is_private ? d.guests.map(g => `
        <tr style="border-bottom:1px solid #e2e8f0; ${g.entered ? 'background:#f0fdf4;' : ''}">
          <td style="padding:10px;">${e(g.name)}</td>
          <td style="padding:10px; font-family:monospace; font-size:13px;">${e(g.phone)}</td>
          <td style="padding:10px;">${e(g.order_code)}</td>
          <td style="padding:10px; font-weight:bold; color:${g.entered ? '#16a34a' : '#64748b'};">
            ${g.entered ? '✅ Entré' : '⏳ Pas encore entré'}
          </td>
          <td style="padding:10px;">${g.entered ? '—' : '⏳'}</td>
        </tr>
      `).join('') : '';

      const privateSection = d.is_private ? `
        <div class="card" style="margin-top:12px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
            <h3 style="margin:0;">🎟️ Invitations</h3>
            <span style="font-size:20px; font-weight:bold; color:#8b5cf6;">
              <span id="guestCount">${d.guests.length}</span> / ${d.invitation_quota}
            </span>
          </div>
          <div style="background:#e2e8f0; border-radius:20px; height:12px; overflow:hidden; margin-bottom:15px;">
            <div id="guestProgress" style="width:${d.invitation_quota > 0 ? Math.round((d.guests.length / d.invitation_quota) * 100) : 0}%; height:100%; background:linear-gradient(90deg, #8b5cf6, #7c3aed); transition:width 0.5s;"></div>
          </div>
          <div style="overflow-x:auto; max-height:500px; overflow-y:auto;">
            <table style="width:100%; font-size:13px; border-collapse:collapse;">
              <thead>
                <tr style="background:#f8fafc; position:sticky; top:0;">
                  <th style="padding:10px; text-align:left;">Invité</th>
                  <th style="padding:10px; text-align:left;">Téléphone</th>
                  <th style="padding:10px; text-align:left;">Code</th>
                  <th style="padding:10px; text-align:left;">Statut</th>
                  <th style="padding:10px; text-align:left;">Action</th>
                </tr>
              </thead>
              <tbody id="guestList">
                ${guestRows || '<tr><td colspan="5" style="padding:15px; text-align:center; color:#64748b;">Aucun invité pour le moment.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      ` : '';

      res.send(page("Suivi de l'événement", `<section style="max-width:640px;margin:20px auto;">
        <h1 style="font-size:22px;">📊 ${e(ev.name)} ${d.is_private ? '🔒' : ''}</h1>
        <p>📅 ${e(fmtDate(ev.event_date))} · 📍 ${e(ev.venue)}</p>
        
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;">
        ${box('views', '👁️ Vues', d.view_count, '#0ea5e9')}${box('sold', d.is_private ? '🎟️ Invitations envoyées' : '🎟️ Billets vendus', d.sold, '#1d4ed8')}${box('validated', '✅ Entrées validées', d.validated, '#16a34a')}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px; margin-top:12px;">
        ${box('remaining', '⏳ Restant à entrer', d.remaining, '#f59e0b')}${box('duplicates', '❌ Tentatives en doublon', d.duplicates, '#dc2626')}
        </div>
        
        ${privateSection}
        
        ${!d.is_private ? `
        <div class="card" style="margin-top:12px;">
          <h3>🎟️ Détail par catégorie</h3>
          ${catRows}
        </div>
        ` : ''}
        
        <div class="card" style="margin-top:12px;">
          <h3>📈 Évolution des ventes (par jour)</h3>
          <canvas id="salesChart" style="max-height:280px;"></canvas>
        </div>
        
        <div class="card" style="margin-top:12px;"><strong>Agents de scan</strong><div id="agents"></div></div>
        <p style="font-size:12px;color:#6b7280;">Mise à jour automatique toutes les 15 secondes.</p>
      </section>
      
      <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
      <script>
      (function(){
        var url = ${JSON.stringify('/organisateur/' + req.params.token + '/data')};
        var isPrivate = ${JSON.stringify(!!d.is_private)};
        
        var dailyData = ${JSON.stringify(d.daily)};
        var labels = dailyData.map(function(d){ return d.day; });
        var tickets = dailyData.map(function(d){ return d.tickets; });
        var revenues = dailyData.map(function(d){ return d.revenue; });
        
        var chart = new Chart(document.getElementById('salesChart'), {
          type: 'line',
          data: {
            labels: labels,
            datasets: [
              { label: isPrivate ? 'Invitations' : 'Billets vendus', data: tickets, borderColor: '#10b981', backgroundColor: 'rgba(16,185,129,0.1)', tension: 0.3, fill: true }
            ]
          },
          options: {
            responsive: true,
            plugins: { legend: { position: 'bottom' } },
            scales: { y: { beginAtZero: true } }
          }
        });
        
        function render(d) {
          ['sold','validated','remaining','duplicates','views'].forEach(function(k){ document.getElementById(k).textContent = d[k]; });
          var box = document.getElementById('agents'); box.textContent = '';
          if (!d.agents.length) { box.textContent = 'Aucun agent.'; } 
          else {
            d.agents.forEach(function(a){ 
              var p = document.createElement('div'); 
              p.textContent = (a.online ? '🟢 ' : '⚪ ') + 'Agent ' + a.n + (a.online ? ' connecté' : ' hors ligne'); 
              box.appendChild(p); 
            });
          }
          
          if (isPrivate && d.guests) {
            document.getElementById('guestCount').textContent = d.guests.length;
            var pct = d.invitation_quota > 0 ? Math.round((d.guests.length / d.invitation_quota) * 100) : 0;
            document.getElementById('guestProgress').style.width = pct + '%';
            
            var tbody = document.getElementById('guestList');
            if (!d.guests.length) {
              tbody.innerHTML = '<tr><td colspan="5" style="padding:15px; text-align:center; color:#64748b;">Aucun invité pour le moment.</td></tr>';
            } else {
              // ✅ CORRECTION : bouton conditionnel (3 états : entré / révoqué / à révoquer)
              tbody.innerHTML = d.guests.map(function(g){
                var revokeBtn;
                if (g.entered) {
                  revokeBtn = '<span style="color:#64748b; font-size:11px;">Déjà entré</span>';
                } else if (g.is_revoked) {
                  revokeBtn = '<span style="color:#ef4444; font-size:11px; font-weight:bold;">🚫 Révoqué</span>';
                } else {
                  revokeBtn = '<button onclick="revoquer(' + g.id + ', \\'' + g.name.replace(/'/g, '') + '\\')" style="background:#ef4444;color:white;border:none;padding:4px 8px;border-radius:6px;font-size:11px;cursor:pointer;">🚫 Révoquer</button>';
                }
                return '<tr style="border-bottom:1px solid #e2e8f0;' + (g.entered ? 'background:#f0fdf4;' : '') + '">' +
                  '<td style="padding:10px;">' + g.name.replace(/[<>&]/g, '') + '</td>' +
                  '<td style="padding:10px; font-family:monospace; font-size:13px;">' + g.phone + '</td>' +
                  '<td style="padding:10px;">' + g.order_code + '</td>' +
                  '<td style="padding:10px; font-weight:bold; color:' + (g.entered ? '#16a34a' : '#64748b') + ';">' +
                    (g.entered ? '✅ Entré' : '⏳ Pas encore entré') + '</td>' +
                  '<td style="padding:10px;">' + revokeBtn + '</td>' +
                '</tr>';
              }).join('');
            }
          }
        }
        
        function load() { 
          fetch(url, { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){ 
            if (!d.error) { 
              render(d);
              chart.data.labels = d.daily.map(function(x){ return x.day; });
              chart.data.datasets[0].data = d.daily.map(function(x){ return x.tickets; });
              chart.update();
            }
          }).catch(function(){}); 
        }
        window.revoquer = async function(guestId, name) {
          if (!confirm('Révoquer l\\'invitation de ' + name + ' ? Cette personne ne pourra plus entrer le jour J.')) return;
          try {
            const res = await fetch('/organisateur/' + window.location.pathname.split('/').pop() + '/revoquer/' + guestId, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' }
            });
            const d = await res.json();
            if (d.ok) {
              location.reload();
            } else {
              alert('Erreur: ' + (d.error || 'inconnue'));
            }
          } catch (e) {
            alert('Erreur réseau');
          }
        };
        render(${JSON.stringify(d)}); 
        setInterval(load, 15000);
      })();
      </script>`, null));
    } catch (err) { console.error(err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); }
  });

  // ✅ NOUVELLE ROUTE : /organisateur/:token/data (polling temps réel)
  router.get('/organisateur/:token/data', async (req, res) => {
    noStore(res);
    try {
      const o = await loadOrganizerEvent(req.params.token);
      if (!o.ev) return res.status(404).json({ error: 'Lien invalide' });
      const d = await organizerData(o.ev);
      res.json(d);
    } catch (err) {
      console.error('organizer data error:', err.message);
      res.status(500).json({ error: 'Erreur technique' });
    }
  });

  // --- RÉVOCATION PAR L'ORGANISATEUR ---
  router.post('/organisateur/:token/revoquer/:orderId(\\d+)', async (req, res) => {
    try {
      const o = await loadOrganizerEvent(req.params.token);
      if (!o.ev) return res.status(404).json({ ok: false, error: 'Lien invalide' });
      
      const orderId = parseInt(req.params.orderId, 10);
      const eventId = o.ev.id;
      
      const orderRes = await pool.query(`SELECT id, buyer_name, buyer_phone FROM ticket_orders WHERE id = $1 AND event_id = $2`, [orderId, eventId]);
      if (!orderRes.rows.length) return res.status(404).json({ ok: false, error: 'Commande introuvable' });
      
      await pool.query(
        `UPDATE tickets SET is_revoked = true, revoked_at = NOW(), revoked_reason = 'Révoqué par l''organisateur' WHERE order_id = $1 AND event_id = $2`,
        [orderId, eventId]
      );
      
      // ✅ CORRECTION : log enrichi avec le nom et téléphone de l'invité
      const info = orderRes.rows[0];
      await logAdminAction('ticket_revoked_organizer', 'ticket', orderId, `Révoqué depuis lien organisateur · Événement ${eventId} · ${info.buyer_name || '?'} (${info.buyer_phone || '?'})`);
      res.json({ ok: true });
    } catch (e) {
      console.error('Erreur révocation:', e);
      res.status(500).json({ ok: false, error: 'Erreur technique' });
    }
  });

  // ==========================================
  // BLOC 6 : PAGE PUBLIQUE D'INVITATION
  // ==========================================
  router.get('/invitation/:token', async (req, res) => {
    noStore(res);
    try {
      const token = String(req.params.token);
      if (!/^[A-F0-9]{48}$/.test(token)) return res.status(404).send(msgPage('Lien invalide', ''));
      
      const r = await pool.query(
        `SELECT * FROM events WHERE invitation_token = $1 AND is_private = true AND status IN ('published', 'closed')`,
        [token]
      );
      const ev = r.rows[0];
      if (!ev) return res.status(404).send(msgPage('Lien invalide', '<p>Ce lien d\'invitation n\'existe pas ou n\'est plus valide.</p>'));

      const expTime = new Date(ev.event_date).getTime() + ORGANIZER_GRACE_HOURS * 3600 * 1000;
      if (Date.now() > expTime) {
        return res.status(410).send(msgPage('Événement terminé', '<p>Cet événement est terminé.</p>'));
      }

      const countRes = await pool.query(
        `SELECT COALESCE(SUM(quantity), 0)::int AS n FROM ticket_orders 
         WHERE event_id = $1 AND order_type = 'invitation'`,
        [ev.id]
      );
      const totalInvited = countRes.rows[0].n;
      const quota = ev.invitation_quota || 0;
      const remaining = Math.max(quota - totalInvited, 0);

      const err = req.query.err ? `<p style="color:#b91c1c;font-weight:bold;">${e(String(req.query.err).slice(0, 200))}</p>` : '';

      let form;
      if (remaining <= 0) {
        form = `<div style="background:#fef2f2; border:1px solid #fecaca; padding:20px; border-radius:12px; text-align:center;">
          <p style="color:#991b1b; font-weight:bold; margin:0;">🚫 Toutes les invitations ont été distribuées</p>
        </div>`;
      } else {
        form = `
          <div style="background:#fef3c7; padding:12px; border-radius:8px; margin-bottom:15px; text-align:center;">
            <p style="margin:0; font-size:14px; color:#92400e;">🎟️ <strong>${remaining}</strong> invitation(s) restante(s)</p>
          </div>
          <form method="POST" action="/invitation/${token}/inscrire">
            <label>Nom complet *</label>
            <input name="full_name" required maxlength="150" autocomplete="name" placeholder="Ex: Jean Dupont">
            <label>Téléphone (pour recevoir votre QR code) *</label>
            <input name="phone" required maxlength="20" pattern="01[0-9]{8}" inputmode="tel" placeholder="01XXXXXXXX" autocomplete="tel">
            <button class="button" type="submit" style="width:100%; margin-top:12px;">Recevoir mon invitation</button>
          </form>
        `;
      }

      res.send(page(ev.name, `<section class="card" style="max-width:560px;margin:20px auto;">
        ${ev.image_url ? `<img src="${e(evImg(ev.image_url, 900))}" alt="${e(ev.name)}" style="width:100%;max-height:360px;object-fit:cover;border-radius:10px;margin-bottom:12px;">` : ''}
        <div style="text-align:center; margin-bottom:15px;">
          <span style="background:#8b5cf6; color:white; padding:4px 12px; border-radius:20px; font-size:12px; font-weight:bold;">🔒 Sur invitation</span>
        </div>
        <h1 style="margin-top:0; text-align:center;">${e(ev.name)}</h1>
        <p style="text-align:center;">📅 ${e(fmtDate(ev.event_date))}</p>
        <p style="text-align:center;">📍 ${e(ev.venue)}</p>
        ${ev.description ? `<p>${e(ev.description).replace(/\n/g, '<br>')}</p>` : ''}
        ${err}
        ${form}
      </section>`, null));
    } catch (err) { 
      console.error(err); 
      res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); 
    }
  });

  // --- INSCRIPTION INVITÉ ---
  router.post('/invitation/:token/inscrire', async (req, res) => {
    const back = (m) => res.redirect(303, `/invitation/${req.params.token}?err=${encodeURIComponent(m)}`);
    if (!(await takeRateLimit('invite_' + clientIp(req), 10, 15 * 60 * 1000))) {
      return back('Trop de tentatives. Réessayez dans quelques minutes.');
    }

    const fullName = String(req.body.full_name || '').trim().slice(0, 150);
    const phone = String(req.body.phone || '').replace(/[^\d]/g, '').slice(0, 20);

    if (fullName.length < 2) return back('Veuillez entrer votre nom complet.');
    if (!/^01[0-9]{8}$/.test(phone)) return back('Numéro de téléphone invalide (ex: 0196579102).');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['invitation-' + req.params.token]);

      const evRes = await client.query(
        `SELECT * FROM events WHERE invitation_token = $1 AND is_private = true AND status IN ('published', 'closed') FOR UPDATE`,
        [req.params.token]
      );
      const ev = evRes.rows[0];
      if (!ev) { await client.query('ROLLBACK'); return back('Lien invalide.'); }

      const expTime = new Date(ev.event_date).getTime() + ORGANIZER_GRACE_HOURS * 3600 * 1000;
      if (Date.now() > expTime) { await client.query('ROLLBACK'); return back('Événement terminé.'); }

      const existing = await client.query(
        `SELECT id FROM ticket_orders 
         WHERE event_id = $1 AND buyer_phone = $2 AND order_type = 'invitation' LIMIT 1`,
        [ev.id, phone]
      );
      if (existing.rows.length) {
        await client.query('ROLLBACK');
        return back('Ce numéro est déjà enregistré pour cet événement. Si vous n\'avez pas reçu votre QR code, contactez l\'organisateur.');
      }

      const countRes = await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::int AS n FROM ticket_orders WHERE event_id = $1 AND order_type = 'invitation'`,
        [ev.id]
      );
      if (countRes.rows[0].n >= (ev.invitation_quota || 0)) {
        await client.query('ROLLBACK');
        return back('Toutes les invitations ont été distribuées.');
      }

      const orderCode = newCode(4);
      const accessToken = newCode(24);
      const orderRes = await client.query(
        `INSERT INTO ticket_orders (order_code, event_id, buyer_name, buyer_email, buyer_phone, quantity, amount, status, access_token, paid_at, order_type)
         VALUES ($1, $2, $3, $4, $5, 1, 0, 'paid', $6, NOW(), 'invitation')
         RETURNING id`,
        [orderCode, ev.id, fullName, '', phone, accessToken]
      );

      const ticketCode = 'TM-' + newCode(10);
      await client.query(
        `INSERT INTO tickets (order_id, event_id, ticket_code, category_id) VALUES ($1, $2, $3, NULL)`,
        [orderRes.rows[0].id, ev.id, ticketCode]
      );

      await client.query('COMMIT');
      res.redirect(303, `/invitation/succes/${accessToken}`);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('invitation error:', err);
      back('Erreur technique, veuillez réessayer.');
    } finally { client.release(); }
  });

  // --- PAGE SUCCÈS INVITATION (QR CODE) ---
  router.get('/invitation/succes/:accessToken', async (req, res) => {
    noStore(res);
    try {
      const token = String(req.params.accessToken);
      if (!/^[A-F0-9]{48}$/.test(token)) return res.status(404).send(msgPage('Lien invalide', ''));

      const r = await pool.query(
        `SELECT o.*, ev.name AS event_name, ev.event_date, ev.venue 
         FROM ticket_orders o JOIN events ev ON ev.id = o.event_id 
         WHERE o.access_token = $1 AND o.status = 'paid' AND o.order_type = 'invitation'`,
        [token]
      );
      const o = r.rows[0];
      if (!o) return res.status(404).send(msgPage('Lien invalide', '<p>Aucune invitation trouvée pour ce lien.</p>'));

      const t = await pool.query(`SELECT * FROM tickets WHERE order_id = $1 ORDER BY id`, [o.id]);
      const items = [];
      for (const tk of t.rows) {
        const qr = await QRCode.toDataURL(tk.ticket_code, { width: 280, margin: 2, errorCorrectionLevel: 'M' });
        items.push(`<div class="card" style="text-align:center;margin-bottom:16px;${tk.status === 'used' ? 'opacity:.55;' : ''}">
          <h3 style="margin:0 0 6px;">Votre invitation</h3>
          <img src="${qr}" alt="QR code" width="240" height="240" style="max-width:100%;height:auto;">
          <p style="margin:6px 0;font-family:monospace;font-size:13px;">${e(tk.ticket_code)}</p>
          <p style="margin:0;font-weight:bold;color:${tk.status === 'used' ? '#b91c1c' : '#15803d'};">${tk.status === 'used' ? '❌ Déjà utilisé' : '✅ Valide'}</p>
        </div>`);
      }

      res.send(page("Mon invitation", `<section style="max-width:420px;margin:20px auto;text-align:center;">
        <h1 style="font-size:22px;">🎉 Inscription confirmée !</h1>
        <p>Votre invitation pour <strong>${e(o.event_name)}</strong> est enregistrée.</p>
        <p style="font-size:14px;color:#64748b;">📅 ${e(fmtDate(o.event_date))}<br>📍 ${e(o.venue)}<br>👤 ${e(o.buyer_name)}</p>

        <div style="background:#fef3c7;padding:12px;border-radius:8px;margin:15px 0;font-size:13px;text-align:left;">
          ⚠️ <strong>Enregistrez cette page ou faites une capture d'écran.</strong> 
          C'est votre seule preuve d'inscription. Le QR code n'est valable qu'une seule fois.
        </div>

        ${items.join('')}

        <a href="/invitation/succes/${token}" class="button" style="margin-top:10px;">📥 Retrouver ma page</a>
      </section>`, null));
    } catch (err) { 
      console.error(err); 
      res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); 
    }
  });

  return router;
};
