const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');

module.exports = function(pool, page, escapeHtml, requireAdmin, verifyCsrf, getCsrf, logAdminAction, verifyKkiapayTransaction, takeRateLimit, APP_URL, upload, uploadToCloudinary, sendSMS, sendEmailInfobip, bcrypt, notify, facturer) {
const router = express.Router();
  const e = escapeHtml;
  const MAX_QTY = 10;
  const HOLD_MINUTES = 20;
  const ORGANIZER_GRACE_HOURS = 48;
  const AGENT_ONLINE_SECONDS = 60;
  const GUESTS_PER_PAGE = 10;

  const fmtDate = (d) => new Date(d).toLocaleString('fr-FR', { timeZone: 'Africa/Porto-Novo', dateStyle: 'full', timeStyle: 'short' });
  const fmtDateShort = (d) => new Date(d).toLocaleDateString('fr-FR', { timeZone: 'Africa/Porto-Novo', day: 'numeric', month: 'short' });
  const fmtMoney = (n) => Number(n || 0).toLocaleString('fr-FR') + ' FCFA';
  const newCode = (bytes) => crypto.randomBytes(bytes).toString('hex').toUpperCase();
  const clientIp = (req) => String(req.ip || req.headers['x-forwarded-for'] || 'x');
  const noStore = (res) => { res.set('Cache-Control', 'no-store'); res.set('X-Robots-Tag', 'noindex, nofollow'); };
  const evImg = (url, w) => String(url || '').replace('/upload/', `/upload/f_auto,q_auto,w_${w}/`);
  const adminBack = `<p><a href="/admin/dashboard">← Dashboard admin</a> · <a href="/admin/billetterie">🎟️ Billetterie</a> · <a href="/admin/scanner">📷 Scanner</a></p>`;

  function readCookieSimple(req, name) {
    for (const item of (req.headers.cookie || '').split(';')) {
      const [k, ...v] = item.trim().split('=');
      if (k === name) return v.join('=');
    }
    return null;
  }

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

  async function getEventDays(eventId) {
    const r = await pool.query(
      `SELECT id, day_date, name, schedule, invitation_quota, template_url FROM event_days WHERE event_id = $1 ORDER BY day_date ASC`,
      [eventId]);
    return r.rows;
  }

  async function getActiveDayIds(eventId) {
    const r = await pool.query(`
      SELECT d.id
      FROM event_days d
      JOIN events e ON e.id = d.event_id
      WHERE d.event_id = $1
        AND (
          d.day_date = (NOW() AT TIME ZONE 'Africa/Porto-Novo')::date
          OR (
            COALESCE(e.scan_grace_hours, 0) > 0
            AND d.day_date = (NOW() AT TIME ZONE 'Africa/Porto-Novo' - (COALESCE(e.scan_grace_hours, 0) || ' hours')::interval)::date
            AND EXTRACT(HOUR FROM (NOW() AT TIME ZONE 'Africa/Porto-Novo')) < COALESCE(e.scan_grace_hours, 0)
          )
        )
    `, [eventId]);
    return new Set(r.rows.map(r => r.id));
  }

  async function getActiveDays(eventId) {
    const r = await pool.query(`
      SELECT d.id, d.name, d.day_date,
             CASE WHEN d.day_date = (NOW() AT TIME ZONE 'Africa/Porto-Novo')::date 
                  THEN true ELSE false END AS is_today
      FROM event_days d
      JOIN events e ON e.id = d.event_id
      WHERE d.event_id = $1
        AND (
          d.day_date = (NOW() AT TIME ZONE 'Africa/Porto-Novo')::date
          OR (
            COALESCE(e.scan_grace_hours, 0) > 0
            AND d.day_date = (NOW() AT TIME ZONE 'Africa/Porto-Novo' - (COALESCE(e.scan_grace_hours, 0) || ' hours')::interval)::date
            AND EXTRACT(HOUR FROM (NOW() AT TIME ZONE 'Africa/Porto-Novo')) < COALESCE(e.scan_grace_hours, 0)
          )
        )
      ORDER BY is_today DESC, d.day_date DESC
    `, [eventId]);
    return r.rows;
  }

  // ✅ Résolution du template pour un billet : catégorie > jour > événement > null
  function resolveTemplate(tk, order, dayTemplateUrl) {
    if (tk.category_template_url) return tk.category_template_url;
    if (dayTemplateUrl) return dayTemplateUrl;
    if (order.ticket_template_url) return order.ticket_template_url;
    return null;
  }

  // ✅ Rendu HTML d'un billet avec modèle (2 zones : QR + code manuel en dessous)
  function renderTicketWithTemplate(tk, order, dayTemplateUrl, opts = {}) {
    const { qrDataUrl, dayLabel, categoryName } = opts;
    const templateUrl = resolveTemplate(tk, order, dayTemplateUrl);
    const revoked = tk.is_revoked;
    const used = tk.status === 'used';
    const idx = opts.index || 1;

    // Template par catégorie/jour/événement
    if (templateUrl) {
      return `
        <div id="ticket-${idx}" style="position:relative; width:100%; max-width:600px; margin:0 auto 16px; aspect-ratio:3/2; ${used || revoked ? 'opacity:0.55;' : ''}">
          <img src="${e(evImg(templateUrl, 1536))}" crossorigin="anonymous" alt="Ticket" style="width:100%; height:100%; border-radius:8px; display:block; object-fit:contain;">
          
          <!-- QR code : position fixe (top 67.5%, right 5%, width 20%, aspect-ratio 1) -->
          <div style="position:absolute; top:67.5%; right:5%; width:20%; aspect-ratio:1; display:flex; align-items:center; justify-content:center; background:#FFFFFF; padding:6px; box-sizing:border-box;">
            <img src="${qrDataUrl}" alt="QR" style="width:100%; height:100%; object-fit:contain;">
          </div>
          
          <!-- Code manuel : position fixe (bottom 0.5%, right 5%, width 20%, height 1.5%) -->
          <div style="position:absolute; bottom:0.5%; right:5%; width:20%; height:1.5%; display:flex; align-items:center; justify-content:center; font-family:monospace; font-size:10px; font-weight:bold; color:#0f172a; overflow:hidden; white-space:nowrap;">
            ${e(tk.ticket_code)}
          </div>
          
          ${revoked ? '<div style="position:absolute; top:50%; left:50%; transform:translate(-50%,-50%) rotate(-15deg); background:#dc2626; color:white; padding:8px 20px; font-size:20px; font-weight:bold; border-radius:8px; z-index:5;">RÉVOQUÉ</div>' : ''}
          ${used ? '<div style="position:absolute; top:50%; left:50%; transform:translate(-50%,-50%) rotate(-15deg); background:#64748b; color:white; padding:8px 20px; font-size:20px; font-weight:bold; border-radius:8px; z-index:5;">DÉJÀ UTILISÉ</div>' : ''}
        </div>
      `;
    }

    // Fallback : billet HTML simple
    return `
      <div class="card" style="text-align:center;margin-bottom:16px;${used || revoked ? 'opacity:.55;' : ''}">
        <h3 style="margin:0 0 6px;">Billet ${idx} / ${opts.total || 1}</h3>
        ${dayLabel ? `<p style="margin:0 0 8px; font-weight:bold; color:#8b5cf6;">📅 ${e(dayLabel)}</p>` : ''}
        <img src="${qrDataUrl}" alt="QR code" width="240" height="240" style="max-width:100%;height:auto;">
        <p style="margin:6px 0;font-family:monospace;font-size:13px;">${e(tk.ticket_code)}</p>
        <p style="margin:0;font-weight:bold;color:${revoked ? '#dc2626' : used ? '#b91c1c' : '#15803d'};">${revoked ? '❌ Révoqué' : used ? '❌ Déjà utilisé' : '✅ Valide'}</p>
      </div>
    `;
  }

  // ✅ Fonction de téléchargement robuste (html2canvas + clone + CORS)
  function downloadTicketScript() {
    return `
      <script src="https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js"></script>
      <script>
        async function downloadTicket(n) {
          const el = document.getElementById('ticket-' + n);
          if (!el) { alert('Ticket introuvable'); return; }
          try {
            // Cloner et forcer dimensions (contourne bug aspect-ratio)
            const clone = el.cloneNode(true);
            clone.style.position = 'fixed';
            clone.style.left = '-9999px';
            clone.style.top = '0';
            clone.style.width = '1200px';
            clone.style.height = '800px';
            clone.style.aspectRatio = 'auto';
            clone.style.transform = 'none';
            document.body.appendChild(clone);

            // Attendre chargement des images
            const imgs = clone.querySelectorAll('img');
            await Promise.all(Array.from(imgs).map(img => {
              if (img.complete) return Promise.resolve();
              return new Promise(res => { img.onload = res; img.onerror = res; });
            }));

            const canvas = await html2canvas(clone, {
              scale: 1,
              backgroundColor: null,
              useCORS: true,
              allowTaint: false,
              width: 1200,
              height: 800
            });

            document.body.removeChild(clone);

            const link = document.createElement('a');
            link.download = 'ticket-trouvemoi-' + n + '.png';
            link.href = canvas.toDataURL('image/png');
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
          } catch (err) {
            console.error('Erreur téléchargement:', err);
            alert('Téléchargement impossible sur ce navigateur. Faites une capture d\\'écran du billet.');
          }
        }
      </script>
    `;
  }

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

      await client.query(
        `UPDATE ticket_orders SET status = 'paid', transaction_id = $1, paid_at = NOW() WHERE id = $2`,
        [String(transactionId), order.id]);

      if (order.category_id) {
        await client.query(`UPDATE ticket_categories SET quantity_sold = quantity_sold + $1 WHERE id = $2`, [order.quantity, order.category_id]);
      }

      for (let i = 0; i < order.quantity; i++) {
        await client.query(
          `INSERT INTO tickets (order_id, event_id, ticket_code, category_id, day_id, valid_until)
           SELECT $1, $2, $3, $4, $5::integer,
                  CASE WHEN $5::integer IS NOT NULL THEN (
                    SELECT (d.day_date + INTERVAL '1 day' + (COALESCE(e.scan_grace_hours, 0) || ' hours')::interval)::timestamptz
                    FROM event_days d JOIN events e ON e.id = d.event_id WHERE d.id = $5::integer
                  ) ELSE NULL END`,
          [order.id, order.event_id, 'TM-' + newCode(10), order.category_id || null, order.day_id || null]);
      }

      await client.query('COMMIT');
      if (facturer && Number(cur.rows[0].amount) > 0) {
        facturer({ serviceLabel: `Achat de billet(s) — commande ${cur.rows[0].order_code || order.id}`, amount: cur.rows[0].amount, provider: 'kkiapay', transactionRef: String(transactionId), payerName: cur.rows[0].buyer_name, payerEmail: cur.rows[0].buyer_email, payerPhone: cur.rows[0].buyer_phone });
      }
      return { ok: true };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('finalizeOrder error:', err.message);
      return { ok: false, reason: 'error' };
    } finally { client.release(); }
  }

  async function issueFreeTickets(orderId, eventId, categoryId, dayId, qty) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['ticket-order-' + orderId]);
      await client.query(`UPDATE ticket_orders SET status = 'paid', paid_at = NOW() WHERE id = $1`, [orderId]);
      if (categoryId) {
        await client.query(`UPDATE ticket_categories SET quantity_sold = quantity_sold + $1 WHERE id = $2`, [qty, categoryId]);
      }
      for (let i = 0; i < qty; i++) {
        await client.query(
          `INSERT INTO tickets (order_id, event_id, ticket_code, category_id, day_id, valid_until)
           SELECT $1, $2, $3, $4, $5::integer,
                  CASE WHEN $5::integer IS NOT NULL THEN (
                    SELECT (d.day_date + INTERVAL '1 day' + (COALESCE(e.scan_grace_hours, 0) || ' hours')::interval)::timestamptz
                    FROM event_days d JOIN events e ON e.id = d.event_id WHERE d.id = $5::integer
                  ) ELSE NULL END`,
          [orderId, eventId, 'TM-' + newCode(10), categoryId || null, dayId || null]);
      }
      await client.query('COMMIT');
      return { ok: true };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('issueFreeTickets error:', err.message);
      return { ok: false };
    } finally { client.release(); }
  }

  const msgPage = (title, body) => page(title, `<section style="max-width:560px;margin:40px auto;padding:32px 24px;text-align:center;background:#ffffff;border:1px solid #e5e7eb;border-radius:18px;box-shadow:0 8px 24px rgba(15,23,42,.08);"><h2 style="margin-top:0;color:#0f172a;">${e(title)}</h2><div style="color:#475569;line-height:1.6;">${body}</div><p><a href="/billetterie" style="display:inline-block;margin-top:10px;background:#1e3a8a;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:700;">Voir la billetterie</a></p></section>`, null);

  router.get('/billetterie', async (req, res) => {
    try {
      const r = await pool.query(`
        SELECT e.*,
          (SELECT MAX(day_date) FROM event_days WHERE event_id = e.id) AS last_day_date,
          (SELECT COUNT(*) FROM event_days WHERE event_id = e.id) AS day_count
        FROM events e
        WHERE e.status = 'published'
          AND COALESCE(e.archived_at, NULL) IS NULL
          AND COALESCE(e.is_private, false) = false
          AND (
            e.event_date > NOW() - INTERVAL '6 hours'
            OR EXISTS (SELECT 1 FROM event_days d WHERE d.event_id = e.id AND d.day_date >= CURRENT_DATE - INTERVAL '1 day')
          )
        ORDER BY e.event_date ASC
      `);

      const cards = r.rows.map(ev => {
        const dayCount = Number(ev.day_count || 0);
        let dateDisplay;
        if (dayCount > 1 && ev.last_day_date) {
          dateDisplay = `Du ${fmtDateShort(ev.event_date)} au ${fmtDateShort(ev.last_day_date)} · ${dayCount} jours`;
        } else {
          dateDisplay = fmtDate(ev.event_date);
        }
        const dObj = new Date(ev.event_date);
        const dDay = dObj.toLocaleDateString('fr-FR', { timeZone: 'Africa/Porto-Novo', day: 'numeric' });
        const dMon = dObj.toLocaleDateString('fr-FR', { timeZone: 'Africa/Porto-Novo', month: 'short' }).toUpperCase();
        return `
          <article style="background:#ffffff;border:1px solid #e5e7eb;border-radius:16px;overflow:hidden;box-shadow:0 4px 14px rgba(15,23,42,.08);display:flex;flex-direction:column;">
            <div style="position:relative;background:#1e3a8a;">
              ${ev.image_url ? `<img src="${e(evImg(ev.image_url, 700))}" alt="${e(ev.name)}" loading="lazy" style="width:100%;height:200px;object-fit:cover;display:block;">` : `<div style="height:200px;display:flex;align-items:center;justify-content:center;font-size:56px;color:#ffffff;">🎟️</div>`}
              <div style="position:absolute;top:12px;left:12px;background:#ffffff;border-radius:10px;padding:6px 12px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.2);line-height:1.1;">
                <div style="font-size:20px;font-weight:800;color:#0f172a;">${e(dDay)}</div><div style="font-size:11px;font-weight:700;color:#1e3a8a;">${e(dMon)}</div>
              </div>
              ${dayCount > 1 ? `<span style="position:absolute;top:12px;right:12px;background:#0f172a;color:#ffffff;padding:4px 10px;border-radius:999px;font-size:11px;font-weight:700;">${dayCount} JOURS</span>` : ''}
            </div>
            <div style="padding:16px;display:flex;flex-direction:column;gap:8px;flex:1;">
              <h3 style="margin:0;font-size:18px;color:#0f172a;">${e(ev.name)}</h3>
              <div style="font-size:13px;color:#475569;">📅 ${e(dateDisplay)}</div>
              <div style="font-size:13px;color:#475569;">📍 ${e(ev.venue)}</div>
              <div style="display:flex;justify-content:space-between;align-items:center;margin-top:auto;padding-top:10px;">
                <span style="font-weight:800;color:#0f172a;font-size:16px;">${Number(ev.ticket_price) > 0 ? e(fmtMoney(ev.ticket_price)) : 'Gratuit'}</span>
                <a href="/billetterie/${ev.id}" style="background:#1e3a8a;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:700;font-size:14px;">Réserver</a>
              </div>
            </div>
          </article>`;
      }).join('') || `<div style="grid-column:1/-1;text-align:center;padding:40px;color:#64748b;background:#f8fafc;border-radius:16px;">Aucun événement à venir pour le moment.</div>`;

      res.send(page("Événements", `<section style="max-width:1040px;margin:0 auto;padding:0 12px;">
        <div style="background:linear-gradient(135deg,#1e3a8a,#312e81);color:#ffffff;border-radius:20px;padding:32px 24px;margin:16px 0 24px;text-align:center;">
          <h1 style="margin:0 0 8px;font-size:30px;color:#ffffff;">🎟️ Billetterie</h1>
          <p style="margin:0;opacity:.9;">Réservez vos billets en toute sécurité, recevez-les instantanément.</p>
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:18px;">${cards}</div>
        <p style="text-align:center;margin:28px 0;"><a href="/mes-billets" style="display:inline-block;background:#ffffff;color:#1e3a8a;border:2px solid #1e3a8a;padding:12px 22px;border-radius:10px;font-weight:700;text-decoration:none;">🔍 Retrouver mes billets</a></p></section>`, null, { canonical: '/billetterie' }));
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

      if (!ev.is_private) {
        try {
          let visitorId = readCookieSimple(req, 'tm_visitor_id');
          if (!visitorId || visitorId.length < 20) {
            visitorId = crypto.randomBytes(16).toString('hex');
            res.append('Set-Cookie', `tm_visitor_id=${visitorId}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 60 * 60}`);
          }
          const existing = await pool.query(`SELECT 1 FROM event_views WHERE event_id = $1 AND visitor_id = $2 AND view_date = CURRENT_DATE`, [ev.id, visitorId]);
          if (!existing.rows.length) {
            await pool.query(`INSERT INTO event_views (event_id, visitor_id, view_date) VALUES ($1, $2, CURRENT_DATE) ON CONFLICT DO NOTHING`, [ev.id, visitorId]);
            await pool.query(`UPDATE events SET view_count = COALESCE(view_count, 0) + 1 WHERE id = $1`, [ev.id]);
          }
        } catch (trackErr) { console.error('view tracking:', trackErr.message); }
      }

      const days = await getEventDays(ev.id);
      const isMultiDay = days.length > 1;
      const catsRes = await pool.query(
        `SELECT id, name, price, quantity_total, quantity_sold, color, description, day_id, template_url
         FROM ticket_categories WHERE event_id = $1 ORDER BY day_id NULLS LAST, display_order, id`,
        [ev.id]);
      const catsByDay = {};
      for (const cat of catsRes.rows) {
        const key = cat.day_id || 'none';
        if (!catsByDay[key]) catsByDay[key] = [];
        catsByDay[key].push(cat);
      }

      let remainingTotal;
      if (catsRes.rows.length > 0) {
        remainingTotal = catsRes.rows.reduce((sum, c) => sum + (c.quantity_total - c.quantity_sold), 0);
      } else {
        remainingTotal = ev.capacity - await soldCount(pool, ev.id);
      }

      const err = req.query.err ? `<p style="color:#991b1b;font-weight:700;background:#fee2e2;border:2px solid #ef4444;padding:12px 16px;border-radius:12px;">❌ ${e(String(req.query.err).slice(0, 200))}</p>` : '';
      const success = req.query.success ? `<p style="color:#166534;font-weight:700;background:#dcfce7;border:2px solid #22c55e;padding:12px 16px;border-radius:12px;">✅ ${e(String(req.query.success).slice(0, 200))}</p>` : '';

      const renderCatCard = (cat, dayId, dayName) => {
        const sold = cat.quantity_sold;
        const total = cat.quantity_total;
        const remaining = Math.max(total - sold, 0);
        const percent = total > 0 ? Math.round((sold / total) * 100) : 0;
        const isSoldOut = remaining <= 0;
        const isFree = Number(cat.price) === 0;

        return `
          <div style="border:1px solid #e5e7eb; border-left:6px solid ${e(cat.color)}; border-radius:14px; padding:16px; margin-bottom:12px; background:${isSoldOut ? '#f3f4f6' : '#ffffff'}; box-shadow:0 2px 8px rgba(15,23,42,.05);">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <div>
                <strong style="font-size:18px; color:#0f172a;">${e(cat.name)}</strong>
                ${isFree ? '<span style="background:#10b981; color:white; padding:2px 8px; border-radius:12px; font-size:11px; margin-left:6px; font-weight:bold;">GRATUIT</span>' : ''}
              </div>
              <strong style="font-size:20px; color:#0f172a;">${isFree ? 'Gratuit' : e(fmtMoney(cat.price))}</strong>
            </div>
            ${cat.description ? `<p style="font-size:13px; color:#64748b; margin:4px 0;">${e(cat.description)}</p>` : ''}
            <div style="background:#e2e8f0; border-radius:20px; height:8px; overflow:hidden; margin:10px 0;">
              <div style="width:${percent}%; height:100%; background:linear-gradient(90deg, #10b981, #059669); border-radius:20px;"></div>
            </div>
            <p style="font-size:13px; color:#475569; margin:5px 0;">
              <strong style="color:#10b981;">${percent}%</strong> vendus · 
              ${isSoldOut ? '<strong style="color:#ef4444;">🚫 Complet</strong>' : `<strong>${remaining}</strong> place(s) restante(s)`}
            </p>
            ${!isSoldOut ? `
              <button type="button" onclick="selectCategory(${cat.id}, ${dayId || 'null'}, '${e(cat.name).replace(/'/g, '\\\'')}', ${cat.price})" style="width:100%; padding:13px; background:#1e3a8a; color:#ffffff; border:none; border-radius:10px; font-weight:700; font-size:15px; cursor:pointer; margin-top:8px;">
                ${isFree ? 'S\'inscrire gratuitement' : 'Choisir cette catégorie'}
              </button>
            ` : ''}
          </div>
        `;
      };

      let categoriesHtml = '';
      if (isMultiDay) {
        categoriesHtml = `
          <h3>🎟️ Choisissez votre jour</h3>
          <div style="display:flex; gap:8px; overflow-x:auto; margin-bottom:15px; padding-bottom:5px;">
            ${days.map((d, i) => `
              <button type="button" onclick="selectDay(${i})" id="tab-day-${i}"
                      style="padding:10px 16px; border-radius:10px; border:2px solid ${i === 0 ? '#1e3a8a' : '#e2e8f0'}; background:${i === 0 ? '#1e3a8a' : 'white'}; color:${i === 0 ? 'white' : '#475569'}; font-weight:bold; cursor:pointer; white-space:nowrap; flex-shrink:0;">
                ${e(d.name || 'Jour ' + (i + 1))}
                <div style="font-size:11px; font-weight:normal; opacity:0.85;">${fmtDateShort(d.day_date)}</div>
              </button>
            `).join('')}
          </div>
          ${days.map((d, i) => `
            <div id="day-${i}" style="display:${i === 0 ? 'block' : 'none'};">
              ${d.schedule ? `<div style="background:#f0f9ff; border-left:4px solid #0ea5e9; padding:12px; border-radius:8px; margin-bottom:12px;"><strong style="color:#0c4a6e;">📋 Programme :</strong><div style="font-size:13px; color:#475569; margin-top:6px; white-space:pre-line;">${e(d.schedule)}</div></div>` : ''}
              ${(catsByDay[d.id] || []).map(cat => renderCatCard(cat, d.id, d.name)).join('')
                || '<p style="color:#94a3b8; text-align:center; padding:20px;">Aucune catégorie pour ce jour.</p>'}
            </div>
          `).join('')}
        `;
      } else if (days.length === 1) {
        const day = days[0];
        const cats = catsByDay[day.id] || [];
        if (cats.length > 0) {
          categoriesHtml = `
            <h3>🎟️ Catégories</h3>
            ${cats.map(cat => renderCatCard(cat, day.id, day.name)).join('')}
          `;
        }
      }

      const form = remainingTotal <= 0 ? `<p style="color:#991b1b;font-weight:800;background:#fee2e2;padding:14px;border-radius:12px;text-align:center;">🚫 Complet</p>` : `
        <div id="purchaseForm" style="display:none; margin-top:20px; padding:22px; background:#ffffff; border:1px solid #e5e7eb; border-radius:16px; box-shadow:0 6px 20px rgba(15,23,42,.08);">
          <h3 id="selectedCategoryLabel" style="margin-top:0;"></h3>
          <form method="POST" action="/billetterie/${ev.id}/commander">
            <input type="hidden" name="category_id" id="category_id_input" value="">
            <input type="hidden" name="day_id" id="day_id_input" value="">
            <label style="display:block;font-weight:700;font-size:13px;color:#334155;margin-top:12px;">Nom complet</label><input style="width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:10px;margin-top:4px;box-sizing:border-box;font-size:15px;" name="buyer_name" required maxlength="100" autocomplete="name">
            <label style="display:block;font-weight:700;font-size:13px;color:#334155;margin-top:12px;">Téléphone</label><input style="width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:10px;margin-top:4px;box-sizing:border-box;font-size:15px;" name="buyer_phone" required maxlength="20" inputmode="tel" autocomplete="tel" pattern="01[0-9]{8}">
            <label style="display:block;font-weight:700;font-size:13px;color:#334155;margin-top:12px;">Email (pour retrouver vos billets)</label><input style="width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:10px;margin-top:4px;box-sizing:border-box;font-size:15px;" name="buyer_email" type="email" required maxlength="120" autocomplete="email">
            <label style="display:block;font-weight:700;font-size:13px;color:#334155;margin-top:12px;">Nombre de billets (max ${MAX_QTY})</label><input style="width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:10px;margin-top:4px;box-sizing:border-box;font-size:15px;" name="quantity" type="number" min="1" max="${MAX_QTY}" value="1" required>
            <button type="submit" style="margin-top:18px;width:100%;padding:14px;background:#1e3a8a;color:#ffffff;border:none;border-radius:10px;font-weight:800;font-size:16px;cursor:pointer;">Continuer vers le paiement →</button><p style="font-size:12px;color:#64748b;text-align:center;margin:10px 0 0;">🔒 Paiement sécurisé · billets envoyés par e-mail</p>
          </form>
        </div>
      `;

      const noCatMessage = remainingTotal > 0 && !categoriesHtml && isMultiDay
        ? `<p style="color:#f59e0b; text-align:center; padding:15px;">Aucune catégorie n'est encore configurée pour cet événement.</p>`
        : '';

      const legacyNoCat = !categoriesHtml && catsRes.rows.length === 0 && remainingTotal > 0
        ? `<p>🎟️ Prix : <strong>${e(fmtMoney(ev.ticket_price))}</strong> / billet · Places restantes : <strong>${Math.max(remainingTotal, 0)}</strong></p>`
        : '';

      res.send(page(ev.name, `<section style="max-width:760px;margin:16px auto;padding:0 12px;">
        <p style="margin:0 0 12px;"><a href="/billetterie" style="color:#1e3a8a;font-weight:700;text-decoration:none;">← Tous les événements</a></p>
        ${ev.image_url ? `<img src="${e(evImg(ev.image_url, 1000))}" alt="${e(ev.name)}" style="width:100%;max-height:420px;object-fit:cover;border-radius:18px;display:block;box-shadow:0 8px 24px rgba(15,23,42,.15);">` : ''}
        <h1 style="margin:18px 0 10px;font-size:28px;color:#0f172a;">${e(ev.name)}</h1>
        ${ev.postponed_to ? `
          <div style="background:#fef3c7; border:2px solid #f59e0b; padding:15px; border-radius:12px; margin:15px 0; text-align:center;">
            <p style="margin:0; font-size:16px; font-weight:bold; color:#92400e;">⚠️ Événement reporté au <strong>${e(fmtDate(ev.postponed_to))}</strong></p>
            <p style="margin:8px 0 0; font-size:14px; color:#92400e;">Les billets restent valides. Aucun remboursement nécessaire.</p>
            ${ev.postpone_message ? `<p style="margin:8px 0 0; font-size:13px; color:#78350f; font-style:italic;">"${e(ev.postpone_message)}"</p>` : ''}
          </div>
        ` : ''}
        <div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
          <span style="background:#eff6ff;color:#1e3a8a;padding:8px 14px;border-radius:999px;font-weight:700;font-size:14px;">📅 ${e(fmtDate(ev.event_date))}${isMultiDay ? ` · ${days.length} jours` : ''}</span>
          <span style="background:#f1f5f9;color:#334155;padding:8px 14px;border-radius:999px;font-weight:700;font-size:14px;">📍 ${e(ev.venue)}</span>
        </div>
        ${ev.description ? `<div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:16px;margin-bottom:18px;color:#334155;line-height:1.6;">${e(ev.description).replace(/\n/g, '<br>')}</div>` : ''}

        ${categoriesHtml}
        ${noCatMessage}
        ${legacyNoCat}
        ${err}

        ${ev.is_private && ev.is_public_visible ? `
          <div style="background:#f0f9ff; border:2px solid #0ea5e9; padding:20px; border-radius:12px; margin:20px 0;">
            <div style="text-align:center;">
              <div style="font-size:40px; margin-bottom:10px;">💌</div>
              <h3 style="margin:0 0 10px; color:#0c4a6e;">Événement sur invitation</h3>
              <p style="font-size:14px; color:#475569; margin-bottom:15px;">Cet événement est privé. Pour recevoir une invitation, veuillez contacter l'organisateur.</p>
            </div>
            ${ev.contact_mode === 'form' ? `
              <form method="POST" action="/billetterie/${ev.id}/demande-invitation" style="background:white; padding:20px; border-radius:12px;">
                <h4 style="margin-top:0;">Demander une invitation</h4>
                <label style="font-size:13px;font-weight:bold;">Votre nom *</label>
                <input name="name" required maxlength="150" placeholder="toto" style="width:100%;padding:12px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:10px;">
                <label style="font-size:13px;font-weight:bold;">Votre téléphone *</label>
                <input name="phone" required maxlength="20" pattern="01[0-9]{8}" placeholder="01XXXXXXXX" style="width:100%;padding:12px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:10px;">
                <label style="font-size:13px;font-weight:bold;">Message (optionnel)</label>
                <textarea name="message" rows="3" maxlength="500" placeholder="Expliquez pourquoi..." style="width:100%;padding:12px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:10px;"></textarea>
                <button type="submit" class="button" style="width:100%; background:#0ea5e9;">📩 Envoyer ma demande</button>
              </form>
            ` : ev.contact_whatsapp ? `
              <div style="text-align:center;">
                <a href="https://wa.me/${ev.contact_whatsapp.replace(/[^0-9]/g, '')}?text=${encodeURIComponent('Bonjour, je souhaite recevoir une invitation pour : ' + ev.name)}" target="_blank" class="button whatsapp" style="display:inline-block; background:#25d366; color:white; text-decoration:none; padding:14px 28px; border-radius:10px; font-weight:bold;">💬 Contacter l'organisateur sur WhatsApp</a>
              </div>
            ` : '<p style="text-align:center; color:#64748b; font-size:13px;">Contactez l\'organisateur directement.</p>'}
          </div>
        ` : `${success}${form}`}
      </section>

      <script>
        function selectDay(index) {
          document.querySelectorAll('[id^="day-"]').forEach(el => { el.style.display = 'none'; });
          document.getElementById('day-' + index).style.display = 'block';
          document.querySelectorAll('[id^="tab-day-"]').forEach(el => {
            el.style.background = 'white';
            el.style.color = '#475569';
            el.style.borderColor = '#e2e8f0';
          });
          const tab = document.getElementById('tab-day-' + index);
          tab.style.background = '#1e3a8a';
          tab.style.color = 'white';
          tab.style.borderColor = '#1e3a8a';
          document.getElementById('purchaseForm').style.display = 'none';
        }

        function selectCategory(id, dayId, name, price) {
          document.getElementById('category_id_input').value = id;
          document.getElementById('day_id_input').value = dayId || '';
          document.getElementById('selectedCategoryLabel').innerHTML = 
            '🎟️ <strong>' + name + '</strong> — ' + (price === 0 ? 'Gratuit' : price.toLocaleString('fr-FR') + ' FCFA');
          document.getElementById('purchaseForm').style.display = 'block';
          document.getElementById('purchaseForm').scrollIntoView({ behavior: 'smooth' });
        }
      </script>
    `, null, { canonical: '/billetterie/' + ev.id }));
    } catch (err) { console.error(err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); }
  });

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

    if (ev.contact_email) {
      try {
        const html = `<h2>💌 Nouvelle demande d'invitation</h2>
          <p><strong>Événement :</strong> ${ev.name}</p>
          <p><strong>Nom :</strong> ${name}</p>
          <p><strong>Téléphone :</strong> ${phone}</p>
          ${message ? `<p><strong>Message :</strong> ${message}</p>` : ''}
          <hr><p style="color:#64748b;font-size:13px;">Pour envoyer une invitation, utilisez votre espace organisateur : <a href="${process.env.APP_URL || 'https://trouvemoi.bj'}/organisateur/${ev.organizer_slug || ev.organizer_token}">Espace organisateur</a></p>`;
        await sendEmailInfobip(ev.contact_email, `💌 Demande d'invitation - ${ev.name}`, html);
      } catch (e) { console.error("Erreur envoi demande:", e); }
    }
    res.redirect(303, '/billetterie/' + eventId + '?success=' + encodeURIComponent('Votre demande a été envoyée.'));
  });
  // ==========================================
// COMMANDER (multi-jours + gratuit)
// ==========================================
router.post('/billetterie/:id(\\d+)/commander', async (req, res) => {
  const back = (m) => res.redirect(303, `/billetterie/${req.params.id}?err=${encodeURIComponent(m)}`);
  if (!(await takeRateLimit('ticket_order_' + clientIp(req), 8, 15 * 60 * 1000))) return back('Trop de tentatives. Réessayez dans quelques minutes.');

  const name = String(req.body.buyer_name || '').trim().slice(0, 100);
  const phone = String(req.body.buyer_phone || '').replace(/[^\d+]/g, '').slice(0, 20);
  const email = String(req.body.buyer_email || '').trim().toLowerCase().slice(0, 120);
  const qty = parseInt(req.body.quantity, 10);
  const categoryId = req.body.category_id ? parseInt(req.body.category_id, 10) : null;
  const dayId = req.body.day_id ? parseInt(req.body.day_id, 10) : null;

  if (name.length < 2 || phone.length < 8 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return back('Vérifiez vos informations.');
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return back(`Quantité invalide (1 à ${MAX_QTY}).`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['ticket-event-' + req.params.id]);

    const r = await client.query(
      `SELECT * FROM events WHERE id = $1 AND status = 'published' AND event_date > NOW() - INTERVAL '6 hours' AND COALESCE(is_private, false) = false`,
      [req.params.id]);
    const ev = r.rows[0];
    if (!ev) { await client.query('ROLLBACK'); return back('Événement indisponible.'); }
    if (ev.is_private) { await client.query('ROLLBACK'); return back('Cet événement est privé.'); }

    if (dayId) {
      const dayCheck = await client.query(`SELECT 1 FROM event_days WHERE id = $1 AND event_id = $2`, [dayId, ev.id]);
      if (!dayCheck.rows.length) { await client.query('ROLLBACK'); return back('Jour invalide.'); }
    }

    let categoryPrice = ev.ticket_price;

    if (categoryId) {
      const cat = await client.query(
        `SELECT * FROM ticket_categories WHERE id = $1 AND event_id = $2 FOR UPDATE`,
        [categoryId, ev.id]);
      if (!cat.rows.length) { await client.query('ROLLBACK'); return back('Catégorie invalide.'); }
      const c = cat.rows[0];

      if (c.day_id && dayId && c.day_id !== dayId) {
        await client.query('ROLLBACK');
        return back('Cette catégorie n\'appartient pas au jour choisi.');
      }
      const effectiveDayId = dayId || c.day_id || null;

      const remainingInCat = c.quantity_total - c.quantity_sold;
      if (remainingInCat < qty) { await client.query('ROLLBACK'); return back(`Pas assez de places dans "${c.name}" (reste ${remainingInCat}).`); }
      categoryPrice = c.price;

      const code = newCode(4);
      const accessToken = newCode(24);
      const totalAmount = categoryPrice * qty;

      const orderRes = await client.query(
        `INSERT INTO ticket_orders (order_code, event_id, buyer_name, buyer_email, buyer_phone, quantity, amount, access_token, category_id, day_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [code, ev.id, name, email, phone, qty, totalAmount, accessToken, categoryId, effectiveDayId]);
      const orderId = orderRes.rows[0].id;

      await client.query('COMMIT');

      if (totalAmount === 0) {
        const issue = await issueFreeTickets(orderId, ev.id, categoryId, effectiveDayId, qty);
        if (issue.ok) return res.redirect(303, '/mes-billets/' + accessToken);
        return back('Erreur lors de l\'émission des billets gratuits.');
      }

      return res.redirect(303, '/billetterie/paiement/' + code);
    } else {
      const catCheck = await client.query(`SELECT COUNT(*) FROM ticket_categories WHERE event_id = $1`, [ev.id]);
      if (Number(catCheck.rows[0].count) > 0) { await client.query('ROLLBACK'); return back('Veuillez choisir une catégorie.'); }
      if (ev.capacity - await soldCount(client, ev.id) < qty) { await client.query('ROLLBACK'); return back('Pas assez de places disponibles.'); }

      const code = newCode(4);
      const accessToken = newCode(24);
      const totalAmount = categoryPrice * qty;

      const orderRes = await client.query(
        `INSERT INTO ticket_orders (order_code, event_id, buyer_name, buyer_email, buyer_phone, quantity, amount, access_token, category_id, day_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [code, ev.id, name, email, phone, qty, totalAmount, accessToken, null, dayId]);
      await client.query('COMMIT');

      if (totalAmount === 0) {
        const issue = await issueFreeTickets(orderRes.rows[0].id, ev.id, null, dayId, qty);
        if (issue.ok) return res.redirect(303, '/mes-billets/' + accessToken);
        return back('Erreur lors de l\'émission.');
      }

      return res.redirect(303, '/billetterie/paiement/' + code);
    }
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('commander error:', err.message);
    back('Erreur, réessayez.');
  } finally { client.release(); }
});

// ==========================================
// PAIEMENT KKIAPAY
// ==========================================
router.get('/billetterie/paiement/:code', async (req, res) => {
  noStore(res);
  try {
    const r = await pool.query(
      `SELECT o.*, ev.name AS event_name, d.name AS day_name
       FROM ticket_orders o 
       JOIN events ev ON ev.id = o.event_id
       LEFT JOIN event_days d ON d.id = o.day_id
       WHERE o.order_code = $1`,
      [String(req.params.code).toUpperCase()]);
    const o = r.rows[0];
    if (!o) return res.status(404).send(msgPage('Commande introuvable', ''));
    if (o.status === 'paid') return res.redirect(303, '/mes-billets/' + o.access_token);
    res.send(page("Paiement", `<section style="max-width:520px;margin:30px auto;padding:0 12px;">
      <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:18px;overflow:hidden;box-shadow:0 8px 24px rgba(15,23,42,.10);">
        <div style="background:#1e3a8a;color:#ffffff;padding:18px 22px;"><div style="font-size:12px;opacity:.8;letter-spacing:1px;">RÉCAPITULATIF DE COMMANDE</div><div style="font-size:20px;font-weight:800;margin-top:4px;">${e(o.event_name)}</div>${o.day_name ? `<div style="opacity:.9;font-size:14px;">${e(o.day_name)}</div>` : ''}</div>
        <div style="padding:20px 22px;">
          <div style="display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid #f1f5f9;color:#475569;"><span>Quantité</span><strong style="color:#0f172a;">${o.quantity} billet(s)</strong></div>
          <div style="display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid #f1f5f9;color:#475569;"><span>Commande n°</span><strong style="color:#0f172a;font-family:monospace;">${e(o.order_code)}</strong></div>
          <div style="display:flex;justify-content:space-between;align-items:center;padding:16px 0 6px;"><span style="font-weight:700;color:#0f172a;">Total à payer</span><strong style="font-size:26px;color:#1e3a8a;">${e(fmtMoney(o.amount))}</strong></div>
          <button id="payBtn" type="button" style="width:100%;margin-top:14px;padding:15px;background:#1e3a8a;color:#ffffff;border:none;border-radius:12px;font-weight:800;font-size:17px;cursor:pointer;">🔒 Payer maintenant</button>
          <p style="font-size:12px;color:#64748b;text-align:center;margin:12px 0 0;">Paiement sécurisé. Après le paiement, vous recevez un lien personnel contenant vos billets.</p>
        </div>
      </div></section>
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
    const v = await verifyKkiapayTransaction(tid, order.amount);
    if (!v.success) return res.status(402).send(msgPage('Paiement non confirmé', `<p>Nous n'avons pas pu confirmer votre paiement. Si vous avez été débité, contactez-nous avec votre numéro de commande <strong>${e(order.order_code)}</strong> et l'identifiant <strong>${e(tid)}</strong>.</p>`));
    const f = await finalizeOrder(order, tid);
    if (!f.ok) return res.status(409).send(msgPage('Transaction déjà utilisée', `<p>Contactez-nous avec la commande <strong>${e(order.order_code)}</strong>.</p>`));
    res.redirect(303, '/mes-billets/' + order.access_token);
  } catch (err) { console.error(err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); }
});

// ==========================================
// MES BILLETS (avec nouveau rendu 2 zones)
// ==========================================
router.get('/mes-billets', (req, res) => {
  const err = req.query.err ? `<p style="color:#991b1b;font-weight:700;background:#fee2e2;border:2px solid #ef4444;padding:12px;border-radius:12px;">❌ ${e(String(req.query.err).slice(0, 150))}</p>` : '';
  const inp = 'width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:10px;margin:4px 0 12px;box-sizing:border-box;font-size:15px;';
  res.send(page("Retrouver mes billets", `<section style="max-width:460px;margin:30px auto;padding:26px;background:#ffffff;border:1px solid #e5e7eb;border-radius:18px;box-shadow:0 8px 24px rgba(15,23,42,.08);"><h2 style="margin-top:0;color:#0f172a;">🔍 Retrouver mes billets</h2>${err}
    <form method="POST" action="/mes-billets/retrouver">
      <label style="font-weight:700;font-size:13px;color:#334155;">Numéro de commande</label><input style="${inp}" name="order_code" required maxlength="20">
      <label style="font-weight:700;font-size:13px;color:#334155;">Email utilisé à l'achat</label><input style="${inp}" name="email" type="email" required maxlength="120">
      <button type="submit" style="width:100%;padding:14px;background:#1e3a8a;color:#ffffff;border:none;border-radius:10px;font-weight:800;font-size:16px;cursor:pointer;">Afficher mes billets</button>
    </form></section>`, null));
});

router.post('/mes-billets/retrouver', async (req, res) => {
  const fail = (m) => res.redirect(303, '/mes-billets?err=' + encodeURIComponent(m));
  if (!(await takeRateLimit('ticket_find_' + clientIp(req), 8, 15 * 60 * 1000))) return fail('Trop de tentatives.');
  const r = await pool.query(`SELECT access_token FROM ticket_orders WHERE order_code = $1 AND LOWER(buyer_email) = $2 AND status = 'paid'`,
    [String(req.body.order_code || '').trim().toUpperCase(), String(req.body.email || '').trim().toLowerCase()]);
  if (!r.rows.length) return fail('Aucune commande payée trouvée.');
  res.redirect(303, '/mes-billets/' + r.rows[0].access_token);
});

router.get('/mes-billets/:token', async (req, res) => {
  noStore(res);
  try {
    const token = String(req.params.token);
    if (!/^[A-F0-9]{48}$/.test(token)) return res.status(404).send(msgPage('Lien invalide', ''));

    const r = await pool.query(
      `SELECT o.*, ev.name AS event_name, ev.event_date, ev.venue, ev.ticket_template_url, ev.is_private,
              d.name AS day_name, d.day_date AS day_date, d.template_url AS day_template_url,
              c.template_url AS category_template_url,
              (SELECT COUNT(*) FROM event_days WHERE event_id = ev.id) AS day_count
       FROM ticket_orders o 
       JOIN events ev ON ev.id = o.event_id
       LEFT JOIN event_days d ON d.id = o.day_id
       LEFT JOIN ticket_categories c ON c.id = o.category_id
       WHERE o.access_token = $1 AND o.status = 'paid'`, [token]);
    const o = r.rows[0];
    if (!o) return res.status(404).send(msgPage('Lien invalide', '<p>Aucune commande payée pour ce lien.</p>'));

    const t = await pool.query(`SELECT * FROM tickets WHERE order_id = $1 ORDER BY id`, [o.id]);
    const isMultiDay = Number(o.day_count || 0) > 1;
    const items = [];
    let n = 0;

    for (const tk of t.rows) {
      n++;
      const qr = await QRCode.toDataURL(tk.ticket_code, { width: 280, margin: 2, errorCorrectionLevel: 'M' });

      let categoryName = 'Standard';
      if (tk.category_id) {
        const catRes = await pool.query(`SELECT name FROM ticket_categories WHERE id = $1`, [tk.category_id]);
        if (catRes.rows.length) categoryName = catRes.rows[0].name;
      }

      // ✅ Pas de "Jour" si événement single-day
      let dayLabel = '';
      if (isMultiDay && tk.day_id) {
        const dayRes = await pool.query(`SELECT name, day_date FROM event_days WHERE id = $1`, [tk.day_id]);
        if (dayRes.rows.length) {
          const d = dayRes.rows[0];
          dayLabel = `${d.name || 'Jour'} · ${new Date(d.day_date).toLocaleDateString('fr-FR', { timeZone: 'Africa/Porto-Novo', day: 'numeric', month: 'short' })}`;
        }
      }

      const typeAcces = o.order_type === 'invitation' ? 'Sur invitation' : categoryName;

      // ✅ Utilisation du helper de rendu (template par catégorie OU fallback simple)
      const ticketHtml = renderTicketWithTemplate(
        {
          ...tk,
          category_template_url: o.category_template_url,
          category_name: categoryName
        },
        o,
        o.day_template_url,
        { qrDataUrl: qr, dayLabel, categoryName: typeAcces, index: n, total: t.rows.length }
      );

      items.push(`
        ${ticketHtml}
        <div style="text-align:center; margin-bottom:24px;">
          ${dayLabel ? `<p style="margin:0 0 6px; font-weight:bold; color:#8b5cf6;">📅 ${e(dayLabel)}</p>` : ''}
          <p style="margin:6px 0; font-family:monospace; font-size:12px; color:#64748b;">${e(tk.ticket_code)}</p>
          <p style="margin:0; font-weight:bold; color:${tk.is_revoked ? '#dc2626' : tk.status === 'used' ? '#b91c1c' : '#15803d'};">${tk.is_revoked ? '❌ Révoqué' : tk.status === 'used' ? '❌ Déjà utilisé' : '✅ Valide'}</p>
          <button onclick="downloadTicket(${n})" style="margin-top:10px; padding:12px 22px; background:#1e3a8a; color:#ffffff; border:none; border-radius:10px; font-weight:700; cursor:pointer;">📥 Télécharger mon billet</button>
        </div>
      `);
    }

    res.send(page("Mes billets", `<section style="max-width:440px;margin:20px auto;padding:0 12px;">
      <div style="background:#dcfce7;border:2px solid #22c55e;color:#166534;padding:12px 16px;border-radius:12px;font-weight:800;text-align:center;margin-bottom:14px;">✅ Paiement confirmé — vos billets sont prêts</div>
      <div style="background:#1e3a8a;color:#ffffff;border-radius:16px;padding:18px 20px;margin-bottom:14px;">
        <h1 style="font-size:22px;margin:0 0 8px;color:#ffffff;">🎟️ ${e(o.event_name)}</h1>
        <div style="font-size:14px;line-height:1.7;opacity:.95;">📅 ${e(fmtDate(o.event_date))}<br>📍 ${e(o.venue)}<br>👤 ${e(o.buyer_name)} · Commande <strong>${e(o.order_code)}</strong></div>
      </div>
      <p style="background:#fffbeb;border:1px solid #f59e0b;color:#78350f;padding:12px;border-radius:10px;font-size:14px;">⚠️ <strong>Enregistrez ce lien</strong> (favoris, capture d'écran, message à vous-même). Il est votre seul accès aux billets.</p>
      ${items.join('')}
    </section>
    ${downloadTicketScript()}
  `, null));
  } catch (err) { console.error(err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); }
});

// ==========================================
// BLOC 3 : SCANNER AGENTS SÉCURISÉS
// ==========================================
const SCAN_COOKIE = "tm_scan_agent";
const SCAN_DURATION_MS = 5 * 60 * 1000;

function genAgentCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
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
    [agentId, hash]);
  if (!r.rows.length) return null;
  const agent = r.rows[0];
  if (agent.event_status !== 'published' && agent.event_status !== 'closed') return null;
  await pool.query(
    `UPDATE event_agents SET session_expires_at = NOW() + INTERVAL '5 minutes', last_activity_at = NOW() WHERE id = $1`,
    [agentId]);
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
  res.send(page("Scanner - Connexion", `<section style="max-width:420px;margin:40px auto;padding:28px;text-align:center;background:#ffffff;border:1px solid #e5e7eb;border-radius:18px;box-shadow:0 8px 24px rgba(15,23,42,.10);">
    <h1 style="color:#0f172a;">📷 Scanner un billet</h1>
    <p style="color:#64748b;font-size:14px;">Entrez votre code agent pour accéder au scanner.</p>
    ${err}
    <form method="POST" action="/scan/login">
      <label>Code agent (8 caractères)</label>
      <input name="code" required maxlength="20" style="width:100%;padding:14px;border:2px solid #cbd5e1;border-radius:12px;box-sizing:border-box;margin-top:6px;text-align:center;font-size:20px;letter-spacing:3px;text-transform:uppercase;font-family:monospace;" autocomplete="off">
      <button type="submit" style="margin-top:14px;width:100%;padding:14px;background:#1e3a8a;color:#ffffff;border:none;border-radius:12px;font-weight:800;font-size:16px;cursor:pointer;">Se connecter</button>
    </form>
  </section>`, null));
});

// --- LOGIN AGENT ---
router.post('/scan/login', async (req, res) => {
  const ip = clientIp(req);
  if (!(await takeRateLimit('scan_login_' + ip, 10, 15 * 60 * 1000))) {
    return res.redirect(303, '/scan?err=' + encodeURIComponent('Trop de tentatives.'));
  }
  const code = String(req.body.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(code)) return res.redirect(303, '/scan?err=' + encodeURIComponent('Code invalide.'));

  const r = await pool.query(
    `SELECT a.*, e.status AS event_status, e.event_date 
     FROM event_agents a JOIN events e ON e.id = a.event_id 
     WHERE a.code = $1 AND a.is_active = true`,
    [code]);
  const agent = r.rows[0];
  if (!agent || (agent.event_status !== 'published' && agent.event_status !== 'closed')) {
    return res.redirect(303, '/scan?err=' + encodeURIComponent('Code invalide ou accès révoqué.'));
  }

  const lastDayRes = await pool.query(`SELECT MAX(day_date) AS last FROM event_days WHERE event_id = $1`, [agent.event_id]);
  const lastDate = lastDayRes.rows[0]?.last || agent.event_date;
  const expTime = new Date(lastDate).getTime() + ORGANIZER_GRACE_HOURS * 3600 * 1000;
  if (Date.now() > expTime) {
    return res.redirect(303, '/scan?err=' + encodeURIComponent('Cet événement est terminé.'));
  }

  const token = crypto.randomBytes(32).toString('hex');
  const hash = hashToken(token);
  await pool.query(
    `UPDATE event_agents SET session_token_hash = $1, session_expires_at = NOW() + INTERVAL '5 minutes', last_activity_at = NOW() WHERE id = $2`,
    [hash, agent.id]);
  res.append('Set-Cookie', `${SCAN_COOKIE}=${agent.id}.${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SCAN_DURATION_MS / 1000}`);
  await logAdminAction('scan_agent_login', 'event', agent.event_id, `[Agent ${agent.code}] ${agent.name || ''} connecté depuis ${ip}`);
  res.redirect(303, '/scan/board');
});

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

  const activeDays = await getActiveDays(agent.event_id);
  let dayBanner = '';
  if (!activeDays.length) {
    dayBanner = `<div style="background:#fef3c7;color:#92400e;padding:10px;border-radius:10px;margin-bottom:12px;font-weight:bold;">⚠️ Aucun jour actif pour cet événement</div>`;
  } else if (activeDays.length === 1) {
    const d = activeDays[0];
    const graceNote = d.is_today ? '' : ' 🌙 (en grâce après minuit)';
    dayBanner = `<div style="background:#1e3a8a;color:#ffffff;padding:10px;border-radius:10px;margin-bottom:12px;font-weight:bold;">📅 ${e(d.name || 'Jour')} — ${fmtDateShort(d.day_date)}${graceNote}</div>`;
  } else {
    const labels = activeDays.map(d => `${e(d.name || 'Jour')}${d.is_today ? '' : ' 🌙'}`).join(' + ');
    dayBanner = `<div style="background:#1e3a8a;color:#ffffff;padding:10px;border-radius:10px;margin-bottom:12px;font-weight:bold;">📅 Jours actifs : ${labels}</div>`;
  }

  res.send(page("Scanner", `<section style="max-width:520px;margin:20px auto;padding:20px;text-align:center;background:#ffffff;border:1px solid #e5e7eb;border-radius:18px;box-shadow:0 8px 24px rgba(15,23,42,.10);">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid #f1f5f9;">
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
    ${dayBanner}

    <button id="startBtn" type="button" style="margin:12px 0;width:100%;padding:14px;background:#1e3a8a;color:#ffffff;border:none;border-radius:12px;font-weight:800;font-size:16px;cursor:pointer;">📷 Activer la caméra</button>
    <div id="camBox" style="display:none;position:relative;"><video id="video" playsinline muted style="width:100%;border-radius:10px;background:#000;"></video></div>
    <canvas id="canvas" style="display:none;"></canvas>
    <div id="result" style="margin:14px 0;padding:30px 10px;border-radius:16px;font-size:24px;font-weight:800;background:#f1f5f9;color:#334155;">En attente d'un scan…</div>
    <details><summary>Saisie manuelle du code</summary>
      <input id="manual" placeholder="TM-XXXXXXXXXXXXXXXXXXXX" style="width:100%;margin:8px 0;text-transform:uppercase;"><button id="manualBtn" type="button" style="padding:12px 22px;background:#1e3a8a;color:#ffffff;border:none;border-radius:10px;font-weight:700;cursor:pointer;">Vérifier</button></details>
    <p id="stats" style="font-size:14px;color:#6b7280;"></p>
  </section>
  <script src="/vendor/jsqr.js"></script>
  <script>
  (function(){
    var video = document.getElementById('video'), canvas = document.getElementById('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
    var box = document.getElementById('result'), busy = false, last = '', lastAt = 0, running = false;
    function show(kind, title, sub) {
      var colors = { ok: ['#16a34a','#fff'], dup: ['#dc2626','#fff'], bad: ['#7f1d1d','#fff'], err: ['#f59e0b','#000'], wrong_day: ['#7c3aed','#fff'] };
      var c = colors[kind] || colors.err; box.style.background = c[0]; box.style.color = c[1]; box.textContent = '';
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
        var dayInfo = d.day ? ' · ' + d.day : '';
        if (d.result === 'valid') show('ok', '✅ ENTRÉE VALIDE', d.buyer + ' · Billet ' + d.n + '/' + d.total + dayInfo);
        else if (d.result === 'duplicate') show('dup', '❌ DÉJÀ UTILISÉ', 'Scanné le ' + d.used_at);
        else if (d.result === 'too_early') show('err', '⏰ TROP TÔT', d.message || 'Le scan n\'est pas encore ouvert');
        else if (d.result === 'revoked') show('bad', '🚫 BILLET RÉVOQUÉ', d.message || 'Ce billet a été révoqué');
        else if (d.result === 'wrong_day') show('wrong_day', '⛔ MAUVAIS JOUR', d.message || 'Ce billet n\'est pas valable aujourd\'hui');
        else if (d.result === 'expired') show('bad', '⏰ BILLET EXPIRÉ', d.message || 'Ce billet a expiré');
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

    var scanBuffer = '', lastKey = 0;
    document.addEventListener('keydown', function(e) {
      var now = Date.now();
      if (now - lastKey > 200) scanBuffer = '';
      lastKey = now;
      if (e.key === 'Enter' && scanBuffer.length >= 5) {
        e.preventDefault();
        verify(scanBuffer);
        scanBuffer = '';
      } else if (e.key.length === 1 && !busy) {
        scanBuffer += e.key;
      }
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
        [eventId, agent.id, agent.code, agent.name, deviceInfo, ip]);
      return res.json({ result: 'too_early', message: 'Trop tôt : le scan ouvre le ' + fmtDate(scanOpensAt) });
    }

    let result, extra = {}, ticketId = null;
    const ticketCheck = await pool.query(
      `SELECT t.id, t.order_id, t.status, t.used_at, t.valid_from, t.valid_until, t.is_revoked, t.revoked_reason, t.day_id,
              (SELECT name FROM event_days WHERE id = t.day_id) AS day_name
       FROM tickets t WHERE t.ticket_code = $1 AND t.event_id = $2`,
      [code, eventId]);

    if (!ticketCheck.rows.length) {
      result = 'invalid';
    } else {
      const tk = ticketCheck.rows[0];
      const today = new Date().toISOString().slice(0, 10);

      if (tk.is_revoked) {
        result = 'revoked';
        ticketId = tk.id;
        extra = { message: 'Ce billet a été révoqué' + (tk.revoked_reason ? ': ' + tk.revoked_reason : '') };
      } else if (tk.valid_from && new Date() < new Date(tk.valid_from)) {
        result = 'too_early';
        ticketId = tk.id;
        extra = { message: 'Trop tôt : valable à partir du ' + fmtDate(tk.valid_from) };
      } else if (tk.valid_until && new Date() > new Date(tk.valid_until)) {
        result = 'expired';
        ticketId = tk.id;
        extra = { message: 'Ce billet a expiré' };
      } else if (tk.day_id) {
        const activeDayIds = await getActiveDayIds(eventId);
        if (!activeDayIds.size) {
          result = 'wrong_day';
          ticketId = tk.id;
          extra = { message: 'Aucun événement prévu aujourd\'hui.' };
        } else if (!activeDayIds.has(tk.day_id)) {
          result = 'wrong_day';
          ticketId = tk.id;
          extra = { message: `Ce billet est valable uniquement pour : ${tk.day_name || 'un autre jour'}` };
        } else {
          const entryCheck = await pool.query(
            `SELECT 1 FROM ticket_entries WHERE ticket_id = $1 AND entry_date = $2`,
            [tk.id, today]);
          if (entryCheck.rows.length) {
            result = 'duplicate';
            ticketId = tk.id;
            extra = { used_at: fmtDate(tk.used_at) };
          } else {
            const upd = await pool.query(
              `UPDATE tickets SET status = 'used', used_at = NOW(), used_by = $1 WHERE id = $2 AND status = 'valid' AND is_revoked = false RETURNING id, order_id`,
              ['agent:' + agent.code, tk.id]);
            if (upd.rows.length) {
              await pool.query(
                `INSERT INTO ticket_entries (ticket_id, event_id, day_id, entry_date, agent_code)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (ticket_id, entry_date) DO NOTHING`,
                [tk.id, eventId, tk.day_id, today, agent.code]);
              result = 'valid';
              ticketId = upd.rows[0].id;
              const info = await pool.query(
                `SELECT o.buyer_name, o.quantity,
                        (SELECT COUNT(*)::int FROM tickets t2 WHERE t2.order_id = o.id AND t2.id <= $2) AS n
                 FROM ticket_orders o WHERE o.id = $1`,
                [upd.rows[0].order_id, ticketId]);
              extra = { buyer: info.rows[0].buyer_name, n: info.rows[0].n, total: info.rows[0].quantity, day: tk.day_name || null };
            } else {
              result = 'duplicate';
              ticketId = tk.id;
            }
          }
        }
      } else {
        // Single-day legacy (day_id null)
        if (tk.status === 'used') {
          result = 'duplicate';
          ticketId = tk.id;
          extra = { used_at: fmtDate(tk.used_at) };
        } else {
          const upd = await pool.query(
            `UPDATE tickets SET status = 'used', used_at = NOW(), used_by = $1 WHERE id = $2 AND status = 'valid' AND is_revoked = false RETURNING id, order_id`,
            ['agent:' + agent.code, tk.id]);
          if (upd.rows.length) {
            result = 'valid';
            ticketId = upd.rows[0].id;
            const info = await pool.query(
              `SELECT o.buyer_name, o.quantity,
                      (SELECT COUNT(*)::int FROM tickets t2 WHERE t2.order_id = o.id AND t2.id <= $2) AS n
               FROM ticket_orders o WHERE o.id = $1`,
              [upd.rows[0].order_id, ticketId]);
            extra = { buyer: info.rows[0].buyer_name, n: info.rows[0].n, total: info.rows[0].quantity };
          } else { result = 'duplicate'; ticketId = tk.id; }
        }
      }
    }

    const dayIdForLog = ticketCheck.rows[0]?.day_id || null;
    await pool.query(
      `INSERT INTO scan_logs (ticket_id, event_id, day_id, agent_id, agent_code, agent_name, device_info, result, ip_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [ticketId, eventId, dayIdForLog, agent.id, agent.code, agent.name, deviceInfo, result, ip]);
    await pool.query(
      `INSERT INTO ticket_scans (event_id, ticket_id, code, result, admin_email) VALUES ($1,$2,$3,$4,$5)`,
      [eventId, ticketId, code, result, 'agent:' + agent.code]);

    const s = await eventStats(eventId);
    res.json({ result, ...extra, stats: { sold: s.sold, validated: s.validated } });
  } catch (err) {
    console.error('scan agent error:', err.message);
    res.status(500).json({ result: 'error' });
  }
});

router.get('/vendor/jsqr.js', (req, res) => {
  res.set('Cache-Control', 'public, max-age=604800');
  res.type('application/javascript').sendFile(require.resolve('jsqr/dist/jsQR.js'));
});
  // --- SCANNER ADMIN ---
router.get('/admin/scanner', requireAdmin, requireSuperAdmin, async (req, res) => {
  noStore(res);
  const csrf = getCsrf(req);

  const evs = await pool.query(`
    SELECT e.id, e.name, e.event_date,
           (SELECT MAX(day_date) FROM event_days WHERE event_id = e.id) AS last_day_date
    FROM events e
    WHERE e.status IN ('published','closed')
      AND (
        e.event_date > NOW() - INTERVAL '${ORGANIZER_GRACE_HOURS} hours'
        OR EXISTS (SELECT 1 FROM event_days d WHERE d.event_id = e.id AND d.day_date >= CURRENT_DATE - INTERVAL '2 days')
      )
    ORDER BY e.event_date ASC
  `);
  const options = evs.rows.map(ev => {
    const lastDate = ev.last_day_date || ev.event_date;
    return `<option value="${ev.id}">${e(ev.name)} — ${fmtDate(lastDate)}</option>`;
  }).join('');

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
      var colors = { ok: ['#16a34a','#fff'], dup: ['#dc2626','#fff'], bad: ['#7f1d1d','#fff'], err: ['#f59e0b','#000'], wrong_day: ['#7c3aed','#fff'] };
      var c = colors[kind] || colors.err;
      box.style.background = c[0]; box.style.color = c[1]; box.textContent = '';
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
      post('/admin/scanner/verify', { code: code, event_id: ev.value, device_info: navigator.userAgent || 'unknown', location: '' }).then(function(d){
        var dayInfo = d.day ? ' · ' + d.day : '';
        if (d.result === 'valid') show('ok', '✅ ENTRÉE VALIDE', d.buyer + ' · Billet ' + d.n + '/' + d.total + dayInfo);
        else if (d.result === 'duplicate') show('dup', '❌ DÉJÀ UTILISÉ', 'Scanné le ' + d.used_at);
        else if (d.result === 'too_early') show('err', '⏰ TROP TÔT', d.message || 'Le scan n\'est pas encore ouvert');
        else if (d.result === 'revoked') show('bad', '🚫 BILLET RÉVOQUÉ', d.message || 'Ce billet a été révoqué');
        else if (d.result === 'wrong_day') show('wrong_day', '⛔ MAUVAIS JOUR', d.message || 'Ce billet n\'est pas valable aujourd\'hui');
        else if (d.result === 'expired') show('bad', '⏰ BILLET EXPIRÉ', d.message || 'Ce billet a expiré');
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

    var scanBuffer = '', lastKey = 0;
    document.addEventListener('keydown', function(e) {
      var now = Date.now();
      if (now - lastKey > 200) scanBuffer = '';
      lastKey = now;
      if (e.key === 'Enter' && scanBuffer.length >= 5) {
        e.preventDefault();
        verify(scanBuffer);
        scanBuffer = '';
      } else if (e.key.length === 1 && !busy) {
        scanBuffer += e.key;
      }
    });
  })();
  </script>`, null));
});

// --- NOTIFICATION DES ACHETEURS ---
async function notifyAllBuyers(eventId, subject, messageText) {
  const buyers = await pool.query(
    `SELECT DISTINCT buyer_name, buyer_email, buyer_phone FROM ticket_orders 
     WHERE event_id = $1 AND status = 'paid'`,
    [eventId]);

  let sent = 0, failed = 0;
  const results = [];
  for (const b of buyers.rows) {
    let buyerSent = false, channel = null;
    try {
      const html = `<p>Bonjour <strong>${escapeHtml(b.buyer_name || '')}</strong>,</p><p>${escapeHtml(messageText)}</p><p style="margin-top:20px;color:#64748b;font-size:13px;">— L'équipe TrouveMoi</p>`;
      const r = await notify({ phone: b.buyer_phone, email: b.buyer_email, subject, text: messageText, html, smsText: `TrouveMoi: ${messageText}` });
      if (r && r.success) { buyerSent = true; channel = r.canal; }
    } catch (e) { console.error('Erreur notification acheteur:', e.message); }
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

async function eventStatsByDay(eventId, dayId) {
  const r = await pool.query(`SELECT
    (SELECT COALESCE(SUM(quantity),0)::int FROM ticket_orders WHERE event_id = $1 AND day_id = $2 AND status = 'paid') AS sold,
    (SELECT COUNT(*)::int FROM tickets WHERE event_id = $1 AND day_id = $2 AND status = 'used') AS validated,
    (SELECT COUNT(*)::int FROM scan_logs WHERE event_id = $1 AND day_id = $2 AND result = 'duplicate') AS duplicates,
    (SELECT COALESCE(SUM(amount),0)::int FROM ticket_orders WHERE event_id = $1 AND day_id = $2 AND status = 'paid') AS revenue`,
    [eventId, dayId]);
  return r.rows[0];
}

async function touchAgent(eventId, admin) {
  const adminKey = String(admin.jti || admin.email || 'unknown');
  await pool.query(
    `INSERT INTO scanner_agents (event_id, admin_id, admin_email, last_seen) VALUES ($1,$2,$3,NOW())
     ON CONFLICT (event_id, admin_id) DO UPDATE SET last_seen = NOW()`,
    [eventId, adminKey, admin.email || null]);
}

router.post('/admin/scanner/ping', requireAdmin, verifyCsrf, async (req, res) => {
  const id = parseInt(req.body.event_id, 10);
  if (!Number.isInteger(id)) return res.json({ ok: false });
  try { await touchAgent(id, req.adminSession); res.json({ ok: true }); } catch (err) { res.json({ ok: false }); }
});

// ✅ Scanner admin (avec GRÂCE + multi-jours)
router.post('/admin/scanner/verify', requireAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.body.event_id, 10);
  const code = String(req.body.code || '').trim().slice(0, 64);
  const deviceInfo = String(req.body.device_info || '').slice(0, 500);
  const location = String(req.body.location || '').slice(0, 255);
  const ip = String(req.ip || req.headers['x-forwarded-for'] || '').slice(0, 64);

  if (!Number.isInteger(eventId) || !code) return res.status(400).json({ result: 'invalid' });
  const adm = req.adminSession;
  const adminLabel = 'admin:' + (adm.jti || 'unknown');

  try {
    await touchAgent(eventId, adm);

    const evRes = await pool.query(`SELECT scan_opens_at FROM events WHERE id = $1`, [eventId]);
    const scanOpensAt = evRes.rows[0]?.scan_opens_at;
    if (scanOpensAt && new Date() < new Date(scanOpensAt)) {
      await pool.query(
        `INSERT INTO scan_logs (event_id, agent_id, agent_code, agent_name, device_info, location, result, ip_address)
         VALUES ($1,$2,$3,$4,$5,$6,'too_early',$7)`,
        [eventId, adm.jti || null, 'admin', adm.email || null, deviceInfo, location, ip]);
      return res.json({ result: 'too_early', message: 'Trop tôt : le scan ouvre le ' + fmtDate(scanOpensAt) });
    }

    let result, extra = {}, ticketId = null;
    const ticketCheck = await pool.query(
      `SELECT t.id, t.order_id, t.status, t.used_at, t.valid_from, t.valid_until, t.is_revoked, t.revoked_reason, t.day_id,
              (SELECT name FROM event_days WHERE id = t.day_id) AS day_name
       FROM tickets t WHERE t.ticket_code = $1 AND t.event_id = $2`,
      [code, eventId]);

    if (!ticketCheck.rows.length) {
      result = 'invalid';
    } else {
      const tk = ticketCheck.rows[0];
      const today = new Date().toISOString().slice(0, 10);

      if (tk.is_revoked) {
        result = 'revoked';
        ticketId = tk.id;
        extra = { message: 'Ce billet a été révoqué' + (tk.revoked_reason ? ': ' + tk.revoked_reason : '') };
      } else if (tk.valid_from && new Date() < new Date(tk.valid_from)) {
        result = 'too_early';
        ticketId = tk.id;
        extra = { message: 'Trop tôt : valable à partir du ' + fmtDate(tk.valid_from) };
      } else if (tk.valid_until && new Date() > new Date(tk.valid_until)) {
        result = 'expired';
        ticketId = tk.id;
        extra = { message: 'Ce billet a expiré' };
      } else if (tk.day_id) {
        const activeDayIds = await getActiveDayIds(eventId);
        if (!activeDayIds.size) {
          result = 'wrong_day';
          ticketId = tk.id;
          extra = { message: 'Aucun événement prévu aujourd\'hui.' };
        } else if (!activeDayIds.has(tk.day_id)) {
          result = 'wrong_day';
          ticketId = tk.id;
          extra = { message: `Ce billet est valable uniquement pour : ${tk.day_name || 'un autre jour'}` };
        } else {
          const entryCheck = await pool.query(
            `SELECT 1 FROM ticket_entries WHERE ticket_id = $1 AND entry_date = $2`,
            [tk.id, today]);
          if (entryCheck.rows.length) {
            result = 'duplicate';
            ticketId = tk.id;
            extra = { used_at: fmtDate(tk.used_at) };
          } else {
            const upd = await pool.query(
              `UPDATE tickets SET status = 'used', used_at = NOW(), used_by = $1 WHERE id = $2 AND status = 'valid' AND is_revoked = false RETURNING id, order_id`,
              [adminLabel, tk.id]);
            if (upd.rows.length) {
              await pool.query(
                `INSERT INTO ticket_entries (ticket_id, event_id, day_id, entry_date, agent_code)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (ticket_id, entry_date) DO NOTHING`,
                [tk.id, eventId, tk.day_id, today, adminLabel]);
              result = 'valid';
              ticketId = upd.rows[0].id;
              const info = await pool.query(
                `SELECT o.buyer_name, o.quantity,
                        (SELECT COUNT(*)::int FROM tickets t2 WHERE t2.order_id = o.id AND t2.id <= $2) AS n
                 FROM ticket_orders o WHERE o.id = $1`,
                [upd.rows[0].order_id, ticketId]);
              extra = { buyer: info.rows[0].buyer_name, n: info.rows[0].n, total: info.rows[0].quantity, day: tk.day_name || null };
            } else { result = 'duplicate'; ticketId = tk.id; }
          }
        }
      } else {
        if (tk.status === 'used') {
          result = 'duplicate';
          ticketId = tk.id;
          extra = { used_at: fmtDate(tk.used_at) };
        } else {
          const upd = await pool.query(
            `UPDATE tickets SET status = 'used', used_at = NOW(), used_by = $1 WHERE id = $2 AND status = 'valid' AND is_revoked = false RETURNING id, order_id`,
            [adminLabel, tk.id]);
          if (upd.rows.length) {
            result = 'valid';
            ticketId = upd.rows[0].id;
            const info = await pool.query(
              `SELECT o.buyer_name, o.quantity,
                      (SELECT COUNT(*)::int FROM tickets t2 WHERE t2.order_id = o.id AND t2.id <= $2) AS n
               FROM ticket_orders o WHERE o.id = $1`,
              [upd.rows[0].order_id, ticketId]);
            extra = { buyer: info.rows[0].buyer_name, n: info.rows[0].n, total: info.rows[0].quantity };
          } else { result = 'duplicate'; ticketId = tk.id; }
        }
      }
    }

    const dayIdForLog = ticketCheck.rows[0]?.day_id || null;
    await pool.query(
      `INSERT INTO scan_logs (ticket_id, event_id, day_id, agent_id, agent_code, agent_name, device_info, location, result, ip_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [ticketId, eventId, dayIdForLog, adm.jti || null, 'admin', adm.email || null, deviceInfo, location, result, ip]);
    await pool.query(
      `INSERT INTO ticket_scans (event_id, ticket_id, code, result, admin_email) VALUES ($1,$2,$3,$4,$5)`,
      [eventId, ticketId, code, result, adminLabel]);

    const s = await eventStats(eventId);
    res.json({ result, ...extra, stats: { sold: s.sold, validated: s.validated } });
  } catch (err) {
    console.error('scan admin error:', err.message);
    res.status(500).json({ result: 'error' });
  }
});

// ==========================================
// SUPER ADMIN : liste des événements
// ==========================================
router.get('/admin/billetterie', requireAdmin, requireSuperAdmin, async (req, res) => {
  noStore(res);
  const csrf = getCsrf(req);
  const filter = String(req.query.filter || 'all');

  const evs = await pool.query(`
    SELECT e.*,
           (SELECT MAX(day_date) FROM event_days WHERE event_id = e.id) AS last_day_date,
           (SELECT COUNT(*) FROM event_days WHERE event_id = e.id) AS day_count
    FROM events e
    ORDER BY e.event_date DESC
  `);

  const eventsWithStats = [];
  for (const ev of evs.rows) {
    const s = await eventStats(ev.id);
    eventsWithStats.push({ ...ev, stats: s });
  }

  const now = new Date();
  const isArchived = (ev) => !!ev.archived_at;
  const isPast = (ev) => {
    if (ev.archived_at) return false;
    if (ev.status === 'cancelled' || ev.status === 'closed') return true;
    const lastDate = ev.last_day_date || ev.event_date;
    return new Date(lastDate) < now;
  };
  const isLive = (ev) => !ev.archived_at && ev.status === 'published' && new Date(ev.last_day_date || ev.event_date) >= now;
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

  const totalSold = eventsWithStats.reduce((n, ev) => n + Number(ev.stats.sold || 0), 0);
  const totalValidated = eventsWithStats.reduce((n, ev) => n + Number(ev.stats.validated || 0), 0);

  const statusBadge = (ev) => {
    if (ev.status === 'cancelled') return '<span style="background:#dc2626;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">🚫 Annulé</span>';
    if (ev.status === 'closed') return '<span style="background:#64748b;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">⚫ Clôturé</span>';
    if (isPast(ev)) return '<span style="background:#64748b;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">⚫ Terminé</span>';
    if (ev.status === 'draft') return '<span style="background:#f59e0b;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">🟡 Brouillon</span>';
    if (ev.postponed_to) return '<span style="background:#f59e0b;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">📅 Reporté</span>';
    return '<span style="background:#10b981;color:white;padding:3px 10px;border-radius:12px;font-size:11px;font-weight:bold;">🟢 En ligne</span>';
  };

  const typeBadge = (ev) => ev.is_private 
    ? '<span style="background:#1e3a8a;color:white;padding:2px 8px;border-radius:4px;font-size:10px;font-weight:bold;">🔒 PRIVÉ</span>' 
    : '<span style="background:#0ea5e9;color:white;padding:2px 8px;border-radius:4px;font-size:10px;font-weight:bold;">🌐 PUBLIC</span>';

  const cards = filtered.map(ev => {
    const s = ev.stats;
    const percent = ev.capacity > 0 ? Math.round((s.sold / ev.capacity) * 100) : 0;
    const canPublish = ev.status === 'draft';
    const dayCount = Number(ev.day_count || 0);

    let dateDisplay;
    if (dayCount > 1 && ev.last_day_date) {
      dateDisplay = `Du ${fmtDateShort(ev.event_date)} au ${fmtDateShort(ev.last_day_date)} · <strong>${dayCount} jours</strong>`;
    } else {
      dateDisplay = fmtDate(ev.event_date);
    }

    return `
      <div style="background:white; border-radius:14px; padding:14px; margin-bottom:12px; border:1px solid #e2e8f0; box-shadow:0 2px 8px rgba(0,0,0,0.04); display:flex; gap:14px; align-items:flex-start;">
        ${ev.image_url 
          ? `<img src="${e(evImg(ev.image_url, 200))}" alt="" style="width:80px;height:80px;object-fit:cover;border-radius:10px;flex-shrink:0;">` 
          : `<div style="width:80px;height:80px;background:linear-gradient(135deg,#1e3a8a,#312e81);border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:32px;flex-shrink:0;">🎟️</div>`
        }
        <div style="flex:1; min-width:0;">
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
            ${typeBadge(ev)}
            ${statusBadge(ev)}
            ${dayCount > 1 ? `<span style="background:#1e3a8a;color:white;padding:2px 8px;border-radius:4px;font-size:10px;font-weight:bold;">📅 ${dayCount} JOURS</span>` : ''}
          </div>
          <a href="/admin/billetterie/${ev.id}" style="text-decoration:none; color:#0f172a;">
            <div style="font-weight:bold; font-size:15px; margin-bottom:3px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${e(ev.name)}</div>
          </a>
          <div style="font-size:12px; color:#64748b; margin-bottom:4px;">📅 ${dateDisplay}</div>
          <div style="font-size:12px; color:#64748b; margin-bottom:8px;">📍 ${e(ev.venue)}</div>
          <div style="display:flex; gap:12px; font-size:12px; color:#475569; margin-bottom:8px; flex-wrap:wrap;">
            <span>🎟️ <strong>${s.sold}/${ev.capacity}</strong></span>
            <span>✅ <strong>${s.validated}</strong></span>
            ${!ev.is_private ? `<span>👁️ <strong>${ev.view_count || 0}</strong></span>` : ''}
            ${!ev.is_private ? `<span>💰 <strong>${e(fmtMoney(s.revenue))}</strong></span>` : ''}
          </div>
          <div style="background:#e2e8f0; border-radius:20px; height:6px; overflow:hidden; margin-bottom:10px;">
            <div style="width:${percent}%; height:100%; background:linear-gradient(90deg,#10b981,#059669);"></div>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <a href="/admin/billetterie/${ev.id}" style="padding:7px 14px; font-size:12px; background:#1e3a8a; color:#ffffff; border-radius:8px; text-decoration:none; font-weight:bold;">👁️ Gérer</a>
            ${canPublish ? `<form method="POST" action="/admin/billetterie/${ev.id}/statut" style="margin:0;"><input type="hidden" name="csrfToken" value="${e(csrf)}"><input type="hidden" name="status" value="published"><button type="submit" style="padding:7px 14px; font-size:12px; background:#10b981; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">🚀 Publier</button></form>` : ''}
            ${ev.archived_at ? `
              <form method="POST" action="/admin/billetterie/${ev.id}/desarchiver" style="margin:0;"><input type="hidden" name="csrfToken" value="${e(csrf)}"><button type="submit" style="padding:7px 14px; font-size:12px; background:#3b82f6; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">↩️ Désarchiver</button></form>
            ` : (isPast(ev) ? `
              <form method="POST" action="/admin/billetterie/${ev.id}/archiver" style="margin:0;"><input type="hidden" name="csrfToken" value="${e(csrf)}"><button type="submit" style="padding:7px 14px; font-size:12px; background:#64748b; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;" onclick="return confirm('Archiver cet événement ?');">📦 Archiver</button></form>
            ` : '')}
          </div>
        </div>
      </div>
    `;
  }).join('');

  const tabBtn = (key, label, count) => {
    const active = filter === key;
    return `<a href="/admin/billetterie?filter=${key}" style="flex:1; min-width:100px; text-align:center; padding:10px 8px; border-radius:10px; text-decoration:none; font-size:13px; font-weight:bold; ${active ? 'background:#1e40af; color:white;' : 'background:#f1f5f9; color:#64748b;'}">${label} <span style="opacity:0.8;">(${count})</span></a>`;
  };

  res.send(page("Billetterie admin", `<section class="card">${adminBack}
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; margin-bottom:20px;">
      ${[['🎟️ Billets vendus', totalSold, '#1e3a8a'], ['✅ Entrées validées', totalValidated, '#047857'], ['🟢 Événements en ligne', counts.published, '#0f172a']].map(k => `<div style="background:#ffffff;border:1px solid #e5e7eb;border-top:4px solid ${k[2]};border-radius:14px;padding:14px;box-shadow:0 2px 8px rgba(15,23,42,.05);"><div style="font-size:12px;color:#64748b;font-weight:700;">${k[0]}</div><div style="font-size:26px;font-weight:800;color:#0f172a;">${k[1]}</div></div>`).join('')}
    </div>
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; flex-wrap:wrap; gap:10px;">
      <h2 style="margin:0;color:#0f172a;">🎟️ Billetterie</h2>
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
// PAGE CRÉATION NOUVEL ÉVÉNEMENT (avec jours + schedule + quota par jour)
// ==========================================
router.get('/admin/billetterie/nouveau', requireAdmin, requireSuperAdmin, async (req, res) => {
  noStore(res);
  const csrf = getCsrf(req);

  res.send(page("Nouvel événement", `<section class="card" style="max-width:760px; margin:20px auto;">
    <div style="margin-bottom:20px;"><a href="/admin/billetterie" style="color:#64748b; text-decoration:none; font-size:14px;">← Retour à la billetterie</a></div>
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
        <input name="name" required maxlength="150" placeholder="Ex: Festival Afro 2026" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:12px;">
        <label style="font-size:13px; font-weight:600;">Description</label>
        <textarea name="description" maxlength="1000" rows="3" placeholder="Décrivez votre événement..." style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:12px;"></textarea>
        <label style="font-size:13px; font-weight:600;">Lieu *</label>
        <input name="venue" required maxlength="150" placeholder="Ex: Place de l'Amazone, Cotonou" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:12px;">
      </div>

      <div style="margin-bottom:24px;">
        <label style="display:block; font-weight:bold; margin-bottom:10px; color:#0f172a;">3. Dates (multi-jours)</label>
        <label style="font-size:13px; font-weight:600;">Nombre de jours *</label>
        <select name="day_count" id="dayCount" onchange="updateDayFields()" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:12px;">
          <option value="1">1 jour</option>
          <option value="2">2 jours</option>
          <option value="3">3 jours</option>
          <option value="4">4 jours</option>
          <option value="5">5 jours</option>
          <option value="7">7 jours</option>
          <option value="10">10 jours</option>
        </select>
        <div id="dayFields"></div>
        <p style="font-size:12px; color:#64748b; margin-top:6px;">Chaque jour aura ses catégories, son quota d'invitations, son programme et optionnellement son modèle de ticket.</p>
      </div>

      <div style="margin-bottom:24px;">
        <label style="display:block; font-weight:bold; margin-bottom:10px; color:#0f172a;">4. Tarification par défaut</label>
        <div id="publicFields">
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
            <div>
              <label style="font-size:13px; font-weight:600;">Prix par billet (FCFA) *</label>
              <input name="ticket_price" type="number" min="100" value="1000" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1;">
            </div>
            <div>
              <label style="font-size:13px; font-weight:600;">Nombre de places (total) *</label>
              <input name="capacity" type="number" min="1" max="100000" value="100" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1;">
            </div>
          </div>
        </div>
        <div id="privateFields" style="display:none;">
          <label style="font-size:13px; font-weight:600;">Quota d'invitations par défaut *</label>
          <input name="invitation_quota" type="number" min="1" max="10000" value="100" style="width:100%; padding:12px; border-radius:8px; border:1px solid #cbd5e1;">
          <p style="font-size:12px; color:#64748b; margin-top:6px;">Un quota par jour peut être défini plus bas.</p>
        </div>
      </div>

      <div style="margin-bottom:24px;">
        <label style="display:block; font-weight:bold; margin-bottom:10px; color:#0f172a;">5. Image / Affiche (optionnel)</label>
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
      updateDayFields();
    }

    function updateDayFields() {
      const count = parseInt(document.getElementById('dayCount').value);
      const isPrivate = document.querySelector('input[name="is_private"]:checked').value === 'true';
      const container = document.getElementById('dayFields');
      container.innerHTML = '';
      const today = new Date();
      today.setHours(20, 0, 0, 0);
      if (today < new Date()) today.setDate(today.getDate() + 1);
      for (let i = 1; i <= count; i++) {
        const d = new Date(today);
        d.setDate(d.getDate() + (i - 1));
        const iso = d.toISOString().slice(0, 16);
        container.innerHTML += \`
          <div style="background:#f8fafc;padding:12px;border-radius:8px;margin-bottom:8px;border-left:4px solid #8b5cf6;">
            <label style="font-size:13px;font-weight:bold;color:#8b5cf6;">Jour \${i}</label>
            <input type="datetime-local" name="day_\${i}_date" value="\${iso}" required style="width:100%;padding:10px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:6px;">
            <input type="text" name="day_\${i}_name" placeholder="Nom du jour (ex: Soirée d'ouverture)" maxlength="100" value="Jour \${i}" style="width:100%;padding:10px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:6px;">
            <label style="font-size:12px;display:block;margin-bottom:3px;">Programme (artistes, activités...)</label>
            <textarea name="day_\${i}_schedule" rows="2" maxlength="1000" placeholder="Ex: 19h Ouverture, 20h Concert, 22h DJ Set..." style="width:100%;padding:10px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:6px;"></textarea>
            \${isPrivate ? \`
              <label style="font-size:12px;display:block;margin-bottom:3px;">Quota invitations pour ce jour</label>
              <input type="number" name="day_\${i}_quota" min="1" max="10000" value="100" style="width:100%;padding:10px;border-radius:8px;border:1px solid #cbd5e1;margin-bottom:6px;">
            \` : ''}
            <label style="font-size:12px;display:block;margin-bottom:3px;">Modèle de ticket (optionnel, 1536×1024)</label>
            <input type="file" name="day_\${i}_template" accept="image/jpeg,image/png,image/webp" style="width:100%;padding:8px;border:1px dashed #cbd5e1;border-radius:8px;background:white;">
          </div>
        \`;
      }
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

// ==========================================
// POST CREATE (crée les jours + templates)
// ==========================================
router.post('/admin/billetterie/creer', requireAdmin, requireSuperAdmin, upload.any(), verifyCsrf, async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 150);
  const venue = String(req.body.venue || '').trim().slice(0, 150);
  const description = String(req.body.description || '').trim().slice(0, 1000);
  const isPrivate = String(req.body.is_private) === 'true';
  const dayCount = Math.max(1, parseInt(req.body.day_count, 10) || 1);

  if (!name || !venue) {
    return res.status(400).send(page("Erreur", `<section class="card"><p>Nom et lieu requis.</p>${adminBack}</section>`, null));
  }

  const days = [];
  for (let i = 1; i <= dayCount; i++) {
    const d = String(req.body['day_' + i + '_date'] || '').trim();
    const nm = String(req.body['day_' + i + '_name'] || '').trim().slice(0, 100);
    const schedule = String(req.body['day_' + i + '_schedule'] || '').trim().slice(0, 1000);
    const quota = parseInt(req.body['day_' + i + '_quota'], 10) || 0;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(d)) {
      return res.status(400).send(page("Erreur", `<section class="card"><p>Date invalide pour le Jour ${i}.</p>${adminBack}</section>`, null));
    }
    days.push({ date: d, name: nm || `Jour ${i}`, schedule, quota });
  }

  let price, cap, invitationToken = null;
  if (isPrivate) {
    const quota = parseInt(req.body.invitation_quota, 10);
    if (!(quota >= 1)) {
      return res.status(400).send(page("Erreur", `<section class="card"><p>Quota invalide.</p>${adminBack}</section>`, null));
    }
    price = 0;
    cap = quota * dayCount;
    invitationToken = newCode(24);
  } else {
    price = parseInt(req.body.ticket_price, 10);
    cap = parseInt(req.body.capacity, 10);
    if (!(price >= 100) || !(cap >= 1)) {
      return res.status(400).send(page("Erreur", `<section class="card"><p>Prix ou capacité invalide.</p>${adminBack}</section>`, null));
    }
  }

  // Images uploadées
  const files = req.files || [];
  const eventImage = files.find(f => f.fieldname === 'image');
  let imageUrl = null;
  if (eventImage) {
    try { imageUrl = (await uploadToCloudinary(eventImage.buffer, 'trouvemoi/evenements', `event_${Date.now()}_${newCode(4)}`)).secure_url; }
    catch (err) { return res.status(400).send(page("Erreur", `<section class="card"><p>Photo refusée : ${e(err.message)}</p>${adminBack}</section>`, null)); }
  }

  try {
    const firstDate = days[0].date + ':00+01:00';
    const r = await pool.query(
      `INSERT INTO events (name, description, venue, event_date, ticket_price, capacity, organizer_token, image_url, is_private, invitation_quota, invitation_token) 
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [name, description, venue, firstDate, price, cap, newCode(24), imageUrl, isPrivate, isPrivate ? (days[0].quota || 0) : 0, invitationToken]);
    const eventId = r.rows[0].id;

    // Créer les jours
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      const dayIdx = i + 1;
      let dayTemplateUrl = null;
      const dayTemplateFile = files.find(f => f.fieldname === `day_${dayIdx}_template`);
      if (dayTemplateFile) {
        try {
          dayTemplateUrl = (await uploadToCloudinary(dayTemplateFile.buffer, 'trouvemoi/templates', `daytemplate_${eventId}_${dayIdx}_${Date.now()}`, false)).secure_url;
        } catch (err) { console.error('Erreur upload template jour:', err.message); }
      }
      await pool.query(
        `INSERT INTO event_days (event_id, day_date, name, schedule, invitation_quota, template_url) VALUES ($1, $2, $3, $4, $5, $6)`,
        [eventId, d.date.split('T')[0], d.name, d.schedule || null, d.quota || 0, dayTemplateUrl]);
    }

    await logAdminAction('event_created', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] ${name} (${isPrivate ? 'privé' : 'public'}) · ${dayCount} jour(s)`);
    res.redirect(303, '/admin/billetterie/' + eventId);
  } catch (err) {
    console.error('create event error:', err.message);
    res.status(500).send(page("Erreur", `<section class="card"><p>Erreur lors de la création. Réessayez.</p>${adminBack}</section>`, null));
  }
});

// ==========================================
// PAGE GESTION ÉVÉNEMENT (avec toutes les nouvelles sections)
// ==========================================
router.get('/admin/billetterie/:id(\\d+)', requireAdmin, requireSuperAdmin, async (req, res) => {
  noStore(res);
  const csrf = getCsrf(req);
  const r = await pool.query(`SELECT * FROM events WHERE id = $1`, [req.params.id]);
  const ev = r.rows[0];
  if (!ev) return res.status(404).send(page("Introuvable", `<section class="card">${adminBack}<p>Événement introuvable.</p></section>`, null));

  const s = await eventStats(ev.id);
  const days = await getEventDays(ev.id);
  const catsRes = await pool.query(
    `SELECT * FROM ticket_categories WHERE event_id = $1 ORDER BY day_id NULLS LAST, display_order, id`,
    [ev.id]);
  const catsByDay = {};
  for (const cat of catsRes.rows) {
    const key = cat.day_id || 'none';
    if (!catsByDay[key]) catsByDay[key] = [];
    catsByDay[key].push(cat);
  }

  const agents = await pool.query(`SELECT * FROM event_agents WHERE event_id = $1 AND is_active = true ORDER BY id DESC`, [ev.id]);
  const cashAgents = await pool.query(`SELECT id, name, is_active, last_activity_at, created_at FROM event_cash_agents WHERE event_id = $1 ORDER BY id DESC`, [ev.id]);
  const supervisors = await pool.query(`SELECT * FROM event_supervisors WHERE event_id = $1 AND is_active = true ORDER BY id DESC`, [ev.id]);

  const orders = await pool.query(
    `SELECT o.*, d.name AS day_name, ca.name AS cash_agent_name FROM ticket_orders o 
     LEFT JOIN event_days d ON d.id = o.day_id
     LEFT JOIN event_cash_agents ca ON ca.id = o.cash_agent_id
     WHERE o.event_id = $1 ORDER BY o.id DESC LIMIT 200`, [ev.id]);
  const orderRows = orders.rows.map(o => 
    `<tr><td>${e(o.order_code)}</td><td>${e(o.buyer_name)}<br><small>${e(o.buyer_phone)}</small></td>${o.day_name ? `<td>${e(o.day_name)}</td>` : '<td>—</td>'}<td>${o.quantity}</td><td>${e(fmtMoney(o.amount))}</td><td>${e(o.status)}</td><td>${e(o.payment_method || 'kkiapay')}</td><td>${o.cash_agent_name ? e(o.cash_agent_name) : '—'}</td></tr>`
  ).join('');

  const next = ev.status === 'draft' ? ['published', 'Publier'] : ev.status === 'published' ? ['closed', 'Clôturer'] : ev.status === 'cancelled' ? [null, null] : ['published', 'Rouvrir'];
  const dayCount = days.length;

  const orgSlug = ev.organizer_slug || ev.organizer_token;
  const invSlug = ev.invitation_slug || ev.invitation_token;
  const orgUrl = `${APP_URL}/organisateur/${orgSlug}`;
  const invUrl = `${APP_URL}/invitation/${invSlug}`;

  res.send(page(ev.name, `<section class="card">${adminBack}
    <div style="background:linear-gradient(135deg,#1e3a8a,#312e81);color:#ffffff;border-radius:16px;padding:20px;margin-bottom:18px;">
      <h2 style="margin:0 0 8px;color:#ffffff;">${e(ev.name)}</h2>
      <div style="font-size:14px;opacity:.95;">📅 ${dayCount > 1 ? `${dayCount} jours` : fmtDate(ev.event_date)} · 📍 ${e(ev.venue)}</div>
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;"><span style="background:#ffffff;color:#1e3a8a;padding:4px 12px;border-radius:999px;font-weight:800;font-size:12px;">${e(String(ev.status).toUpperCase())}</span>
    ${next[0] ? `<form method="POST" action="/admin/billetterie/${ev.id}/statut" style="display:inline;"><input type="hidden" name="csrfToken" value="${e(csrf)}"><input type="hidden" name="status" value="${next[0]}"><button class="button" type="submit">${next[1]}</button></form>` : ''}</div>
    </div>

    <h3>📊 Bilan global</h3>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-bottom:20px;">
      ${[['🎟️ Vendus', s.sold + ' / ' + ev.capacity, '#1e3a8a'], ['✅ Validées', s.validated, '#047857'], ['🚶 Absents', s.sold - s.validated, '#64748b'], ['🔁 Doublons', s.duplicates, '#b45309'], ['⛔ Invalides', s.invalids, '#991b1b'], ['💰 Recette', fmtMoney(s.revenue), '#0f172a']].map(k => `<div style="background:#ffffff;border:1px solid #e5e7eb;border-top:4px solid ${k[2]};border-radius:12px;padding:12px;"><div style="font-size:11px;color:#64748b;font-weight:700;">${k[0]}</div><div style="font-size:18px;font-weight:800;color:#0f172a;">${e(String(k[1]))}</div></div>`).join('')}
    </div>

    <h3>🔗 Liens à partager</h3>
    <div style="background:#f0f9ff; padding:15px; border-radius:8px; margin-bottom:15px;">
      <p style="font-size:13px; font-weight:bold; margin-bottom:5px;">Lien organisateur</p>
      <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-bottom:8px;">
        <input readonly value="${e(orgUrl)}" onclick="this.select()" style="flex:1; min-width:200px; font-size:13px; padding:8px;">
        <button type="button" onclick="copyText('${e(orgUrl)}')" style="padding:8px 14px; background:#0ea5e9; color:white; border:none; border-radius:6px; cursor:pointer; font-weight:bold; font-size:13px;">📋 Copier</button>
      </div>
      <details style="margin-top:8px;">
        <summary style="cursor:pointer; font-size:13px; color:#64748b;">✏️ Personnaliser le lien organisateur</summary>
        <form method="POST" action="/admin/billetterie/${ev.id}/slug" style="margin-top:8px; display:flex; gap:8px; flex-wrap:wrap;">
          <input type="hidden" name="csrfToken" value="${e(csrf)}">
          <input type="hidden" name="type" value="organizer">
          <input name="slug" value="${e(ev.organizer_slug || '')}" placeholder="ex: festival-afro" maxlength="40" pattern="[a-z0-9-]{4,40}" style="flex:1; padding:8px; border-radius:6px; border:1px solid #cbd5e1; font-size:13px;">
          <button type="submit" style="padding:8px 14px; background:#10b981; color:white; border:none; border-radius:6px; cursor:pointer; font-weight:bold; font-size:13px;">Enregistrer</button>
        </form>
        <p style="font-size:11px; color:#64748b; margin-top:4px;">4 à 40 caractères, minuscules, chiffres et tirets uniquement.</p>
      </details>

      ${ev.is_private ? `
        <p style="font-size:13px; font-weight:bold; margin-top:15px; margin-bottom:5px;">Lien d'invitation</p>
        <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-bottom:8px;">
          <input readonly value="${e(invUrl)}" onclick="this.select()" style="flex:1; min-width:200px; font-size:13px; padding:8px;">
          <button type="button" onclick="copyText('${e(invUrl)}')" style="padding:8px 14px; background:#1e3a8a; color:white; border:none; border-radius:6px; cursor:pointer; font-weight:bold; font-size:13px;">📋 Copier</button>
        </div>
        <details style="margin-top:8px;">
          <summary style="cursor:pointer; font-size:13px; color:#64748b;">✏️ Personnaliser le lien d'invitation</summary>
          <form method="POST" action="/admin/billetterie/${ev.id}/slug" style="margin-top:8px; display:flex; gap:8px; flex-wrap:wrap;">
            <input type="hidden" name="csrfToken" value="${e(csrf)}">
            <input type="hidden" name="type" value="invitation">
            <input name="slug" value="${e(ev.invitation_slug || '')}" placeholder="ex: mariage-awa" maxlength="40" pattern="[a-z0-9-]{4,40}" style="flex:1; padding:8px; border-radius:6px; border:1px solid #cbd5e1; font-size:13px;">
            <button type="submit" style="padding:8px 14px; background:#1e3a8a; color:white; border:none; border-radius:6px; cursor:pointer; font-weight:bold; font-size:13px;">Enregistrer</button>
          </form>
        </details>
      ` : ''}
    </div>

    <h3>📅 Jours de l'événement (${dayCount})</h3>
    ${days.map(day => `
      <div style="background:#eff6ff; padding:14px; border-radius:10px; margin-bottom:10px; border-left:4px solid #1e3a8a;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px;">
          <div style="flex:1; min-width:0;">
            <strong style="color:#1e3a8a; font-size:15px;">${e(day.name || 'Jour')}</strong>
            <div style="font-size:12px; color:#64748b; margin-top:2px;">📅 ${new Date(day.day_date).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</div>
            ${day.schedule ? `<div style="font-size:12px; color:#475569; margin-top:6px; white-space:pre-line;"><strong>Programme :</strong> ${e(day.schedule)}</div>` : ''}
            ${day.invitation_quota > 0 ? `<div style="font-size:12px; color:#64748b; margin-top:4px;">🎟️ Quota invitations : <strong>${day.invitation_quota}</strong></div>` : ''}
            ${day.template_url ? `<div style="font-size:12px; color:#059669; margin-top:4px;">✅ Modèle de ticket : <a href="${e(day.template_url)}" target="_blank" style="color:#2563eb;">Voir</a></div>` : ''}
            <details style="margin-top:8px;">
              <summary style="cursor:pointer; font-size:12px; color:#64748b;">✏️ Modifier ce jour</summary>
              <form method="POST" action="/admin/billetterie/${ev.id}/jours/${day.id}/update" style="margin-top:8px; background:white; padding:10px; border-radius:6px;">
                <input type="hidden" name="csrfToken" value="${e(csrf)}">
                <label style="font-size:11px;">Nom</label>
                <input name="name" value="${e(day.name || '')}" maxlength="100" style="width:100%; padding:6px; border-radius:6px; border:1px solid #cbd5e1; margin-bottom:4px; font-size:12px;">
                <label style="font-size:11px;">Programme</label>
                <textarea name="schedule" rows="2" maxlength="1000" style="width:100%; padding:6px; border-radius:6px; border:1px solid #cbd5e1; margin-bottom:4px; font-size:12px;">${e(day.schedule || '')}</textarea>
                ${ev.is_private ? `
                  <label style="font-size:11px;">Quota invitations</label>
                  <input type="number" name="invitation_quota" value="${day.invitation_quota || 0}" min="0" max="10000" style="width:100%; padding:6px; border-radius:6px; border:1px solid #cbd5e1; margin-bottom:4px; font-size:12px;">
                ` : ''}
                <button type="submit" style="padding:6px 12px; background:#10b981; color:white; border:none; border-radius:6px; cursor:pointer; font-size:12px; font-weight:bold;">Enregistrer</button>
              </form>
            </details>
            <details style="margin-top:6px;">
              <summary style="cursor:pointer; font-size:12px; color:#64748b;">🎨 Modèle de ticket pour ce jour</summary>
              <form method="POST" action="/admin/billetterie/${ev.id}/jours/${day.id}/template" enctype="multipart/form-data" style="margin-top:8px; background:white; padding:10px; border-radius:6px;">
                <input type="hidden" name="csrfToken" value="${e(csrf)}">
                <input type="file" name="template" accept="image/jpeg,image/png,image/webp" required style="width:100%; padding:6px; border:1px dashed #cbd5e1; border-radius:6px; font-size:12px;">
                <button type="submit" style="padding:6px 12px; background:#1e3a8a; color:white; border:none; border-radius:6px; cursor:pointer; font-size:12px; font-weight:bold; margin-top:6px;">📤 Uploader</button>
              </form>
            </details>
          </div>
          ${dayCount > 1 ? `<form method="POST" action="/admin/billetterie/${ev.id}/jours/${day.id}/supprimer" style="margin:0;"><input type="hidden" name="csrfToken" value="${e(csrf)}"><button type="submit" style="background:#ef4444; color:white; border:none; padding:6px 10px; border-radius:6px; font-size:11px; cursor:pointer;" onclick="return confirm('Supprimer ce jour ?');">🗑️</button></form>` : ''}
        </div>
      </div>
    `).join('')}

    <details style="margin-bottom:15px;">
      <summary style="cursor:pointer; color:#1e3a8a; font-weight:bold; cursor:pointer;">➕ Ajouter un jour</summary>
      <form method="POST" action="/admin/billetterie/${ev.id}/jours" style="background:#eff6ff; padding:12px; border-radius:8px; margin-top:10px;">
        <input type="hidden" name="csrfToken" value="${e(csrf)}">
        <label style="font-size:13px; font-weight:600;">Date</label>
        <input type="datetime-local" name="day_date" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
        <label style="font-size:13px; font-weight:600;">Nom</label>
        <input type="text" name="name" maxlength="100" placeholder="Ex: Soirée de clôture" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
        <label style="font-size:13px; font-weight:600;">Programme</label>
        <textarea name="schedule" rows="2" maxlength="1000" placeholder="Artistes, activités..." style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;"></textarea>
        ${ev.is_private ? `
          <label style="font-size:13px; font-weight:600;">Quota invitations</label>
          <input type="number" name="invitation_quota" min="1" max="10000" value="100" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
        ` : ''}
        <button type="submit" class="button" style="background:#1e3a8a;">➕ Ajouter</button>
      </form>
    </details>

    <h3>🎟️ Catégories de tickets</h3>
    ${dayCount > 1 ? days.map(day => `
      <div style="border:2px solid #1e3a8a; border-radius:12px; padding:15px; margin-bottom:12px;">
        <div style="margin-bottom:10px;"><strong style="color:#1e3a8a;">📅 ${e(day.name || 'Jour')}</strong> <span style="font-size:12px; color:#64748b;">(${new Date(day.day_date).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })})</span></div>
        ${(catsByDay[day.id] || []).map(cat => renderCategoryRow(cat, ev.id, csrf)).join('') || '<p style="color:#94a3b8; font-size:13px;">Aucune catégorie pour ce jour.</p>'}
        <details>
          <summary style="cursor:pointer; color:#1e3a8a; font-size:13px; font-weight:bold;">➕ Ajouter une catégorie à ${e(day.name || 'ce jour')}</summary>
          ${renderCategoryForm(ev.id, csrf, day.id)}
        </details>
      </div>
    `).join('') : (catsRes.rows.length > 0 ? catsRes.rows.map(cat => renderCategoryRow(cat, ev.id, csrf)).join('') : '<p style="color:#64748b;">Aucune catégorie.</p>')}

    ${dayCount === 1 ? `<div style="background:#f8fafc; padding:15px; border-radius:8px; margin-top:15px;"><h4 style="margin-top:0;">➕ Ajouter une catégorie</h4>${renderCategoryForm(ev.id, csrf, days[0]?.id || null)}</div>` : ''}

    <h3>👤 Agents de scan</h3>
    ${agents.rows.map(a => `
      <div style="background:#f8fafc; padding:12px; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">
        <div>
          <strong>${e(a.name || 'Agent')}</strong> — <code style="background:#1e293b; color:#fbbf24; padding:2px 8px; border-radius:4px; font-size:14px;">${e(a.code)}</code>
          <div style="font-size:11px; color:#64748b;">${a.last_activity_at ? 'Dernière activité : ' + fmtDate(a.last_activity_at) : 'Jamais connecté'}</div>
        </div>
        <form method="POST" action="/admin/billetterie/${ev.id}/agents/${a.id}/supprimer" style="margin:0;">
          <input type="hidden" name="csrfToken" value="${e(csrf)}">
          <button type="submit" class="danger" style="padding:6px 12px; font-size:12px;" onclick="return confirm('Révoquer cet agent ?');">🚫 Révoquer</button>
        </form>
      </div>
    `).join('') || '<p style="color:#64748b;">Aucun agent.</p>'}

    <form method="POST" action="/admin/billetterie/${ev.id}/agents" style="background:#f8fafc; padding:12px; border-radius:8px; margin-bottom:20px;">
      <input type="hidden" name="csrfToken" value="${e(csrf)}">
      <label style="font-size:13px; font-weight:600;">Nom de l'agent</label>
      <input name="name" required maxlength="100" placeholder="toto" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
      <button class="button" type="submit">➕ Créer agent de scan</button>
      <p style="font-size:11px; color:#64748b; margin-top:5px;">Code à 8 caractères généré auto, affiché UNE SEULE FOIS.</p>
    </form>

    <h3>💰 Guichets fermés (vente cash)</h3>
    ${!ev.is_private ? `
      ${cashAgents.rows.map(a => `
        <div style="background:#fef3c7; padding:12px; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">
          <div>
            <strong>${e(a.name)}</strong>
            <span style="background:${a.is_active ? '#10b981' : '#ef4444'}; color:white; padding:2px 8px; border-radius:10px; font-size:11px; margin-left:8px;">${a.is_active ? 'Actif' : 'Révoqué'}</span>
            ${a.last_activity_at ? `<div style="font-size:11px; color:#64748b;">Dernière activité : ${fmtDate(a.last_activity_at)}</div>` : ''}
          </div>
          <form method="POST" action="/admin/billetterie/${ev.id}/cash-agents/${a.id}/supprimer" style="margin:0;">
            <input type="hidden" name="csrfToken" value="${e(csrf)}">
            <button type="submit" class="danger" style="padding:6px 12px; font-size:12px;" onclick="return confirm('Révoquer ce guichet ?');">🚫 Révoquer</button>
          </form>
        </div>
      `).join('') || '<p style="color:#64748b;">Aucun guichet fermé.</p>'}

      <details style="margin-bottom:20px;">
        <summary style="cursor:pointer; font-weight:bold; color:#f59e0b;">➕ Créer un guichet fermé</summary>
        <form method="POST" action="/admin/billetterie/${ev.id}/cash-agents" style="background:#fef3c7; padding:12px; border-radius:8px; margin-top:10px;">
          <input type="hidden" name="csrfToken" value="${e(csrf)}">
          <label style="font-size:13px; font-weight:600;">Nom du guichetier</label>
          <input name="name" required maxlength="100" placeholder="Ex: Guichet 1 - Entrée" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
          <label style="font-size:13px; font-weight:600;">Mot de passe (min 6 caractères)</label>
          <input type="password" name="password" required minlength="6" maxlength="100" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
          <button type="submit" class="button" style="background:#f59e0b;">➕ Créer le guichet</button>
          <p style="font-size:11px; color:#92400e; margin-top:5px;">URL d'accès : <code>${APP_URL}/guichet</code></p>
        </form>
      </details>
    ` : '<p style="color:#64748b;">Pas de guichet fermé pour les événements gratuits.</p>'}

    <h3>👁️ Superviseurs (super-agent)</h3>
    ${supervisors.rows.map(a => `
      <div style="background:#dbeafe; padding:12px; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">
        <div>
          <strong>${e(a.name)}</strong> — <code style="background:#1e293b; color:#fbbf24; padding:2px 8px; border-radius:4px; font-size:14px;">${e(a.code)}</code>
          <div style="font-size:11px; color:#64748b;">${a.last_activity_at ? 'Dernière activité : ' + fmtDate(a.last_activity_at) : 'Jamais connecté'}</div>
        </div>
        <form method="POST" action="/admin/billetterie/${ev.id}/supervisors/${a.id}/supprimer" style="margin:0;">
          <input type="hidden" name="csrfToken" value="${e(csrf)}">
          <button type="submit" class="danger" style="padding:6px 12px; font-size:12px;" onclick="return confirm('Révoquer ce superviseur ?');">🚫 Révoquer</button>
        </form>
      </div>
    `).join('') || '<p style="color:#64748b;">Aucun superviseur.</p>'}

    <details style="margin-bottom:20px;">
      <summary style="cursor:pointer; font-weight:bold; color:#0ea5e9;">➕ Créer un superviseur</summary>
      <form method="POST" action="/admin/billetterie/${ev.id}/supervisors" style="background:#eff6ff; padding:12px; border-radius:8px; margin-top:10px;">
        <input type="hidden" name="csrfToken" value="${e(csrf)}">
        <label style="font-size:13px; font-weight:600;">Nom du superviseur</label>
        <input name="name" required maxlength="100" placeholder="Ex: Chef sécurité" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
        <button type="submit" class="button" style="background:#0ea5e9;">➕ Créer superviseur</button>
        <p style="font-size:11px; color:#0c4a6e; margin-top:5px;">Code à 8 caractères généré auto. URL : <code>${APP_URL}/supervision</code></p>
      </form>
    </details>

    ${ev.status !== 'cancelled' ? `
      <div style="background:#fef2f2; padding:15px; border-radius:8px; margin:15px 0; border-left:4px solid #ef4444;">
        <h3 style="margin:0 0 8px; color:#991b1b;">⚠️ Actions critiques</h3>
        <details style="margin-bottom:10px;">
          <summary style="cursor:pointer; font-weight:bold; color:#92400e;">📅 Reporter (tous les jours décalés)</summary>
          <form method="POST" action="/admin/billetterie/${ev.id}/reporter" style="margin-top:10px; background:#fffbeb; padding:12px; border-radius:8px;">
            <input type="hidden" name="csrfToken" value="${e(csrf)}">
            <label style="font-size:13px;">Nouvelle date du Jour 1</label>
            <input type="datetime-local" name="new_date" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
            <label style="font-size:13px;">Message aux acheteurs</label>
            <textarea name="message" maxlength="500" rows="2" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;"></textarea>
            <button type="submit" class="button" style="background:#f59e0b;">📢 Reporter et notifier</button>
          </form>
        </details>
        <details>
          <summary style="cursor:pointer; font-weight:bold; color:#991b1b;">🚫 Annuler</summary>
          <form method="POST" action="/admin/billetterie/${ev.id}/annuler" style="margin-top:10px; background:#fee2e2; padding:12px; border-radius:8px;">
            <input type="hidden" name="csrfToken" value="${e(csrf)}">
            <label style="font-size:13px;">Raison</label>
            <textarea name="reason" required maxlength="500" rows="2" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;"></textarea>
            <button type="submit" class="danger" onclick="return confirm('Confirmer l\\'annulation ?');">🚫 Confirmer</button>
          </form>
        </details>
      </div>
    ` : `<div style="background:#fee2e2; padding:15px; border-radius:8px; margin:15px 0;"><h3 style="margin:0 0 8px; color:#991b1b;">🚫 Annulé</h3><p><strong>Raison :</strong> ${e(ev.cancelled_reason || '')}</p><a href="/admin/billetterie/${ev.id}/remboursements.csv" class="button" style="background:#dc2626;">📥 CSV remboursements</a></div>`}

    <h3>⏰ Time-lock scans</h3>
    <form method="POST" action="/admin/billetterie/${ev.id}/scan-opens-at" style="background:#f8fafc; padding:12px; border-radius:8px; margin-bottom:15px;">
      <input type="hidden" name="csrfToken" value="${e(csrf)}">
      <label style="font-size:13px;">Scans autorisés à partir de :</label>
      <input type="datetime-local" name="scan_opens_at" value="${ev.scan_opens_at ? new Date(ev.scan_opens_at).toISOString().slice(0,16) : ''}" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
      <button type="submit" class="button">Enregistrer</button>
    </form>

    <h3>🌙 Grâce après minuit</h3>
    <form method="POST" action="/admin/billetterie/${ev.id}/grace-hours" style="background:#fef3c7; padding:12px; border-radius:8px; margin-bottom:15px;">
      <input type="hidden" name="csrfToken" value="${e(csrf)}">
      <label style="font-size:13px;">Heures après minuit pendant lesquelles les scans restent ouverts :</label>
      <input type="number" name="scan_grace_hours" min="0" max="12" value="${ev.scan_grace_hours || 0}" style="width:80px; padding:8px; border-radius:6px; border:1px solid #cbd5e1;">
      <button type="submit" class="button" style="background:#f59e0b; margin-top:8px;">Enregistrer</button>
    </form>

    <h3>🎟️ Modifier quota/capacité</h3>
    <form method="POST" action="/admin/billetterie/${ev.id}/quota" style="background:#f8fafc; padding:12px; border-radius:8px; margin-bottom:15px;">
      <input type="hidden" name="csrfToken" value="${e(csrf)}">
      ${ev.is_private ? `
        <label style="font-size:13px;">Quota global d'invitations (doit être ≥ inscriptions existantes)</label>
        <input type="number" name="invitation_quota" min="1" max="10000" value="${ev.invitation_quota || 0}" style="width:100px; padding:8px; border-radius:6px; border:1px solid #cbd5e1;">
      ` : `
        <label style="font-size:13px;">Capacité totale (doit être ≥ billets vendus)</label>
        <input type="number" name="capacity" min="1" max="100000" value="${ev.capacity || 0}" style="width:100px; padding:8px; border-radius:6px; border:1px solid #cbd5e1;">
      `}
      <button type="submit" class="button" style="margin-top:8px;">Mettre à jour</button>
    </form>

    <h3>🛠️ Récupérer une commande bloquée</h3>
    <form method="POST" action="/admin/billetterie/${ev.id}/recuperer">
      <input type="hidden" name="csrfToken" value="${e(csrf)}">
      <input name="order_code" placeholder="Numéro de commande" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
      <input name="transaction_id" placeholder="ID transaction Kkiapay" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
      <button class="button" type="submit">Vérifier et émettre</button>
    </form>

    <h3>📥 Exports</h3>
    <div style="margin:15px 0; display:flex; gap:10px; flex-wrap:wrap;">
      <a href="/admin/billetterie/${ev.id}/participants.csv" class="button" style="background:#10b981;">📥 Participants</a>
      ${dayCount > 1 ? days.map(day => `<a href="/admin/billetterie/${ev.id}/participants-jour/${day.id}.csv" class="button" style="background:#059669; padding:8px 12px; font-size:12px;">📥 ${e(day.name || 'Jour')}</a>`).join('') : ''}
    </div>

    <h3>Commandes (200 dernières)</h3>
    <div style="overflow-x:auto;"><table style="width:100%; font-size:12px;">
      <tr><th>Code</th><th>Client</th><th>Jour</th><th>Qté</th><th>Montant</th><th>Statut</th><th>Paiement</th><th>Guichet</th></tr>
      ${orderRows || '<tr><td colspan="8">Aucune commande</td></tr>'}
    </table></div>
  </section>

  <script>
    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        const btn = event.target;
        const orig = btn.textContent;
        btn.textContent = '✅ Copié';
        btn.style.background = '#10b981';
        setTimeout(() => { btn.textContent = orig; btn.style.background = ''; }, 2000);
      } catch (err) {
        // Fallback
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); alert('Copié !'); } catch (e) { alert('Erreur copie'); }
        document.body.removeChild(ta);
      }
    }
  </script>`, null));
});

// Helper : ligne catégorie avec template
function renderCategoryRow(cat, evId, csrf) {
  return `
    <div style="background:#f8fafc; padding:10px; border-radius:8px; margin-bottom:8px; border-left:4px solid ${e(cat.color)};">
      <strong>${e(cat.name)}</strong> — ${Number(cat.price) === 0 ? '<span style="color:#10b981; font-weight:bold;">GRATUIT</span>' : e(fmtMoney(cat.price))} · ${cat.quantity_sold}/${cat.quantity_total} vendus
      ${cat.template_url ? `<span style="background:#10b981; color:white; padding:1px 6px; border-radius:4px; font-size:10px; margin-left:6px;">✅ Modèle</span>` : ''}
      <form method="POST" action="/admin/billetterie/${evId}/categories/${cat.id}/supprimer" style="display:inline; float:right;">
        <input type="hidden" name="csrfToken" value="${e(csrf)}">
        <button type="submit" style="background:#ef4444; color:white; border:none; padding:4px 8px; border-radius:6px; cursor:pointer;" onclick="return confirm('Supprimer ?');">🗑️</button>
      </form>
      <details style="margin-top:6px; clear:both;">
        <summary style="cursor:pointer; font-size:11px; color:#64748b;">🎨 Modèle de ticket pour "${e(cat.name)}"</summary>
        <form method="POST" action="/admin/billetterie/${evId}/categories/${cat.id}/template" enctype="multipart/form-data" style="margin-top:6px; background:white; padding:8px; border-radius:6px;">
          <input type="hidden" name="csrfToken" value="${e(csrf)}">
          ${cat.template_url ? `<img src="${e(cat.template_url)}" style="width:100%; max-width:200px; border-radius:6px; margin-bottom:6px; display:block;">` : ''}
          <input type="file" name="template" accept="image/jpeg,image/png,image/webp" required style="width:100%; padding:4px; border:1px dashed #cbd5e1; border-radius:6px; font-size:11px;">
          <button type="submit" style="padding:4px 10px; background:#1e3a8a; color:white; border:none; border-radius:6px; cursor:pointer; font-size:11px; margin-top:4px;">📤 Uploader</button>
        </form>
      </details>
    </div>
  `;
}

// Helper : formulaire création catégorie
function renderCategoryForm(evId, csrf, dayId) {
  return `
    <form method="POST" action="/admin/billetterie/${evId}/categories" enctype="multipart/form-data" style="background:white; padding:12px; border-radius:8px; margin-top:8px;">
      <input type="hidden" name="csrfToken" value="${e(csrf)}">
      ${dayId ? `<input type="hidden" name="day_id" value="${dayId}">` : ''}
      <label style="font-size:13px; font-weight:600;">Nom</label>
      <input name="name" required maxlength="100" placeholder="Ex: Standard, VIP, Gratuit" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;">
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
        <div><label style="font-size:13px; font-weight:600;">Prix (0 = gratuit)</label><input name="price" type="number" min="0" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1;"></div>
        <div><label style="font-size:13px; font-weight:600;">Places</label><input name="quantity_total" type="number" min="1" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1;"></div>
      </div>
      <label style="font-size:13px; font-weight:600;">Couleur</label>
      <input name="color" type="color" value="#2563eb" style="width:60px; height:40px;">
      <label style="font-size:13px; font-weight:600;">Description</label>
      <textarea name="description" maxlength="500" rows="2" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:6px;"></textarea>
      <label style="font-size:13px; font-weight:600;">Modèle de ticket pour cette catégorie (optionnel)</label>
      <input type="file" name="template" accept="image/jpeg,image/png,image/webp" style="width:100%; padding:8px; border:1px dashed #cbd5e1; border-radius:8px; background:#f8fafc; margin-bottom:6px;">
      <button type="submit" class="button" style="background:#1e3a8a;">➕ Créer la catégorie</button>
    </form>
  `;
}
  // ==========================================
// SESSIONS : Guichet (cash agents) & Superviseur
// ==========================================
const CASH_COOKIE = 'tm_cash_agent';
const CASH_DURATION_MS = 8 * 60 * 60 * 1000; // 8h
const SUP_COOKIE = 'tm_supervisor';
const SUP_DURATION_MS = 12 * 60 * 60 * 1000; // 12h

// Fallback bcrypt si non passé en paramètre
const bcryptLib = typeof bcrypt !== 'undefined' ? bcrypt : require('bcrypt');

function genSupervisorCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[crypto.randomInt(0, chars.length)];
  return code;
}

// ---- ADMIN : statut ----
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

// ---- ADMIN : archiver/désarchiver ----
router.post('/admin/billetterie/:id(\\d+)/archiver', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const evRes = await pool.query(`SELECT name FROM events WHERE id = $1`, [eventId]);
  if (!evRes.rows.length) return res.redirect(303, '/admin/billetterie');
  await pool.query(`UPDATE events SET archived_at = NOW() WHERE id = $1`, [eventId]);
  await logAdminAction('event_archived', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] ${evRes.rows[0].name}`);
  res.redirect(303, '/admin/billetterie?filter=past');
});

router.post('/admin/billetterie/:id(\\d+)/desarchiver', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  await pool.query(`UPDATE events SET archived_at = NULL WHERE id = $1`, [eventId]);
  await logAdminAction('event_unarchived', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}]`);
  res.redirect(303, '/admin/billetterie?filter=archives');
});

// ---- ADMIN : visible public ----
router.post('/admin/billetterie/:id(\\d+)/visible-public', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const visible = String(req.body.visible) === 'true';
  const contactMode = String(req.body.contact_mode || 'whatsapp') === 'form' ? 'form' : 'whatsapp';
  const whatsapp = String(req.body.contact_whatsapp || '').trim().slice(0, 50);
  const email = String(req.body.contact_email || '').trim().slice(0, 255);
  await pool.query(
    `UPDATE events SET is_public_visible = $1, contact_mode = $2, contact_whatsapp = $3, contact_email = $4 WHERE id = $5 AND is_private = true`,
    [visible, contactMode, whatsapp || null, email || null, eventId]);
  await logAdminAction('event_visibility_changed', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Visible: ${visible}`);
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : annuler ----
router.post('/admin/billetterie/:id(\\d+)/annuler', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const reason = String(req.body.reason || '').trim().slice(0, 500);
  if (!reason) return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Raison obligatoire.</p></section>`, null));
  const evRes = await pool.query(`SELECT name FROM events WHERE id = $1`, [eventId]);
  if (!evRes.rows.length) return res.status(404).send(page("Introuvable", `<section class="card">${adminBack}<p>Introuvable.</p></section>`, null));
  const evName = evRes.rows[0].name;
  await pool.query(`UPDATE events SET status = 'cancelled', cancelled_at = NOW(), cancelled_reason = $1 WHERE id = $2`, [reason, eventId]);
  const buyers = await pool.query(`SELECT DISTINCT buyer_name, buyer_email, buyer_phone FROM ticket_orders WHERE event_id = $1 AND status = 'paid'`, [eventId]);
  await logAdminAction('event_cancelled', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Annulation : ${reason}`);
  if (buyers.rows.length > 0) {
    await notifyAllBuyers(eventId, `⚠️ Événement annulé : ${evName}`, `L'événement "${evName}" a été annulé. Raison : ${reason}. Vous serez remboursé sous 48h.`);
    await pool.query(`UPDATE events SET notification_sent_at = NOW() WHERE id = $1`, [eventId]);
  }
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : reporter ----
router.post('/admin/billetterie/:id(\\d+)/reporter', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const dateStr = String(req.body.new_date || '');
  const message = String(req.body.message || '').trim().slice(0, 500);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(dateStr)) {
    return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Date invalide.</p></section>`, null));
  }
  const evRes = await pool.query(`SELECT name, event_date FROM events WHERE id = $1`, [eventId]);
  if (!evRes.rows.length) return res.status(404).send(page("Introuvable", `<section class="card">${adminBack}<p>Introuvable.</p></section>`, null));
  const evName = evRes.rows[0].name;

  const newDateFull = dateStr + ':00+01:00';
  const oldDate = new Date(evRes.rows[0].event_date);
  const newDate = new Date(dateStr);
  const deltaDays = Math.round((newDate.getTime() - oldDate.getTime()) / (24 * 3600 * 1000));

  await pool.query(`UPDATE events SET postponed_to = $1, event_date = $1, postpone_message = $2 WHERE id = $3`, [newDateFull, message, eventId]);

  if (deltaDays !== 0) {
    await pool.query(`UPDATE event_days SET day_date = day_date + $1 WHERE event_id = $2`, [deltaDays, eventId]);
  }

  await logAdminAction('event_postponed', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Reporté au ${dateStr} (delta ${deltaDays}j)`);
  const dateFmt = new Date(newDateFull).toLocaleDateString('fr-FR', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Africa/Porto-Novo' });
  await notifyAllBuyers(eventId, `📅 Événement reporté : ${evName}`, `L'événement "${evName}" a été reporté au ${dateFmt}. Tous les jours sont décalés. Vos billets restent valides. ${message ? "Message : " + message : ""}`);
  await pool.query(`UPDATE events SET notification_sent_at = NOW() WHERE id = $1`, [eventId]);
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : personnaliser slugs ----
router.post('/admin/billetterie/:id(\\d+)/slug', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const type = String(req.body.type || '');
  let slug = String(req.body.slug || '').trim().toLowerCase();

  if (!['organizer', 'invitation'].includes(type)) return res.status(400).send('Type invalide');
  if (slug && !/^[a-z0-9-]{4,40}$/.test(slug)) {
    return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>❌ Slug invalide (4-40 caractères, minuscules, chiffres et tirets uniquement).</p></section>`, null));
  }

  // Vérifier unicité
  if (slug) {
    const col = type === 'organizer' ? 'organizer_slug' : 'invitation_slug';
    const exists = await pool.query(`SELECT 1 FROM events WHERE ${col} = $1 AND id <> $2`, [slug, eventId]);
    if (exists.rows.length) {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>❌ Ce slug est déjà utilisé par un autre événement.</p></section>`, null));
    }
  }

  const col = type === 'organizer' ? 'organizer_slug' : 'invitation_slug';
  await pool.query(`UPDATE events SET ${col} = $1 WHERE id = $2`, [slug || null, eventId]);
  await logAdminAction('event_slug_updated', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] ${type} → ${slug || '(vide)'}`);
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : jours ----
router.post('/admin/billetterie/:id(\\d+)/jours', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const dateStr = String(req.body.day_date || '').trim();
  const name = String(req.body.name || '').trim().slice(0, 100);
  const schedule = String(req.body.schedule || '').trim().slice(0, 1000);
  const quota = parseInt(req.body.invitation_quota, 10) || 0;

  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(dateStr)) {
    return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Date invalide.</p></section>`, null));
  }
  const dayDate = dateStr.split('T')[0];
  try {
    await pool.query(
      `INSERT INTO event_days (event_id, day_date, name, schedule, invitation_quota) VALUES ($1, $2, $3, $4, $5)`,
      [eventId, dayDate, name || 'Jour', schedule || null, quota]);
    await logAdminAction('event_day_added', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Jour ajouté : ${dayDate}`);
  } catch (e) {
    if (e.code === '23505') return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>❌ Ce jour existe déjà.</p></section>`, null));
    console.error('add day error:', e);
  }
  res.redirect(303, '/admin/billetterie/' + eventId);
});

router.post('/admin/billetterie/:id(\\d+)/jours/:dayId(\\d+)/update', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const dayId = parseInt(req.params.dayId, 10);
  const name = String(req.body.name || '').trim().slice(0, 100);
  const schedule = String(req.body.schedule || '').trim().slice(0, 1000);
  const quota = parseInt(req.body.invitation_quota, 10);

  const fields = ['name = $1', 'schedule = $2'];
  const values = [name || 'Jour', schedule || null];
  if (Number.isInteger(quota) && quota >= 0) {
    fields.push(`invitation_quota = $${values.length + 1}`);
    values.push(quota);
  }
  values.push(dayId);
  values.push(eventId);

  try {
    await pool.query(
      `UPDATE event_days SET ${fields.join(', ')} WHERE id = $${values.length - 1} AND event_id = $${values.length}`,
      values);
    await logAdminAction('event_day_updated', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Jour ${dayId} modifié`);
  } catch (e) { console.error('update day error:', e); }
  res.redirect(303, '/admin/billetterie/' + eventId);
});

router.post('/admin/billetterie/:id(\\d+)/jours/:dayId(\\d+)/supprimer', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const dayId = parseInt(req.params.dayId, 10);
  try {
    const sales = await pool.query(`SELECT COUNT(*)::int AS n FROM ticket_orders WHERE event_id = $1 AND day_id = $2 AND status = 'paid'`, [eventId, dayId]);
    if (sales.rows[0].n > 0) {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>❌ Impossible de supprimer : ${sales.rows[0].n} commande(s) payée(s).</p></section>`, null));
    }
    await pool.query(`DELETE FROM event_days WHERE id = $1 AND event_id = $2`, [dayId, eventId]);
    await logAdminAction('event_day_removed', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Jour supprimé`);
  } catch (e) { console.error('remove day error:', e); }
  res.redirect(303, '/admin/billetterie/' + eventId);
});

router.post('/admin/billetterie/:id(\\d+)/jours/:dayId(\\d+)/template', requireAdmin, requireSuperAdmin, upload.single('template'), verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const dayId = parseInt(req.params.dayId, 10);
  if (!req.file) return res.redirect(303, '/admin/billetterie/' + eventId);
  try {
    const uploaded = await uploadToCloudinary(req.file.buffer, 'trouvemoi/templates', `daytemplate_${eventId}_${dayId}_${Date.now()}`, false);
    await pool.query(`UPDATE event_days SET template_url = $1 WHERE id = $2 AND event_id = $3`, [uploaded.secure_url, dayId, eventId]);
    await logAdminAction('day_template_uploaded', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Jour ${dayId}`);
  } catch (e) { console.error('upload day template error:', e); }
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : catégories ----
router.post('/admin/billetterie/:id(\\d+)/categories', requireAdmin, requireSuperAdmin, upload.single('template'), verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const name = String(req.body.name || '').trim().slice(0, 100);
  const price = parseInt(req.body.price, 10);
  const quantityTotal = parseInt(req.body.quantity_total, 10);
  const color = String(req.body.color || '#2563eb').slice(0, 20);
  const description = String(req.body.description || '').trim().slice(0, 500);
  const dayId = req.body.day_id ? parseInt(req.body.day_id, 10) : null;

  if (!name || !(price >= 0) || !(quantityTotal >= 1)) {
    return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Champs invalides.</p></section>`, null));
  }

  if (dayId) {
    const dayCheck = await pool.query(`SELECT 1 FROM event_days WHERE id = $1 AND event_id = $2`, [dayId, eventId]);
    if (!dayCheck.rows.length) {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Jour invalide.</p></section>`, null));
    }
  }

  let templateUrl = null;
  if (req.file) {
    try {
      const uploaded = await uploadToCloudinary(req.file.buffer, 'trouvemoi/templates', `cattemplate_${eventId}_${Date.now()}`, false);
      templateUrl = uploaded.secure_url;
    } catch (err) {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Image refusée : ${e(err.message)}</p></section>`, null));
    }
  }

  try {
    await pool.query(
      `INSERT INTO ticket_categories (event_id, day_id, name, price, quantity_total, color, description, template_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [eventId, dayId, name, price, quantityTotal, color, description, templateUrl]);
    await logAdminAction('ticket_category_created', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] "${name}" (${price} F, ${quantityTotal} places)`);
    res.redirect(303, '/admin/billetterie/' + eventId);
  } catch (err) {
    console.error('create category error:', err);
    res.status(500).send(page("Erreur", `<section class="card">${adminBack}<p>Erreur technique.</p></section>`, null));
  }
});

router.post('/admin/billetterie/:id(\\d+)/categories/:catId(\\d+)/supprimer', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const catId = parseInt(req.params.catId, 10);
  try {
    const check = await pool.query(`SELECT quantity_sold FROM ticket_categories WHERE id = $1 AND event_id = $2`, [catId, eventId]);
    if (!check.rows.length) return res.redirect(303, '/admin/billetterie/' + eventId);
    if (check.rows[0].quantity_sold > 0) {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>❌ Des tickets ont déjà été vendus dans cette catégorie.</p></section>`, null));
    }
    await pool.query(`DELETE FROM ticket_categories WHERE id = $1 AND event_id = $2`, [catId, eventId]);
    res.redirect(303, '/admin/billetterie/' + eventId);
  } catch (err) {
    console.error('delete category error:', err);
    res.redirect(303, '/admin/billetterie/' + eventId);
  }
});

router.post('/admin/billetterie/:id(\\d+)/categories/:catId(\\d+)/template', requireAdmin, requireSuperAdmin, upload.single('template'), verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const catId = parseInt(req.params.catId, 10);
  if (!req.file) return res.redirect(303, '/admin/billetterie/' + eventId);
  try {
    const uploaded = await uploadToCloudinary(req.file.buffer, 'trouvemoi/templates', `cattemplate_${eventId}_${catId}_${Date.now()}`, false);
    await pool.query(`UPDATE ticket_categories SET template_url = $1 WHERE id = $2 AND event_id = $3`, [uploaded.secure_url, catId, eventId]);
    await logAdminAction('category_template_uploaded', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Cat ${catId}`);
  } catch (e) { console.error('upload cat template error:', e); }
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : template événement (legacy) ----
router.post('/admin/billetterie/:id(\\d+)/template', requireAdmin, requireSuperAdmin, upload.single('template'), verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  if (!req.file) return res.redirect(303, '/admin/billetterie/' + eventId);
  try {
    const uploaded = await uploadToCloudinary(req.file.buffer, 'trouvemoi/templates', `template_${eventId}_${Date.now()}`, false);
    await pool.query(`UPDATE events SET ticket_template_url = $1 WHERE id = $2`, [uploaded.secure_url, eventId]);
    await logAdminAction('ticket_template_uploaded', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}]`);
  } catch (e) { console.error('upload template error:', e); }
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : quota ----
router.post('/admin/billetterie/:id(\\d+)/quota', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const evRes = await pool.query(`SELECT * FROM events WHERE id = $1`, [eventId]);
  const ev = evRes.rows[0];
  if (!ev) return res.status(404).send('Introuvable');

  if (ev.is_private) {
    const newQuota = parseInt(req.body.invitation_quota, 10);
    if (!(newQuota >= 1)) return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Quota invalide.</p></section>`, null));
    const invited = await pool.query(`SELECT COALESCE(SUM(quantity), 0)::int AS n FROM ticket_orders WHERE event_id = $1 AND order_type = 'invitation'`, [eventId]);
    if (newQuota < invited.rows[0].n) {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>❌ Le quota ne peut pas être inférieur à ${invited.rows[0].n} (déjà invités).</p></section>`, null));
    }
    await pool.query(`UPDATE events SET invitation_quota = $1, capacity = $1 WHERE id = $2`, [newQuota, eventId]);
  } else {
    const newCapacity = parseInt(req.body.capacity, 10);
    if (!(newCapacity >= 1)) return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Capacité invalide.</p></section>`, null));
    const sold = await pool.query(`SELECT COALESCE(SUM(quantity), 0)::int AS n FROM ticket_orders WHERE event_id = $1 AND (status = 'paid' OR status = 'pending')`, [eventId]);
    if (newCapacity < sold.rows[0].n) {
      return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>❌ Capacité < ${sold.rows[0].n} (déjà vendus).</p></section>`, null));
    }
    await pool.query(`UPDATE events SET capacity = $1 WHERE id = $2`, [newCapacity, eventId]);
  }
  await logAdminAction('event_quota_updated', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}]`);
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : scan-opens-at + grace-hours ----
router.post('/admin/billetterie/:id(\\d+)/scan-opens-at', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const val = String(req.body.scan_opens_at || '').trim();
  const dateVal = val ? val + ':00+01:00' : null;
  await pool.query(`UPDATE events SET scan_opens_at = $1 WHERE id = $2`, [dateVal, req.params.id]);
  res.redirect(303, '/admin/billetterie/' + req.params.id);
});

router.post('/admin/billetterie/:id(\\d+)/grace-hours', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const hours = Math.max(0, Math.min(12, parseInt(req.body.scan_grace_hours, 10) || 0));
  await pool.query(`UPDATE events SET scan_grace_hours = $1 WHERE id = $2`, [hours, eventId]);
  await pool.query(`
    UPDATE tickets t
    SET valid_until = (
      SELECT (d.day_date + INTERVAL '1 day' + ($1 || ' hours')::interval)::timestamptz
      FROM event_days d WHERE d.id = t.day_id
    )
    WHERE t.event_id = $2 AND t.day_id IS NOT NULL
  `, [hours, eventId]);
  await logAdminAction('event_grace_hours_updated', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Grâce : ${hours}h`);
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : agents de scan ----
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
  if (attempts >= 10) return res.status(500).send(page("Erreur", `<section class="card">${adminBack}<p>Erreur génération code.</p></section>`, null));
  await pool.query(`INSERT INTO event_agents (event_id, name, code, created_by) VALUES ($1,$2,$3,$4)`, [eventId, name, code, req.adminSession.jti || null]);
  await logAdminAction('scan_agent_created', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Agent "${name}" (${code})`);
  res.send(page("Agent créé", `<section class="card" style="max-width:500px;margin:40px auto;text-align:center;">
    ${adminBack}
    <h2>✅ Agent créé !</h2>
    <p>Communiquez ce code à <strong>${e(name)}</strong> :</p>
    <div style="font-size:40px; font-weight:900; font-family:monospace; color:#1e293b; background:#fef3c7; padding:20px; border-radius:12px; letter-spacing:6px; margin:20px 0;">${e(code)}</div>
    <p style="font-size:13px;color:#b91c1c;"><strong>⚠️ Ce code ne sera plus jamais affiché.</strong></p>
    <p><a href="/admin/billetterie/${eventId}" class="button">Retour</a></p>
  </section>`, null));
});

router.post('/admin/billetterie/:id(\\d+)/agents/:aid(\\d+)/supprimer', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const agentId = parseInt(req.params.aid, 10);
  await pool.query(`UPDATE event_agents SET is_active = false, session_token_hash = NULL, session_expires_at = NULL WHERE id = $1 AND event_id = $2`, [agentId, eventId]);
  await logAdminAction('scan_agent_revoked', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Agent ${agentId}`);
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : guichetiers (cash agents) ----
router.post('/admin/billetterie/:id(\\d+)/cash-agents', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const name = String(req.body.name || '').trim().slice(0, 100);
  const password = String(req.body.password || '');
  if (!name || password.length < 6) {
    return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Nom requis et mot de passe ≥ 6 caractères.</p></section>`, null));
  }
  let code, attempts = 0;
  while (attempts < 10) {
    code = genAgentCode();
    const exists = await pool.query(`SELECT 1 FROM event_cash_agents WHERE code = $1`, [code]);
    if (!exists.rows.length) break;
    attempts++;
  }
  if (attempts >= 10) return res.status(500).send(page("Erreur", `<section class="card">${adminBack}<p>Erreur génération code.</p></section>`, null));
  try {
    const hashedPassword = await bcryptLib.hash(password, 10);
    await pool.query(
      `INSERT INTO event_cash_agents (event_id, name, code, password_hash, created_by) VALUES ($1,$2,$3,$4,$5)`,
      [eventId, name, code, hashedPassword, req.adminSession.jti || null]);
    await logAdminAction('cash_agent_created', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Guichet "${name}" (${code})`);
    res.send(page("Guichet créé", `<section class="card" style="max-width:500px;margin:40px auto;text-align:center;">
      ${adminBack}
      <h2>✅ Guichet créé !</h2>
      <p>Communiquez ces identifiants à <strong>${e(name)}</strong> :</p>
      <div style="background:#fef3c7; padding:20px; border-radius:12px; margin:20px 0; text-align:left;">
        <p style="margin:0 0 8px; font-size:13px; color:#92400e;"><strong>Code d'accès :</strong></p>
        <div style="font-size:32px; font-weight:900; font-family:monospace; color:#1e293b; letter-spacing:4px;">${e(code)}</div>
        <p style="margin:12px 0 0; font-size:12px; color:#92400e;">(Mot de passe : celui que vous avez saisi)</p>
      </div>
      <p style="font-size:13px;color:#b91c1c;"><strong>⚠️ Ce code ne sera plus jamais affiché.</strong></p>
      <p style="font-size:13px;">Accès guichet : <code>${APP_URL}/guichet</code></p>
      <p><a href="/admin/billetterie/${eventId}" class="button">Retour</a></p>
    </section>`, null));
  } catch (err) {
    console.error('create cash agent error:', err);
    res.status(500).send(page("Erreur", `<section class="card">${adminBack}<p>Erreur.</p></section>`, null));
  }
});

router.post('/admin/billetterie/:id(\\d+)/cash-agents/:aid(\\d+)/supprimer', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const agentId = parseInt(req.params.aid, 10);
  await pool.query(`UPDATE event_cash_agents SET is_active = false, session_token_hash = NULL, session_expires_at = NULL WHERE id = $1 AND event_id = $2`, [agentId, eventId]);
  await logAdminAction('cash_agent_revoked', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Guichet ${agentId}`);
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : superviseurs ----
router.post('/admin/billetterie/:id(\\d+)/supervisors', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const name = String(req.body.name || '').trim().slice(0, 100);
  if (!name) return res.status(400).send(page("Erreur", `<section class="card">${adminBack}<p>Nom requis.</p></section>`, null));

  let code, attempts = 0;
  while (attempts < 10) {
    code = genSupervisorCode();
    const exists = await pool.query(`SELECT 1 FROM event_supervisors WHERE code = $1`, [code]);
    if (!exists.rows.length) break;
    attempts++;
  }
  if (attempts >= 10) return res.status(500).send(page("Erreur", `<section class="card">${adminBack}<p>Erreur génération code.</p></section>`, null));

  await pool.query(`INSERT INTO event_supervisors (event_id, name, code, created_by) VALUES ($1,$2,$3,$4)`, [eventId, name, code, req.adminSession.jti || null]);
  await logAdminAction('supervisor_created', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Superviseur "${name}" (${code})`);

  res.send(page("Superviseur créé", `<section class="card" style="max-width:500px;margin:40px auto;text-align:center;">
    ${adminBack}
    <h2>✅ Superviseur créé !</h2>
    <p>Communiquez ce code à <strong>${e(name)}</strong> :</p>
    <div style="font-size:40px; font-weight:900; font-family:monospace; color:#1e293b; background:#dbeafe; padding:20px; border-radius:12px; letter-spacing:6px; margin:20px 0;">${e(code)}</div>
    <p style="font-size:13px;color:#b91c1c;"><strong>⚠️ Ce code ne sera plus jamais affiché.</strong></p>
    <p style="font-size:13px;">Accès supervision : <code>${APP_URL}/supervision</code></p>
    <p><a href="/admin/billetterie/${eventId}" class="button">Retour</a></p>
  </section>`, null));
});

router.post('/admin/billetterie/:id(\\d+)/supervisors/:aid(\\d+)/supprimer', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const agentId = parseInt(req.params.aid, 10);
  await pool.query(`UPDATE event_supervisors SET is_active = false, session_token_hash = NULL, session_expires_at = NULL WHERE id = $1 AND event_id = $2`, [agentId, eventId]);
  await logAdminAction('supervisor_revoked', 'event', eventId, `[Par: ${req.adminSession.email || req.adminSession.jti}] Superviseur ${agentId}`);
  res.redirect(303, '/admin/billetterie/' + eventId);
});

// ---- ADMIN : récupérer commande ----
router.post('/admin/billetterie/:id(\\d+)/recuperer', requireAdmin, requireSuperAdmin, verifyCsrf, async (req, res) => {
  const back = (m) => res.status(400).send(page("Récupération", `<section class="card">${adminBack}<p>${e(m)}</p><p><a href="/admin/billetterie/${e(req.params.id)}">Retour</a></p></section>`, null));
  const r = await pool.query(`SELECT * FROM ticket_orders WHERE order_code = $1 AND event_id = $2`, [String(req.body.order_code || '').trim().toUpperCase(), req.params.id]);
  const order = r.rows[0];
  if (!order) return back('Commande introuvable.');
  if (order.status === 'paid') return back('Déjà payée.');
  const tid = String(req.body.transaction_id || '').trim();
  const v = await verifyKkiapayTransaction(tid, order.amount);
  if (!v.success) return back('Kkiapay ne confirme pas cette transaction.');
  const f = await finalizeOrder(order, tid);
  if (!f.ok) return back('Transaction déjà utilisée ou erreur.');
  await logAdminAction('ticket_order_recovered', 'ticket_order', order.id, `[Par: ${req.adminSession.email || req.adminSession.jti}] ${order.order_code} · ${tid}`);
  res.redirect(303, '/admin/billetterie/' + req.params.id);
});

// ==========================================
// CSV EXPORTS
// ==========================================
router.get('/admin/billetterie/:id(\\d+)/remboursements.csv', requireAdmin, requireSuperAdmin, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const evRes = await pool.query(`SELECT name FROM events WHERE id = $1`, [eventId]);
  if (!evRes.rows.length) return res.status(404).send('Événement introuvable');

  const orders = await pool.query(
    `SELECT o.order_code, o.buyer_name, o.buyer_phone, o.buyer_email, o.quantity, o.amount, o.transaction_id, o.paid_at, d.name AS day_name, d.day_date
     FROM ticket_orders o
     LEFT JOIN event_days d ON d.id = o.day_id
     WHERE o.event_id = $1 AND o.status = 'paid' ORDER BY o.paid_at`, [eventId]);

  const escCsv = (v) => {
    const s = String(v == null ? '' : v).replace(/"/g, '""');
    return /[",;\n]/.test(s) ? `"${s}"` : s;
  };

  const header = 'Jour;Date jour;Code commande;Nom;Téléphone;Email;Quantité;Montant (FCFA);ID Transaction;Date paiement\n';
  const rows = orders.rows.map(o => [
    escCsv(o.day_name || ''), escCsv(o.day_date || ''),
    escCsv(o.order_code), escCsv(o.buyer_name), escCsv(o.buyer_phone), escCsv(o.buyer_email),
    o.quantity, o.amount, escCsv(o.transaction_id || ''),
    o.paid_at ? new Date(o.paid_at).toISOString() : ''
  ].join(';')).join('\n');

  const csv = '\uFEFF' + header + rows;
  const filename = `remboursements_${evRes.rows[0].name.replace(/[^a-zA-Z0-9]/g, '_')}_${eventId}.csv`;
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
});

router.get('/admin/billetterie/:id(\\d+)/participants.csv', requireAdmin, requireSuperAdmin, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const evRes = await pool.query(`SELECT name FROM events WHERE id = $1`, [eventId]);
  if (!evRes.rows.length) return res.status(404).send('Événement introuvable');

  const orders = await pool.query(
    `SELECT o.buyer_name, o.buyer_phone, o.buyer_email, o.quantity, o.amount, o.order_type, o.order_code,
            TO_CHAR(o.paid_at, 'YYYY-MM-DD HH24:MI') AS paid_at,
            d.name AS day_name, d.day_date,
            o.payment_method, ca.name AS cash_agent_name,
            (SELECT COUNT(*)::int FROM tickets t WHERE t.order_id = o.id AND t.status = 'used') AS entered
     FROM ticket_orders o
     LEFT JOIN event_days d ON d.id = o.day_id
     LEFT JOIN event_cash_agents ca ON ca.id = o.cash_agent_id
     WHERE o.event_id = $1 AND o.status = 'paid'
     ORDER BY d.day_date NULLS LAST, o.paid_at`, [eventId]);

  const escCsv = (v) => {
    const s = String(v == null ? '' : v).replace(/"/g, '""');
    return /[",\n;]/.test(s) ? `"${s}"` : s;
  };

  const header = 'Jour;Date jour;Nom;Téléphone;Email;Quantité;Montant (FCFA);Type;Paiement;Guichet;Code commande;Date paiement;Entré (O/N)\n';
  const rows = orders.rows.map(o => [
    escCsv(o.day_name || ''), escCsv(o.day_date || ''),
    escCsv(o.buyer_name), escCsv(o.buyer_phone), escCsv(o.buyer_email),
    o.quantity, o.amount,
    o.order_type === 'invitation' ? 'Invitation' : 'Achat',
    o.payment_method || 'kkiapay',
    escCsv(o.cash_agent_name || ''),
    escCsv(o.order_code), escCsv(o.paid_at),
    o.entered > 0 ? 'Oui' : 'Non'
  ].join(';')).join('\n');

  const csv = '\uFEFF' + header + rows;
  const safeName = evRes.rows[0].name.replace(/[^a-zA-Z0-9]/g, '_');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="participants_${safeName}_${eventId}.csv"`);
  res.send(csv);
});

router.get('/admin/billetterie/:id(\\d+)/participants-jour/:dayId(\\d+).csv', requireAdmin, requireSuperAdmin, async (req, res) => {
  const eventId = parseInt(req.params.id, 10);
  const dayId = parseInt(req.params.dayId, 10);
  const dayRes = await pool.query(`SELECT * FROM event_days WHERE id = $1 AND event_id = $2`, [dayId, eventId]);
  if (!dayRes.rows.length) return res.status(404).send('Jour introuvable');
  const day = dayRes.rows[0];

  const orders = await pool.query(
    `SELECT o.buyer_name, o.buyer_phone, o.buyer_email, o.quantity, o.amount, o.order_type, o.order_code,
            TO_CHAR(o.paid_at, 'YYYY-MM-DD HH24:MI') AS paid_at,
            o.payment_method, ca.name AS cash_agent_name,
            (SELECT COUNT(*)::int FROM tickets t WHERE t.order_id = o.id AND t.status = 'used') AS entered
     FROM ticket_orders o
     LEFT JOIN event_cash_agents ca ON ca.id = o.cash_agent_id
     WHERE o.event_id = $1 AND o.day_id = $2 AND o.status = 'paid'
     ORDER BY o.paid_at`, [eventId, dayId]);

  const escCsv = (v) => {
    const s = String(v == null ? '' : v).replace(/"/g, '""');
    return /[",\n;]/.test(s) ? `"${s}"` : s;
  };

  const header = 'Nom;Téléphone;Email;Quantité;Montant (FCFA);Type;Paiement;Guichet;Code commande;Date paiement;Entré (O/N)\n';
  const rows = orders.rows.map(o => [
    escCsv(o.buyer_name), escCsv(o.buyer_phone), escCsv(o.buyer_email),
    o.quantity, o.amount,
    o.order_type === 'invitation' ? 'Invitation' : 'Achat',
    o.payment_method || 'kkiapay',
    escCsv(o.cash_agent_name || ''),
    escCsv(o.order_code), escCsv(o.paid_at),
    o.entered > 0 ? 'Oui' : 'Non'
  ].join(';')).join('\n');

  const csv = '\uFEFF' + header + rows;
  const safeName = (day.name || 'jour').replace(/[^a-zA-Z0-9]/g, '_');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="participants_${safeName}_${eventId}.csv"`);
  res.send(csv);
});
  // ==========================================
  // SESSIONS : Guichet & Superviseur
  async function getCashAgent(req) {
    const raw = (() => {
      for (const item of (req.headers.cookie || '').split(';')) {
        const [k, ...v] = item.trim().split('=');
        if (k === CASH_COOKIE) return v.join('=');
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
      `SELECT ca.*, e.status AS event_status, e.name AS event_name, e.event_date, e.venue
       FROM event_cash_agents ca 
       JOIN events e ON e.id = ca.event_id
       WHERE ca.id = $1 AND ca.is_active = true AND ca.session_token_hash = $2 
         AND ca.session_expires_at > NOW()`,
      [agentId, hash]);
    if (!r.rows.length) return null;
    const agent = r.rows[0];
    if (agent.event_status !== 'published' && agent.event_status !== 'closed') return null;
    await pool.query(
      `UPDATE event_cash_agents SET session_expires_at = NOW() + INTERVAL '8 hours', last_activity_at = NOW() WHERE id = $1`,
      [agentId]);
    return agent;
  }

  async function requireCashAgent(req, res, next) {
    const agent = await getCashAgent(req);
    if (!agent) {
      res.append('Set-Cookie', `${CASH_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
      return res.redirect(303, '/guichet');
    }
    req.cashAgent = agent;
    next();
  }

  async function clearCashSession(req, res, agentId) {
    if (agentId) {
      await pool.query(`UPDATE event_cash_agents SET session_token_hash = NULL, session_expires_at = NULL WHERE id = $1`, [agentId]).catch(() => {});
    }
    res.append('Set-Cookie', `${CASH_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  }

  async function getSupervisor(req) {
    const raw = (() => {
      for (const item of (req.headers.cookie || '').split(';')) {
        const [k, ...v] = item.trim().split('=');
        if (k === SUP_COOKIE) return v.join('=');
      }
      return null;
    })();
    if (!raw) return null;
    const parts = raw.split('.');
    if (parts.length !== 2) return null;
    const supId = parseInt(parts[0], 10);
    const token = parts[1];
    if (!Number.isInteger(supId) || !/^[a-f0-9]{64}$/.test(token)) return null;
    const hash = hashToken(token);
    const r = await pool.query(
      `SELECT s.*, e.status AS event_status, e.name AS event_name, e.event_date, e.venue
       FROM event_supervisors s 
       JOIN events e ON e.id = s.event_id
       WHERE s.id = $1 AND s.is_active = true AND s.session_token_hash = $2 
         AND s.session_expires_at > NOW()`,
      [supId, hash]);
    if (!r.rows.length) return null;
    const sup = r.rows[0];
    if (sup.event_status !== 'published' && sup.event_status !== 'closed') return null;
    await pool.query(
      `UPDATE event_supervisors SET session_expires_at = NOW() + INTERVAL '12 hours', last_activity_at = NOW() WHERE id = $1`,
      [supId]);
    return sup;
  }

  async function requireSupervisor(req, res, next) {
    const sup = await getSupervisor(req);
    if (!sup) {
      res.append('Set-Cookie', `${SUP_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
      return res.redirect(303, '/supervision');
    }
    req.supervisor = sup;
    next();
  }

  async function clearSupervisorSession(req, res, supId) {
    if (supId) {
      await pool.query(`UPDATE event_supervisors SET session_token_hash = NULL, session_expires_at = NULL WHERE id = $1`, [supId]).catch(() => {});
    }
    res.append('Set-Cookie', `${SUP_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  }

  // ==========================================
  // GUICHET FERMÉ : LOGIN
  // ==========================================
  router.get('/guichet', async (req, res) => {
    noStore(res);
    const err = req.query.err ? `<p style="color:#b91c1c;font-weight:bold;">${e(String(req.query.err).slice(0, 150))}</p>` : '';
    res.send(page("Guichet fermé", `<section class="card" style="max-width:420px;margin:40px auto;text-align:center;">
      <h1>💰 Guichet fermé</h1>
      <p style="color:#64748b;font-size:14px;">Vente de billets en espèces.</p>
      ${err}
      <form method="POST" action="/guichet/login">
        <label>Code guichet (8 caractères)</label>
        <input name="code" required maxlength="20" style="text-align:center;font-size:20px;letter-spacing:3px;text-transform:uppercase;font-family:monospace;" autocomplete="off">
        <label>Mot de passe</label>
        <input name="password" type="password" required maxlength="100" style="text-align:center;font-size:16px;">
        <button class="button" type="submit" style="margin-top:12px;width:100%;">Se connecter</button>
      </form>
    </section>`, null));
  });

  router.post('/guichet/login', async (req, res) => {
    const ip = clientIp(req);
    if (!(await takeRateLimit('cash_login_' + ip, 10, 15 * 60 * 1000))) {
      return res.redirect(303, '/guichet?err=' + encodeURIComponent('Trop de tentatives.'));
    }
    const code = String(req.body.code || '').trim().toUpperCase();
    const password = String(req.body.password || '');
    if (!/^[A-Z0-9]{8}$/.test(code) || !password) {
      return res.redirect(303, '/guichet?err=' + encodeURIComponent('Code ou mot de passe invalide.'));
    }

    const r = await pool.query(
      `SELECT ca.*, e.status AS event_status, e.name AS event_name
       FROM event_cash_agents ca 
       JOIN events e ON e.id = ca.event_id
       WHERE ca.code = $1 AND ca.is_active = true`,
      [code]);
    const agent = r.rows[0];
    if (!agent || (agent.event_status !== 'published' && agent.event_status !== 'closed')) {
      return res.redirect(303, '/guichet?err=' + encodeURIComponent('Code invalide ou accès révoqué.'));
    }

    const passwordOk = await bcryptLib.compare(password, agent.password_hash);
    if (!passwordOk) {
      return res.redirect(303, '/guichet?err=' + encodeURIComponent('Mot de passe incorrect.'));
    }

    const token = crypto.randomBytes(32).toString('hex');
    const hash = hashToken(token);
    await pool.query(
      `UPDATE event_cash_agents SET session_token_hash = $1, session_expires_at = NOW() + INTERVAL '8 hours', last_activity_at = NOW() WHERE id = $2`,
      [hash, agent.id]);
    res.append('Set-Cookie', `${CASH_COOKIE}=${agent.id}.${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${CASH_DURATION_MS / 1000}`);
    await logAdminAction('cash_agent_login', 'event', agent.event_id, `[Guichet ${agent.code}] ${agent.name} connecté depuis ${ip}`);
    res.redirect(303, '/guichet/board');
  });

  router.post('/guichet/logout', async (req, res) => {
    const agent = await getCashAgent(req).catch(() => null);
    await clearCashSession(req, res, agent?.id);
    res.redirect(303, '/guichet');
  });

  // ==========================================
  // GUICHET : TABLEAU DE BORD + VENTE
  // ==========================================
  router.get('/guichet/board', requireCashAgent, async (req, res) => {
    noStore(res);
    const agent = req.cashAgent;
    const evRes = await pool.query(`SELECT * FROM events WHERE id = $1`, [agent.event_id]);
    const ev = evRes.rows[0];

    const days = await getEventDays(agent.event_id);
    const catsRes = await pool.query(
      `SELECT id, name, price, quantity_total, quantity_sold, color, day_id, template_url
       FROM ticket_categories WHERE event_id = $1 ORDER BY day_id NULLS LAST, display_order, id`,
      [agent.event_id]);
    const catsByDay = {};
    for (const cat of catsRes.rows) {
      const key = cat.day_id || 'none';
      if (!catsByDay[key]) catsByDay[key] = [];
      catsByDay[key].push(cat);
    }

    const activeDays = await getActiveDays(agent.event_id);
    const todayDay = activeDays.length === 1 ? activeDays[0] : null;

    // Ventes du jour du guichetier
    const todaySales = await pool.query(
      `SELECT o.*, d.name AS day_name FROM ticket_orders o 
       LEFT JOIN event_days d ON d.id = o.day_id
       WHERE o.event_id = $1 AND o.cash_agent_id = $2 AND o.status = 'paid' AND DATE(o.paid_at) = CURRENT_DATE
       ORDER BY o.paid_at DESC`,
      [agent.event_id, agent.id]);
    const todayTotal = todaySales.rows.reduce((sum, o) => sum + Number(o.amount || 0), 0);

    const dayOptions = days.map(d => `<option value="${d.id}" ${todayDay && todayDay.id === d.id ? 'selected' : ''}>${e(d.name || 'Jour')} — ${fmtDateShort(d.day_date)}</option>`).join('');

    // Préparer les catégories groupées pour JS
    const catsData = {};
    for (const day of days) {
      catsData[day.id] = (catsByDay[day.id] || []).map(c => ({
        id: c.id, name: c.name, price: c.price, remaining: c.quantity_total - c.quantity_sold, color: c.color
      }));
    }

    res.send(page("Guichet — Vente", `<section class="card" style="max-width:640px;margin:20px auto;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:15px;">
        <div>
          <div style="font-size:12px;color:#64748b;">Guichetier</div>
          <div style="font-weight:bold;">${e(agent.name)} (${e(agent.code)})</div>
        </div>
        <form method="POST" action="/guichet/logout" style="margin:0;">
          <button type="submit" class="danger" style="padding:8px 14px;">Déconnexion</button>
        </form>
      </div>

      <h2 style="margin:0 0 4px;">💰 ${e(ev.name)}</h2>
      <p style="font-size:13px;color:#64748b;margin:0 0 20px;">${e(fmtDate(ev.event_date))} · ${e(ev.venue)}</p>

      <div style="background:#ecfdf5; padding:15px; border-radius:12px; margin-bottom:20px; text-align:center;">
        <div style="font-size:13px; color:#065f46;">Recette du jour</div>
        <div style="font-size:28px; font-weight:bold; color:#059669;">${e(fmtMoney(todayTotal))}</div>
        <div style="font-size:12px; color:#64748b;">${todaySales.rows.length} vente(s)</div>
      </div>

      <h3>🎟️ Nouvelle vente</h3>
      <form method="POST" action="/guichet/sell" id="sellForm" style="background:#f8fafc; padding:15px; border-radius:12px;">
        <label style="font-size:13px; font-weight:600;">Jour *</label>
        <select name="day_id" id="daySelect" required onchange="updateCats()" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">
          <option value="">-- Choisir un jour --</option>
          ${dayOptions}
        </select>

        <label style="font-size:13px; font-weight:600;">Catégorie *</label>
        <select name="category_id" id="catSelect" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">
          <option value="">-- Choisir une catégorie --</option>
        </select>

        <label style="font-size:13px; font-weight:600;">Quantité (1-10) *</label>
        <input type="number" name="quantity" min="1" max="10" value="1" required style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">

        <label style="font-size:13px; font-weight:600;">Nom du spectateur *</label>
        <input type="text" name="buyer_name" required maxlength="100" placeholder="toto" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">

        <label style="font-size:13px; font-weight:600;">Téléphone (optionnel)</label>
        <input type="tel" name="buyer_phone" maxlength="20" placeholder="01XXXXXXXX" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:10px;">

        <button type="submit" class="button" style="width:100%; background:#10b981;">💾 Enregistrer et imprimer</button>
      </form>

      <h3 style="margin-top:25px;">📋 Mes ventes du jour</h3>
      ${todaySales.rows.length ? todaySales.rows.map(o => `
        <div style="background:#f8fafc; padding:10px; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">
          <div>
            <strong>${e(o.order_code)}</strong> — ${e(o.buyer_name)} ${o.day_name ? `(${e(o.day_name)})` : ''}
            <div style="font-size:12px; color:#64748b;">${o.quantity} billet(s) · ${e(fmtMoney(o.amount))}</div>
          </div>
          <a href="/guichet/print/${encodeURIComponent(o.order_code)}" class="button" style="background:#0ea5e9; padding:6px 12px; font-size:12px;">🖨️ Réimprimer</a>
        </div>
      `).join('') : '<p style="color:#64748b;">Aucune vente aujourd\'hui.</p>'}

      <p style="text-align:center; margin-top:20px;"><a href="/guichet/sales">📊 Voir toutes mes ventes</a></p>
    </section>

    <script>
      var catsData = ${JSON.stringify(catsData)};

      function updateCats() {
        var dayId = document.getElementById('daySelect').value;
        var catSelect = document.getElementById('catSelect');
        catSelect.innerHTML = '<option value="">-- Choisir une catégorie --</option>';
        if (!dayId || !catsData[dayId]) return;
        catsData[dayId].forEach(function(c) {
          var opt = document.createElement('option');
          opt.value = c.id;
          opt.textContent = c.name + ' — ' + (c.price === 0 ? 'Gratuit' : c.price.toLocaleString('fr-FR') + ' FCFA') + ' (' + c.remaining + ' restants)';
          if (c.remaining <= 0) opt.disabled = true;
          catSelect.appendChild(opt);
        });
      }

      // Auto-select si un seul jour
      var daySelect = document.getElementById('daySelect');
      if (daySelect.options.length === 2) {
        daySelect.selectedIndex = 1;
        updateCats();
      }
    </script>`, null));
  });

  // --- VENTE CASH ---
  router.post('/guichet/sell', requireCashAgent, async (req, res) => {
    const agent = req.cashAgent;
    const eventId = agent.event_id;
    const dayId = req.body.day_id ? parseInt(req.body.day_id, 10) : null;
    const categoryId = req.body.category_id ? parseInt(req.body.category_id, 10) : null;
    const qty = parseInt(req.body.quantity, 10);
    const buyerName = String(req.body.buyer_name || '').trim().slice(0, 100);
    const buyerPhone = String(req.body.buyer_phone || '').replace(/[^\d+]/g, '').slice(0, 20) || '';

    if (!buyerName || buyerName.length < 2) {
      return res.redirect(303, '/guichet/board?err=' + encodeURIComponent('Nom du spectateur requis.'));
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > 10) {
      return res.redirect(303, '/guichet/board?err=' + encodeURIComponent('Quantité invalide (1-10).'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['cash-event-' + eventId]);

      // Vérifier l'événement
      const evRes = await client.query(`SELECT * FROM events WHERE id = $1 AND status IN ('published','closed')`, [eventId]);
      const ev = evRes.rows[0];
      if (!ev) { await client.query('ROLLBACK'); return res.redirect(303, '/guichet/board?err=' + encodeURIComponent('Événement indisponible.')); }

      // Vérifier le jour
      let effectiveDayId = dayId;
      if (dayId) {
        const dayCheck = await client.query(`SELECT 1 FROM event_days WHERE id = $1 AND event_id = $2`, [dayId, eventId]);
        if (!dayCheck.rows.length) { await client.query('ROLLBACK'); return res.redirect(303, '/guichet/board?err=' + encodeURIComponent('Jour invalide.')); }
      } else {
        const firstDay = await client.query(`SELECT id FROM event_days WHERE event_id = $1 ORDER BY day_date ASC LIMIT 1`, [eventId]);
        effectiveDayId = firstDay.rows[0]?.id || null;
      }

      // Vérifier la catégorie
      let categoryPrice = ev.ticket_price;
      let categoryName = 'Standard';
      if (categoryId) {
        const cat = await client.query(
          `SELECT * FROM ticket_categories WHERE id = $1 AND event_id = $2 FOR UPDATE`,
          [categoryId, eventId]);
        if (!cat.rows.length) { await client.query('ROLLBACK'); return res.redirect(303, '/guichet/board?err=' + encodeURIComponent('Catégorie invalide.')); }
        const c = cat.rows[0];
        if (c.day_id && effectiveDayId && c.day_id !== effectiveDayId) {
          await client.query('ROLLBACK');
          return res.redirect(303, '/guichet/board?err=' + encodeURIComponent('Cette catégorie n\'appartient pas au jour choisi.'));
        }
        const remaining = c.quantity_total - c.quantity_sold;
        if (remaining < qty) { await client.query('ROLLBACK'); return res.redirect(303, '/guichet/board?err=' + encodeURIComponent(`Stock insuffisant dans "${c.name}" (reste ${remaining}).`)); }
        categoryPrice = c.price;
        categoryName = c.name;
      } else {
        const catCheck = await client.query(`SELECT COUNT(*) FROM ticket_categories WHERE event_id = $1`, [eventId]);
        if (Number(catCheck.rows[0].count) > 0) { await client.query('ROLLBACK'); return res.redirect(303, '/guichet/board?err=' + encodeURIComponent('Veuillez choisir une catégorie.')); }
        // Vérifier capacité globale
        const soldRes = await client.query(
          `SELECT COALESCE(SUM(quantity),0)::int AS n FROM ticket_orders WHERE event_id = $1 AND (status = 'paid' OR (status = 'pending' AND created_at > NOW() - INTERVAL '20 minutes'))`,
          [eventId]);
        if (ev.capacity - soldRes.rows[0].n < qty) { await client.query('ROLLBACK'); return res.redirect(303, '/guichet/board?err=' + encodeURIComponent('Capacité insuffisante.')); }
      }

      const orderCode = newCode(4);
      const accessToken = newCode(24);
      const totalAmount = categoryPrice * qty;

      // Créer la commande
      const orderRes = await client.query(
        `INSERT INTO ticket_orders (order_code, event_id, buyer_name, buyer_email, buyer_phone, quantity, amount, status, access_token, paid_at, order_type, day_id, category_id, payment_method, cash_agent_id, cash_reference)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'paid',$8,NOW(),'purchase',$9,$10,'cash',$11,$1) RETURNING id`,
        [orderCode, eventId, buyerName, '', buyerPhone, qty, totalAmount, accessToken, effectiveDayId, categoryId, agent.id]);
      const orderId = orderRes.rows[0].id;

      // Incrémenter la catégorie
      if (categoryId) {
        await client.query(`UPDATE ticket_categories SET quantity_sold = quantity_sold + $1 WHERE id = $2`, [qty, categoryId]);
      }

      // Créer les billets
      for (let i = 0; i < qty; i++) {
        await client.query(
          `INSERT INTO tickets (order_id, event_id, ticket_code, category_id, day_id, valid_until)
           SELECT $1, $2, $3, $4, $5::integer,
                  CASE WHEN $5::integer IS NOT NULL THEN (
                    SELECT (d.day_date + INTERVAL '1 day' + (COALESCE(e.scan_grace_hours, 0) || ' hours')::interval)::timestamptz
                    FROM event_days d JOIN events e ON e.id = d.event_id WHERE d.id = $5::integer
                  ) ELSE NULL END`,
          [orderId, eventId, 'TM-' + newCode(10), categoryId || null, effectiveDayId]);
      }

      await client.query('COMMIT');
      await logAdminAction('cash_sale', 'ticket_order', orderId, `[Guichet ${agent.code}] ${buyerName} · ${qty} billet(s) · ${totalAmount} FCFA · ${orderCode}`);

      res.redirect(303, '/guichet/print/' + orderCode);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('cash sale error:', err.message);
      res.redirect(303, '/guichet/board?err=' + encodeURIComponent('Erreur lors de la vente.'));
    } finally { client.release(); }
  });

  // --- PAGE D'IMPRESSION ---
  router.get('/guichet/print/:orderCode', requireCashAgent, async (req, res) => {
    noStore(res);
    const agent = req.cashAgent;
    const orderCode = String(req.params.orderCode || '').trim().toUpperCase();

    const r = await pool.query(
      `SELECT o.*, ev.name AS event_name, ev.event_date, ev.venue, ev.ticket_template_url,
              d.name AS day_name, d.day_date AS day_date,
              c.template_url AS category_template_url, c.name AS category_name
       FROM ticket_orders o 
       JOIN events ev ON ev.id = o.event_id
       LEFT JOIN event_days d ON d.id = o.day_id
       LEFT JOIN ticket_categories c ON c.id = o.category_id
       WHERE o.order_code = $1 AND o.event_id = $2`,
      [orderCode, agent.event_id]);
    const o = r.rows[0];
    if (!o) return res.status(404).send(page("Introuvable", `<section class="card"><p>Commande introuvable.</p><a href="/guichet/board" class="button">Retour</a></section>`, null));

    const t = await pool.query(`SELECT * FROM tickets WHERE order_id = $1 ORDER BY id`, [o.id]);
    const dayCount = await pool.query(`SELECT COUNT(*)::int AS n FROM event_days WHERE event_id = $1`, [agent.event_id]);
    const isMultiDay = Number(dayCount.rows[0].n) > 1;

    const ticketsHtml = [];
    let idx = 0;
    for (const tk of t.rows) {
      idx++;
      const qr = await QRCode.toDataURL(tk.ticket_code, { width: 400, margin: 2, errorCorrectionLevel: 'M' });
      const templateUrl = o.category_template_url || o.ticket_template_url || null;

      if (templateUrl) {
        ticketsHtml.push(`
          <div class="print-ticket" style="position:relative; width:600px; height:400px; margin:0 auto 20px; page-break-after:always;">
            <img src="${e(evImg(templateUrl, 1536))}" crossorigin="anonymous" style="width:100%; height:100%; display:block; border-radius:8px;">
            <div style="position:absolute; top:67.5%; right:5%; width:20%; aspect-ratio:1; background:#FFFFFF; padding:6px; box-sizing:border-box; display:flex; align-items:center; justify-content:center;">
              <img src="${qr}" style="width:100%; height:100%; object-fit:contain;">
            </div>
            <div style="position:absolute; bottom:0.5%; right:5%; width:20%; height:1.5%; display:flex; align-items:center; justify-content:center; font-family:monospace; font-size:10px; font-weight:bold; color:#0f172a; overflow:hidden;">
              ${e(tk.ticket_code)}
            </div>
          </div>
        `);
      } else {
        ticketsHtml.push(`
          <div class="print-ticket" style="width:400px; margin:0 auto 20px; padding:20px; border:2px solid #0f172a; border-radius:12px; text-align:center; page-break-after:always;">
            <h3 style="margin:0 0 8px;">${e(o.event_name)}</h3>
            ${isMultiDay && o.day_name ? `<p style="margin:4px 0; font-weight:bold; color:#8b5cf6;">📅 ${e(o.day_name)}</p>` : ''}
            <p style="margin:4px 0; font-size:13px;">${e(o.category_name || 'Standard')}</p>
            <p style="margin:4px 0; font-size:13px;">${e(o.buyer_name)}</p>
            <img src="${qr}" style="width:280px; height:280px; margin:10px 0;">
            <p style="margin:4px 0; font-family:monospace; font-size:12px;">${e(tk.ticket_code)}</p>
          </div>
        `);
      }
    }

    res.send(page("Impression ticket", `<section class="card" style="max-width:700px; margin:20px auto;">
      <div style="text-align:center; margin-bottom:20px;">
        <h2>🖨️ Ticket à imprimer</h2>
        <p style="font-size:14px; color:#64748b;">Commande ${e(o.order_code)} · ${o.quantity} billet(s) · ${e(fmtMoney(o.amount))}</p>
        <p style="font-size:13px;">👤 ${e(o.buyer_name)} ${isMultiDay && o.day_name ? `· 📅 ${e(o.day_name)}` : ''}</p>
        <button onclick="window.print()" style="padding:12px 30px; background:#10b981; color:white; border:none; border-radius:8px; font-size:16px; font-weight:bold; cursor:pointer;">🖨️ Imprimer</button>
        <a href="/guichet/board" class="button secondary" style="margin-left:10px;">← Retour</a>
      </div>
      <div id="tickets-container">
        ${ticketsHtml.join('')}
      </div>
    </section>
    <style>
      @media print {
        body * { visibility: hidden; }
        #tickets-container, #tickets-container * { visibility: visible; }
        #tickets-container { position: absolute; left: 0; top: 0; width: 100%; }
        .print-ticket { page-break-after: always; }
        .print-ticket:last-child { page-break-after: auto; }
      }
    </style>`, null));
  });

  // --- MES VENTES (liste complète) ---
  router.get('/guichet/sales', requireCashAgent, async (req, res) => {
    noStore(res);
    const agent = req.cashAgent;
    const sales = await pool.query(
      `SELECT o.*, d.name AS day_name FROM ticket_orders o 
       LEFT JOIN event_days d ON d.id = o.day_id
       WHERE o.event_id = $1 AND o.cash_agent_id = $2 AND o.status = 'paid'
       ORDER BY o.paid_at DESC LIMIT 200`,
      [agent.event_id, agent.id]);
    const total = sales.rows.reduce((sum, o) => sum + Number(o.amount || 0), 0);

    res.send(page("Mes ventes", `<section class="card" style="max-width:700px; margin:20px auto;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:15px;">
        <h2 style="margin:0;">📊 Mes ventes</h2>
        <a href="/guichet/board" class="button secondary">← Retour</a>
      </div>
      <div style="background:#ecfdf5; padding:15px; border-radius:12px; margin-bottom:15px; text-align:center;">
        <div style="font-size:13px; color:#065f46;">Total encaissé</div>
        <div style="font-size:28px; font-weight:bold; color:#059669;">${e(fmtMoney(total))}</div>
        <div style="font-size:12px; color:#64748b;">${sales.rows.length} vente(s)</div>
      </div>
      ${sales.rows.length ? sales.rows.map(o => `
        <div style="background:#f8fafc; padding:10px; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">
          <div>
            <strong>${e(o.order_code)}</strong> — ${e(o.buyer_name)} ${o.day_name ? `(${e(o.day_name)})` : ''}
            <div style="font-size:12px; color:#64748b;">${o.quantity} billet(s) · ${e(fmtMoney(o.amount))} · ${new Date(o.paid_at).toLocaleString('fr-FR')}</div>
          </div>
          <a href="/guichet/print/${encodeURIComponent(o.order_code)}" class="button" style="background:#0ea5e9; padding:6px 12px; font-size:12px;">🖨️ Réimprimer</a>
        </div>
      `).join('') : '<p style="color:#64748b;">Aucune vente.</p>'}
    </section>`, null));
  });

  // ==========================================
  // SUPERVISEUR (super-agent)
  // ==========================================
  router.get('/supervision', async (req, res) => {
    noStore(res);
    const err = req.query.err ? `<p style="color:#b91c1c;font-weight:bold;">${e(String(req.query.err).slice(0, 150))}</p>` : '';
    res.send(page("Supervision", `<section class="card" style="max-width:420px;margin:40px auto;text-align:center;">
      <h1>👁️ Supervision</h1>
      <p style="color:#64748b;font-size:14px;">Accès superviseur (œil de TrouveMoi).</p>
      ${err}
      <form method="POST" action="/supervision/login">
        <label>Code superviseur (8 caractères)</label>
        <input name="code" required maxlength="20" style="text-align:center;font-size:20px;letter-spacing:3px;text-transform:uppercase;font-family:monospace;" autocomplete="off">
        <button class="button" type="submit" style="margin-top:12px;width:100%;">Se connecter</button>
      </form>
    </section>`, null));
  });

  router.post('/supervision/login', async (req, res) => {
    const ip = clientIp(req);
    if (!(await takeRateLimit('sup_login_' + ip, 10, 15 * 60 * 1000))) {
      return res.redirect(303, '/supervision?err=' + encodeURIComponent('Trop de tentatives.'));
    }
    const code = String(req.body.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(code)) return res.redirect(303, '/supervision?err=' + encodeURIComponent('Code invalide.'));

    const r = await pool.query(
      `SELECT s.*, e.status AS event_status, e.name AS event_name
       FROM event_supervisors s 
       JOIN events e ON e.id = s.event_id
       WHERE s.code = $1 AND s.is_active = true`,
      [code]);
    const sup = r.rows[0];
    if (!sup || (sup.event_status !== 'published' && sup.event_status !== 'closed')) {
      return res.redirect(303, '/supervision?err=' + encodeURIComponent('Code invalide ou accès révoqué.'));
    }

    const token = crypto.randomBytes(32).toString('hex');
    const hash = hashToken(token);
    await pool.query(
      `UPDATE event_supervisors SET session_token_hash = $1, session_expires_at = NOW() + INTERVAL '12 hours', last_activity_at = NOW() WHERE id = $2`,
      [hash, sup.id]);
    res.append('Set-Cookie', `${SUP_COOKIE}=${sup.id}.${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SUP_DURATION_MS / 1000}`);
    await logAdminAction('supervisor_login', 'event', sup.event_id, `[Superviseur ${sup.code}] ${sup.name} connecté depuis ${ip}`);
    res.redirect(303, '/supervision/board');
  });

  router.post('/supervision/logout', async (req, res) => {
    const sup = await getSupervisor(req).catch(() => null);
    await clearSupervisorSession(req, res, sup?.id);
    res.redirect(303, '/supervision');
  });

  // --- FONCTION : données superviseur (JSON et HTML) ---
  async function getSupervisionData(eventId) {
    const stats = await eventStats(eventId);

    // Revenus cash
    const cashRes = await pool.query(
      `SELECT COALESCE(SUM(amount),0)::int AS cash_revenue FROM ticket_orders WHERE event_id = $1 AND payment_method = 'cash' AND status = 'paid'`,
      [eventId]);

    // Derniers scans (avec buyer)
    const scansRes = await pool.query(`
      SELECT sl.*, t.ticket_code, o.buyer_name, o.order_code, o.payment_method
      FROM scan_logs sl
      LEFT JOIN tickets t ON t.id = sl.ticket_id
      LEFT JOIN ticket_orders o ON o.id = t.order_id
      WHERE sl.event_id = $1
      ORDER BY sl.scanned_at DESC
      LIMIT 100
    `, [eventId]);

    // Ventes cash
    const cashSalesRes = await pool.query(`
      SELECT o.*, ca.name AS cash_agent_name, d.name AS day_name
      FROM ticket_orders o
      LEFT JOIN event_cash_agents ca ON ca.id = o.cash_agent_id
      LEFT JOIN event_days d ON d.id = o.day_id
      WHERE o.event_id = $1 AND o.payment_method = 'cash' AND o.status = 'paid'
      ORDER BY o.paid_at DESC
      LIMIT 100
    `, [eventId]);

    // Stats par guichetier
    const cashAgentsRes = await pool.query(`
      SELECT ca.id, ca.name, ca.is_active,
             COUNT(o.id)::int AS sales_count,
             COALESCE(SUM(o.amount),0)::int AS revenue
      FROM event_cash_agents ca
      LEFT JOIN ticket_orders o ON o.cash_agent_id = ca.id AND o.status = 'paid'
      WHERE ca.event_id = $1
      GROUP BY ca.id, ca.name, ca.is_active
      ORDER BY revenue DESC
    `, [eventId]);

    // Tickets révoqués
    const revokedRes = await pool.query(`
      SELECT t.id, t.ticket_code, t.revoked_at, t.revoked_reason, o.buyer_name, o.order_code
      FROM tickets t
      JOIN ticket_orders o ON o.id = t.order_id
      WHERE t.event_id = $1 AND t.is_revoked = true
      ORDER BY t.revoked_at DESC
      LIMIT 50
    `, [eventId]);

    // Entrées récentes
    const entriesRes = await pool.query(`
      SELECT t.ticket_code, t.used_at, t.used_by, o.buyer_name, o.order_code
      FROM tickets t
      JOIN ticket_orders o ON o.id = t.order_id
      WHERE t.event_id = $1 AND t.status = 'used'
      ORDER BY t.used_at DESC
      LIMIT 50
    `, [eventId]);

    return {
      stats: {
        sold: stats.sold,
        validated: stats.validated,
        duplicates: stats.duplicates,
        invalids: stats.invalids,
        revenue: stats.revenue,
        cash_revenue: cashRes.rows[0].cash_revenue
      },
      recentScans: scansRes.rows,
      cashSales: cashSalesRes.rows,
      cashAgents: cashAgentsRes.rows,
      revokedTickets: revokedRes.rows,
      recentEntries: entriesRes.rows
    };
  }

  router.get('/supervision/board', requireSupervisor, async (req, res) => {
    noStore(res);
    const sup = req.supervisor;
    const evRes = await pool.query(`SELECT * FROM events WHERE id = $1`, [sup.event_id]);
    const ev = evRes.rows[0];
    const data = await getSupervisionData(sup.event_id);

    const resultBadge = (r) => {
      const map = { valid: ['#10b981', '✅ Valide'], duplicate: ['#dc2626', '❌ Doublon'], invalid: ['#ef4444', '❓ Invalide'], revoked: ['#7f1d1d', '🚫 Révoqué'], too_early: ['#f59e0b', '⏰ Trop tôt'], expired: ['#dc2626', '⏰ Expiré'] };
      const [color, label] = map[r] || ['#64748b', r];
      return `<span style="background:${color}; color:white; padding:2px 8px; border-radius:10px; font-size:11px; font-weight:bold;">${label}</span>`;
    };

    res.send(page("Supervision", `<section class="card" style="max-width:900px;margin:20px auto;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:15px;">
        <div>
          <div style="font-size:12px;color:#64748b;">Superviseur</div>
          <div style="font-weight:bold;">${e(sup.name)} (${e(sup.code)})</div>
        </div>
        <form method="POST" action="/supervision/logout" style="margin:0;">
          <button type="submit" class="danger" style="padding:8px 14px;">Déconnexion</button>
        </form>
      </div>

      <h2 style="margin:0 0 4px;">👁️ ${e(ev.name)}</h2>
      <p style="font-size:13px;color:#64748b;margin:0 0 20px;">${e(fmtDate(ev.event_date))} · ${e(ev.venue)}</p>

      <div id="stats-grid" style="display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin-bottom:20px;">
        <div class="card" style="text-align:center;"><div id="stat-sold" style="font-size:28px;font-weight:bold;color:#1d4ed8;">${data.stats.sold}</div><div style="font-size:12px;">Vendus</div></div>
        <div class="card" style="text-align:center;"><div id="stat-validated" style="font-size:28px;font-weight:bold;color:#16a34a;">${data.stats.validated}</div><div style="font-size:12px;">Entrées</div></div>
        <div class="card" style="text-align:center;"><div id="stat-duplicates" style="font-size:28px;font-weight:bold;color:#dc2626;">${data.stats.duplicates}</div><div style="font-size:12px;">Doublons</div></div>
        <div class="card" style="text-align:center;"><div id="stat-revenue" style="font-size:22px;font-weight:bold;color:#059669;">${e(fmtMoney(data.stats.revenue))}</div><div style="font-size:12px;">Recette totale</div></div>
        <div class="card" style="text-align:center;"><div id="stat-cash" style="font-size:22px;font-weight:bold;color:#f59e0b;">${e(fmtMoney(data.stats.cash_revenue))}</div><div style="font-size:12px;">Recette cash</div></div>
        <div class="card" style="text-align:center;"><div id="stat-online" style="font-size:22px;font-weight:bold;color:#0ea5e9;">${e(fmtMoney(data.stats.revenue - data.stats.cash_revenue))}</div><div style="font-size:12px;">Recette online</div></div>
      </div>

      <h3>🔍 Recherche de billet (gestion des incompréhensions)</h3>
      <form method="GET" action="/supervision/search" style="display:flex; gap:8px; margin-bottom:20px;">
        <input name="code" placeholder="TM-XXXXXXXXXXXXXXXXXXXX" required style="flex:1; padding:10px; border-radius:8px; border:1px solid #cbd5e1; text-transform:uppercase;">
        <button type="submit" class="button">🔍 Rechercher</button>
      </form>

      <h3>📋 Derniers scans (${data.recentScans.length})</h3>
      <div style="overflow-x:auto; max-height:300px; overflow-y:auto; margin-bottom:20px;">
        <table style="width:100%; font-size:12px;">
          <tr><th>Heure</th><th>Billet</th><th>Acheteur</th><th>Agent</th><th>Résultat</th></tr>
          ${data.recentScans.map(s => `
            <tr>
              <td>${new Date(s.scanned_at).toLocaleTimeString('fr-FR')}</td>
              <td><code style="font-size:11px;">${e(s.ticket_code || '—')}</code></td>
              <td>${e(s.buyer_name || '—')}</td>
              <td>${e(s.agent_code || s.agent_name || '—')}</td>
              <td>${resultBadge(s.result)}</td>
            </tr>
          `).join('') || '<tr><td colspan="5">Aucun scan</td></tr>'}
        </table>
      </div>

      <h3>💰 Ventes cash (${data.cashSales.length})</h3>
      <div style="overflow-x:auto; max-height:250px; overflow-y:auto; margin-bottom:20px;">
        <table style="width:100%; font-size:12px;">
          <tr><th>Heure</th><th>Code</th><th>Acheteur</th><th>Guichetier</th><th>Montant</th></tr>
          ${data.cashSales.map(o => `
            <tr>
              <td>${new Date(o.paid_at).toLocaleTimeString('fr-FR')}</td>
              <td>${e(o.order_code)}</td>
              <td>${e(o.buyer_name)}</td>
              <td>${e(o.cash_agent_name || '—')}</td>
              <td>${e(fmtMoney(o.amount))}</td>
            </tr>
          `).join('') || '<tr><td colspan="5">Aucune vente cash</td></tr>'}
        </table>
      </div>

      <h3>👤 Performance par guichetier</h3>
      <div style="overflow-x:auto; margin-bottom:20px;">
        <table style="width:100%; font-size:12px;">
          <tr><th>Guichetier</th><th>Statut</th><th>Ventes</th><th>Total encaissé</th></tr>
          ${data.cashAgents.map(a => `
            <tr>
              <td>${e(a.name)}</td>
              <td>${a.is_active ? '🟢 Actif' : '⚪ Révoqué'}</td>
              <td>${a.sales_count}</td>
              <td>${e(fmtMoney(a.revenue))}</td>
            </tr>
          `).join('') || '<tr><td colspan="4">Aucun guichetier</td></tr>'}
        </table>
      </div>

      <h3>🚫 Tickets révoqués (${data.revokedTickets.length})</h3>
      <div style="overflow-x:auto; max-height:200px; overflow-y:auto; margin-bottom:20px;">
        <table style="width:100%; font-size:12px;">
          <tr><th>Billet</th><th>Acheteur</th><th>Raison</th><th>Date</th></tr>
          ${data.revokedTickets.map(t => `
            <tr>
              <td><code style="font-size:11px;">${e(t.ticket_code)}</code></td>
              <td>${e(t.buyer_name)}</td>
              <td>${e(t.revoked_reason || '—')}</td>
              <td>${new Date(t.revoked_at).toLocaleString('fr-FR')}</td>
            </tr>
          `).join('') || '<tr><td colspan="4">Aucun ticket révoqué</td></tr>'}
        </table>
      </div>

      <h3>✅ Dernières entrées (${data.recentEntries.length})</h3>
      <div style="overflow-x:auto; max-height:200px; overflow-y:auto; margin-bottom:20px;">
        <table style="width:100%; font-size:12px;">
          <tr><th>Billet</th><th>Acheteur</th><th>Entrée</th></tr>
          ${data.recentEntries.map(t => `
            <tr>
              <td><code style="font-size:11px;">${e(t.ticket_code)}</code></td>
              <td>${e(t.buyer_name)}</td>
              <td>${new Date(t.used_at).toLocaleString('fr-FR')}</td>
            </tr>
          `).join('') || '<tr><td colspan="3">Aucune entrée</td></tr>'}
        </table>
      </div>

      <div style="text-align:center; margin-top:20px;">
        <a href="/supervision/report" class="button" style="background:#0ea5e9;">📊 Rapport financier complet</a>
      </div>
    </section>`, null));
  });

  // --- RECHERCHE DE BILLET ---
  router.get('/supervision/search', requireSupervisor, async (req, res) => {
    noStore(res);
    const sup = req.supervisor;
    const code = String(req.query.code || '').trim().toUpperCase();

    if (!code) {
      return res.send(page("Recherche", `<section class="card" style="max-width:700px; margin:20px auto;">
        <h2>🔍 Recherche de billet</h2>
        <p>Aucun code fourni.</p>
        <a href="/supervision/board" class="button">← Retour</a>
      </section>`, null));
    }

    const ticketRes = await pool.query(
      `SELECT t.*, o.buyer_name, o.order_code, o.buyer_phone, o.amount, o.payment_method, o.paid_at, o.cash_agent_id,
              ca.name AS cash_agent_name, d.name AS day_name
       FROM tickets t
       JOIN ticket_orders o ON o.id = t.order_id
       LEFT JOIN event_cash_agents ca ON ca.id = o.cash_agent_id
       LEFT JOIN event_days d ON d.id = t.day_id
       WHERE t.ticket_code = $1 AND t.event_id = $2`,
      [code, sup.event_id]);
    const tk = ticketRes.rows[0];

    if (!tk) {
      return res.send(page("Recherche", `<section class="card" style="max-width:700px; margin:20px auto;">
        <h2>🔍 Recherche de billet</h2>
        <p style="color:#dc2626; font-weight:bold;">❌ Aucun billet trouvé avec le code <code>${e(code)}</code>.</p>
        <a href="/supervision/board" class="button">← Retour</a>
      </section>`, null));
    }

    const scansRes = await pool.query(
      `SELECT * FROM scan_logs WHERE ticket_id = $1 AND event_id = $2 ORDER BY scanned_at DESC`,
      [tk.id, sup.event_id]);

    res.send(page("Résultat recherche", `<section class="card" style="max-width:700px; margin:20px auto;">
      <h2>🔍 Résultat pour <code>${e(code)}</code></h2>

      <div style="background:#f8fafc; padding:15px; border-radius:12px; margin-bottom:15px;">
        <h3 style="margin-top:0;">🎟️ Billet</h3>
        <p><strong>Code :</strong> <code>${e(tk.ticket_code)}</code></p>
        <p><strong>Statut :</strong> ${tk.is_revoked ? '🚫 Révoqué' : tk.status === 'used' ? '✅ Utilisé' : '⏳ Valide'}</p>
        ${tk.used_at ? `<p><strong>Utilisé le :</strong> ${new Date(tk.used_at).toLocaleString('fr-FR')} par ${e(tk.used_by || '—')}</p>` : ''}
        ${tk.is_revoked ? `<p><strong>Raison révocation :</strong> ${e(tk.revoked_reason || '—')}</p>` : ''}
        ${tk.day_name ? `<p><strong>Jour :</strong> ${e(tk.day_name)}</p>` : ''}
      </div>

      <div style="background:#f8fafc; padding:15px; border-radius:12px; margin-bottom:15px;">
        <h3 style="margin-top:0;">👤 Acheteur</h3>
        <p><strong>Nom :</strong> ${e(tk.buyer_name)}</p>
        <p><strong>Commande :</strong> ${e(tk.order_code)}</p>
        ${tk.buyer_phone ? `<p><strong>Téléphone :</strong> ${e(tk.buyer_phone)}</p>` : ''}
        <p><strong>Montant :</strong> ${e(fmtMoney(tk.amount))}</p>
        <p><strong>Paiement :</strong> ${e(tk.payment_method || 'kkiapay')}${tk.cash_agent_name ? ` (Guichet : ${e(tk.cash_agent_name)})` : ''}</p>
        <p><strong>Payé le :</strong> ${new Date(tk.paid_at).toLocaleString('fr-FR')}</p>
      </div>

      <div style="background:#f8fafc; padding:15px; border-radius:12px; margin-bottom:15px;">
        <h3 style="margin-top:0;">📋 Historique des scans (${scansRes.rows.length})</h3>
        ${scansRes.rows.length ? scansRes.rows.map(s => `
          <div style="padding:8px; border-bottom:1px solid #e2e8f0;">
            <strong>${new Date(s.scanned_at).toLocaleString('fr-FR')}</strong> — 
            <span style="color:${s.result === 'valid' ? '#10b981' : s.result === 'duplicate' ? '#dc2626' : '#f59e0b'}; font-weight:bold;">${e(s.result)}</span>
            <br><small>Agent : ${e(s.agent_code || s.agent_name || '—')} · IP : ${e(s.ip_address || '—')}</small>
          </div>
        `).join('') : '<p>Aucun scan.</p>'}
      </div>

      ${scansRes.rows.filter(s => s.result === 'duplicate').length > 0 ? `
        <div style="background:#fef2f2; padding:15px; border-radius:12px; border-left:4px solid #dc2626; margin-bottom:15px;">
          <h3 style="margin-top:0; color:#991b1b;">⚠️ Doublons détectés</h3>
          <p style="font-size:14px;">Ce billet a été scanné plusieurs fois. Le premier scan valide a eu lieu le <strong>${new Date(tk.used_at).toLocaleString('fr-FR')}</strong>.</p>
          <p style="font-size:14px;">Si la personne devant vous prétend être l'acheteur légitime, demandez-lui :</p>
          <ul style="font-size:14px;">
            <li>Son nom complet (doit correspondre à : <strong>${e(tk.buyer_name)}</strong>)</li>
            <li>Son numéro de téléphone (si enregistré : ${e(tk.buyer_phone || '—')})</li>
            <li>La preuve d'achat (reçu, code de commande : <strong>${e(tk.order_code)}</strong>)</li>
          </ul>
          <p style="font-size:14px;">Si ces informations sont correctes, il s'agit très probablement d'un partage de billet. Le premier scan a été effectué par <strong>${e(tk.used_by || '—')}</strong>.</p>
        </div>
      ` : ''}

      <a href="/supervision/board" class="button">← Retour</a>
    </section>`, null));
  });

  // --- RAPPORT FINANCIER ---
  router.get('/supervision/report', requireSupervisor, async (req, res) => {
    noStore(res);
    const sup = req.supervisor;
    const evRes = await pool.query(`SELECT * FROM events WHERE id = $1`, [sup.event_id]);
    const ev = evRes.rows[0];

    const data = await getSupervisionData(sup.event_id);

    // Détail par jour
    const daysRes = await pool.query(`SELECT * FROM event_days WHERE event_id = $1 ORDER BY day_date ASC`, [sup.event_id]);
    const byDay = [];
    for (const day of daysRes.rows) {
      const ds = await eventStatsByDay(sup.event_id, day.id);
      byDay.push({ ...day, stats: ds });
    }

    // Détail par catégorie
    const catsRes = await pool.query(`
      SELECT c.name, c.price, c.quantity_total, c.quantity_sold,
             (SELECT COALESCE(SUM(o.amount),0)::int FROM ticket_orders o WHERE o.category_id = c.id AND o.status = 'paid') AS revenue
      FROM ticket_categories c WHERE c.event_id = $1 ORDER BY c.name
    `, [sup.event_id]);

    res.send(page("Rapport financier", `<section class="card" style="max-width:800px; margin:20px auto;">
      <div style="text-align:center; margin-bottom:20px;">
        <h1>📊 Rapport financier</h1>
        <p style="font-size:16px; font-weight:bold;">${e(ev.name)}</p>
        <p style="color:#64748b;">${e(fmtDate(ev.event_date))} · ${e(ev.venue)}</p>
        <p style="font-size:12px;">Généré le ${new Date().toLocaleString('fr-FR')} par ${e(sup.name)}</p>
      </div>

      <div style="background:#eff6ff; padding:15px; border-radius:12px; margin-bottom:20px;">
        <h3 style="margin-top:0;">💰 Résumé financier</h3>
        <table style="width:100%; font-size:14px;">
          <tr><td>Recette totale</td><td style="text-align:right; font-weight:bold;">${e(fmtMoney(data.stats.revenue))}</td></tr>
          <tr><td>dont ventes cash (guichet)</td><td style="text-align:right; font-weight:bold; color:#f59e0b;">${e(fmtMoney(data.stats.cash_revenue))}</td></tr>
          <tr><td>dont ventes en ligne (Kkiapay)</td><td style="text-align:right; font-weight:bold; color:#0ea5e9;">${e(fmtMoney(data.stats.revenue - data.stats.cash_revenue))}</td></tr>
        </table>
      </div>

      <div style="background:#f0fdf4; padding:15px; border-radius:12px; margin-bottom:20px;">
        <h3 style="margin-top:0;">🎟️ Billets</h3>
        <table style="width:100%; font-size:14px;">
          <tr><td>Billets vendus</td><td style="text-align:right; font-weight:bold;">${data.stats.sold}</td></tr>
          <tr><td>Entrées validées</td><td style="text-align:right; font-weight:bold;">${data.stats.validated}</td></tr>
          <tr><td>Absents</td><td style="text-align:right; font-weight:bold;">${data.stats.sold - data.stats.validated}</td></tr>
          <tr><td>Doublons</td><td style="text-align:right; font-weight:bold;">${data.stats.duplicates}</td></tr>
          <tr><td>Scans invalides</td><td style="text-align:right; font-weight:bold;">${data.stats.invalids}</td></tr>
        </table>
      </div>

      ${byDay.length > 0 ? `
        <div style="background:#fef3c7; padding:15px; border-radius:12px; margin-bottom:20px;">
          <h3 style="margin-top:0;">📅 Détail par jour</h3>
          <table style="width:100%; font-size:13px; border-collapse:collapse;">
            <tr style="border-bottom:2px solid #cbd5e1; text-align:left;">
              <th>Jour</th><th>Vendus</th><th>Entrées</th><th>Recette</th>
            </tr>
            ${byDay.map(d => `
              <tr style="border-bottom:1px solid #e2e8f0;">
                <td>${e(d.name || 'Jour')} (${new Date(d.day_date).toLocaleDateString('fr-FR')})</td>
                <td>${d.stats.sold}</td>
                <td>${d.stats.validated}</td>
                <td>${e(fmtMoney(d.stats.revenue))}</td>
              </tr>
            `).join('')}
          </table>
        </div>
      ` : ''}

      <div style="background:#f8fafc; padding:15px; border-radius:12px; margin-bottom:20px;">
        <h3 style="margin-top:0;">👤 Performance par guichetier</h3>
        <table style="width:100%; font-size:13px; border-collapse:collapse;">
          <tr style="border-bottom:2px solid #cbd5e1; text-align:left;">
            <th>Guichetier</th><th>Ventes</th><th>Total encaissé</th>
          </tr>
          ${data.cashAgents.map(a => `
            <tr style="border-bottom:1px solid #e2e8f0;">
              <td>${e(a.name)}</td>
              <td>${a.sales_count}</td>
              <td>${e(fmtMoney(a.revenue))}</td>
            </tr>
          `).join('') || '<tr><td colspan="3">Aucun guichetier</td></tr>'}
        </table>
      </div>

      <div style="text-align:center; margin-top:20px;">
        <button onclick="window.print()" class="button" style="background:#10b981;">🖨️ Imprimer le rapport</button>
        <a href="/supervision/board" class="button secondary" style="margin-left:10px;">← Retour</a>
      </div>
    </section>`, null));
  });

  // ==========================================
// ORGANISATEUR (lien secret ou slug, expire 48h après le dernier jour)
// ==========================================
async function loadOrganizerEvent(token) {
  const t = String(token);
  if (!/^[A-F0-9]{48}$/.test(t) && !/^[a-z0-9-]{4,40}$/.test(t)) return { code: 404 };
  const r = await pool.query(
    `SELECT * FROM events WHERE organizer_token = $1 OR organizer_slug = $1`,
    [t]);
  const ev = r.rows[0];
  if (!ev) return { code: 404 };

  const lastDayRes = await pool.query(`SELECT MAX(day_date) AS last FROM event_days WHERE event_id = $1`, [ev.id]);
  const lastDate = lastDayRes.rows[0]?.last || ev.event_date;
  if (Date.now() > new Date(lastDate).getTime() + ORGANIZER_GRACE_HOURS * 3600 * 1000) return { code: 410 };
  return { ev };
}

async function categoriesStats(eventId) {
  const r = await pool.query(`
    SELECT id, name, price, quantity_total, quantity_sold, color, day_id, template_url
    FROM ticket_categories WHERE event_id = $1 ORDER BY day_id NULLS LAST, display_order, id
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

async function organizerData(ev, guestPage = 1) {
  const s = await eventStats(ev.id);
  const days = await getEventDays(ev.id);

  const dailyStats = [];
  for (const day of days) {
    const ds = await eventStatsByDay(ev.id, day.id);
    const catsRes = await pool.query(
      `SELECT id, name, price, quantity_total, quantity_sold, color
       FROM ticket_categories WHERE event_id = $1 AND day_id = $2 ORDER BY display_order, id`,
      [ev.id, day.id]);
    const agentsRes = await pool.query(
      `SELECT DISTINCT agent_code, agent_name
       FROM scan_logs WHERE event_id = $1 AND day_id = $2 AND result = 'valid'
       ORDER BY agent_code`,
      [ev.id, day.id]);
    dailyStats.push({
      id: day.id,
      day_date: day.day_date,
      name: day.name || 'Jour',
      sold: ds.sold,
      validated: ds.validated,
      remaining: Math.max(ds.sold - ds.validated, 0),
      duplicates: ds.duplicates,
      revenue: ds.revenue,
      categories: catsRes.rows,
      agents: agentsRes.rows
    });
  }

  const ag = await pool.query(
    `SELECT id, name, code, last_activity_at,
            CASE WHEN last_activity_at > NOW() - INTERVAL '60 seconds' THEN true ELSE false END AS online
     FROM event_agents
     WHERE event_id = $1 AND is_active = true
     ORDER BY id ASC`,
    [ev.id]);
  const agents = ag.rows.map(a => ({
    id: a.id, name: a.name || 'Agent', code: a.code,
    online: a.online, last_activity_at: a.last_activity_at
  }));

  const categories = await categoriesStats(ev.id);
  const daily = await salesByDay(ev.id);

  let guests = [];
  let totalGuests = 0;
  if (ev.is_private) {
    const limit = GUESTS_PER_PAGE;
    const offset = (guestPage - 1) * limit;
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS n FROM ticket_orders WHERE event_id = $1 AND order_type = 'invitation'`,
      [ev.id]);
    totalGuests = countRes.rows[0].n;

    const gRes = await pool.query(`
      SELECT o.id, o.buyer_name, o.buyer_phone, o.order_code, o.created_at, o.day_id,
             d.name AS day_name,
             (SELECT COUNT(*)::int FROM tickets t WHERE t.order_id = o.id AND t.status = 'used') AS used_count,
             EXISTS(SELECT 1 FROM tickets t WHERE t.order_id = o.id AND t.is_revoked = true) AS is_revoked
      FROM ticket_orders o
      LEFT JOIN event_days d ON d.id = o.day_id
      WHERE o.event_id = $1 AND o.order_type = 'invitation'
      ORDER BY o.created_at DESC
      LIMIT $2 OFFSET $3
    `, [ev.id, limit, offset]);

    guests = gRes.rows.map(g => ({
      id: g.id, name: g.buyer_name, phone: g.buyer_phone,
      order_code: g.order_code, invited_at: g.created_at,
      entered: g.used_count > 0, is_revoked: g.is_revoked || false,
      day_name: g.day_name
    }));
  }

  return {
    sold: s.sold, validated: s.validated,
    remaining: Math.max(s.sold - s.validated, 0),
    duplicates: s.duplicates, revenue: s.revenue,
    view_count: ev.is_private ? null : (ev.view_count || 0),
    show_views: !ev.is_private,
    days: dailyStats, is_multi_day: days.length > 1,
    agents, categories, daily,
    is_private: ev.is_private || false,
    invitation_quota: ev.invitation_quota || 0,
    guests, total_guests: totalGuests,
    guest_page: guestPage,
    guest_pages: Math.max(1, Math.ceil(totalGuests / GUESTS_PER_PAGE))
  };
}

router.get('/organisateur/:token', async (req, res) => {
  noStore(res);
  try {
    const o = await loadOrganizerEvent(req.params.token);
    if (o.code === 410) return res.status(410).send(msgPage('Lien expiré', '<p>Ce lien n\'est plus valide.</p>'));
    if (!o.ev) return res.status(404).send(msgPage('Lien invalide', ''));
    const ev = o.ev;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const d = await organizerData(ev, page);
    const box = (id, label, val, color) => `<div class="card" style="text-align:center;"><div id="${id}" style="font-size:38px;font-weight:bold;color:${color};">${val}</div><div style="font-size:14px;">${label}</div></div>`;

    const catRows = d.categories.map(c => {
      const sold = c.quantity_sold;
      const total = c.quantity_total;
      const remaining = Math.max(total - sold, 0);
      const percent = total > 0 ? Math.round((sold / total) * 100) : 0;
      return `<div style="border:2px solid ${e(c.color)}; border-radius:10px; padding:12px; margin-bottom:10px;">
        <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
          <strong>${e(c.name)}</strong>
          <span>${sold}/${total} · ${remaining} restant(s)</span>
        </div>
        <div style="background:#e2e8f0; border-radius:20px; height:12px; overflow:hidden;">
          <div style="width:${percent}%; height:100%; background:linear-gradient(90deg, #10b981, #059669);"></div>
        </div>
      </div>`;
    }).join('') || '<p>Aucune catégorie.</p>';

    const guestRowsServer = d.is_private ? d.guests.map(g => `
      <tr style="border-bottom:1px solid #e2e8f0; ${g.entered ? 'background:#f0fdf4;' : ''}">
        <td style="padding:10px;">${e(g.name)}${g.day_name ? `<br><small style="color:#8b5cf6;">📅 ${e(g.day_name)}</small>` : ''}</td>
        <td style="padding:10px; font-family:monospace; font-size:13px;">${e(g.phone)}</td>
        <td style="padding:10px;">${e(g.order_code)}</td>
        <td style="padding:10px; font-weight:bold; color:${g.entered ? '#16a34a' : g.is_revoked ? '#ef4444' : '#64748b'};">
          ${g.is_revoked ? '🚫 Révoqué' : g.entered ? '✅ Entré' : '⏳ Pas encore entré'}
        </td>
        <td style="padding:10px;">${g.entered ? '—' : g.is_revoked ? '—' : '⏳'}</td>
      </tr>
    `).join('') : '';

    const privateSection = d.is_private ? `
      <div class="card" style="margin-top:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <h3 style="margin:0;">🎟️ Invitations</h3>
          <span style="font-size:20px; font-weight:bold; color:#8b5cf6;">
            <span id="guestCount">${d.total_guests}</span> / ${d.invitation_quota}
          </span>
        </div>
        <div style="background:#e2e8f0; border-radius:20px; height:12px; overflow:hidden; margin-bottom:15px;">
          <div id="guestProgress" style="width:${d.invitation_quota > 0 ? Math.round((d.total_guests / d.invitation_quota) * 100) : 0}%; height:100%; background:linear-gradient(90deg, #8b5cf6, #7c3aed);"></div>
        </div>
        <div style="overflow-x:auto;">
          <table style="width:100%; font-size:13px; border-collapse:collapse;">
            <thead>
              <tr style="background:#f8fafc;">
                <th style="padding:10px; text-align:left;">Invité</th>
                <th style="padding:10px; text-align:left;">Téléphone</th>
                <th style="padding:10px; text-align:left;">Code</th>
                <th style="padding:10px; text-align:left;">Statut</th>
                <th style="padding:10px; text-align:left;">Action</th>
              </tr>
            </thead>
            <tbody id="guestList">
              ${guestRowsServer || '<tr><td colspan="5" style="padding:15px; text-align:center; color:#64748b;">Aucun invité.</td></tr>'}
            </tbody>
          </table>
        </div>
        <div id="pagination" style="display:flex; justify-content:center; align-items:center; gap:10px; margin-top:15px;">
          <button type="button" onclick="changePage(-1)" id="prevPage" style="padding:8px 16px; border-radius:8px; background:#f1f5f9; border:1px solid #e2e8f0; cursor:pointer; font-weight:bold;">← Précédent</button>
          <span id="pageIndicator">Page ${d.guest_page} / ${d.guest_pages}</span>
          <button type="button" onclick="changePage(1)" id="nextPage" style="padding:8px 16px; border-radius:8px; background:#f1f5f9; border:1px solid #e2e8f0; cursor:pointer; font-weight:bold;">Suivant →</button>
        </div>
      </div>
    ` : '';

    const daysSection = d.is_multi_day ? `
      <div class="card" style="margin-top:12px;">
        <h3>📅 Détail par jour (${d.days.length} jours)</h3>
        ${d.days.map((day, i) => `
          <details style="border:2px solid #8b5cf6; border-radius:12px; padding:15px; margin-bottom:12px;">
            <summary style="cursor:pointer; font-weight:bold; font-size:15px;">
              <span style="color:#8b5cf6;">${e(day.name)}</span>
              <span style="font-size:12px; color:#64748b; font-weight:normal;"> — ${new Date(day.day_date).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })}</span>
              <span style="float:right; font-size:12px; color:#64748b;">🎟️ ${day.sold} · ✅ ${day.validated} · 💰 ${e(fmtMoney(day.revenue))}</span>
            </summary>
            <div style="margin-top:12px;">
              <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:12px;">
                <div style="background:#eff6ff; padding:12px; border-radius:8px; text-align:center;">
                  <div style="font-size:24px; font-weight:bold; color:#1d4ed8;">${day.sold}</div>
                  <div style="font-size:12px; color:#64748b;">Vendus</div>
                </div>
                <div style="background:#f0fdf4; padding:12px; border-radius:8px; text-align:center;">
                  <div style="font-size:24px; font-weight:bold; color:#16a34a;">${day.validated}</div>
                  <div style="font-size:12px; color:#64748b;">Entrées</div>
                </div>
                <div style="background:#fef3c7; padding:12px; border-radius:8px; text-align:center;">
                  <div style="font-size:24px; font-weight:bold; color:#f59e0b;">${day.remaining}</div>
                  <div style="font-size:12px; color:#64748b;">Restant</div>
                </div>
                <div style="background:#fef2f2; padding:12px; border-radius:8px; text-align:center;">
                  <div style="font-size:24px; font-weight:bold; color:#dc2626;">${day.duplicates}</div>
                  <div style="font-size:12px; color:#64748b;">Doublons</div>
                </div>
              </div>
              ${day.categories.length ? `
                <h4 style="margin-bottom:8px;">🎟️ Catégories</h4>
                ${day.categories.map(c => {
                  const pct = c.quantity_total > 0 ? Math.round((c.quantity_sold / c.quantity_total) * 100) : 0;
                  const rem = Math.max(c.quantity_total - c.quantity_sold, 0);
                  return `<div style="border:2px solid ${e(c.color)}; border-radius:8px; padding:10px; margin-bottom:8px;">
                    <div style="display:flex; justify-content:space-between;">
                      <strong>${e(c.name)}</strong>
                      <span>${c.quantity_sold}/${c.quantity_total} · ${rem} restant(s)</span>
                    </div>
                    <div style="background:#e2e8f0; border-radius:20px; height:8px; overflow:hidden; margin-top:6px;">
                      <div style="width:${pct}%; height:100%; background:${e(c.color)};"></div>
                    </div>
                  </div>`;
                }).join('')}
              ` : ''}
              ${day.agents.length ? `
                <h4 style="margin-top:12px; margin-bottom:8px;">👤 Agents ayant scanné</h4>
                ${day.agents.map(a => `<span style="background:#f1f5f9; padding:4px 10px; border-radius:12px; margin-right:6px; font-size:12px; display:inline-block; margin-bottom:4px;">${e(a.agent_name || a.agent_code)}</span>`).join('')}
              ` : ''}
            </div>
          </details>
        `).join('')}
      </div>
    ` : '';

    res.send(page("Suivi de l'événement", `<section style="max-width:640px;margin:20px auto;">
      <h1 style="font-size:22px;">📊 ${e(ev.name)} ${d.is_private ? '🔒' : ''}</h1>
      <p>📅 ${d.is_multi_day ? `${d.days.length} jours` : fmtDate(ev.event_date)} · 📍 ${e(ev.venue)}</p>

      <div style="display:grid; grid-template-columns:repeat(${d.show_views ? 3 : 2}, 1fr); gap:12px;">
        ${d.show_views ? box('views', '👁️ Vues', d.view_count, '#0ea5e9') : ''}
        ${box('sold', d.is_private ? '🎟️ Invitations' : '🎟️ Billets vendus', d.sold, '#1d4ed8')}
        ${box('validated', '✅ Entrées validées', d.validated, '#16a34a')}
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-top:12px;">
        ${box('remaining', '⏳ Restant à entrer', d.remaining, '#f59e0b')}
        ${box('duplicates', '❌ Doublons', d.duplicates, '#dc2626')}
      </div>

      ${daysSection}
      ${privateSection}

      ${!d.is_private && !d.is_multi_day ? `
        <div class="card" style="margin-top:12px;">
          <h3>🎟️ Détail par catégorie</h3>
          ${catRows}
        </div>
      ` : ''}

      <div class="card" style="margin-top:12px;">
        <h3>📈 Évolution des ventes (par jour)</h3>
        <canvas id="salesChart" style="max-height:280px;"></canvas>
      </div>

      <div class="card" style="margin-top:12px;">
        <strong>👤 Agents de scan</strong>
        <div id="agentsList"></div>
      </div>
      <p style="font-size:12px; color:#6b7280;">Mise à jour automatique toutes les 15 secondes.</p>
    </section>

    <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
    <script>
    (function(){
      var url = ${JSON.stringify('/organisateur/' + req.params.token + '/data')};
      var isPrivate = ${JSON.stringify(!!d.is_private)};
      var currentPage = ${d.guest_page};
      var token = ${JSON.stringify(req.params.token)};

      var dailyData = ${JSON.stringify(d.daily)};
      var chart = new Chart(document.getElementById('salesChart'), {
        type: 'line',
        data: {
          labels: dailyData.map(function(d){ return d.day; }),
          datasets: [{
            label: isPrivate ? 'Invitations' : 'Billets vendus',
            data: dailyData.map(function(d){ return d.tickets; }),
            borderColor: '#10b981',
            backgroundColor: 'rgba(16,185,129,0.1)',
            tension: 0.3, fill: true
          }]
        },
        options: { responsive: true, plugins: { legend: { position: 'bottom' } }, scales: { y: { beginAtZero: true } } }
      });

      function render(d) {
        ['sold','validated','remaining','duplicates'].forEach(function(k){
          var el = document.getElementById(k);
          if (el) el.textContent = d[k];
        });
        if (d.show_views) {
          var v = document.getElementById('views');
          if (v) v.textContent = d.view_count;
        }

        var boxAgents = document.getElementById('agentsList');
        boxAgents.innerHTML = '';
        if (!d.agents.length) { boxAgents.textContent = 'Aucun agent.'; }
        else {
          d.agents.forEach(function(a){
            var p = document.createElement('div');
            p.style.cssText = 'padding:6px 0; border-bottom:1px solid #f1f5f9;';
            p.innerHTML = (a.online ? '🟢 ' : '⚪ ') + '<strong>' + a.name + '</strong> <code style="background:#1e293b;color:#fbbf24;padding:2px 6px;border-radius:4px;font-size:11px;">' + a.code + '</code>' + (a.online ? ' — en ligne' : ' — hors ligne');
            boxAgents.appendChild(p);
          });
        }

        if (isPrivate && d.guests) {
          document.getElementById('guestCount').textContent = d.total_guests;
          var pct = d.invitation_quota > 0 ? Math.round((d.total_guests / d.invitation_quota) * 100) : 0;
          document.getElementById('guestProgress').style.width = pct + '%';

          var tbody = document.getElementById('guestList');
          if (!d.guests.length) {
            tbody.innerHTML = '<tr><td colspan="5" style="padding:15px; text-align:center; color:#64748b;">Aucun invité.</td></tr>';
          } else {
            tbody.innerHTML = d.guests.map(function(g){
              var revokeBtn;
              if (g.entered) revokeBtn = '<span style="color:#64748b; font-size:11px;">Déjà entré</span>';
              else if (g.is_revoked) revokeBtn = '<span style="color:#ef4444; font-size:11px; font-weight:bold;">🚫 Révoqué</span>';
              else revokeBtn = '<button onclick="revoquer(' + g.id + ', \\'' + g.name.replace(/'/g, '').replace(/</g, '') + '\\')" style="background:#ef4444;color:white;border:none;padding:4px 8px;border-radius:6px;font-size:11px;cursor:pointer;">🚫 Révoquer</button>';
              return '<tr style="border-bottom:1px solid #e2e8f0;' + (g.entered ? 'background:#f0fdf4;' : '') + '">' +
                '<td style="padding:10px;">' + g.name.replace(/[<>&]/g, '') + (g.day_name ? '<br><small style="color:#8b5cf6;">📅 ' + g.day_name + '</small>' : '') + '</td>' +
                '<td style="padding:10px; font-family:monospace; font-size:13px;">' + g.phone + '</td>' +
                '<td style="padding:10px;">' + g.order_code + '</td>' +
                '<td style="padding:10px; font-weight:bold; color:' + (g.entered ? '#16a34a' : g.is_revoked ? '#ef4444' : '#64748b') + ';">' +
                  (g.is_revoked ? '🚫 Révoqué' : g.entered ? '✅ Entré' : '⏳ Pas encore entré') + '</td>' +
                '<td style="padding:10px;">' + revokeBtn + '</td>' +
              '</tr>';
            }).join('');
          }

          var pageInfo = document.getElementById('pageIndicator');
          if (pageInfo) pageInfo.textContent = 'Page ' + d.guest_page + ' / ' + d.guest_pages;
          var prev = document.getElementById('prevPage');
          var next = document.getElementById('nextPage');
          if (prev) prev.disabled = d.guest_page <= 1;
          if (next) next.disabled = d.guest_page >= d.guest_pages;
        }
      }

      function load() {
        fetch(url + '?page=' + currentPage, { cache: 'no-store' })
          .then(function(r){ return r.json(); })
          .then(function(d){
            if (!d.error) {
              render(d);
              chart.data.labels = d.daily.map(function(x){ return x.day; });
              chart.data.datasets[0].data = d.daily.map(function(x){ return x.tickets; });
              chart.update();
            }
          }).catch(function(){});
      }

      window.changePage = function(delta) {
        currentPage += delta;
        if (currentPage < 1) currentPage = 1;
        load();
      };

      window.revoquer = async function(guestId, name) {
        if (!confirm('Révoquer l\\'invitation de ' + name + ' ?')) return;
        try {
          var res = await fetch('/organisateur/' + token + '/revoquer/' + guestId, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
          });
          var d = await res.json();
          if (d.ok) location.reload();
          else alert('Erreur: ' + (d.error || 'inconnue'));
        } catch (e) { alert('Erreur réseau'); }
      };

      render(${JSON.stringify(d)});
      setInterval(load, 15000);
    })();
    </script>`, null));
  } catch (err) { console.error('organizer page error:', err); res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>')); }
});

router.get('/organisateur/:token/data', async (req, res) => {
  noStore(res);
  try {
    const o = await loadOrganizerEvent(req.params.token);
    if (!o.ev) return res.status(404).json({ error: 'Lien invalide' });
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const d = await organizerData(o.ev, page);
    res.json(d);
  } catch (err) {
    console.error('organizer data error:', err.message);
    res.status(500).json({ error: 'Erreur technique' });
  }
});

router.post('/organisateur/:token/revoquer/:orderId(\\d+)', async (req, res) => {
  try {
    const o = await loadOrganizerEvent(req.params.token);
    if (!o.ev) return res.status(404).json({ ok: false, error: 'Lien invalide' });

    if (!o.ev.is_private) {
      return res.status(403).json({ ok: false, error: 'Révocation impossible pour un événement public payant' });
    }

    const orderId = parseInt(req.params.orderId, 10);
    const eventId = o.ev.id;

    const orderRes = await pool.query(
      `SELECT id, buyer_name, buyer_phone FROM ticket_orders WHERE id = $1 AND event_id = $2`,
      [orderId, eventId]);
    if (!orderRes.rows.length) return res.status(404).json({ ok: false, error: 'Commande introuvable' });

    await pool.query(
      `UPDATE tickets SET is_revoked = true, revoked_at = NOW(), revoked_reason = 'Révoqué par l''organisateur' WHERE order_id = $1 AND event_id = $2`,
      [orderId, eventId]);

    const info = orderRes.rows[0];
    await logAdminAction('ticket_revoked_organizer', 'ticket', orderId, `Révoqué depuis lien organisateur · Événement ${eventId} · ${info.buyer_name || '?'} (${info.buyer_phone || '?'})`);
    res.json({ ok: true });
  } catch (e) {
    console.error('Erreur révocation:', e);
    res.status(500).json({ ok: false, error: 'Erreur technique' });
  }
});

// ==========================================
// PAGE PUBLIQUE D'INVITATION
// ==========================================
router.get('/invitation/:token', async (req, res) => {
  noStore(res);
  try {
    const token = String(req.params.token);
    if (!/^[A-F0-9]{48}$/.test(token) && !/^[a-z0-9-]{4,40}$/.test(token)) {
      return res.status(404).send(msgPage('Lien invalide', ''));
    }

    const r = await pool.query(
      `SELECT * FROM events WHERE (invitation_token = $1 OR invitation_slug = $1) AND is_private = true AND status IN ('published', 'closed')`,
      [token]);
    const ev = r.rows[0];
    if (!ev) return res.status(404).send(msgPage('Lien invalide', '<p>Ce lien n\'existe pas ou n\'est plus valide.</p>'));

    const lastDayRes = await pool.query(`SELECT MAX(day_date) AS last FROM event_days WHERE event_id = $1`, [ev.id]);
    const lastDate = lastDayRes.rows[0]?.last || ev.event_date;
    const expTime = new Date(lastDate).getTime() + ORGANIZER_GRACE_HOURS * 3600 * 1000;
    if (Date.now() > expTime) {
      return res.status(410).send(msgPage('Événement terminé', '<p>Cet événement est terminé.</p>'));
    }

    const days = await getEventDays(ev.id);

    // ✅ Compter les invitations PAR JOUR si multi-jours, sinon global
    const isMultiDay = days.length > 1;
    let totalInvited = 0;
    let remaining = 0;
    const dayCounts = {};

    if (isMultiDay) {
      for (const day of days) {
        const countRes = await pool.query(
          `SELECT COALESCE(SUM(quantity), 0)::int AS n FROM ticket_orders WHERE event_id = $1 AND order_type = 'invitation' AND day_id = $2`,
          [ev.id, day.id]);
        dayCounts[day.id] = countRes.rows[0].n;
      }
    } else {
      const countRes = await pool.query(
        `SELECT COALESCE(SUM(quantity), 0)::int AS n FROM ticket_orders WHERE event_id = $1 AND order_type = 'invitation'`,
        [ev.id]);
      totalInvited = countRes.rows[0].n;
      remaining = Math.max((ev.invitation_quota || 0) - totalInvited, 0);
    }

    const err = req.query.err ? `<p style="color:#b91c1c;font-weight:bold;">${e(String(req.query.err).slice(0, 200))}</p>` : '';

    let form;
    if (!isMultiDay && remaining <= 0) {
      form = `<div style="background:#fef2f2; border:1px solid #fecaca; padding:20px; border-radius:12px; text-align:center;">
        <p style="color:#991b1b; font-weight:bold; margin:0;">🚫 Toutes les invitations ont été distribuées</p>
      </div>`;
    } else if (isMultiDay) {
      // Multi-jours : afficher la liste des jours avec quotas
      const dayCards = days.map(day => {
        const quota = day.invitation_quota || 0;
        const used = dayCounts[day.id] || 0;
        const rem = Math.max(quota - used, 0);
        const full = rem <= 0;
        return `
          <div style="border:2px solid ${full ? '#e2e8f0' : '#8b5cf6'}; border-radius:12px; padding:15px; margin-bottom:12px; background:${full ? '#f8fafc' : 'white'};">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <div>
                <strong style="color:${full ? '#94a3b8' : '#8b5cf6'}; font-size:16px;">${e(day.name || 'Jour')}</strong>
                <div style="font-size:12px; color:#64748b;">📅 ${new Date(day.day_date).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })}</div>
              </div>
              ${full ? '<span style="background:#ef4444; color:white; padding:4px 10px; border-radius:10px; font-size:11px; font-weight:bold;">🚫 Complet</span>' : `<span style="background:#10b981; color:white; padding:4px 10px; border-radius:10px; font-size:11px; font-weight:bold;">${rem} restant(s)</span>`}
            </div>
            ${day.schedule ? `<div style="background:#f0f9ff; border-left:4px solid #0ea5e9; padding:10px; border-radius:6px; margin-bottom:10px;"><strong style="font-size:12px; color:#0c4a6e;">📋 Programme :</strong><div style="font-size:12px; color:#475569; margin-top:4px; white-space:pre-line;">${e(day.schedule)}</div></div>` : ''}
            ${!full ? `
              <details>
                <summary style="cursor:pointer; font-weight:bold; color:#8b5cf6; font-size:14px;">S'inscrire pour ce jour</summary>
                <form method="POST" action="/invitation/${e(token)}/inscrire" style="margin-top:10px;">
                  <input type="hidden" name="day_id" value="${day.id}">
                  <label style="font-size:13px; font-weight:bold;">Nom complet *</label>
                  <input name="full_name" required maxlength="150" autocomplete="name" placeholder="toto" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:8px;">
                  <label style="font-size:13px; font-weight:bold;">Téléphone *</label>
                  <input name="phone" required maxlength="20" pattern="01[0-9]{8}" inputmode="tel" placeholder="01XXXXXXXX" style="width:100%; padding:10px; border-radius:8px; border:1px solid #cbd5e1; margin-bottom:8px;">
                  <button class="button" type="submit" style="width:100%; background:#8b5cf6;">Recevoir mon invitation</button>
                </form>
              </details>
            ` : ''}
          </div>
        `;
      }).join('');
      form = dayCards;
    } else {
      // Single day : formulaire simple
      form = `
        <div style="background:#fef3c7; padding:12px; border-radius:8px; margin-bottom:15px; text-align:center;">
          <p style="margin:0; font-size:14px; color:#92400e;">🎟️ <strong>${remaining}</strong> invitation(s) restante(s)</p>
        </div>
        <form method="POST" action="/invitation/${e(token)}/inscrire">
          ${days.length === 1 ? `<input type="hidden" name="day_id" value="${days[0].id}">` : ''}
          <label>Nom complet *</label>
          <input name="full_name" required maxlength="150" autocomplete="name" placeholder="toto">
          <label>Téléphone (pour recevoir votre QR code) *</label>
          <input name="phone" required maxlength="20" pattern="01[0-9]{8}" inputmode="tel" placeholder="01XXXXXXXX" autocomplete="tel">
          <button class="button" type="submit" style="width:100%; margin-top:12px;">Recevoir mon invitation</button>
        </form>
      `;
    }

    // Afficher programme global si 1 seul jour
    let singleDaySchedule = '';
    if (!isMultiDay && days.length === 1 && days[0].schedule) {
      singleDaySchedule = `<div style="background:#f0f9ff; border-left:4px solid #0ea5e9; padding:12px; border-radius:8px; margin-bottom:15px;"><strong style="color:#0c4a6e;">📋 Programme :</strong><div style="font-size:13px; color:#475569; margin-top:6px; white-space:pre-line;">${e(days[0].schedule)}</div></div>`;
    }

    res.send(page(ev.name, `<section class="card" style="max-width:560px;margin:20px auto;">
      ${ev.image_url ? `<img src="${e(evImg(ev.image_url, 900))}" alt="${e(ev.name)}" style="width:100%;max-height:360px;object-fit:cover;border-radius:10px;margin-bottom:12px;">` : ''}
      <div style="text-align:center; margin-bottom:15px;">
        <span style="background:#8b5cf6; color:white; padding:4px 12px; border-radius:20px; font-size:12px; font-weight:bold;">🔒 Sur invitation</span>
      </div>
      <h1 style="margin-top:0; text-align:center;">${e(ev.name)}</h1>
      <p style="text-align:center;">📅 ${isMultiDay ? `${days.length} jours` : fmtDate(ev.event_date)}</p>
      <p style="text-align:center;">📍 ${e(ev.venue)}</p>
      ${ev.description ? `<p>${e(ev.description).replace(/\n/g, '<br>')}</p>` : ''}
      ${singleDaySchedule}
      ${err}
      ${form}
    </section>`, null));
  } catch (err) {
    console.error('invitation page error:', err);
    res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>'));
  }
});

// --- INSCRIPTION INVITÉ (avec quota par jour) ---
router.post('/invitation/:token/inscrire', async (req, res) => {
  const back = (m) => res.redirect(303, `/invitation/${req.params.token}?err=${encodeURIComponent(m)}`);
  if (!(await takeRateLimit('invite_' + clientIp(req), 10, 15 * 60 * 1000))) {
    return back('Trop de tentatives.');
  }

  const fullName = String(req.body.full_name || '').trim().slice(0, 150);
  const phone = String(req.body.phone || '').replace(/[^\d]/g, '').slice(0, 20);
  const dayId = req.body.day_id ? parseInt(req.body.day_id, 10) : null;

  if (fullName.length < 2) return back('Nom complet requis.');
  if (!/^01[0-9]{8}$/.test(phone)) return back('Numéro invalide.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ['invitation-' + req.params.token]);

    const evRes = await client.query(
      `SELECT * FROM events WHERE (invitation_token = $1 OR invitation_slug = $1) AND is_private = true AND status IN ('published', 'closed') FOR UPDATE`,
      [req.params.token]);
    const ev = evRes.rows[0];
    if (!ev) { await client.query('ROLLBACK'); return back('Lien invalide.'); }

    const lastDayRes = await client.query(`SELECT MAX(day_date) AS last FROM event_days WHERE event_id = $1`, [ev.id]);
    const lastDate = lastDayRes.rows[0]?.last || ev.event_date;
    const expTime = new Date(lastDate).getTime() + ORGANIZER_GRACE_HOURS * 3600 * 1000;
    if (Date.now() > expTime) { await client.query('ROLLBACK'); return back('Événement terminé.'); }

    // Vérifier le jour
    let effectiveDayId = dayId;
    if (dayId) {
      const dayCheck = await client.query(
        `SELECT * FROM event_days WHERE id = $1 AND event_id = $2`,
        [dayId, ev.id]);
      if (!dayCheck.rows.length) { await client.query('ROLLBACK'); return back('Jour invalide.'); }
      effectiveDayId = dayId;
    } else {
      const firstDay = await client.query(`SELECT id FROM event_days WHERE event_id = $1 ORDER BY day_date ASC LIMIT 1`, [ev.id]);
      effectiveDayId = firstDay.rows[0]?.id || null;
    }

    // Anti-doublon : même numéro + même jour
    const existing = await client.query(
      `SELECT id FROM ticket_orders WHERE event_id = $1 AND buyer_phone = $2 AND order_type = 'invitation' AND COALESCE(day_id, 0) = COALESCE($3::int, 0) LIMIT 1`,
      [ev.id, phone, effectiveDayId]);
    if (existing.rows.length) {
      await client.query('ROLLBACK');
      return back('Ce numéro est déjà enregistré pour ce jour. Contactez l\'organisateur.');
    }

    // ✅ Vérifier le quota (par jour si multi-jours, sinon global)
    const dayCount = (await client.query(`SELECT COUNT(*)::int AS n FROM event_days WHERE event_id = $1`, [ev.id])).rows[0].n;

    if (dayCount > 1) {
      const dayRes = await client.query(`SELECT invitation_quota FROM event_days WHERE id = $1`, [effectiveDayId]);
      const dayQuota = dayRes.rows[0]?.invitation_quota || 0;
      const usedRes = await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::int AS n FROM ticket_orders WHERE event_id = $1 AND order_type = 'invitation' AND day_id = $2`,
        [ev.id, effectiveDayId]);
      if (usedRes.rows[0].n >= dayQuota) {
        await client.query('ROLLBACK');
        return back('Le quota d\'invitations pour ce jour est complet.');
      }
    } else {
      const usedRes = await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::int AS n FROM ticket_orders WHERE event_id = $1 AND order_type = 'invitation'`,
        [ev.id]);
      if (usedRes.rows[0].n >= (ev.invitation_quota || 0)) {
        await client.query('ROLLBACK');
        return back('Toutes les invitations ont été distribuées.');
      }
    }

    const orderCode = newCode(4);
    const accessToken = newCode(24);
    const orderRes = await client.query(
      `INSERT INTO ticket_orders (order_code, event_id, buyer_name, buyer_email, buyer_phone, quantity, amount, status, access_token, paid_at, order_type, day_id)
       VALUES ($1, $2, $3, $4, $5, 1, 0, 'paid', $6, NOW(), 'invitation', $7)
       RETURNING id`,
      [orderCode, ev.id, fullName, '', phone, accessToken, effectiveDayId]);

    const ticketCode = 'TM-' + newCode(10);
    await client.query(
      `INSERT INTO tickets (order_id, event_id, ticket_code, category_id, day_id, valid_until)
       SELECT $1, $2, $3, NULL, $4::integer,
              CASE WHEN $4::integer IS NOT NULL THEN (
                SELECT (d.day_date + INTERVAL '1 day' + (COALESCE(e.scan_grace_hours, 0) || ' hours')::interval)::timestamptz
                FROM event_days d JOIN events e ON e.id = d.event_id WHERE d.id = $4::integer
              ) ELSE NULL END`,
      [orderRes.rows[0].id, ev.id, ticketCode, effectiveDayId]);

    await client.query('COMMIT');
    res.redirect(303, `/invitation/succes/${accessToken}`);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('invitation error:', err.message);
    back('Erreur technique.');
  } finally { client.release(); }
});

// --- PAGE SUCCÈS INVITATION (avec template par catégorie/jour) ---
router.get('/invitation/succes/:accessToken', async (req, res) => {
  noStore(res);
  try {
    const token = String(req.params.accessToken);
    if (!/^[A-F0-9]{48}$/.test(token)) return res.status(404).send(msgPage('Lien invalide', ''));

    const r = await pool.query(
      `SELECT o.*, ev.name AS event_name, ev.event_date, ev.venue, ev.ticket_template_url,
              d.name AS day_name, d.day_date AS day_date, d.template_url AS day_template_url,
              (SELECT COUNT(*) FROM event_days WHERE event_id = ev.id) AS day_count
       FROM ticket_orders o 
       JOIN events ev ON ev.id = o.event_id
       LEFT JOIN event_days d ON d.id = o.day_id
       WHERE o.access_token = $1 AND o.status = 'paid' AND o.order_type = 'invitation'`,
      [token]);
    const o = r.rows[0];
    if (!o) return res.status(404).send(msgPage('Lien invalide', '<p>Aucune invitation trouvée.</p>'));

    const t = await pool.query(`SELECT * FROM tickets WHERE order_id = $1 ORDER BY id`, [o.id]);
    const isMultiDay = Number(o.day_count || 0) > 1;
    const items = [];
    let n = 0;

    for (const tk of t.rows) {
      n++;
      const qr = await QRCode.toDataURL(tk.ticket_code, { width: 280, margin: 2, errorCorrectionLevel: 'M' });
      let dayLabel = '';
      if (isMultiDay && o.day_name) {
        dayLabel = `${o.day_name} · ${new Date(o.day_date).toLocaleDateString('fr-FR', { timeZone: 'Africa/Porto-Novo', day: 'numeric', month: 'short' })}`;
      }

      // ✅ Utilisation du helper (template par catégorie OU jour OU événement OU fallback simple)
      const ticketHtml = renderTicketWithTemplate(
        { ...tk, category_template_url: null, category_name: 'Sur invitation' },
        o,
        o.day_template_url,
        { qrDataUrl: qr, dayLabel, categoryName: 'Sur invitation', index: n, total: t.rows.length }
      );

      items.push(`
        ${ticketHtml}
        <div style="text-align:center; margin-bottom:24px;">
          ${dayLabel ? `<p style="margin:0 0 6px; font-weight:bold; color:#8b5cf6;">📅 ${e(dayLabel)}</p>` : ''}
          <p style="margin:6px 0; font-family:monospace; font-size:12px; color:#64748b;">${e(tk.ticket_code)}</p>
          <p style="margin:0; font-weight:bold; color:${tk.is_revoked ? '#dc2626' : tk.status === 'used' ? '#b91c1c' : '#15803d'};">${tk.is_revoked ? '❌ Révoqué' : tk.status === 'used' ? '❌ Déjà utilisé' : '✅ Valide'}</p>
          <button onclick="downloadTicket(${n})" style="margin-top:10px; padding:10px 20px; background:#10b981; color:white; border:none; border-radius:8px; font-weight:bold; cursor:pointer;">📥 Télécharger mon invitation</button>
        </div>
      `);
    }

    res.send(page("Mon invitation", `<section style="max-width:420px;margin:20px auto;text-align:center;">
      <h1 style="font-size:22px;">🎉 Inscription confirmée !</h1>
      <p>Votre invitation pour <strong>${e(o.event_name)}</strong>${o.day_name && isMultiDay ? ` — <strong>${e(o.day_name)}</strong>` : ''} est enregistrée.</p>
      <p style="font-size:14px;color:#64748b;">📅 ${e(fmtDate(o.event_date))}<br>📍 ${e(o.venue)}<br>👤 ${e(o.buyer_name)}</p>

      <div style="background:#fef3c7;padding:12px;border-radius:8px;margin:15px 0;font-size:13px;text-align:left;">
        ⚠️ <strong>Enregistrez cette page ou faites une capture d'écran.</strong> 
        C'est votre seule preuve d'inscription. Le QR code n'est valable qu'une seule fois (le jour indiqué).
      </div>

      ${items.join('')}

      <a href="/invitation/succes/${token}" class="button" style="margin-top:10px;">📥 Retrouver ma page</a>
    </section>
    ${downloadTicketScript()}
  `, null));
  } catch (err) {
    console.error('invitation succes error:', err);
    res.status(500).send(msgPage('Erreur', '<p>Une erreur est survenue.</p>'));
  }
});
  return router;
};
