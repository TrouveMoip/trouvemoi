const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const QRCode = require('qrcode');
const { synonymStems } = require('../synonyms');
const { renderBlogContent } = require('../blog-format');

module.exports = function(pool, page, getConnectedPro, getOrCreateVisitorId, escapeHtml, renderStars, renderKycBadge, getDisplayName, APP_URL, cleanBeninPhone, takeRateLimit, verifyKkiapayTransaction, settlePayment, PAYMENT_AMOUNT, verifyOTP, QUARTIERS_BENIN, verifyRecaptcha) {
  const opt = (url, w) => String(url || "").replace("/upload/", `/upload/f_auto,q_auto,w_${w}/`);
  const waInfoText = (pro, place) => encodeURIComponent(`Bonjour, je vous ai trouvé sur *TrouveMoi*, je souhaite avoir des informations sur vos services de "${pro.profession || ""}" à ${place || ""}.`);
 const fold = s => String(s || "").toLowerCase().replace(/œ/g, "oe").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const foldSql = col => `translate(lower(COALESCE(${col}, '')), 'àâäáãéèêëíìîïóòôöõúùûüýÿçñ', 'aaaaaeeeeiiiiooooouuuuyycn')`;
const SYNONYMS = {
  macon: ["macon", "batiment", "construction"], plombier: ["plomb", "sanitaire"], electricien: ["electric"],
  coiffeur: ["coiff", "salon"], coiffeuse: ["coiff", "salon"], mecanicien: ["mecani", "garage", "auto"], garage: ["mecani", "garage"],
  couturier: ["coutur", "tailleur", "stylis"], couturiere: ["coutur", "tailleur", "stylis"], tailleur: ["coutur", "tailleur"],
  menuisier: ["menuis", "bois", "ebenist"], peintre: ["peintur", "peintre"], soudeur: ["soud", "ferronn", "metall"],
  clim: ["clim", "froid", "frigor"], frigoriste: ["froid", "frigor", "clim"], informaticien: ["informatique", "ordinateur"],
  photographe: ["photo"], traiteur: ["traiteur", "cuisin", "restaur"], livreur: ["livr", "coursier"],
  taxi: ["taxi", "zemidjan", "chauffeur", "moto"], zem: ["zemidjan", "moto", "taxi"], zemidjan: ["zemidjan", "moto", "taxi"],
  boutique: ["boutique", "commerce", "vente"], commerce: ["commerce", "boutique", "vente"], restaurant: ["restaur", "cuisin", "traiteur"],
  medecin: ["medecin", "docteur", "clinique", "sante"], docteur: ["medecin", "docteur", "clinique"], avocat: ["avocat", "juridique", "droit"],
  jardinier: ["jardin", "paysag"], nettoyage: ["nettoy", "menage"], menage: ["menage", "nettoy"]
};
const searchAlternatives = word => {
  const w = fold(word);
  const set = new Set([w]);
  if (w.length >= 6) set.add(w.slice(0, w.length - 2));
  for (const s of (SYNONYMS[w] || [])) set.add(s);
  for (const s of synonymStems(w)) set.add(s);
  return [...set].slice(0, 25);
};
const addTextFilter = (text, columns, values) => {
  let sql = "";
  const words = fold(text).split(/[\s,;'’-]+/).filter(w => w.length >= 2).slice(0, 5);
  for (const w of words) {
    const ors = [];
    for (const alt of searchAlternatives(w)) {
      values.push(`%${alt.replace(/[%_\\]/g, "")}%`);
      const i = values.length;
      ors.push(...columns.map(c => `${foldSql(c)} LIKE $${i}`));
      ors.push(`p.profession IN (SELECT name FROM professions WHERE ${foldSql("category")} LIKE $${i})`);
    }
    sql += ` AND (${ors.join(" OR ")})`;
  }
  return sql;
};
  const router = express.Router();

  // ✅ FONCTION POUR SAVOIR SI LE PRO EST OUVERT
  function isProOpenNow(horairesJson) {
    if (!horairesJson) return false;
    try {
      const horaires = JSON.parse(horairesJson);
      const jours = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
      const now = new Date();
      const beninTime = new Date(now.getTime() + (1 * 60 * 60 * 1000)); // UTC+1 
      const jourActuel = jours[beninTime.getUTCDay()];
      const heureActuelle = beninTime.getUTCHours().toString().padStart(2, '0') + ':' + beninTime.getUTCMinutes().toString().padStart(2, '0');
      const horaireDuJour = horaires[jourActuel];
      if (!horaireDuJour || !horaireDuJour.o || !horaireDuJour.f) return false;
      return heureActuelle >= horaireDuJour.o && heureActuelle <= horaireDuJour.f;
    } catch (e) {
      return false;
    }
  }

  // Distance à vol d'oiseau (haversine), affichée sur la carte des pros quand le client partage sa position
  function formatDistanceKm(lat1, lng1, lat2, lng2) {
    const rad = (d) => d * Math.PI / 180;
    const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
    const km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return km < 1 ? Math.max(10, Math.round(km * 100) * 10) + " m" : km.toFixed(km < 10 ? 1 : 0).replace(".", ",") + " km";
  }

  function renderPagination(currentPage, totalPages, baseUrl, queryParams = {}) {
    if (totalPages <= 1) return "";
    const buildUrl = (pageNum) => { const params = new URLSearchParams(queryParams); params.set("page", pageNum); return `${baseUrl}?${params.toString()}`; };
    let html = `<div style="display:flex; justify-content:center; align-items:center; gap:15px; margin: 30px 0; flex-wrap: wrap;">`;
    if (currentPage > 1) html += `<a href="${buildUrl(currentPage - 1)}" class="button secondary" style="margin:0">← Précédent</a>`;
    else html += `<span class="button secondary" style="margin:0; opacity:0.5;">← Précédent</span>`;
    html += `<span style="font-weight:bold; color:#4a5568;">Page ${currentPage} sur ${totalPages}</span>`;
    if (currentPage < totalPages) html += `<a href="${buildUrl(currentPage + 1)}" class="button secondary" style="margin:0">Suivant →</a>`;
    else html += `<span class="button secondary" style="margin:0; opacity:0.5;">Suivant →</span>`;
    html += `</div>`;
    return html;
  }

  // ==========================================
  // 1. PAGE D'ACCUEIL
  // ==========================================
  router.get("/", async (req, res) => {
    try {
      const proConnected = await getConnectedPro(req);
      const visitorId = getOrCreateVisitorId(req, res);
      const rawRef = typeof req.query.ref === "string" ? req.query.ref.trim().toLowerCase() : "";
      const refCode = /^[a-z0-9]{7}$/.test(rawRef) ? rawRef : null;
      if (refCode) res.append("Set-Cookie", `tm_ref=${refCode}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 60 * 60}`);

      const currentPage = Math.max(1, parseInt(req.query.page) || 1);
      const limit = 6; const offset = (currentPage - 1) * limit;
      const totalAllProsResult = await pool.query("SELECT COUNT(*) FROM professional_applications WHERE status = 'approved' AND (subscription_status IS NULL OR subscription_status = 'active') AND (subscription_expires_at IS NULL OR subscription_expires_at > NOW())");
      const totalAllPros = parseInt(totalAllProsResult.rows[0].count);
      const totalPages = Math.ceil(totalAllPros / limit);

      const query = `
        SELECT 
          p.id, p.full_name, p.company_name, p.phone, p.phone_public, p.whatsapp_number, p.city, p.profession, p.service_description, p.latitude, p.longitude, p.kyc_verified, p.photo_activite_url, p.neighborhood,
          COALESCE(rev.reviews_count, 0) AS reviews_count,
          COALESCE(rev.avg_rating, 0) AS avg_rating,
          COALESCE(agc.agencies_count, 0) AS agencies_count,
          EXISTS(SELECT 1 FROM client_favorites cf WHERE cf.pro_id = p.id AND cf.visitor_id = $3) AS is_favorite,
          EXISTS(SELECT 1 FROM promotions pr WHERE pr.pro_id = p.id AND pr.status = 'active' AND pr.end_date > NOW()) AS has_promo
        FROM professional_applications p
        LEFT JOIN (
          SELECT pro_id, COUNT(*) AS reviews_count, AVG(rating) AS avg_rating 
          FROM reviews WHERE status = 'approved' GROUP BY pro_id
        ) rev ON rev.pro_id = p.id
        LEFT JOIN (
          SELECT parent_pro_id, COUNT(*) AS agencies_count 
          FROM agencies WHERE status = 'approved' AND (closed_at IS NULL OR closed_visible_until > NOW()) GROUP BY parent_pro_id
        ) agc ON agc.parent_pro_id = p.id
        WHERE p.status = 'approved' 
          AND (p.subscription_status IS NULL OR p.subscription_status = 'active')
          AND (p.subscription_expires_at IS NULL OR p.subscription_expires_at > NOW())
        ORDER BY md5(p.id::text || '${crypto.createHash("md5").update(String(visitorId) + ":" + Math.floor(Date.now() / 3600000)).digest("hex")}')
        LIMIT $1 OFFSET $2
      `;
      const result = await pool.query(query, [limit, offset, visitorId]);

      const palettes = ["#1e3a8a"]; // une seule couleur de marque pour toutes les cartes
      const prosCards = result.rows.map((person) => {
        const displayName = getDisplayName(person);
        const reviewsCount = Number(person.reviews_count || 0);
        const avgRating = Number(person.avg_rating || 0);
        let hash = 0; const key = String(person.profession); for (let i = 0; i < key.length; i++) { hash = ((hash << 5) - hash) + key.charCodeAt(i); hash = hash & hash; }
        const borderColor = palettes[Math.abs(hash) % palettes.length];
        
        let rawPhone = (person.phone || "").replace(/\D/g, ""); 
        if (rawPhone.startsWith("00229")) rawPhone = rawPhone.substring(5); 
        if (rawPhone.startsWith("229")) rawPhone = rawPhone.substring(3);
        const cleanPhone = rawPhone;

        let rawWa = (person.whatsapp_number || person.phone || "").replace(/\D/g, "");
        if (rawWa.startsWith("00229")) rawWa = rawWa.substring(5);
        if (rawWa.startsWith("229")) rawWa = rawWa.substring(3);
        const waNumber = /^\d{8,10}$/.test(rawWa) ? "229" + rawWa : null;

        let actionButtons = person.phone_public && cleanPhone ? `<a href="tel:+229${escapeHtml(cleanPhone)}" class="button" style="background:#1e3a8a; color:#ffffff;">📞 Appeler</a>${waNumber ? `<a href="https://wa.me/${waNumber}?text=${waInfoText(person, person.city + (person.neighborhood ? "/" + person.neighborhood : ""))}" target="_blank" class="button whatsapp">💬 WhatsApp</a>` : ""}` : `<a href="/contact?pro=${person.id}" class="button" style="background:#1e3a8a; color:#ffffff; grid-column: span 2;">📩 Contacter</a>`;
        const promoBadge = person.has_promo ? `<a href="/promotions" style="position:absolute; top:10px; left:10px; background:#ef4444; color:white; padding:4px 8px; border-radius:6px; font-size:11px; font-weight:bold; text-decoration:none; z-index:2; box-shadow:0 2px 4px rgba(0,0,0,0.2);">🔥 PROMO</a>` : "";
        return `
          <article class="pro-card" style="border-left: 4px solid ${borderColor}; position:relative;">
           ${promoBadge}
            <div class="favorite-btn ${person.is_favorite ? 'active' : ''}" onclick="toggleFav(event, ${person.id})" style="position:absolute; top:12px; right:12px; cursor:pointer;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="${person.is_favorite ? '#ef4444' : 'none'}" stroke="${person.is_favorite ? '#ef4444' : '#6b7280'}" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>
            </div>
            <div style="margin-bottom:12px;">${person.photo_activite_url ? `<img src="${escapeHtml(opt(person.photo_activite_url, 160))}" alt="" loading="lazy" style="width:64px; height:64px; border-radius:50%; object-fit:cover; border:3px solid ${borderColor};">` : `<div style="width:64px; height:64px; border-radius:50%; background:${borderColor}; color:white; display:flex; align-items:center; justify-content:center; font-size:26px; font-weight:800;">${escapeHtml(String(displayName).charAt(0).toUpperCase())}</div>`}</div>
            <div class="pro-name" style="display:flex; align-items:center; flex-wrap:wrap; gap:6px;">
              <span>${escapeHtml(displayName)} ${renderKycBadge(person)}</span>
              ${person.agencies_count > 0 ? `<a href="/pro/${person.id}/agences" style="display:inline-flex; align-items:center; background:#dcfce7; color:#166534; padding:4px 10px; border-radius:20px; font-size:11px; font-weight:700; border:1px solid #bbf7d0; text-decoration:none; cursor:pointer;" onmouseover="this.style.background='#bbf7d0'" onmouseout="this.style.background='#dcfce7'"><span style="width:6px; height:6px; background:#22c55e; border-radius:50%; margin-right:6px;"></span>Agences disponibles</a>` : ""}
            </div>
            <div class="pro-meta" style="color: ${borderColor}; font-weight: 700; font-size: 11px;">${escapeHtml(person.profession)}</div>
            <div class="pro-meta">📍 ${escapeHtml(person.city)}</div>
            <div style="margin: 8px 0;">${reviewsCount > 0 ? renderStars(avgRating) + ` <span style="font-size:12px; color:#64748b;">(${reviewsCount})</span>` : `<span style="font-size:13px; color:#1f2937; font-weight:700;">Pas encore d'avis</span>`}</div>
            <div class="pro-actions">${actionButtons}<a href="/pro/${person.id}" class="button pro-profile-link">Voir le profil →</a></div>
          </article>`;
      }).join("");

      const newPros = (await pool.query(`SELECT COALESCE(NULLIF(company_name, ''), full_name) AS n FROM professional_applications WHERE status = 'approved' AND approved_at > NOW() - INTERVAL '7 days' ORDER BY approved_at DESC LIMIT 5`)).rows;
      const marqueeText = "Pour trouver un professionnel sur TrouveMoi.bj, tapez le métier recherché, le nom de l'entreprise ou la ville. Les résultats affichent les professionnels vérifiés les plus proches de vous."
        + newPros.map(r => ` &nbsp;&nbsp;🎉&nbsp; ${escapeHtml(r.n)} vient de s'inscrire sur TrouveMoi`).join("");
      const content = `
        <!-- 🎊 BANDEAU DÉFILANT POUR LES ÉVÉNEMENTS -->
<style>
  .marquee-container {
    background: linear-gradient(90deg, #f59e0b, #fbbf24, #f59e0b);
    color: #1e1b0b;
    padding: 12px 0;
    overflow: hidden;
    white-space: nowrap;
    font-weight: 700;
    font-size: 15px;
    border-bottom: 2px solid #d97706;
    margin-bottom: 20px;
    border-radius: 12px;
    box-shadow: 0 4px 10px rgba(245, 158, 11, 0.2);
  }
  .marquee-text {
    display: inline-block;
    animation: defilement 25s linear infinite;
    padding-left: 100%;
  }
  .marquee-text:hover {
    animation-play-state: paused; /* Le texte s'arrête si on passe la souris dessus */
  }
  @keyframes defilement {
    0% { transform: translateX(0); }
    100% { transform: translateX(-100%); }
  }
</style>

<div class="marquee-container">
  <div class="marquee-text">
    ${marqueeText}
  </div>
</div>

       <div style="position: relative; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 28px; padding: 48px 28px; margin-bottom: 32px; display: flex; flex-wrap: wrap; align-items: center; gap: 36px; box-shadow: 0 8px 24px -12px rgba(15,23,42,0.12); overflow: hidden;">
    <!-- 🔥 BULLE RONDE CLIGNOTANTE DES PROMOS -->
${(await pool.query(`SELECT 1 FROM promotions WHERE status = 'active' AND end_date > NOW() LIMIT 1`)).rows.length > 0 ? `
  <a href="/promotions" class="promo-bubble" title="Voir les promotions">
    🔥
  </a>
` : ""}
  <div style="flex: 1 1 380px;">
    <div style="background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0; padding: 6px 16px; border-radius: 20px; font-weight: 800; font-size: 13px; display:inline-block; margin-bottom: 18px;">✔ Déjà ${totalAllPros} pros actifs vérifiés</div>
    <h1 style="font-size: 42px; line-height: 1.15; letter-spacing: -0.5px; font-weight: 900; color: #0f172a; margin: 0 0 14px;">Trouvez le professionnel <span style="color: #1e3a8a; border-bottom: 5px solid #fbbf24;">qu'il vous faut.</span></h1>
    <p style="color: #334155; font-size: 17px; line-height: 1.6; margin-bottom: 26px; max-width: 480px;">Des artisans et prestataires de confiance, près de chez vous. Contactez-les directement par appel ou WhatsApp.</p>
    <a href="/recherche" class="button" style="background:#16a34a; color:white; padding:16px 36px; font-size:17px; border-radius:14px; margin:0; display:inline-block;">🔍 Rechercher un professionnel</a>
    <div style="display:flex; flex-wrap:wrap; gap:18px; margin-top:22px; color:#475569; font-size:13px; font-weight:600;">
      <span style="background:#f1f5f9; border:1px solid #e2e8f0; color:#0f172a; padding:7px 14px; border-radius:99px;">🛡️ Profils vérifiés</span><span style="background:#f1f5f9; border:1px solid #e2e8f0; color:#0f172a; padding:7px 14px; border-radius:99px;">⭐ Avis clients</span><span style="background:#f1f5f9; border:1px solid #e2e8f0; color:#0f172a; padding:7px 14px; border-radius:99px;">📞 Contact direct</span>
    </div>
  </div>
  <div style="flex: 1 1 320px; position: relative; min-height: 340px;">
    <img src="https://res.cloudinary.com/gxm35ndf/image/upload/f_auto,q_auto,w_600/v1793214672/ali-mkumbwa-PxlKOcj0a3Q-unsplash_1.jpg" alt="Professionnel au travail" style="width: 85%; height: 300px; object-fit: cover; border-radius: 24px; margin-left: auto; display: block; border: 4px solid #e2e8f0;">
    <img src="https://res.cloudinary.com/gxm35ndf/image/upload/f_auto,q_auto,w_500/v1793214724/ali-mkumbwa-1SAFRlUY0lk-unsplash.jpg" alt="Artisan" style="width: 52%; height: 200px; object-fit: cover; border-radius: 20px; position: absolute; bottom: 0; left: 0; border: 4px solid white; box-shadow: 0 12px 28px rgba(0,0,0,0.3);">
  </div>
</div>

<a href="/direct" style="display:flex; align-items:center; justify-content:center; gap:10px; max-width:800px; margin:24px auto 0; padding:16px; background:#0f172a; color:#ffffff; border-radius:16px; text-decoration:none; font-weight:800;"><span style="width:12px; height:12px; border-radius:50%; background:#ef4444; display:inline-block; animation:tmPulse 1.4s infinite;"></span><span id="direct-radar">● Demandes en direct</span></a>
<style>@keyframes tmPulse{0%{box-shadow:0 0 0 0 rgba(239,68,68,.7)}70%{box-shadow:0 0 0 10px rgba(239,68,68,0)}100%{box-shadow:0 0 0 0 rgba(239,68,68,0)}}</style>
<script>(function(){function u(){fetch('/api/direct/feed?count=1',{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){var e=document.getElementById('direct-radar');if(e)e.textContent=d.count+' demande'+(d.count>1?'s':'')+' en direct';}).catch(function(){});}u();setInterval(u,60000);})();</script>
<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 16px; max-width: 800px; margin: 36px auto;">
  <a href="/devenir-professionnel" style="background: #1e3a8a; color: #ffffff; padding: 22px; border-radius: 18px; text-decoration: none; text-align: center; font-weight: 700; border: 1px solid #1e3a8a; box-shadow: 0 8px 20px -10px rgba(30,64,175,0.25);">👤 Devenir professionnel<br><span style="font-size:12px; color:#e0e7ff; font-weight:500;">Gagnez en visibilité</span></a>
  <a href="/emplois" style="background: #047857; color: #ffffff; padding: 22px; border-radius: 18px; text-decoration: none; text-align: center; font-weight: 700; border: 1px solid #047857; box-shadow: 0 8px 20px -10px rgba(16,185,129,0.3);">💼 Offres d'emploi<br><span style="font-size:12px; color:#d1fae5; font-weight:500;">Trouvez votre prochain poste</span></a>
</div>

        <div class="alert alert-animated" style="text-align: center;"><strong>⚠️ ATTENTION :</strong> Ne payez jamais un professionnel avant de l'avoir rencontré.</div>
        <h2 style="text-align: center; margin: 40px 0 20px 0;">Derniers professionnels inscrits</h2>
        <div class="pros-grid">${prosCards}</div>
        ${renderPagination(currentPage, totalPages, "/")}
      `;
      res.send(page("Accueil", content, proConnected));
    } catch (error) { res.status(500).send(page("Erreur", "<h2>Une erreur technique est survenue.</h2>", null)); }
  });

  router.get("/api/suggest", async (req, res) => {
  const f = String(req.query.f || "");
  const col = { profession: "profession", city: "city", neighborhood: "neighborhood" }[f];
  const q = String(req.query.q || "").trim().slice(0, 40);
  if (!col || q.length < 3) return res.json([]);
  const norm = s => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const nq = norm(q);
  let found = [];
  try {
    const r = await pool.query(
      `SELECT DISTINCT INITCAP(TRIM(${col})) AS v FROM professional_applications WHERE status = 'approved' AND ${col} ILIKE $1 LIMIT 20`,
      [q.replace(/[%_\\]/g, "") + "%"]
    );
    found = r.rows.map(x => x.v).filter(Boolean);
  } catch (e) { console.error("Erreur suggestions:", e.message); }
  let known = [];
  if (f === "city") known = Object.keys(QUARTIERS_BENIN);
  if (f === "neighborhood") known = Object.values(QUARTIERS_BENIN).flat();
  const seen = new Set();
  const out = [];
  for (const v of [...found, ...known.filter(k => norm(k).startsWith(nq))]) {
    const key = norm(v);
    if (!seen.has(key)) { seen.add(key); out.push(v); }
  }
  res.json(out.sort((a, b) => a.localeCompare(b, "fr")).slice(0, 10));
});
  // 2. PAGE DE RECHERCHE
  router.get("/recherche", async (req, res) => {
    try {
      const proConnected = await getConnectedPro(req);
      const visitorId = getOrCreateVisitorId(req, res);
      const profession = String(req.query.profession || "").trim().slice(0, 150);
      const city = String(req.query.city || "").trim().slice(0, 100);
      const category = String(req.query.category || "").trim().slice(0, 100);
      const neighborhood = String(req.query.neighborhood || "").trim().slice(0, 150);
      const sort = String(req.query.sort || "pertinence").trim();
      const hasLat = req.query.lat !== "" && req.query.lat != null; const hasLng = req.query.lng !== "" && req.query.lng != null;
      const lat = hasLat ? Number(req.query.lat) : NaN; const lng = hasLng ? Number(req.query.lng) : NaN;
      const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
      const isSearching = profession !== "" || city !== "" || category !== "" || neighborhood !== "" || (sort === "distance" && hasCoords);      
      const currentPage = Math.max(1, parseInt(req.query.page) || 1); const limit = 12; const offset = (currentPage - 1) * limit;
      let result = { rows: [] }; let totalPros = 0; let totalPages = 0; let prosSection = ""; let paginationHtml = ""; let agencesSearchHtml = "";

      if (isSearching) {
        let whereClause = ` WHERE p.status = 'approved' AND (p.subscription_status IS NULL OR p.subscription_status = 'active') AND (p.subscription_expires_at IS NULL OR p.subscription_expires_at > NOW())`;
        const values = [];
        if (profession) whereClause += addTextFilter(profession, ["p.profession", "p.company_name", "p.full_name", "p.profession_category", "p.service_description"], values);
        if (city) { values.push(`%${fold(city)}%`); whereClause += ` AND ${foldSql("p.city")} LIKE $${values.length}`; }
if (neighborhood) { values.push(`%${fold(neighborhood)}%`); whereClause += ` AND ${foldSql("p.neighborhood")} LIKE $${values.length}`; }
        if (category) { values.push(category); whereClause += ` AND (p.profession_category = $${values.length} OR p.profession IN (SELECT name FROM professions WHERE category = $${values.length}))`; }

        const countResult = await pool.query(`SELECT COUNT(*) FROM professional_applications p ${whereClause}`, values);
        totalPros = parseInt(countResult.rows[0].count); totalPages = Math.ceil(totalPros / limit);

        // Ordre aléatoire propre à chaque visiteur, stable le temps d'une heure pour que la pagination reste cohérente
        const shuffleSeed = crypto.createHash("md5").update(String(visitorId) + ":" + Math.floor(Date.now() / 3600000)).digest("hex");
        let orderBy = `md5(p.id::text || '${shuffleSeed}')`;
        if (sort === "rating") orderBy = "avg_rating DESC, reviews_count DESC, p.created_at DESC";
        else if (sort === "distance" && hasCoords) orderBy = `(6371 * acos(LEAST(1, cos(radians(${lat})) * cos(radians(p.latitude)) * cos(radians(p.longitude) - radians(${lng})) + sin(radians(${lat})) * sin(radians(p.latitude))))) ASC NULLS LAST`;

        const queryValues = [...values, visitorId, limit, offset];
        const query = `SELECT p.id, p.full_name, p.company_name, p.phone, p.phone_public, p.city, p.profession, p.service_description, p.latitude, p.longitude, p.kyc_verified, EXISTS(SELECT 1 FROM promotions pr WHERE pr.pro_id = p.id AND pr.status = 'active' AND pr.end_date > NOW()) AS has_promo, (SELECT COUNT(*) FROM reviews r WHERE r.pro_id = p.id AND r.status = 'approved') AS reviews_count, (SELECT COALESCE(AVG(rating), 0) FROM reviews r WHERE r.pro_id = p.id AND r.status = 'approved') AS avg_rating, EXISTS(SELECT 1 FROM client_favorites cf WHERE cf.pro_id = p.id AND cf.visitor_id = $${queryValues.length - 2}) AS is_favorite FROM professional_applications p ${whereClause} ORDER BY ${orderBy} LIMIT $${queryValues.length - 1} OFFSET $${queryValues.length}`;
        result = await pool.query(query, queryValues);
        
        let agenceQuery = `SELECT a.id, a.name, a.address, p.company_name AS parent_name FROM agencies a JOIN professional_applications p ON a.parent_pro_id = p.id WHERE a.status = 'approved' AND (a.closed_at IS NULL OR a.closed_visible_until > NOW())`;
        let agenceValues = [];
        if (profession) agenceQuery += addTextFilter(profession, ["a.name", "p.profession", "p.company_name"], agenceValues);
        if (city) { agenceValues.push(`%${city}%`); agenceQuery += ` AND a.address ILIKE $${agenceValues.length}`; }
        agenceQuery += ` LIMIT 3`;
        const agencesSearch = await pool.query(agenceQuery, agenceValues);
        
        if (agencesSearch.rows.length > 0) {
          agencesSearchHtml = `<h2 style="text-align: center; margin: 30px 0 20px 0;">🏢 Agences correspondantes</h2><div class="pros-grid" style="margin-bottom: 40px;">${agencesSearch.rows.map(ag => `<article class="pro-card" style="border-left: 4px solid #8b5cf6;"><div class="pro-name">${escapeHtml(ag.name)}</div><div class="pro-meta" style="color: #8b5cf6;">Réseau : ${escapeHtml(ag.parent_name)}</div><div class="pro-meta">📍 ${escapeHtml(ag.address)}</div><div class="pro-actions" style="margin-top:10px;"><a href="/agence/${ag.id}" class="button" style="grid-column: span 2; background:#8b5cf6; color:white;">Voir l'agence</a></div></article>`).join("")}</div>`;
        }

        prosSection = `<div class="pros-grid" id="pros-grid">${result.rows.map(person => `
  <article class="pro-card" style="position:relative;">
    
    ${person.has_promo ? `<a href="/promotions" style="position:absolute; top:10px; left:10px; background:#ef4444; color:white; padding:4px 8px; border-radius:6px; font-size:11px; font-weight:bold; text-decoration:none; z-index:2; box-shadow:0 2px 4px rgba(0,0,0,0.2);">🔥 PROMO</a>` : ""}
    
    <div class="pro-name" style="display:flex; align-items:center; flex-wrap:wrap; gap:6px;">
      <span>${escapeHtml(getDisplayName(person))}</span>
    </div>
    <div class="pro-meta" style="color:#2563eb;">${escapeHtml(person.profession)}</div>
    <div class="pro-meta">📍 ${escapeHtml(person.city)}</div>
    ${hasCoords && person.latitude != null && person.longitude != null ? `<div style="display:inline-block; margin:4px 0; background:#dbeafe; color:#1e3a8a; font-weight:700; font-size:12px; padding:3px 10px; border-radius:999px;">📏 à ${formatDistanceKm(lat, lng, Number(person.latitude), Number(person.longitude))}</div>` : ""}
    <div class="pro-actions" style="margin-top:10px;">
      <a href="/pro/${person.id}" class="button" style="grid-column: span 2; background:#ffffff; color:#1e3a8a; border:2px solid #1e3a8a;">Voir le profil</a>
    </div>
  </article>
`).join("")}</div>`;
        paginationHtml = renderPagination(currentPage, totalPages, "/recherche", { profession, city, category, neighborhood, sort, ...(hasCoords ? { lat, lng } : {}) });
      }

      const content = `
        <h1 style="text-align: center;">Rechercher un professionnel</h1>
        <section class="card" style="max-width: 900px; margin: 0 auto 30px auto; background: #f8fafc;">
          <form action="/recherche" method="GET" style="display: flex; flex-wrap: wrap; gap: 12px;">
            <input name="profession" data-suggest="profession" autocomplete="off" value="${escapeHtml(profession)}" placeholder="Métiers ou nom..." style="flex: 1 1 200px; margin: 0; padding: 16px; border-radius: 12px;">
            <input name="city" data-suggest="city" autocomplete="off" value="${escapeHtml(city)}" placeholder="Villes..." style="flex: 1 1 200px; margin: 0; padding: 16px; border-radius: 12px;">
            <input name="neighborhood" data-suggest="neighborhood" autocomplete="off" value="${escapeHtml(neighborhood)}" placeholder="Quartier..." style="flex: 1 1 200px; margin: 0; padding: 16px; border-radius: 12px;">
            <select name="sort" id="sort-select" style="flex: 0 0 150px; margin: 0; padding: 16px; border-radius: 12px;">
              <option value="pertinence" ${sort === 'pertinence' ? 'selected' : ''}>Plus récents</option>
              <option value="rating" ${sort === 'rating' ? 'selected' : ''}>Mieux notés</option>
              <option value="distance" ${sort === 'distance' ? 'selected' : ''}>Plus proches</option>
            </select>
            <button type="button" onclick="useMyPosition()" class="button secondary" style="flex: 0 0 170px; margin: 0; padding: 16px; border-radius: 12px;">📍 Autour de moi</button>
            <button type="submit" style="flex: 0 0 120px; border-radius: 12px; padding: 16px; margin: 0; background: #f59e0b; font-weight: 800; color: white;">🔍 Filtrer</button>
            <input type="hidden" name="lat" id="lat-input" value="${hasCoords ? lat : ""}"><input type="hidden" name="lng" id="lng-input" value="${hasCoords ? lng : ""}">
          </form>
        </section>
        ${totalPros === 0 && !agencesSearchHtml ? `<div class="card" style="text-align:center; padding:48px 24px;"><div style="font-size:44px;">🔎</div><h3 style="margin:12px 0 6px;">Aucun professionnel trouvé</h3><p style="color:#64748b; margin-bottom:18px;">Essayez un autre métier, une autre ville, ou retirez un filtre.</p><a href="/recherche" class="button">Réinitialiser la recherche</a></div>` : prosSection}
        <script>
          function useMyPosition() {
            if (!navigator.geolocation) { alert("Non disponible."); return; }
            navigator.geolocation.getCurrentPosition(function (position) {
              document.getElementById('lat-input').value = position.coords.latitude; document.getElementById('lng-input').value = position.coords.longitude; document.getElementById('sort-select').value = 'distance';
              document.querySelector('form[action="/recherche"]').submit();
            }, function () { alert("Impossible de vous localiser."); });
          }
        </script>
      `;
      res.send(page("Recherche", content, proConnected));
    } catch (error) { res.status(500).send(page("Erreur", "<h2>Erreur technique</h2>", null)); }
  });

  // ==========================================
  // 3. PAGE PROFIL PUBLIC (avec SQL optimisé)
  // ==========================================
  router.get("/pro/:id", async (req, res) => { 
    try {
      const proConnected = await getConnectedPro(req); const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) return res.redirect(303, "/");
      const visitorId = getOrCreateVisitorId(req, res);
      pool.query(`INSERT INTO pro_stats (pro_id, date, views) VALUES ($1, CURRENT_DATE, 1) ON CONFLICT (pro_id, date) DO UPDATE SET views = pro_stats.views + 1`, [id]).catch(() => {});

      // ✅ 1 seule requête pour le pro
      const result = await pool.query(`SELECT p.*, (SELECT COUNT(*) FROM reviews r WHERE r.pro_id = p.id AND r.status = 'approved') AS reviews_count, (SELECT COALESCE(AVG(rating), 0) FROM reviews r WHERE r.pro_id = p.id AND r.status = 'approved') AS avg_rating, EXISTS(SELECT 1 FROM client_favorites cf WHERE cf.pro_id = p.id AND cf.visitor_id = $2) AS is_favorite FROM professional_applications p WHERE p.id = $1 AND p.status = 'approved' AND (p.subscription_status IS NULL OR p.subscription_status = 'active') AND (p.subscription_expires_at IS NULL OR p.subscription_expires_at > NOW())`, [id, visitorId]);
      if (!result.rows.length) return res.redirect(303, "/");
      const person = result.rows[0];
      const displayName = getDisplayName(person);

      // ✅ 1 seule requête pour les agences (au lieu de 2)
      const agenciesList = (await pool.query(`SELECT * FROM agencies WHERE parent_pro_id = $1 AND status = 'approved' AND (closed_at IS NULL OR closed_visible_until > NOW())`, [person.id])).rows;
      const activeAgencyPromos = agenciesList.length ? (await pool.query(`SELECT agency_id, all_agencies FROM promotions WHERE pro_id = $1 AND status = 'active' AND end_date > NOW()`, [person.id])).rows : [];
      const agencyHasPromo = (agId) => activeAgencyPromos.some(pr => pr.all_agencies || pr.agency_id === agId);

      // ✅ Profils similaires : ORDER BY created_at (plus léger que RANDOM)
      const similarResult = await pool.query(`SELECT p.id, p.full_name, p.company_name, p.city, p.profession, (SELECT COALESCE(AVG(rating), 0) FROM reviews r WHERE r.pro_id = p.id AND r.status = 'approved') as avg_rating FROM professional_applications p WHERE p.status = 'approved' AND (p.subscription_status IS NULL OR p.subscription_status = 'active') AND (p.subscription_expires_at IS NULL OR p.subscription_expires_at > NOW()) AND p.id != $1 AND (p.city = $2 OR p.profession = $3) ORDER BY p.created_at DESC LIMIT 3`, [id, person.city, person.profession]);
      const similarHtml = similarResult.rows.map(sim => `<a href="/pro/${sim.id}" class="card" style="display:block; padding:16px; text-decoration:none; margin-bottom:10px; border-left:4px solid #2563eb;"><div style="font-weight:700; color:#111827;">${escapeHtml(sim.company_name || sim.full_name)}</div><div style="font-size:13px; color:#6b7280;">${escapeHtml(sim.profession)} à ${escapeHtml(sim.city)} • ${Number(sim.avg_rating).toFixed(1)} ⭐</div></a>`).join("");

      let rawPhone = (person.phone || "").replace(/\D/g, ""); 
      if (rawPhone.startsWith("00229")) rawPhone = rawPhone.substring(5); 
      if (rawPhone.startsWith("229")) rawPhone = rawPhone.substring(3);
      const phoneClean = rawPhone;

      let rawWa = (person.whatsapp_number || person.phone || "").replace(/\D/g, "");
      if (rawWa.startsWith("00229")) rawWa = rawWa.substring(5);
      if (rawWa.startsWith("229")) rawWa = rawWa.substring(3);
      const whatsappNumber = /^\d{8,10}$/.test(rawWa) ? "229" + rawWa : null;

      const isOnLeave = person.unavailable_until && new Date(person.unavailable_until) > new Date();
      const isOpen = isProOpenNow(person.horaires_json);
      const openStatusBadge = person.horaires_json
        ? (isOpen
          ? `<div style="margin-bottom: 16px;"><span class="badge" style="background:#047857; color:#fff; font-size: 15px; font-weight:700; padding: 8px 18px;">🟢 Ouvert</span></div>`
          : `<div style="margin-bottom: 16px;"><span class="badge" style="background:#b91c1c; color:#fff; font-size: 15px; font-weight:700; padding: 8px 18px;">🔴 Fermé</span></div>`)
        : "";

      let contactButtons = "";
      if (isOnLeave) {
        contactButtons = `
          <div class="alert alert-warning" style="text-align:center; border: 2px dashed #f59e0b; background:#fffbeb; padding: 20px; border-radius: 12px; margin-top: 16px;">
            <h3 style="color:#b45309; margin-bottom: 8px;">🌴 En congés actuellement</h3>
            <p style="color:#92400e; font-size:14px; margin:0;">Ce professionnel est absent et sera de retour le <strong>${new Date(person.unavailable_until).toLocaleDateString("fr-FR")}</strong>.</p>
          </div>
        `;
      } else {
        contactButtons = person.phone_public && phoneClean ? `<div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-top:16px;"><a class="button" href="tel:+229${escapeHtml(phoneClean)}" onclick="fetch('/api/track/${person.id}/phone', {method:'POST', keepalive:true})" style="margin:0; background: #1e3a8a; color: #ffffff; font-size: 16px;">📞 Appeler</a>${whatsappNumber ? `<a class="button whatsapp" href="https://wa.me/${whatsappNumber}?text=${waInfoText(person, person.city + (person.neighborhood ? "/" + person.neighborhood : ""))}" onclick="fetch('/api/track/${person.id}/wa', {method:'POST', keepalive:true})" target="_blank" style="margin:0; font-size: 16px;">💬 WhatsApp</a>` : `<a class="button" href="/contact?pro=${person.id}" style="margin:0; font-size:16px; background:#1e3a8a; color:#ffffff;">📩 Contacter</a>`}</div>` : `<div class="alert alert-info">Ce professionnel a choisi de ne pas afficher son numéro.</div><div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;"><a class="button" href="/contact?pro=${person.id}" style="margin:0; background: #1e3a8a; color: #ffffff;">📩 Contacter</a></div>`;
      }
      
      let horairesHtml = "";
      if (person.horaires_json) {
        let h = {}; try { h = JSON.parse(person.horaires_json); } catch (e) { h = {}; }
        const jours = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
        let rows = "";
        jours.forEach(j => {
          if (h[j]) rows += `<div style="display:flex; justify-content:space-between; font-size:13px; border-bottom:1px solid #e5e7eb; padding:4px 0;"><span style="text-transform:capitalize;">${j}</span><span style="font-weight:600;">${h[j].o} - ${h[j].f}</span></div>`;
          else rows += `<div style="display:flex; justify-content:space-between; font-size:13px; border-bottom:1px solid #e5e7eb; padding:4px 0;"><span style="text-transform:capitalize;">${j}</span><span style="color:#ef4444; font-weight:600;">Fermé</span></div>`;
        });
        horairesHtml = `<div style="margin-top:12px; background:white; padding:12px; border-radius:8px;">${rows}</div>`;
      }

      const galerieData = [1,2,3,4,5].map(n => ({ url: person["photo_galerie_" + n], desc: person["photo_galerie_" + n + "_desc"], name: person["photo_galerie_" + n + "_name"], price: person["photo_galerie_" + n + "_price"] })).filter(item => item.url || item.name);
      let galerieHtml = galerieData.length > 0 ? `<div class="card"><h2>🛍️ Catalogue</h2><div style="display:grid; grid-template-columns:repeat(auto-fill,minmax(170px,1fr)); gap:14px;">${galerieData.map(item => `<div style="background:#fff; border:1px solid #e2e8f0; border-radius:14px; overflow:hidden; box-shadow:0 2px 8px rgba(15,23,42,.06);">${item.url ? `<img src="${escapeHtml(opt(item.url, 400))}" data-full="${escapeHtml(item.url)}" loading="lazy" onclick="zoomImage(this.dataset.full)" alt="${escapeHtml(item.name || "Produit")}" style="width:100%; height:150px; object-fit:cover; cursor:zoom-in; display:block;">` : ""}<div style="padding:12px;">${item.name ? `<div style="font-weight:700; color:#0f172a; font-size:15px;">${escapeHtml(item.name)}</div>` : ""}${item.desc ? `<p style="font-size:13px; color:#475569; margin:6px 0 0; line-height:1.4;">${escapeHtml(item.desc)}</p>` : ""}${item.price != null ? `<div style="margin-top:10px; display:inline-block; background:#1e3a8a; color:#fff; font-weight:700; font-size:14px; padding:5px 12px; border-radius:999px;">${Number(item.price).toLocaleString("fr-FR")} FCFA</div>` : ""}</div></div>`).join("")}</div></div>` : "";
        const content = `
      <div style="max-width: 800px; margin: 0 auto;">
          <div class="card" style="padding: 32px 24px; position:relative; text-align:center;">
  ${person.photo_activite_url ? `<style>.tm-act{display:block;margin:0 auto 16px;} @media(min-width:768px){.tm-act{float:left;margin:0 20px 10px 0;}}</style><img class="tm-act" src="${escapeHtml(opt(person.photo_activite_url, 300))}" data-full="${escapeHtml(person.photo_activite_url)}" loading="lazy" onclick="zoomImage(this.dataset.full)" alt="Photo d'activité" style="width:130px;height:130px;object-fit:cover;border-radius:16px;cursor:zoom-in;">` : ""}
  <div style="margin-bottom:12px;">
              <a href="#" id="fav-btn-${person.id}" onclick="handleFavorite(event, ${person.id}, ${person.is_favorite})" class="button secondary" style="padding:8px 16px;">
                ${person.is_favorite ? '❤️ Retirer des favoris' : '🤍 Ajouter aux favoris'}
              </a>
            </div>
            ${openStatusBadge}
            <h1 style="color: #111827; font-size: 28px; margin-bottom: 6px;">${escapeHtml(displayName)} ${renderKycBadge(person, "lg")}</h1>
            <div style="color: #2563eb; font-size: 16px; font-weight: 700; text-transform: uppercase;">${escapeHtml(person.profession)}</div>
            <div style="color: #6b7280; margin-top: 8px;">📍 ${escapeHtml(person.city)}${person.neighborhood ? ` - ${escapeHtml(person.neighborhood)}` : ""}</div>
            <div style="font-size: 22px; color: #f59e0b; margin-top: 12px;">${renderStars(Number(person.avg_rating || 0))} <span style="font-size:15px; color:#6b7280;">(${person.reviews_count} avis)</span></div>
          </div>
          
          <div class="card">
            <h2>À propos</h2>
            <p style="white-space: pre-line;">${escapeHtml(person.service_description)}</p>
            ${person.type_lieu === 'fixe' ? `<div style="margin-top: 24px; background: #eff6ff; padding: 20px; border-radius: 12px;"><h3 style="font-size: 16px; margin-bottom: 8px; color: #1e3a8a;">📍 Localisation</h3><p>${person.adresse_exacte ? escapeHtml(person.adresse_exacte) : "Non spécifiée"}</p>${horairesHtml}${person.latitude && person.longitude ? `<a href="https://www.google.com/maps/search/?api=1&query=${escapeHtml(String(person.latitude))},${escapeHtml(String(person.longitude))}" target="_blank" class="button" style="background: #2563eb; width: 100%; border-radius: 8px; margin-top:12px;">🗺️ Voir l'itinéraire</a>` : ""}</div>` : ""}
            <div class="tm-contact" style="margin-top: 24px;">${contactButtons}</div>
            <div style="text-align: center; margin-top: 16px;">
              <button onclick="partagerProfil('${escapeHtml(displayName)}', '${escapeHtml(person.profession)}', '${escapeHtml(person.city)}', '${APP_URL}/pro/${person.id}')" style="display:inline-flex; align-items:center; background:#f3f4f6; color:#374151; border:1px solid #d1d5db; padding:10px 24px; border-radius:30px; text-decoration:none; font-weight:bold; font-size:14px; cursor:pointer; margin:0;">
                📤 Partager ce profil
              </button>
            </div>
            <div style="text-align:center; margin-top:18px; padding:16px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px;">
              <div style="font-weight:700; color:#1e3a8a; margin-bottom:8px;">📱 Scannez pour ouvrir ce profil</div>
              <img src="/pro/${person.id}/qr.png" alt="QR code du profil" width="160" height="160" loading="lazy" style="border-radius:8px; background:#fff; padding:6px;">
            </div>

            ${agenciesList.length > 0 ? `
            <div class="card" id="section-agences" style="margin-top:20px;">
              <h2 style="font-size:20px; margin-bottom:16px;">📍 Agences de ce professionnel</h2>
              <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap:12px;">
              ${agenciesList.map(ag => `
                  <a href="/agence/${ag.id}" style="display:block; background:#f8fafc; padding:16px; border-radius:12px; border:1px solid #e2e8f0; text-decoration:none; transition:all 0.2s;" onmouseover="this.style.borderColor='#3b82f6'; this.style.background='#eff6ff'" onmouseout="this.style.borderColor='#e2e8f0'; this.style.background='#f8fafc'">
                    <div style="margin-bottom:6px;"><span style="background:${ag.kind === "metier" ? "#be185d" : "#0f766e"}; color:#fff; font-size:11px; font-weight:700; padding:3px 8px; border-radius:999px;">${ag.kind === "metier" ? "🛠️ Métier" : "🏢 Agence"}</span>${agencyHasPromo(ag.id) ? ` <span style="background:#047857; color:#fff; font-size:11px; font-weight:700; padding:3px 8px; border-radius:999px;">🔥 Promo</span>` : ""}</div>
                    <div style="font-weight:700; color:#1e293b; font-size:14px; margin-bottom:4px;">${escapeHtml(ag.name)}</div>
                    <div style="font-size:12px; color:#64748b; margin-bottom:8px;">📍 ${escapeHtml(ag.address)}</div>
                    <div style="font-size:12px; color:#2563eb; font-weight:600;">Voir l'agence →</div>
                  </a>
                `).join("")}
              </div>
            </div>
            ` : ""}
            
            <script>
              function partagerProfil(nom, metier, ville, lien) {
                const texte = 'Salut ! Regarde ce professionnel sur TrouveMoi : ' + nom + ' (' + metier + ') à ' + ville + '. Voici son profil : ' + lien;
                if (navigator.share) {
                  navigator.share({ title: 'TrouveMoi - ' + nom, text: texte, url: lien }).catch((error) => console.log('Erreur de partage', error));
                } else {
                  const u = encodeURIComponent(lien), t = encodeURIComponent(texte);
                  const a = 'display:block; color:#fff; padding:10px; border-radius:8px; text-decoration:none; font-weight:700; margin-bottom:8px;';
                  Swal.fire({ title: 'Partager ce profil', showConfirmButton: false, showCloseButton: true,
                    html: '<a target="_blank" rel="noopener" href="https://wa.me/?text=' + t + '" style="' + a + 'background:#25d366;">WhatsApp</a><a target="_blank" rel="noopener" href="https://www.facebook.com/sharer/sharer.php?u=' + u + '" style="' + a + 'background:#1877f2;">Facebook</a><a target="_blank" rel="noopener" href="https://twitter.com/intent/tweet?text=' + t + '" style="' + a + 'background:#111827;">X</a><a target="_blank" rel="noopener" href="https://t.me/share/url?url=' + u + '&text=' + t + '" style="' + a + 'background:#229ed9;">Telegram</a><a href="sms:?body=' + t + '" style="' + a + 'background:#475569;">SMS</a><button type="button" id="copy-link-btn" style="' + a + 'background:#64748b; border:none; width:100%; cursor:pointer;">Copier le lien</button>',
                    didOpen: () => { document.getElementById('copy-link-btn').onclick = () => navigator.clipboard.writeText(lien).then(() => Swal.fire({ icon: 'success', title: 'Lien copié', timer: 1300, showConfirmButton: false })); } });
                }
              }
              async function handleFavorite(e, id, isFav) {
                e.preventDefault();
                const btn = document.getElementById('fav-btn-' + id);
                if (isFav) { btn.innerHTML = '🤍 Ajouter aux favoris'; } else { btn.innerHTML = '❤️ Retirer des favoris'; }
                try {
                    const res = await fetch('/api/favorite/' + id, { method: 'POST' });
                    const data = await res.json();
                    if (!data.ok) { btn.innerHTML = isFav ? '❤️ Retirer des favoris' : '🤍 Ajouter aux favoris'; }
                } catch(err) { btn.innerHTML = isFav ? '❤️ Retirer des favoris' : '🤍 Ajouter aux favoris'; }
              }
            </script>
          </div>

          ${galerieHtml}

          <div class="card" style="background: #f9fafb;">
            <h2>Avis des clients (${person.reviews_count})</h2>
            ${Number(person.reviews_count) > 0 ? `<div class="alert alert-info">${renderStars(Number(person.avg_rating))} Note moyenne</div>` : `<p>Aucun avis pour le moment.</p>`}
            
            <div style="margin-top: 20px;">
              ${(await pool.query(`SELECT * FROM reviews WHERE pro_id = $1 AND status = 'approved' ORDER BY created_at DESC`, [person.id])).rows.map(r => `
                <div style="background: white; padding: 16px; border-radius: 12px; margin-bottom: 12px; border: 1px solid #e5e7eb;">
                  <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
                    <strong>${escapeHtml(r.author_name)}</strong>
                    <a href="/contact?report=${r.id}" style="font-size:11px; color:#ef4444; text-decoration:none; margin-left:10px; font-weight:bold;">🚩 Signaler</a>
                    <span style="color:#f59e0b;">${renderStars(r.rating)}</span>
                  </div>
                  <p style="font-size:14px; color:#4b5563; margin:0;">"${escapeHtml(r.comment || 'Pas de commentaire')}"</p>
                  
                  ${r.pro_reply ? `
                    <div style="background:#f0fdf4; border-left:4px solid #10b981; padding:10px; margin-top:12px; border-radius:4px;">
                      <strong style="color:#065f46; font-size:12px; text-transform:uppercase;">Réponse du professionnel :</strong>
                      <p style="font-size:14px; margin:4px 0 0 0; color:#374151;">${escapeHtml(r.pro_reply)}</p>
                    </div>
                  ` : ""}
                </div>
              `).join("")}
            </div>

            <a href="/pro/${person.id}/avis" class="button warning" style="width: 100%; margin-top: 10px;">⭐ Laisser un avis</a>
          </div>

          ${similarHtml ? `<div style="margin-top: 24px;"><h2>Vous aimerez aussi...</h2>${similarHtml}</div>` : ""}
          <div style="text-align:center; margin:28px 0 10px;">
            <a href="/contact?report=${person.id}" style="display:inline-block; padding:10px 22px; border:2px solid #b91c1c; color:#b91c1c; background:#fff; border-radius:999px; font-weight:700; font-size:14px; text-decoration:none;">🚩 Signaler ce professionnel</a>
          </div>
        </div>`;
        res.send(page(displayName, content, proConnected, { title: `${displayName} - ${person.profession}`, description: `${displayName}, ${person.profession} à ${person.city}. Consultez le profil, les avis et contactez ce professionnel vérifié sur TrouveMoi.` }));
    } catch (error) { res.status(500).send(page("Erreur", "<h2>Erreur.</h2>", null)); }
  });

  // ==========================================
  // 4. PAGE AGENCE PUBLIQUE
  // ==========================================
  router.get("/agence/:id", async (req, res) => {
    try {
      const proConnected = await getConnectedPro(req); const id = Number(req.params.id); 
      if (!Number.isSafeInteger(id) || id < 1) return res.redirect(303, "/");
      
      const result = await pool.query(`SELECT a.*, p.full_name, p.company_name, p.phone AS parent_phone, p.whatsapp_number AS parent_wa, p.phone_public, p.kyc_verified, p.profession FROM agencies a JOIN professional_applications p ON a.parent_pro_id = p.id WHERE a.id = $1 AND a.status = 'approved' AND (a.closed_at IS NULL OR a.closed_visible_until > NOW()) AND (p.subscription_status IS NULL OR p.subscription_status = 'active') AND (p.subscription_expires_at IS NULL OR p.subscription_expires_at > NOW())`, [id]);
      if (!result.rows.length) return res.redirect(303, "/");
      const agency = result.rows[0]; const parentName = getDisplayName(agency);

      const isAgencyOnLeave = agency.unavailable_until && new Date(agency.unavailable_until) > new Date();
      
      const displayPhone = agency.phone || agency.parent_phone; const displayWa = agency.whatsapp_number || agency.parent_wa;
      let contactButtons = "";
      
      if (agency.phone_public && displayPhone) {
        const cleanPhone = displayPhone.replace(/\D/g, "").replace(/^(?:00229|229)/, ""); const cleanWa = displayWa ? displayWa.replace(/\D/g, "").replace(/^(?:00229|229)/, "") : "";
        const waNumber = /^\d{8,10}$/.test(cleanWa) ? "229" + cleanWa : null;
        contactButtons = `<div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 16px;">
          <a class="button" href="tel:+229${escapeHtml(cleanPhone)}" onclick="fetch('/api/track-agency/${agency.id}/phone', {method:'POST', keepalive:true})" style="margin: 0; background: #1e3a8a; color: #ffffff;">📞 Appeler</a>
          ${waNumber ? `<a class="button whatsapp" href="https://wa.me/${waNumber}?text=${waInfoText(agency, agency.address || agency.name)}" onclick="fetch('/api/track-agency/${agency.id}/wa', {method:'POST', keepalive:true})" target="_blank" style="margin: 0;">💬 WhatsApp</a>` : ""}
        </div>`;
      }

      pool.query(`INSERT INTO agency_stats (agency_id, date, views, last_visitor_id) VALUES ($1, CURRENT_DATE, 1, $2) ON CONFLICT (agency_id, date) DO UPDATE SET views = CASE WHEN agency_stats.last_visitor_id = $2 THEN agency_stats.views ELSE agency_stats.views + 1 END, last_visitor_id = $2`, [id, getOrCreateVisitorId(req, res)]).catch(() => {});

      let horairesHtml = "";
      if (agency.horaires_json) {
        try {
          const h = JSON.parse(agency.horaires_json);
          const jours = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
          let rows = "";
          jours.forEach(j => {
            if (h[j]) rows += `<div style="display:flex; justify-content:space-between; font-size:13px; border-bottom:1px solid #e5e7eb; padding:6px 0;"><span style="text-transform:capitalize;">${j}</span><span style="font-weight:600;">${h[j].o} - ${h[j].f}</span></div>`;
            else rows += `<div style="display:flex; justify-content:space-between; font-size:13px; border-bottom:1px solid #e5e7eb; padding:6px 0;"><span style="text-transform:capitalize;">${j}</span><span style="color:#ef4444; font-weight:600;">Fermé</span></div>`;
          });
          horairesHtml = `<div style="margin-top:16px; background:white; padding:16px; border-radius:12px; border:1px solid #e2e8f0; text-align:left;"><h3 style="font-size:14px; color:#1e40af; margin-bottom:8px;">🕒 Horaires d'ouverture</h3>${rows}</div>`;
        } catch(e) {}
      }

      const isMetier = agency.kind === "metier";
      let agencyCatalog = []; try { agencyCatalog = JSON.parse(agency.catalog_json || "[]") || []; } catch (e) { agencyCatalog = []; }
      const catalogHtml = agencyCatalog.length ? `<div class="card"><h2>🛍️ Catalogue</h2><div style="display:grid; grid-template-columns:repeat(auto-fill,minmax(200px,1fr)); gap:14px;">${agencyCatalog.map(pr => `<div style="border:1px solid #e2e8f0; border-radius:12px; overflow:hidden; background:#fff;">${pr.photo ? `<img src="${escapeHtml(opt(pr.photo, 400))}" loading="lazy" style="width:100%; height:140px; object-fit:cover;">` : ""}<div style="padding:12px;"><div style="font-weight:800; color:#1e293b;">${escapeHtml(pr.name)}</div>${pr.desc ? `<div style="font-size:13px; color:#64748b; margin:4px 0;">${escapeHtml(pr.desc)}</div>` : ""}<span style="display:inline-block; background:#1e3a8a; color:#fff; padding:4px 10px; border-radius:999px; font-weight:800; font-size:13px;">${Number(pr.price || 0).toLocaleString("fr-FR")} FCFA</span></div></div>`).join("")}</div></div>` : "";
      const parentRev = await pool.query(`SELECT COUNT(*) AS n, COALESCE(AVG(rating), 0) AS avg FROM reviews WHERE pro_id = $1 AND status = 'approved'`, [agency.parent_pro_id]);
      const agencyPromos = await pool.query(`SELECT title, promo_price, old_price FROM promotions WHERE status = 'active' AND end_date > NOW() AND pro_id = $1 AND (all_agencies = TRUE OR agency_id = $2) ORDER BY end_date ASC LIMIT 3`, [agency.parent_pro_id, agency.id]);
      const promosHtml = agencyPromos.rows.length ? `<div class="card" style="border:2px solid #10b981;"><h2 style="color:#047857;">🔥 Promotions en cours</h2>${agencyPromos.rows.map(pr => `<div style="display:flex; justify-content:space-between; gap:10px; padding:8px 0; border-bottom:1px solid #e2e8f0;"><strong>${escapeHtml(pr.title)}</strong><span><s style="color:#ef4444;">${pr.old_price}</s> <strong style="color:#047857;">${pr.promo_price} FCFA</strong></span></div>`).join("")}</div>` : "";

      res.send(page(agency.name, `
        <div style="max-width: 800px; margin: 0 auto;">
          <div class="card" style="text-align:center;">
            ${agency.profile_photo ? `<img src="${escapeHtml(opt(agency.profile_photo, 200))}" style="width:96px; height:96px; object-fit:cover; border-radius:50%; border:3px solid ${isMetier ? "#be185d" : "#0f766e"};">` : ""}
            <div><span class="badge" style="background:${isMetier ? "#be185d" : "#0f766e"}; color:white;">${isMetier ? "🛠️ Métier" : "🏢 Agence"}${agency.profession ? " · " + escapeHtml(agency.profession) : ""}</span></div>
            <h1 style="margin-top:10px;">${escapeHtml(agency.name)} ${renderKycBadge(agency, "lg")}</h1>
            <div style="color:#334155; font-weight:700;">Exploité par <a href="/pro/${agency.parent_pro_id}" style="color:#1e3a8a;">${escapeHtml(parentName)}</a></div>
            ${agency.description ? `<p style="color:#475569; margin:12px 0 0; white-space:pre-line;">${escapeHtml(agency.description)}</p>` : ""}
            <div style="margin-top:10px; font-size:14px; color:#64748b;">${Number(parentRev.rows[0].n) > 0 ? renderStars(Number(parentRev.rows[0].avg)) + ` (${parentRev.rows[0].n} avis sur ${escapeHtml(parentName)}) · <a href="/pro/${agency.parent_pro_id}#avis">Voir les avis</a>` : "<strong style=\"color:#1f2937;\">Pas encore d'avis</strong>"}</div>
            
            ${isAgencyOnLeave ? `
              <div class="alert alert-warning" style="margin-top:20px; border:2px dashed #f59e0b; text-align:center;">
                <h3 style="color:#b45309; margin-bottom:5px;">🌴 Agence fermée temporairement</h3>
                <p style="color:#92400e; font-size:14px; margin:0;">Réouverture prévue le <strong>${new Date(agency.unavailable_until).toLocaleDateString("fr-FR")}</strong>.</p>
              </div>
            ` : ""}

            <div style="margin-top:20px; background:#eff6ff; padding:20px; border-radius:12px;">
              <p>📍 ${escapeHtml(agency.address)}</p>
              ${agency.latitude ? `<a href="https://www.google.com/maps/search/?api=1&query=${agency.latitude},${agency.longitude}" target="_blank" class="button" style="background:#2563eb; width:100%; margin-top:10px;">🗺️ Itinéraire</a>` : ""}
            </div>
            
          ${horairesHtml}
      ${contactButtons}
    </div>

    ${promosHtml}
    ${catalogHtml}
    ${[1,2,3].filter(n => agency["photo_" + n]).length ? `<div class="card"><h2>📸 Photos de l'agence</h2><div style="display:flex; flex-wrap:wrap; gap:10px; justify-content:center;">${[1,2,3].filter(n => agency["photo_" + n]).map(n => `<div style="text-align:center;"><img src="${escapeHtml(opt(agency["photo_" + n], 300))}" data-full="${escapeHtml(agency["photo_" + n])}" loading="lazy" onclick="zoomImage(this.dataset.full)" alt="Photo agence" style="width:110px; height:110px; object-fit:cover; border-radius:8px; cursor:zoom-in;">${agency["photo_" + n + "_desc"] ? `<p style="font-size:12px; margin-top:4px; max-width:110px;">${escapeHtml(agency["photo_" + n + "_desc"])}</p>` : ""}</div>`).join("")}</div></div>` : ""}

    <div style="text-align:center; margin-top:24px;">
      <a href="/pro/${agency.parent_pro_id}" class="button secondary">← Profil de ${escapeHtml(parentName)}</a>
    </div>
  </div>
`, proConnected, { title: agency.name }));
    } catch (e) { 
      res.status(500).send(page("Erreur", "<h2>Erreur.</h2>", null)); 
    }
  });

  // ==========================================
  // 5. PAGES STATIQUES
  // ==========================================
  router.get("/a-propos", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    res.send(page("À propos", `
      <section class="card" style="max-width: 800px; margin: 40px auto; padding: 40px; line-height: 1.8;">
        <h1 style="color: #1e3a8a; margin-bottom: 20px;">À propos de TrouveMoi</h1>
        <p style="margin-bottom: 15px;">TrouveMoi est la première plateforme béninoise de mise en relation directe entre les clients et les professionnels vérifiés de leur quartier. Notre mission est simple : valoriser le savoir-faire local tout en garantissant aux clients des prestations de qualité, en toute confiance.</p>
        <h2 style="color: #1e40af; margin-top: 30px; margin-bottom: 15px; font-size: 20px;">Comment ça marche pour les clients ?</h2>
        <p style="margin-bottom: 15px;">Trouver un professionnel n'a jamais été aussi simple. Un client se connecte, tape le métier recherché (ex: Plombier, Auto-école) et sa ville. Grâce à la géolocalisation, il voit instantanément les professionnels les plus proches. Il peut consulter leurs profils, leurs photos, leurs horaires et leurs avis, puis les contacter en un clic via Appeler ou WhatsApp. Ce service est entièrement gratuit pour les clients.</p>
        <h2 style="color: #1e40af; margin-top: 30px; margin-bottom: 15px; font-size: 20px;">Comment ça marche pour les professionnels ?</h2>
        <p style="margin-bottom: 15px;">Chaque professionnel passe par un processus d'inscription et de vérification d'identité (KYC) rigoureux. Une fois son dossier validé, il obtient un code Pro unique pour accéder à son espace personnel et gérer sa visibilité.</p>
        <h2 style="color: #1e40af; margin-top: 30px; margin-bottom: 15px; font-size: 20px;">Notre modèle économique</h2>
        <p style="margin-bottom: 15px;">Pour garantir la qualité et le fonctionnement de nos serveurs, la plateforme fonctionne avec un système d'abonnement :</p>
        <ul style="margin-left: 20px; margin-bottom: 15px; color: #4b5563;">
          <li><strong>Inscription unique :</strong> 1500 FCFA pour l'étude de dossier et la création du profil vérifié.</li>
          <li><strong>Période de grâce :</strong> Les 6 premiers mois sont offerts après la validation du dossier, pour permettre au professionnel de se faire connaître.</li>
          <li><strong>Abonnement mensuel :</strong> Après ces 6 mois, un abonnement de 600 FCFA par mois est requis pour maintenir le profil visible dans les recherches.</li>
        </ul>
        <p style="margin-bottom: 15px;">Si un professionnel ne renouvelle pas son abonnement, son profil n'est plus visible dans les résultats de recherche, mais ses données restent en sécurité sur la plateforme.</p>
        <h2 style="color: #1e40af; margin-top: 30px; margin-bottom: 15px; font-size: 20px;">La confiance au cœur du système</h2>
        <p style="margin-bottom: 15px;">La modération est notre priorité. Les avis sont vérifiés avant publication, et les professionnels ne respectant pas nos règles peuvent être suspendus. Nous rappelons également aux clients de ne jamais payer un professionnel avant de l'avoir rencontré.</p>
        <div style="margin-top: 40px; text-align: center;"><a href="/" class="button" style="background: #2563eb;">Découvrir les professionnels</a></div>
      </section>
    `, proConnected));
  });

  router.get("/partenariats", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    res.send(page("Partenariats", `<section class="card" style="max-width: 800px; margin: 40px auto; padding: 40px; line-height: 1.8;"><h1>Partenariats</h1><p>Vous souhaitez collaborer avec TrouveMoi ? Contactez-nous à <strong>contact@trouvemoi.bj</strong>.</p></section>`, proConnected));
  });
  // ==========================================
  // 5. PAGES STATIQUES (SUITE)
  // ==========================================
  router.get("/conditions", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    const content = `
      <section class="card" style="max-width: 800px; margin: 40px auto; padding: 30px;">
        <h1 style="font-size: 28px; color: #1e3a8a; border-bottom: 2px solid #e5e7eb; padding-bottom: 10px; margin-bottom: 20px;">Conditions Générales d'Utilisation (CGU)</h1>
        <p style="font-size: 14px; color: #6b7280; margin-bottom: 20px;">Site web : www.trouvemoi.bj<br>Structure : ADK Services<br>Dernière mise à jour : 14/11/2026</p>
        
        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 1 : Objet</h2>
        <p>Les présentes Conditions Générales d'Utilisation (CGU) ont pour objet de définir les modalités d'accès et d'utilisation de la plateforme TrouveMoi. TrouveMoi est une plateforme numérique de mise en relation entre des clients et des professionnels au Bénin. TrouveMoi agit en tant qu'intermédiaire technique et ne fournit pas directement les services proposés par les professionnels.</p>
        
        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 2 : Accès au service</h2>
        <p>L'accès à la plateforme est gratuit pour les clients. Pour les professionnels, l'inscription est soumise au paiement de frais de dossier unique et à la validation de leur dossier (KYC) par l'équipe d'ADK Services. L'inscription ne devient effective qu'après validation du profil par l'administrateur.</p>
        
        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 3 : Modèle économique et Abonnement Pro</h2>
        <p>Pour assurer le fonctionnement de la plateforme, les professionnels sont soumis aux conditions suivantes :</p>
        <ul style="margin-left: 20px; color: #4b5563; line-height: 1.6;">
          <li><strong>Frais d'inscription :</strong> 1500 FCFA (paiement unique pour l'étude de dossier).</li>
          <li><strong>Période de grâce :</strong> Une période de 6 mois gratuits est accordée à compter de la validation du dossier.</li>
          <li><strong>Abonnement mensuel :</strong> À l'issue de ces 6 mois, un abonnement de 600 FCFA par mois est requis pour maintenir le profil du professionnel visible sur la plateforme.</li>
        </ul>
        <p>En cas de non-renouvellement de l'abonnement, le profil du professionnel n'est plus visible dans les résultats de recherche. Le compte n'est ni suspendu ni supprimé, et le professionnel peut retrouver sa visibilité dès régularisation de son abonnement.</p>

        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 4 : Obligations des Utilisateurs (Clients)</h2>
        <p>En utilisant le site, le client s'engage à :</p>
        <ul style="margin-left: 20px; color: #4b5563; line-height: 1.6;"><li>Ne pas utiliser la plateforme à des fins frauduleuses ou illégales.</li><li>Ne pas usurper l'identité d'un tiers.</li><li>Faire preuve de prudence : TrouveMoi rappelle qu'il est fortement déconseillé de payer un professionnel avant de l'avoir rencontré physiquement.</li></ul>
        
        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 5 : Obligations des Professionnels</h2>
        <p>En s'inscrivant, le professionnel s'engage à :</p>
        <ul style="margin-left: 20px; color: #4b5563; line-height: 1.6;"><li>Fournir des informations exactes et véridiques (nom légal, NPI, téléphone, adresse).</li><li>Fournir des documents d'identité authentiques pour la vérification KYC. Toute tentative de fraude entraînera le rejet définitif du dossier sans remboursement.</li><li>Réaliser les prestations promises auprès des clients avec professionnalisme et dans le respect des lois béninoises.</li></ul>

        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 6 : Responsabilité de la plateforme</h2>
        <p>ADK Services met tout en œuvre pour vérifier l'identité des professionnels via le processus KYC. Cependant, TrouveMoi ne peut être tenu responsable :</p>
        <ul style="margin-left: 20px; color: #4b5563; line-height: 1.6;"><li>De la qualité ou de la sécurité des services fournis par les professionnels.</li><li>Des litiges financiers ou commerciaux entre un client et un professionnel.</li></ul>
        
        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 7 : Avis des clients</h2>
        <p>Les clients ayant contacté un professionnel via la plateforme peuvent laisser un avis. ADK Services se réserve le droit de modérer ou de supprimer tout avis contenant des propos injurieux ou ne respectant pas la charte.</p>
        
        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 8 : Propriété Intellectuelle</h2>
        <p>Le code source, la structure, les logos, les textes et les graphismes de la plateforme TrouveMoi sont la propriété exclusive d'ADK Services. Toute reproduction non autorisée est strictement interdite.</p>
        
        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 9 : Protection des Données Personnelles</h2>
        <p>Dans le cadre de l'utilisation de la plateforme, des données personnelles sont collectées (Nom, Téléphone, NPI, Photos). Le traitement de ces données est détaillé dans notre Politique de Confidentialité, conforme au Code du Numérique en République du Bénin et aux directives de l'APDP.</p>
        
        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 10 : Suspension et Résiliation</h2>
        <p>ADK Services se réserve le droit de suspendre ou de supprimer définitivement le compte d'un utilisateur en cas de non-respect des présentes CGU, de comportement frauduleux ou de fausses déclarations.</p>
        
        <h2 style="font-size: 20px; color: #1e40af; margin-top: 24px;">Article 11 : Droit applicable et Juridiction</h2>
        <p>Les présentes CGU sont soumises au droit béninois. En cas de litige, et à défaut de résolution amiable, les tribunaux de Cotonou (Bénin) seront seuls compétents.</p>
        
        <div style="margin-top: 40px; text-align: center;"><button onclick="window.print()" class="button no-print" style="background: #2563eb; margin-bottom: 10px;">🖨️ Imprimer cette page</button><br><a href="/" class="button secondary">← Retour à l'accueil</a></div>
      </section>
    `;
    res.send(page("Conditions Générales", content, proConnected));
  });

  router.get("/mentions-legales", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    const content = `
        <section class="card" style="max-width: 800px; margin: 20px auto; padding: 20px; line-height: 1.6; text-align: left;">
        <h1 style="font-size: 26px; color: #111827; margin-bottom: 30px; font-weight: bold;">Mentions légales</h1>
        <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">Déclaration à l'APDP</h2>
        <p style="margin-bottom: 16px; color: #374151;">Conformément à la loi 2017-20 portant code du numérique en République du Bénin (Livre 5ième relatif à la protection des données personnelles et de la vie privée), le site a fait l'objet d'une déclaration auprès de l'Autorité de Protection des Données Personnelles (<a href="https://www.apdp.bj" target="_blank" style="color: #2563eb; text-decoration: underline;">www.apdp.bj</a>) sous le numéro <span style="font-style: italic; border-bottom: 1px dashed #6b7280; padding: 0 4px;">[ Numéro de récépissé en cours d'attribution ]</span>.</p>
        <p style="margin-bottom: 16px; color: #374151;">En tout état de cause <strong>ADK SERVICES</strong> collecte des informations personnelles relatives à l'utilisateur que pour le besoin de certains services proposés par le site <strong>trouvemoi.bj</strong>. L'utilisateur fournit ces informations en toute connaissance de cause, notamment lorsqu'il procède par lui-même à leur saisie. Conformément aux dispositions de la loi 2017-20 portant code du numérique en République du Bénin, tout utilisateur dispose d'un droit d'accès, de rectification et d'opposition aux données personnelles le concernant, en effectuant sa demande écrite et signée, accompagnée d'une copie du titre d'identité avec signature du titulaire de la pièce, en précisant l'adresse à laquelle la réponse doit être envoyée. Aucune information personnelle de l'utilisateur du site <strong>trouvemoi.bj</strong> n'est publiée à l'insu de l'utilisateur, échangée, transférée, cédée ou vendue sur un support quelconque à des tiers.</p>
        <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">Droit d'accès</h2>
        <p style="margin-bottom: 16px; color: #374151;">En application de cette loi, les internautes disposent d'un droit d'accès, de rectification, de modification et de suppression concernant les données qui les concernent personnellement. Ce droit peut être exercé par voie postale auprès de <strong>ADK SERVICES</strong> ou par voie électronique à l'adresse email suivante : <strong>contact@trouvemoi.bj</strong>. Les informations personnelles collectées ne sont en aucun cas confiées à des tiers.</p>
        <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">Confidentialité</h2>
        <p style="margin-bottom: 16px; color: #374151;">Vos données personnelles sont confidentielles et ne seront en aucun cas communiquées à des tiers.</p>
        <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">Propriété intellectuelle</h2>
        <p style="margin-bottom: 16px; color: #374151;">Tout le contenu du présent site, incluant, de façon non limitative, les graphismes, images, textes, vidéos, animations, sons, logos, gifs et icônes ainsi que leur mise en forme sont la propriété exclusive de <strong>ADK SERVICES</strong> à l'exception des marques, logos ou contenus appartenant à d'autres sociétés partenaires ou auteurs.</p>
        <p style="margin-bottom: 16px; color: #374151;">Toute reproduction, distribution, modification, adaptation, retransmission ou publication, même partielle, de ces différents éléments est strictement interdite sans l'accord exprès par écrit de <strong>ADK SERVICES</strong>.</p>
        <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">Conditions de service</h2>
        <p style="margin-bottom: 16px; color: #374151;">L'utilisation de la plateforme <strong>TrouveMoi</strong> implique l'acceptation pleine et entière des présentes conditions. Les professionnels s'engagent à fournir des informations exactes notamment lors de la vérification d'identité (KYC) et à traiter les clients avec respect. Les clients s'engagent à ne pas utiliser la plateforme à des fins frauduleuses. <strong>TrouveMoi</strong> se réserve le droit de suspendre ou supprimer tout compte ne respectant pas ces règles, ou dont le dossier KYC s'avérerait falsifié. <strong>TrouveMoi</strong> agit en tant qu'intermédiaire technique de mise en relation et ne peut être tenu responsable des litiges commerciaux entre clients et professionnels.</p>
        <div style="margin-top: 40px; text-align: center;" class="no-print"><button onclick="window.print()" class="button no-print" style="background: #2563eb; margin-bottom: 10px;">🖨️ Imprimer cette page</button><br><a href="/" class="button secondary">← Retour à l'accueil</a></div>
      </section>
    `;
    res.send(page("Mentions Légales", content, proConnected));
  });

  router.get("/confidentialite", async (req, res) => {
  const proConnected = await getConnectedPro(req);
  const content = `
    <section class="card" style="max-width: 800px; margin: 40px auto; padding: 40px; line-height: 1.8; text-align: justify;">
      <h1 style="font-size: 26px; color: #111827; margin-bottom: 30px; font-weight: bold; text-align: center;">Politique de Confidentialité des Données Personnelles</h1>
      
      <p style="margin-bottom: 16px; color: #374151;">La présente politique de confidentialité est fondée sur l'article 415 figurant au livre cinquième du code du numérique relatif à la Protection des Données à caractère personnelle.</p>
      
      <p style="margin-bottom: 16px; color: #374151;">Elle mentionne la preuve de l'accomplissement des formalités préalables auprès de l'Autorité de Protection des Données Personnelles (APDP) et vous aide à comprendre quelles informations nous collectons et traitons dans notre structure <strong>ADK SERVICES</strong>, les données personnelles, les finalités visées ainsi que la politique de management mise en place aux fins de respecter la législation en vigueur en matière de protection des données personnelles et de la vie privée en République du Bénin.</p>
      
      <p style="margin-bottom: 24px; color: #374151; font-weight: 500;">Veuillez lire attentivement cette Politique de confidentialité qui nous engage.</p>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">1. Responsable du traitement</h2>
      <p style="margin-bottom: 16px; color: #374151;">Le responsable du traitement de vos Données Personnelles est la structure <strong>ADK SERVICES</strong>, éditrice de la plateforme TrouveMoi.<br>Adresse email : <strong>contact@trouvemoi.bj</strong></p>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">2. Formalités préalables</h2>
      <p style="margin-bottom: 16px; color: #374151;">Le traitement est poursuivi conformément au Récépissé n° <span style="font-style: italic; border-bottom: 1px dashed #6b7280; padding: 0 4px;">[Numéro en cours d'attribution]</span> délivré par l'Autorité de Protection des données Personnelles (APDP).</p>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">3. Les données personnelles objet du traitement</h2>
      <p style="margin-bottom: 16px; color: #374151;">Les données traitées sont : Nom, prénom, numéro de téléphone, numéro WhatsApp, adresse mail, NPI, photo d'identité, carte d'identité, photo d'identité KYC, adresse géographique (ville et quartier) et coordonnées GPS (latitude et longitude).</p>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">4. Les opérations effectuées</h2>
      <p style="margin-bottom: 16px; color: #374151;">ADK SERVICES ne collecte des informations personnelles relatives des clients et des professionnels de métiers que pour le besoin exclusif de services proposés par elle-même. Les informations recueillies font l'objet des opérations suivantes (traitement électronique) destiné à l'atteinte des finalités ci-dessous mentionnées. Les données sont conservées dans des infrastructures sécurisées.</p>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">5. La/les finalité(s) du/des traitement(s)</h2>
      <p style="margin-bottom: 8px; color: #374151;">Les informations sont collectées pour :</p>
      <ol style="margin-left: 20px; color: #374151; margin-bottom: 16px;">
        <li>La mise en relation entre les clients et les professionnels</li>
        <li>La vérification d'identité des professionnels (KYC) pour éviter les arnaques</li>
        <li>La gestion des paiements et des abonnements</li>
        <li>L'envoi de notifications et de messages de service via <strong>SMS, Email et WhatsApp</strong></li>
      </ol>
      <p style="margin-bottom: 16px; color: #374151;">Il convient de rappeler que chaque traitement correspond à une finalité précise et unique. Dans l'hypothèse où un seul et même traitement pourrait servir plusieurs finalités, votre consentement sera recueilli distinctement pour chacune d'elles.</p>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">6. Destinataires des Données personnelles communication et transfert</h2>
      <p style="margin-bottom: 8px; color: #374151;">Les destinataires de ces données sont les services internes suivants :</p>
      <ol style="margin-left: 20px; color: #374151; margin-bottom: 16px;">
        <li>Direction des traitements de données : ADK SERVICES</li>
        <li>Secrétariat Administratif : Support Client TrouveMoi</li>
        <li>Service Informatique : Administrateur Technique</li>
      </ol>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">7. Durée du traitement, conservation et stockage</h2>
      <p style="margin-bottom: 16px; color: #374151;">Les Données Personnelles sont traitées par nos soins pendant (toute la durée de vie du compte de l'utilisateur, et supprimées immédiatement en cas de demande de suppression par l'utilisateur).<br>Pour plus d'informations concernant les durées de conservation, vous pouvez nous contacter à l'adresse mail suivante : <strong>contact@trouvemoi.bj</strong>.<br>Après la durée ci-dessus mentionnée, vos données sont supprimées.</p>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">8. Les droits des personnes concernées à propos des traitements</h2>
      <p style="margin-bottom: 8px; color: #374151;">La loi vous donne sur vos données personnelles les droits suivants :</p>
      <ol style="margin-left: 20px; color: #374151; margin-bottom: 16px;">
        <li>Droit d'accès aux informations collectées ;</li>
        <li>Droit d'interrogation ;</li>
        <li>Droit de modification ;</li>
        <li>Droit de rectification ;</li>
        <li>Droit à la portabilité ;</li>
        <li>Droit d'opposition au traitement ;</li>
        <li>Droit de suppression de données ;</li>
        <li>Droit à l'oubli ;</li>
        <li>Droit à réparation.</li>
      </ol>
      <p style="margin-bottom: 16px; color: #374151;">Vous pouvez consulter la définition de ces droits à l'adresse de l'APDP. Vous pouvez exercer vos droits en écrivant à ADK SERVICES par e-mail à l'adresse suivante :<br>- email : <strong>contact@trouvemoi.bj</strong></p>
      <p style="margin-bottom: 16px; color: #374151;">Nous garantissons une réponse à vos demandes dans un délai de 30 jours à compter de la date de réception de la demande.</p>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">9. Plaintes</h2>
      <p style="margin-bottom: 8px; color: #374151;">Vous avez le droit de déposer une plainte auprès de l'Autorité de Protection des Données Personnelles :</p>
      <ol style="margin-left: 20px; color: #374151; margin-bottom: 16px;">
        <li>La plainte est déposée au siège de l'institution Rue 6.076 Aïdjèdo Cotonou</li>
        <li>Adressée (mail uniquement) à l'adresse : contact@apdp.bj</li>
      </ol>
      <p style="margin-bottom: 16px; color: #374151;">Ceci est sans préjudice d'un recours devant un tribunal compétent.</p>
      
      <h2 style="font-size: 18px; color: #111827; margin-top: 24px; margin-bottom: 12px; font-weight: bold;">10. Pour en savoir plus</h2>
      <p style="margin-bottom: 16px; color: #374151;">Si vous avez d'autres questions ou commentaires concernant le traitement de vos données personnelles, n'hésitez pas à contacter le Délégué à la Protection des Données Personnelles par e-mail à : <strong>contact@trouvemoi.bj</strong></p>
      
      <p style="font-size: 14px; color: #6b7280; margin-top: 30px;">Date de dernière mise à jour : ${new Date().toLocaleDateString("fr-FR")}</p>
      
      <div style="margin-top: 40px; text-align: center;" class="no-print">
        <button onclick="window.print()" class="button no-print" style="background: #2563eb; margin-bottom: 10px;">🖨️ Imprimer cette page</button><br>
        <a href="/" class="button secondary">← Retour à l'accueil</a>
      </div>
    </section>
  `;
  res.send(page("Politique de Confidentialité", content, proConnected));
});

  // ==========================================
  // 6. BLOG
  // ==========================================
  router.get("/blog", async (req, res) => {
    try {
      const proConnected = await getConnectedPro(req);
      const articles = (await pool.query(`SELECT * FROM blog_posts WHERE published = true ORDER BY created_at DESC`)).rows;
      const list = articles.map(a => `<article class="card" style="margin-bottom:20px;"><h2 style="font-size:20px;"><a href="/blog/${a.slug}" style="text-decoration:none; color:#1e40af;">${escapeHtml(a.title)}</a></h2><p class="muted" style="font-size:13px;">Publié le ${new Date(a.created_at).toLocaleDateString("fr-FR")}</p><p style="margin-top:10px; color:#4b5563;">${escapeHtml(a.content).slice(0, 200)}...</p></article>`).join("");
      res.send(page("Blog", `<h1 style="text-align:center; margin-bottom:30px;">Le Blog de TrouveMoi</h1><div style="max-width:800px; margin:0 auto;">${list || '<p style="text-align:center; color:#6b7280; font-style:italic;">Aucun article pour le moment.</p>'}</div>`, proConnected));
    } catch (error) {
      res.status(500).send(page("Erreur", "<h2>Le blog est indisponible.</h2>", null));
    }
  });

  router.get("/blog/:slug", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    const article = (await pool.query(`SELECT * FROM blog_posts WHERE slug = $1 AND published = true`, [req.params.slug])).rows[0];
    if (!article) return res.redirect(303, "/blog");
    res.send(page(article.title, `<article class="card" style="max-width:800px; margin:40px auto;"><h1 style="font-size:28px;">${escapeHtml(article.title)}</h1><p class="muted" style="font-size:13px; margin-bottom:20px;">Publié le ${new Date(article.created_at).toLocaleDateString("fr-FR")}</p><div style="line-height:1.8; color:#374151;">${renderBlogContent(article.content)}</div><p style="margin-top:30px;"><a href="/blog" style="color:#2563eb;">← Retour au blog</a></p></article>`, proConnected));
  });

  // ==========================================
  // 7. FAVORIS ET COMPTE CLIENT
  // ==========================================

  router.post("/api/favorite/:id", async (req, res) => {
    try {
      const visitorId = getOrCreateVisitorId(req, res);
      const proId = Number(req.params.id);
      if (!Number.isSafeInteger(proId) || proId < 1) return res.json({ ok: false });

      const check = await pool.query("SELECT 1 FROM client_favorites WHERE visitor_id = $1 AND pro_id = $2", [visitorId, proId]);
      if (check.rows.length) {
        await pool.query("DELETE FROM client_favorites WHERE visitor_id = $1 AND pro_id = $2", [visitorId, proId]);
        res.json({ ok: true, isFav: false });
      } else {
        await pool.query("INSERT INTO client_favorites (visitor_id, pro_id) VALUES ($1, $2)", [visitorId, proId]);
        res.json({ ok: true, isFav: true });
      }
    } catch (e) { res.json({ ok: false }); }
  });

  router.get("/mes-favoris", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    const visitorId = getOrCreateVisitorId(req, res);
    
    const result = await pool.query(`
      SELECT p.*, 
      (SELECT COUNT(*) FROM reviews r WHERE r.pro_id = p.id AND r.status = 'approved') AS reviews_count, 
      (SELECT COALESCE(AVG(rating), 0) FROM reviews r WHERE r.pro_id = p.id AND r.status = 'approved') AS avg_rating 
      FROM professional_applications p 
      JOIN client_favorites cf ON p.id = cf.pro_id 
      WHERE cf.visitor_id = $1 AND p.status = 'approved' AND (p.subscription_status IS NULL OR p.subscription_status = 'active') AND (p.subscription_expires_at IS NULL OR p.subscription_expires_at > NOW())
      ORDER BY cf.created_at DESC
    `, [visitorId]);

    const cards = result.rows.map(person => {
      const displayName = getDisplayName(person);
      return `
        <article class="pro-card" style="border-left: 4px solid #ef4444;">
          <div class="favorite-btn active" onclick="toggleFav(event, ${person.id}).then(() => location.reload())" style="top: 12px; right: 12px; width: 30px; height: 30px;">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="#ef4444" stroke="#ef4444" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>
          </div>
          <div class="pro-card-top">
            <div>
              <div class="pro-name">${escapeHtml(displayName)} ${renderKycBadge(person)}</div>
              <div class="pro-meta">${escapeHtml(person.profession)}</div>
              <div class="pro-meta">📍 ${escapeHtml(person.city)}</div>
            </div>
          </div>
          <div class="pro-actions" style="margin-top: 12px; gap: 4px;">
            <a href="/pro/${person.id}" class="button pro-profile-link" style="padding: 6px; font-size: 11px;">Voir le profil →</a>
          </div>
        </article>
      `;
    }).join("");

    res.send(page("Mes Favoris", `
      <div style="text-align: center; margin-bottom: 30px;">
        <h1>❤️ Mes Favoris</h1>
        <div class="alert alert-info" style="text-align:center; margin-bottom:20px;">
          💡 <strong>Astuce :</strong> Créez un compte gratuit pour retrouver vos favoris sur tous vos appareils. 
          <a href="/mon-compte" style="font-weight:bold; text-decoration:underline;">Créer un compte</a>
        </div>
        <a href="/" style="color: #6b7280; font-size: 14px;">← Retour à l'accueil</a>
      </div>
      <div class="pros-grid">
        ${cards || `<div class="card"><p style="text-align:center;">Vous n'avez pas encore de favoris. Cliquez sur le cœur d'un professionnel pour le sauvegarder ici.</p></div>`}
      </div>
    `, proConnected));
  });

  router.get("/mon-compte", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    const visitorId = getOrCreateVisitorId(req, res);
    
    const clientResult = await pool.query(`SELECT * FROM client_codes WHERE visitor_id = $1`, [visitorId]);
    const client = clientResult.rows[0];
    const isConnected = client && client.phone;

    const favorites = await pool.query(`SELECT COUNT(*) FROM client_favorites WHERE visitor_id = $1`, [visitorId]);
    const count = Number(favorites.rows[0]?.count || 0);

    let content = "";

    if (isConnected) {
      const code = await getOrCreateClientCode(visitorId);
      content = `
        <div style="max-width: 450px; margin: 0 auto; text-align:center;">
          <h2>Bonjour ${escapeHtml(client.full_name)} 👋</h2>
          <p style="font-size:14px; color:#4b5563;">Votre code de récupération secret :</p>
          <div class="pro-code-box" style="margin: 20px 0; background:#1e3a8a; color:white; padding:20px; border-radius:12px;">
            <div style="font-size:12px; text-transform:uppercase; letter-spacing:1px; opacity:0.85;">Votre code</div>
            <div class="pro-code-value" style="font-size:36px; letter-spacing: 5px; font-weight:bold;">${escapeHtml(code || "Indisponible")}</div>
          </div>
          <p style="font-size:14px;"><strong>${count}</strong> favori(s) enregistré(s).</p>
          <div style="margin:24px 0;"><a class="button" href="/mes-favoris" style="width:100%;">❤️ Voir mes favoris</a></div>
          <hr style="border:none; border-top:1px solid #e5e7eb; margin:24px 0;">
          <a href="/mon-compte/deconnexion" style="color:#ef4444; font-size:14px; text-decoration:none;">Se déconnecter de cet appareil</a>
          <div style="margin-top: 24px; border-top: 1px solid #e5e7eb; padding-top: 20px;">
            <form action="/mon-compte/supprimer" method="POST" onsubmit="return confirm('⚠️ Êtes-vous sûr de vouloir supprimer définitivement votre compte ? Toutes vos données et favoris seront perdus.')">
              <button type="submit" class="danger" style="width:100%;">🗑️ Supprimer définitivement mon compte</button>
            </form>
          </div>
        </div>
      `;
    } else {
      content = `
        <div style="max-width: 450px; margin: 0 auto;">
          
          <div id="box-login">
            <h2 style="text-align:center; font-size:22px; margin-bottom:20px;">🔑 Se connecter</h2>
            <form action="/mon-compte/connexion-code" method="POST">
              <label class="fancy-label">Téléphone</label>
              <input name="phone" type="tel" required pattern="01[0-9]{8}" placeholder="01XXXXXXXX" class="fancy-input" style="text-align:center;">
              
              <label class="fancy-label">Mot de passe</label>
              <input name="password" type="password" required placeholder="Votre mot de passe" class="fancy-input">
              
              <button type="submit" style="width:100%; padding:14px; font-size:16px; border-radius:12px; margin-top:10px;">Se connecter</button>
              <div style="text-align:center; margin-top:15px;">
                <a href="/mon-compte/reinitialiser" style="color:#ef4444; font-size:13px; text-decoration:none;">Mot de passe oublié ?</a>
              </div>
            </form>
            <p style="text-align:center; margin-top:20px; font-size:14px; color:#6b7280;">
              Pas encore de compte ? <a href="#" onclick="toggleAccountForm(event)" style="color:#2563eb; font-weight:bold; text-decoration:none;">S'inscrire</a>
            </p>
          </div>

          <div id="box-register" style="display:none;">
            <h2 style="text-align:center; font-size:22px; margin-bottom:20px;">✨ Créer un compte</h2>
            <form action="/mon-compte/enregistrer" method="POST">
              <label class="fancy-label">Nom complet</label>
              <input name="full_name" required maxlength="150" placeholder="toto" class="fancy-input">
              
              <label class="fancy-label">Téléphone</label>
              <input name="phone" type="tel" required pattern="01[0-9]{8}" placeholder="01XXXXXXXX" class="fancy-input">

              <label class="fancy-label">Adresse e-mail (facultatif)</label>
              <input name="email" type="email" maxlength="254" placeholder="nom@exemple.com" class="fancy-input">

              <div id="tm-captcha" style="margin-bottom:10px;"></div>
              <script src="/captcha.js"></script>
              <p style="font-size:12px; color:#3b82f6; margin:0 0 8px;">Un code de vérification vous sera envoyé par WhatsApp, e-mail ou SMS.</p>
              <label class="fancy-label">Code de vérification *</label>
              <div style="display:flex; gap:10px; margin-bottom:14px;">
                <input name="otp_code" placeholder="Code reçu" required class="fancy-input" style="margin-bottom:0;">
                <button type="button" onclick="demanderCode()" style="margin-bottom:0; padding: 12px; white-space: nowrap; background: #3b82f6; color: white; border: none; border-radius: 12px; cursor: pointer; font-weight:bold;">Recevoir</button>
              </div>

              <label class="fancy-label">Mot de passe</label>
              <input name="password" type="password" required minlength="6" placeholder="Au moins 6 caractères" class="fancy-input">
              
              <label class="fancy-label">Confirmer le mot de passe</label>
              <input name="password_confirm" type="password" required minlength="6" placeholder="Retapez le mot de passe" class="fancy-input">
              
              <button type="submit" style="width:100%; padding:14px; font-size:16px; border-radius:12px; background:#10b981; margin-top:10px;">Créer mon compte</button>
            </form>
            <p style="text-align:center; margin-top:20px; font-size:14px; color:#6b7280;">
              Déjà un compte ? <a href="#" onclick="toggleAccountForm(event)" style="color:#2563eb; font-weight:bold; text-decoration:none;">Se connecter</a>
            </p>
          </div>

        </div>

        <script>
          function toggleAccountForm(e) {
            e.preventDefault();
            const login = document.getElementById('box-login');
            const register = document.getElementById('box-register');
            if (login.style.display === 'none') {
              login.style.display = 'block';
              register.style.display = 'none';
            } else {
              login.style.display = 'none';
              register.style.display = 'block';
            }
          }

          async function demanderCode() {
            const phoneInput = document.querySelector('input[name="phone"]');
            if (!phoneInput.value || !/^01[0-9]{8}$/.test(phoneInput.value)) {
           showError("Numéro invalide", "Veuillez entrer un numéro valide (ex: 01XXXXXXXX).");
              return;
            }
           const captcha = tmCaptchaToken();
           if (!captcha) { alert("Cochez la case « Je ne suis pas un robot »."); return; }

           const btn = event.target;
           btn.innerText = "Envoi...";
           btn.disabled = true;
            
            try {
              const res = await fetch('/api/send-otp', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({ phone: phoneInput.value, email: (document.querySelector('#box-register input[name="email"]') || {}).value || "", recaptcha: captcha })
              });
              const data = await res.json();
              if (data.ok) {
             showSuccess("Code envoyé !", "Consultez vos messages (WhatsApp, e-mail ou SMS).");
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
</script>
      `;
    }

    res.send(page("Mon compte", `<section class="card" style="max-width: 800px; margin: 40px auto;">${content}</section>`, proConnected));
  });

  router.post("/mon-compte/enregistrer", async (req, res) => {
    const otpCode = String(req.body.otp_code || "").trim();
    const visitorId = getOrCreateVisitorId(req, res);
    const fullName = String(req.body.full_name || "").trim().slice(0, 150);
    const phone = cleanBeninPhone(req.body.phone);
    const password = String(req.body.password || "");
    const passwordConfirm = String(req.body.password_confirm || "");
    const emailRaw = String(req.body.email || "").trim().slice(0, 254).toLowerCase();
    const clientEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw) ? emailRaw : null;

    if (!fullName || !phone || password.length < 6) return res.redirect(303, "/mon-compte");
    if (password !== passwordConfirm) return res.status(400).send(page("Erreur", "<h2>Les mots de passe ne correspondent pas.</h2><a href='/mon-compte'>Retour</a>", null));

    try {
      const codeValide = await verifyOTP(phone, otpCode);
      if (!codeValide) {
        return res.status(400).send(page("Erreur", "<h2>Code de vérification invalide ou expiré.</h2><a href='/mon-compte'>Retour</a>", null));
      }
      const passwordHash = await bcrypt.hash(password, 12);

      const existing = await pool.query(`SELECT id FROM client_codes WHERE phone = $1`, [phone]);
      if (existing.rows.length) return res.status(400).send(page("Erreur", "<h2>Ce numéro a déjà un compte.</h2><a href='/mon-compte'>Se connecter</a>", null));

      const code = await getOrCreateClientCode(visitorId);
      await pool.query(`UPDATE client_codes SET full_name = $1, phone = $2, password_hash = $3, email = $5 WHERE visitor_id = $4`, [fullName, phone, passwordHash, visitorId, clientEmail]);
      res.redirect(303, "/mon-compte");
    } catch (error) { res.redirect(303, "/mon-compte"); }
  });

  router.post("/mon-compte/connexion-code", async (req, res) => {
    const phone = cleanBeninPhone(req.body.phone);
    const password = String(req.body.password || "");
    const visitorId = getOrCreateVisitorId(req, res);

    if (!phone || !password) return res.redirect(303, "/mon-compte");

    try {
      const result = await pool.query(`SELECT id, visitor_id, password_hash FROM client_codes WHERE phone = $1`, [phone]);
      if (!result.rows.length) { await req.app.locals.logFailedLogin("client", phone, req); }
      if (!result.rows.length) return res.status(404).send(page("Erreur", "<h2>Numéro ou mot de passe incorrect.</h2><a href='/mon-compte'>Retour</a>", null));
      
      const client = result.rows[0];
      if (!client.password_hash) return res.status(400).send(page("Erreur", "<h2>Ce compte n'a pas encore de mot de passe.</h2><a href='/mon-compte'>Retour</a>", null));

      const match = await bcrypt.compare(password, client.password_hash);
      
      if (!match) await req.app.locals.logFailedLogin("client", phone, req);
      if (!match) return res.status(401).send(page("Erreur", "<h2>Numéro ou mot de passe incorrect.</h2><a href='/mon-compte'>Retour</a>", null));

      if (client.visitor_id !== visitorId) {
          await pool.query(`DELETE FROM client_codes WHERE visitor_id = $1 AND phone IS NULL`, [visitorId]);
          await pool.query(`UPDATE client_codes SET visitor_id = $1 WHERE id = $2`, [visitorId, client.id]);
      }
      
      res.redirect(303, "/mon-compte");
    } catch (error) { res.redirect(303, "/mon-compte"); }
  });

  router.get("/pro/:id/avis", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.redirect(303, "/");

    const result = await pool.query(`SELECT id, full_name, company_name, profession FROM professional_applications WHERE id = $1 AND status = 'approved' AND (subscription_status IS NULL OR subscription_status = 'active') AND (subscription_expires_at IS NULL OR subscription_expires_at > NOW())`, [id]);
    if (!result.rows.length) return res.redirect(303, "/");
    const person = result.rows[0];
    const displayName = person.company_name?.trim() || person.full_name || "";

    res.send(page("Laisser un avis", `
      <section class="card" style="max-width: 600px; margin: 40px auto;">
        <h1 style="text-align:center;">Laisser un avis</h1>
        <div class="alert alert-info" style="text-align:center;">
          ⭐ Avis sur <strong>${escapeHtml(displayName)}</strong> (${escapeHtml(person.profession)}).
        </div>
        <form action="/pro/${person.id}/avis" method="POST">
          <label>Votre nom *</label>
          <input name="author_name" required maxlength="100">
          
          <label>Note *</label>
          <div class="star-rating-wrapper">
            <input type="radio" id="star5" name="rating" value="5" required /><label for="star5" title="Excellent">★</label>
            <input type="radio" id="star4" name="rating" value="4" /><label for="star4" title="Très bien">★</label>
            <input type="radio" id="star3" name="rating" value="3" /><label for="star3" title="Moyen">★</label>
            <input type="radio" id="star2" name="rating" value="2" /><label for="star2" title="Mauvais">★</label>
            <input type="radio" id="star1" name="rating" value="1" /><label for="star1" title="Très mauvais">★</label>
          </div>
          <style>
            .star-rating-wrapper { display: flex; flex-direction: row-reverse; justify-content: flex-end; font-size: 40px; margin-bottom: 20px; }
            .star-rating-wrapper input { display: none; }
            .star-rating-wrapper label { color: #d1d5db; cursor: pointer; transition: color 0.2s; margin-right: 5px; }
            .star-rating-wrapper input:checked ~ label, .star-rating-wrapper label:hover, .star-rating-wrapper label:hover ~ label { color: #f59e0b; }
          </style>
          
          <label>Commentaire</label>
          <textarea name="comment" rows="4" maxlength="3000"></textarea>
          <div id="tm-captcha" style="display:flex; justify-content:center; margin-top:10px;"></div>
          <script src="/captcha.js"></script>
          <div style="text-align:center; margin-top:20px;">
            <button type="submit">Envoyer</button>
            <a class="button secondary" href="/pro/${person.id}">Annuler</a>
          </div>
        </form>
      </section>
    `, proConnected));
  });

 router.post("/pro/:id/avis", async (req, res) => {
  try {
    if (!(await verifyRecaptcha(req.body["g-recaptcha-response"], req.ip))) {
      return res.status(400).send(page("Vérification échouée", "<section class='card' style='text-align:center; max-width:500px; margin:40px auto;'><h1>🤖 Vérification anti-robot échouée</h1><p>Cochez la case « Je ne suis pas un robot » puis renvoyez votre avis.</p><a class='button' href='javascript:history.back()'>Retour</a></section>", null));
    }
    const proId = Number(req.params.id);
      const visitorId = getOrCreateVisitorId(req, res);
      if (!Number.isSafeInteger(proId) || proId < 1) return res.redirect(303, "/");
      
      const check = await pool.query(`SELECT id FROM professional_applications WHERE id = $1 AND status = 'approved' AND (subscription_status IS NULL OR subscription_status = 'active') AND (subscription_expires_at IS NULL OR subscription_expires_at > NOW())`, [proId]);
      if (!check.rows.length) return res.redirect(303, "/");

      const contactProof = await pool.query(`
        SELECT 1 FROM contact_events
        WHERE pro_id = $1 AND visitor_id = $2 AND created_at >= NOW() - INTERVAL '30 days'
        UNION ALL
        SELECT 1 FROM pro_stats
        WHERE pro_id = $1 AND last_visitor_id = $2
          AND (phone_clicks > 0 OR wa_clicks > 0)
          AND date >= CURRENT_DATE - INTERVAL '30 days'
        LIMIT 1
      `, [proId, visitorId]);
      
      if (contactProof.rows.length === 0) {
        return res.status(403).send(page("Preuve de contact requise", `<section class="card" style="max-width: 600px; margin: 40px auto; text-align: center;"><h1 style="color:#ef4444;">🔒 Preuve de contact requise</h1><p>Pour garantir l'authenticité des avis, seuls les clients ayant contacté ce professionnel via TrouveMoi (Appel ou WhatsApp) dans les 30 derniers jours peuvent laisser un avis.</p><a class="button" href="/pro/${proId}" style="margin-top:20px;">Retour au profil</a></section>`, null));
      }

      const ratingNum = Number(req.body.rating);
      if (!Number.isInteger(ratingNum) || ratingNum < 1 || ratingNum > 5) {
        return res.status(400).send(page("Erreur", "<h2>Note invalide (1 a 5).</h2>", null));
      }
      const author = String(req.body.author_name || "").trim().slice(0, 100);
      if (!author) return res.status(400).send(page("Erreur", "<h2>Nom requis.</h2>", null));
      const comment = String(req.body.comment || "").slice(0, 3000);

      const alreadyReviewed = await pool.query(`SELECT id FROM reviews WHERE pro_id = $1 AND visitor_id = $2 LIMIT 1`, [proId, visitorId]);
      if (alreadyReviewed.rows.length) {
        return res.status(409).send(page("Avis deja depose", `<section class="card" style="max-width: 600px; margin: 40px auto; text-align:center;"><h1>✅ Avis deja enregistre</h1><p>Vous avez deja laisse un avis sur ce professionnel. Merci !</p><a class="button" href="/pro/${proId}">Retour au profil</a></section>`, null));
      }

      try {
        await pool.query(`INSERT INTO reviews (pro_id, author_name, rating, comment, status, visitor_id) VALUES ($1, $2, $3, $4, 'pending', $5)`, [proId, author, ratingNum, comment, visitorId]);
      } catch (insertError) {
        if (insertError.code === "23505") {
          return res.status(409).send(page("Avis deja depose", `<section class="card" style="max-width: 600px; margin: 40px auto; text-align:center;"><h1>✅ Avis deja enregistre</h1><a class="button" href="/pro/${proId}">Retour au profil</a></section>`, null));
        }
        throw insertError;
      }

      res.send(page("Succes", `<section class='card' style='text-align:center; max-width: 500px; margin: 40px auto;'><h1>Merci !</h1><p>Votre avis sera examine par notre equipe avant publication.</p><a class='button' href='/pro/${proId}'>Retour au profil</a></section>`, null));
    } catch (e) { 
      res.status(500).send(page("Erreur", "<h2>Erreur.</h2>", null)); 
    }
  });

  router.post("/api/track/:id/:type", async (req, res) => {
    try {
      const id = Number(req.params.id);
      const type = req.params.type;
      const visitorId = getOrCreateVisitorId(req, res);
      if (!Number.isSafeInteger(id) || id < 1) return res.json({ ok: false });
      
      let col = "";
      if (type === "phone") col = "phone_clicks";
      else if (type === "wa") col = "wa_clicks";
      else return res.json({ ok: false });

      await pool.query(`INSERT INTO pro_stats (pro_id, date, ${col}, last_visitor_id) VALUES ($1, CURRENT_DATE, 1, $2) ON CONFLICT (pro_id, date) DO UPDATE SET ${col} = pro_stats.${col} + 1, last_visitor_id = $2`, [id, visitorId]);
      await pool.query(`INSERT INTO contact_events (pro_id, visitor_id, type) VALUES ($1, $2, $3)`, [id, visitorId, type]);

      res.json({ ok: true });
    } catch (e) { 
      console.error("Erreur tracking :", e.message);
      res.json({ ok: false }); 
    }
  });

  router.get("/mon-compte/deconnexion", (req, res) => {
    res.append("Set-Cookie", `tm_visitor_id=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.redirect(303, "/mon-compte");
  });

  // ==========================================
  // 8. PAGE DE PAIEMENT (Kkiapay)
  router.get("/paiement/verifier", async (req, res) => {
    const trackingCode = String(req.query.tracking || "").trim();
    const transactionId = String(req.query.transaction_id || "").trim();
    const proConnected = await getConnectedPro(req);

    if (!trackingCode || !transactionId) return res.redirect(303, "/");

    try {
   const verification = await verifyPayment(req.query.provider || "kkiapay", transactionId);      
      if (verification.success) {
        const dossier = await pool.query(`SELECT id FROM professional_applications WHERE tracking_code = $1`, [trackingCode]);
        if (dossier.rows.length) {
          const settled = await settlePayment({
          dossierId: dossier.rows[0].id,
             transactionId: transactionId,
             amount: verification.amount,
             method: 'kkiapay',
             source: 'redirect'
           });
           if (!settled.ok) {
         return res.send(page("Erreur", `<section class="card" style="text-align:center;"><h1>⚠️ Paiement non utilisable</h1><p>Cette transaction a déjà été utilisée. Si vous avez été débité, contactez-nous.</p><a href="/contact" class="button">Contact</a></section>`, proConnected));
           }
           return res.send(page("Succès", `
             <section class="card" style="text-align:center; max-width: 600px; margin: 40px auto;">
               <h1 style="color:#10b981; margin-bottom:10px;">🎉 Paiement réussi !</h1>
               <p style="font-size:16px; color:#374151; margin-bottom:24px;">Votre dossier est maintenant en cours d'examen par notre équipe.</p>
               
               <div style="background:#f8fafc; border:1px dashed #cbd5e0; padding:20px; border-radius:12px; margin-bottom:24px;">
                 <p style="font-size:14px; color:#64748b; margin-bottom:10px;">Votre numéro de suivi (à conserver précieusement) :</p>
                 <div style="font-size:28px; font-weight:900; font-family:monospace; color:#1e3a8a; letter-spacing:2px;" id="tracking-code">${escapeHtml(trackingCode)}</div>
                 <button type="button" onclick="navigator.clipboard.writeText('${escapeHtml(trackingCode)}').then(() => alert('✅ Code copié !'))" style="margin-top:12px; padding:8px 16px; font-size:13px; background:#e2e8f0; color:#1e293b; border:none; border-radius:6px; cursor:pointer;">📋 Copier</button>
               </div>
               
               <div style="display:flex; flex-direction:column; gap:12px;">
                 <a href="/suivi" class="button" style="background:#2563eb; width:100%; padding:14px; font-size:16px;">🔍 Suivre mon dossier maintenant</a>
                 <a href="/" class="button secondary" style="width:100%;">Retour à l'accueil</a>
               </div>
             </section>
           `, proConnected));
        }
      }
      res.send(page("Erreur", `<section class="card" style="text-align:center;"><h1>❌ Paiement non confirmé</h1><p>Si vous avez été débité, contactez-nous.</p><a href="/contact" class="button">Contact</a></section>`, proConnected));
    } catch (e) {
      res.redirect(303, "/");
    }
  });

  async function getOrCreateClientCode(visitorId) {
    if (!visitorId) return null;
    let result = await pool.query(`SELECT code FROM client_codes WHERE visitor_id = $1`, [visitorId]);
    if (result.rows.length) return result.rows[0].code;
    
    const newCode = crypto.randomBytes(4).toString("hex").toUpperCase();
    await pool.query(`INSERT INTO client_codes (visitor_id, code) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [visitorId, newCode]);
    return newCode;
  }

  router.get("/paiement/:trackingCode/statut", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const r = await pool.query(`SELECT payment_status FROM professional_applications WHERE tracking_code = $1`, [String(req.params.trackingCode || "").trim()]);
    res.json({ paid: !!(r.rows.length && r.rows[0].payment_status === 'paid') });
  });

  router.get("/paiement/:trackingCode", async (req, res) => {
  const proConnected = await getConnectedPro(req);
  const trackingCode = String(req.params.trackingCode || "").trim();
  
  const result = await pool.query(`SELECT id, full_name, payment_status, npi, phone, city, profession FROM professional_applications WHERE tracking_code = $1`, [trackingCode]);
  if (!result.rows.length) return res.redirect(303, "/");
  
  const dossier = result.rows[0];
  if (dossier.payment_status === 'paid') {
    return res.send(page("Déjà payé", `<section class="card" style="text-align:center;"><h1>✅ Déjà payé</h1><p>Votre dossier est déjà réglé.</p><a href="/" class="button">Retour à l'accueil</a></section>`, proConnected));
  }

  res.send(page("Paiement", `
    <section class="card" style="max-width: 500px; margin: 40px auto; text-align: center;">
    <div style="background:#eff6ff; border:2px solid #3b82f6; padding:15px; border-radius:12px; margin-bottom:20px; text-align:center;">
  <p style="margin:0; font-size:14px; color:#1e40af; font-weight:bold;">
    🔑 Votre code de suivi : <span style="font-family:monospace; font-size:18px;">${escapeHtml(trackingCode)}</span>
  </p>
  <p style="margin:6px 0 0; font-size:12px; color:#3730a3;">
    Notez-le précieusement. Si vous ne pouvez pas payer maintenant, vous pourrez reprendre plus tard à l'adresse : <strong>trouvemoi.bj/paiement/${escapeHtml(trackingCode)}</strong>
  </p>
  </div>
      <h1>💳 Finalisez votre inscription</h1>
      <p>Bonjour <strong>${escapeHtml(dossier.full_name)}</strong>,</p>
      <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:14px; margin:14px 0; text-align:left; font-size:14px;">
        <div style="font-weight:bold; margin-bottom:6px; color:#334155;">📋 Informations déjà enregistrées</div>
        <div>Métier : <strong>${escapeHtml(dossier.profession || '')}</strong></div>
        <div>Ville : <strong>${escapeHtml(dossier.city || '')}</strong></div>
        <div>Téléphone : <strong>${escapeHtml(String(dossier.phone || '').replace(/^(.{2}).*(.{2})$/, '$1••••••$2'))}</strong></div>
        <div>NPI : <strong>${escapeHtml(String(dossier.npi || '').replace(/.(?=.{3})/g, '•'))}</strong></div>
      </div>
      <p style="margin-bottom: 20px;">Frais d'inscription : <strong>1500 FCFA</strong>.</p>
      
      <div id="etape-pay-1">
        <div style="display:flex; flex-direction:column; gap:15px;">
          <button type="button" onclick="afficherSasPayInscription()" style="width:100%; padding:15px; background:#ffffff; border:2px solid #10b981; border-radius:12px; cursor:pointer; display:flex; align-items:center; justify-content:center;">
            <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815264/logo_saspay.png" alt="SasPay" style="height:50px;">
          </button>
          <button type="button" onclick="payerAvecKkiapay()" style="width:100%; padding:15px; background:#ffffff; border:2px solid #2563eb; border-radius:12px; cursor:pointer; display:flex; align-items:center; justify-content:center;">
            <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796814649/logo_kkiapay1.png" alt="Kkiapay" style="height:50px;">
          </button>
        </div>
      </div>

      <div id="etape-pay-2-saspay" style="display:none; background:#f8fafc; padding:20px; border-radius:12px; border:1px solid #e2e8f0; text-align:left; margin-top:15px;">
        <div style="margin-bottom:15px;">
          <label style="display:block; font-weight:bold; margin-bottom:5px;">Numéro Mobile Money :</label>
          <input type="tel" id="pay-phone" placeholder="01XXXXXXXX" style="width:100%; padding:12px; border-radius:8px; border:1px solid #ccc;">
        </div>
        
        <label style="display:block; font-weight:bold; margin-bottom:10px; text-align:center;">Réseau :</label>
        <div style="display:grid; grid-template-columns: 1fr 1fr 1fr; gap:10px; margin-bottom:20px;">
          <label class="network-card" style="border:2px solid #f59e0b; border-radius:10px; padding:10px; text-align:center; cursor:pointer; background:#fff;" onclick="selectNetwork(this)">
            <input type="radio" name="network-pay" value="mtn_bj" checked style="display:none;">
            <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815394/logo_MTN.png" alt="MTN" style="height:25px;">
          </label>
          <label class="network-card" style="border:2px solid #e2e8f0; border-radius:10px; padding:10px; text-align:center; cursor:pointer; background:#fff;" onclick="selectNetwork(this)">
            <input type="radio" name="network-pay" value="moov_bj" style="display:none;">
            <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815456/moov_logo.png" alt="Moov" style="height:25px;">
          </label>
          <label class="network-card" style="border:2px solid #e2e8f0; border-radius:10px; padding:10px; text-align:center; cursor:pointer; background:#fff;" onclick="selectNetwork(this)">
            <input type="radio" name="network-pay" value="celtiis_bj" style="display:none;">
            <img src="https://res.cloudinary.com/gxm35ndf/image/upload/v1796815332/celtis_logo.jpg" alt="Celtiis" style="height:25px;">
          </label>
        </div>

        <div style="display:flex; gap:10px;">
          <button type="button" onclick="retourEtapePay()" style="width:30%; padding:15px; background:#e2e8f0; color:#475569; border:none; border-radius:12px; font-weight:bold;">Annuler</button>
          <button type="button" id="btn-payer-inscription" onclick="payerInscriptionSasPay('${trackingCode}')" style="width:70%; padding:15px; background:#10b981; color:white; border:none; border-radius:12px; font-weight:bold;">💳 Payer 1500 FCFA</button>
        </div>
      </div>
    </section>
    
    <script src="https://cdn.kkiapay.me/k.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/sweetalert2@11"></script>
    <script>
      function selectNetwork(label) {
        document.querySelectorAll('.network-card').forEach(c => c.style.borderColor = '#e2e8f0');
        label.style.borderColor = '#10b981';
        label.querySelector('input').checked = true;
      }
      function afficherSasPayInscription() {
        document.getElementById('etape-pay-1').style.display = 'none';
        document.getElementById('etape-pay-2-saspay').style.display = 'block';
      }
      function retourEtapePay() {
        document.getElementById('etape-pay-1').style.display = 'block';
        document.getElementById('etape-pay-2-saspay').style.display = 'none';
      }

      async function payerInscriptionSasPay(trackingCode) {
        const phone = document.getElementById('pay-phone').value.trim();
        const network = document.querySelector('input[name="network-pay"]:checked').value;
        if (!phone || !/^01[0-9]{8}$/.test(phone)) { alert("Numéro invalide."); return; }
        
        const btn = document.getElementById('btn-payer-inscription');
        btn.disabled = true; btn.innerText = "Envoi...";

        try {
          const response = await fetch('/api/paiement/saspay/initier', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              montant: 1500,
              telephone: "+229" + phone,
              nom: "Professionnel",
              email: "",
              network: network,
              description: "INSCRIPTION|" + trackingCode // 👈 Identifiant pour le webhook
            })
          });
          const data = await response.json();
  if (data.ok) {
    Swal.fire({
      icon: 'info',
      title: 'Demande envoyée !',
      text: '📱 Une demande de paiement a été envoyée sur votre téléphone. Veuillez entrer votre code secret Mobile Money pour valider.',
      confirmButtonText: "J'ai compris",
      confirmButtonColor: '#10b981'
    });
    btn.innerText = "⏳ En attente..."; 
    attendrePaiementInscription(0);
  } else {
    Swal.fire({
      icon: 'error',
      title: 'Oups...',
      text: "Erreur : " + (data.error || "Échec de l'initiation."),
      confirmButtonText: 'Réessayer',
      confirmButtonColor: '#ef4444'
    });
    btn.disabled = false; btn.innerText = "💳 Payer 1500 FCFA";
  }
} catch (e) { 
  Swal.fire({
    icon: 'error',
    title: 'Erreur réseau',
    text: 'Impossible de contacter le serveur. Vérifiez votre connexion.',
    confirmButtonText: 'Fermer',
    confirmButtonColor: '#ef4444'
  });
  btn.disabled = false; btn.innerText = "💳 Payer 1500 FCFA"; 
}
      }

      async function attendrePaiementInscription(n) {
        if (n > 40) {
          Swal.fire({ icon: 'warning', title: 'Paiement non confirmé', text: "Nous n'avons pas reçu la confirmation du paiement. Si vous avez été débité, votre inscription sera validée automatiquement. Vous pouvez reprendre à tout moment avec votre code de suivi.", confirmButtonColor: '#f59e0b' });
          var b = document.getElementById('btn-payer-inscription'); if (b) { b.disabled = false; b.innerText = "💳 Payer 1500 FCFA"; }
          return;
        }
        try {
          var r = await fetch('/paiement/${trackingCode}/statut'); var d = await r.json();
          if (d.paid) {
            Swal.fire({ icon: 'success', title: 'Paiement réussi !', text: 'Votre inscription est enregistrée et en cours de validation.', confirmButtonColor: '#10b981', allowOutsideClick: false }).then(function () { location.href = '/suivi'; });
            return;
          }
        } catch (e) {}
        setTimeout(function () { attendrePaiementInscription(n + 1); }, 4000);
      }
      addFailedListener(function () {
        Swal.fire({ icon: 'error', title: 'Paiement échoué', text: "Le paiement n'a pas abouti. Vous pouvez réessayer avec votre code de suivi ${trackingCode}.", confirmButtonColor: '#ef4444' });
      });

      function payerAvecKkiapay() {
        openKkiapayWidget({ amount: 1500, api_key: "${process.env.KKIAPAY_PUBLIC_KEY}", sandbox: ${process.env.KKIAPAY_SANDBOX === "true"}, callback: "${APP_URL}/paiement/verifier?tracking=${trackingCode}", data: "${trackingCode}" });
      }
      addSuccessListener(function(r) {
        if (r && r.transactionId) window.location.href = "/paiement/verifier?tracking=${trackingCode}&transaction_id=" + r.transactionId;
      });
    </script>
  `, proConnected));
});
  router.get("/mon-compte/reinitialiser", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    res.send(page("Mot de passe oublié", `
      <section class="card" style="max-width: 450px; margin: 40px auto;">
        <h1 style="text-align:center; font-size:22px;">🔐 Mot de passe oublié</h1>
        <p style="font-size:14px; color:#6b7280; text-align:center; margin-bottom:20px;">
          Entrez votre numéro de téléphone pour recevoir un code de vérification.
        </p>
        
        <form action="/mon-compte/reinitialiser" method="POST">
          <label class="fancy-label">Votre téléphone *</label>
          <input name="phone" type="tel" required pattern="01[0-9]{8}" placeholder="01XXXXXXXX" class="fancy-input" style="text-align:center;">

          <div id="tm-captcha" style="margin-bottom:10px;"></div>
          <script src="/captcha.js"></script>
          <div style="display:flex; gap:10px; margin-bottom:14px;">
            <input name="otp_code" placeholder="Code de vérification" required class="fancy-input" style="margin-bottom:0;">
            <button type="button" onclick="demanderCodeReset()" style="margin-bottom:0; padding: 12px; white-space: nowrap; background: #3b82f6; color: white; border: none; border-radius: 12px; cursor: pointer; font-weight:bold;">Recevoir</button>
          </div>

          <label class="fancy-label">Nouveau mot de passe *</label>
          <input name="new_password" type="password" required minlength="6" placeholder="Au moins 6 caractères" class="fancy-input">
          
          <button type="submit" class="success" style="width:100%; padding:14px; font-size:16px; border-radius:12px; margin-top:10px;">Changer mon mot de passe</button>
        </form>
        
        <p style="text-align:center; margin-top:20px;"><a href="/mon-compte" style="color:#6b7280; font-size:14px;">← Retour à la connexion</a></p>
      </section>

      <script>
        async function demanderCodeReset() {
          const phoneInput = document.querySelector('input[name="phone"]');
          if (!phoneInput.value || !/^01[0-9]{8}$/.test(phoneInput.value)) {
            alert("Veuillez entrer un numéro valide (ex: 01XXXXXXXX)");
            return;
          }
          const captcha = tmCaptchaToken();
         if (!captcha) { alert("Cochez la case « Je ne suis pas un robot »."); return; }

         const btn = event.target;
         btn.innerText = "Envoi..."; btn.disabled = true;
          
          try {
            const res = await fetch('/api/send-otp', {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({ phone: phoneInput.value, recaptcha: captcha })
            });
            const data = await res.json();
            if (data.ok) {
              alert("✅ Code envoyé ! Vérifiez vos SMS.");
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
  </script>
`, proConnected));
  });

  router.post("/mon-compte/reinitialiser", async (req, res) => {
    const phone = cleanBeninPhone(req.body.phone);
    const otpCode = String(req.body.otp_code || "").trim();
    const newPassword = String(req.body.new_password || "");

    if (!phone || !otpCode || newPassword.length < 6) return res.redirect(303, "/mon-compte/reinitialiser");

    try {
      const isCodeValid = await verifyOTP(phone, otpCode);
      if (!isCodeValid) {
        return res.status(400).send(page("Erreur", "<h2>Code de vérification invalide ou expiré.</h2><a href='/mon-compte/reinitialiser'>Réessayer</a>", null));
      }

      const result = await pool.query(`SELECT id FROM client_codes WHERE phone = $1`, [phone]);
      if (!result.rows.length) {
        return res.status(404).send(page("Erreur", "<h2>Aucun compte trouvé avec ce numéro.</h2><a href='/mon-compte'>Retour</a>", null));
      }

      const passwordHash = await bcrypt.hash(newPassword, 12);
      await pool.query(`UPDATE client_codes SET password_hash = $1 WHERE phone = $2`, [passwordHash, phone]);

      res.send(page("Succès", `
        <section class="card" style="text-align:center; max-width: 500px; margin: 40px auto;">
          <h1 style="color:#10b981;">✅ Mot de passe modifié</h1>
          <p>Votre mot de passe a bien été réinitialisé.</p>
          <a href="/mon-compte" class="button success" style="margin-top:20px; width:100%;">Se connecter</a>
        </section>
      `, null));
    } catch (e) {
      console.error("Erreur réinit client :", e);
      res.status(500).send(page("Erreur", "<h2>Erreur technique.</h2>", null));
    }
  });

  router.post("/mon-compte/supprimer", async (req, res) => {
    const visitorId = getOrCreateVisitorId(req, res);
    try {
      await pool.query(`DELETE FROM client_favorites WHERE visitor_id = $1`, [visitorId]);
      await pool.query(`DELETE FROM client_codes WHERE visitor_id = $1`, [visitorId]);
      
      res.append("Set-Cookie", `tm_visitor_id=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
      res.redirect(303, "/");
    } catch (e) {
      res.status(500).send(page("Erreur", "<h2>Erreur lors de la suppression.</h2>", null));
    }
  });

  router.get("/pro/:id/agences", async (req, res) => {
    const proConnected = await getConnectedPro(req);
    const id = Number(req.params.id);
    
    const proResult = await pool.query(`SELECT id, full_name, company_name FROM professional_applications WHERE id = $1 AND status = 'approved' AND (subscription_status IS NULL OR subscription_status = 'active') AND (subscription_expires_at IS NULL OR subscription_expires_at > NOW())`, [id]);
    if (!proResult.rows.length) return res.redirect(303, "/");
    const person = proResult.rows[0];
    const displayName = person.company_name?.trim() || person.full_name;

    const agenciesResult = await pool.query(`SELECT * FROM agencies WHERE parent_pro_id = $1 AND status = 'approved' AND (closed_at IS NULL OR closed_visible_until > NOW()) ORDER BY created_at DESC`, [id]);

    const agencesHtml = agenciesResult.rows.map(ag => `
      <a href="/agence/${ag.id}" style="display:block; background:white; padding:20px; border-radius:16px; border:1px solid #e2e8f0; text-decoration:none; transition:all 0.2s; margin-bottom:16px;" onmouseover="this.style.borderColor='#3b82f6'; this.style.boxShadow='0 4px 12px rgba(59,130,246,0.1)'" onmouseout="this.style.borderColor='#e2e8f0'; this.style.boxShadow='none'">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <div>
            <div style="font-weight:700; color:#1e293b; font-size:18px; margin-bottom:4px;">🏢 ${escapeHtml(ag.name)}</div>
            <div style="font-size:14px; color:#64748b;">📍 ${escapeHtml(ag.address)}</div>
          </div>
          <div style="color:#2563eb; font-weight:600; font-size:14px;">Voir →</div>
        </div>
      </a>
    `).join("");

    res.send(page(`Agences de ${displayName}`, `
      <div style="max-width: 700px; margin: 40px auto;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <h1 style="margin:0; font-size:24px;">🏢 Agences de ${escapeHtml(displayName)}</h1>
          <a href="/pro/${person.id}" class="button secondary" style="margin:0;">← Retour au profil</a>
        </div>
        
        <p style="color:#64748b; margin-bottom:24px;">Voici les adresses physiques de ce professionnel :</p>
        
        ${agencesHtml || "<p>Aucune agence disponible pour le moment.</p>"}
      </div>
    `, proConnected));
  });

  router.get("/api/neighborhoods", (req, res) => {
    const city = String(req.query.city || "").trim();
    if (!city) return res.json({ neighborhoods: [] });

    const quartiers = QUARTIERS_BENIN[city] ? [...QUARTIERS_BENIN[city]] : []; 
    quartiers.push("Autre");

    res.json({ neighborhoods: quartiers });
  });
// ==========================================
// PAGE PUBLIQUE DES PROMOTIONS
// ==========================================
// QR code du profil public (image PNG) : pointe directement vers /pro/:id
router.get("/pro/:id/qr.png", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(404).end();
  try {
    const ok = await pool.query(`SELECT 1 FROM professional_applications WHERE id = $1 AND status = 'approved'`, [id]);
    if (!ok.rows.length) return res.status(404).end();
    const png = await QRCode.toBuffer(`${APP_URL}/pro/${id}`, { width: 600, margin: 2, errorCorrectionLevel: 'M' });
    res.set({ "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" });
    if (req.query.download) res.set("Content-Disposition", `attachment; filename="trouvemoi-pro-${id}.png"`);
    res.send(png);
  } catch (e) { res.status(500).end(); }
});

router.post("/api/promotions/:id/like", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id)) return res.status(400).json({ ok: false });
  const vid = getOrCreateVisitorId(req, res);
  if (!(await takeRateLimit("promo-like:" + vid, 60, 10 * 60 * 1000))) return res.status(429).json({ ok: false });
  const exists = await pool.query(`SELECT 1 FROM promotions WHERE id = $1 AND status = 'active'`, [id]);
  if (!exists.rows.length) return res.status(404).json({ ok: false });
  const del = await pool.query(`DELETE FROM promotion_likes WHERE promo_id = $1 AND visitor_id = $2`, [id, vid]);
  if (!del.rowCount) await pool.query(`INSERT INTO promotion_likes (promo_id, visitor_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, vid]);
  const c = await pool.query(`SELECT COUNT(*) AS n FROM promotion_likes WHERE promo_id = $1`, [id]);
  res.json({ ok: true, liked: !del.rowCount, count: Number(c.rows[0].n) });
});

router.get("/api/promotions/:id/comments", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id)) return res.status(400).json({ ok: false });
  const r = await pool.query(`SELECT author_name, body FROM promotion_comments WHERE promo_id = $1 ORDER BY id DESC LIMIT 50`, [id]);
  res.json({ ok: true, comments: r.rows.reverse() });
});

router.post("/api/promotions/:id/comments", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id)) return res.status(400).json({ ok: false });
  const vid = getOrCreateVisitorId(req, res);
  if (!(await takeRateLimit("promo-comment:" + vid, 10, 60 * 60 * 1000))) return res.status(429).json({ ok: false, error: "Trop de commentaires, réessayez plus tard." });
  const name = String(req.body.name || "").trim().slice(0, 60);
  const body = String(req.body.body || "").trim().slice(0, 500);
  if (!name || !body) return res.status(400).json({ ok: false, error: "Prénom et commentaire requis." });
  const exists = await pool.query(`SELECT 1 FROM promotions WHERE id = $1 AND status = 'active'`, [id]);
  if (!exists.rows.length) return res.status(404).json({ ok: false, error: "Promotion introuvable." });
  await pool.query(`INSERT INTO promotion_comments (promo_id, visitor_id, author_name, body) VALUES ($1, $2, $3, $4)`, [id, vid, name, body]);
  res.json({ ok: true });
});

router.get("/promotions", async (req, res) => {
  const proConnected = await getConnectedPro(req);
  const promoVisitorId = getOrCreateVisitorId(req, res);
  
  // On récupère uniquement les promos actives qui ne sont pas encore expirées
  const promos = await pool.query(`
    SELECT pr.*, pa.full_name, pa.company_name, pa.city, pa.profession,
      (SELECT COUNT(*) FROM promotion_likes l WHERE l.promo_id = pr.id) AS likes_count,
      EXISTS(SELECT 1 FROM promotion_likes l WHERE l.promo_id = pr.id AND l.visitor_id = $1) AS liked,
      (SELECT COUNT(*) FROM promotion_comments c WHERE c.promo_id = pr.id) AS comments_count
    FROM promotions pr 
    JOIN professional_applications pa ON pr.pro_id = pa.id 
    WHERE pr.status = 'active' AND pr.end_date > NOW() 
    ORDER BY pr.end_date ASC
  `, [promoVisitorId]);

  let cards = promos.rows.map(p => {
  const name = p.company_name || p.full_name;
  const daysLeft = Math.ceil((new Date(p.end_date) - new Date()) / (1000 * 60 * 60 * 24));
  
  // 👇 CALCUL DU POURCENTAGE DE RÉDUCTION
  const discount = Math.round(((p.old_price - p.promo_price) / p.old_price) * 100);

  return `
    <article class="pro-card promo-item" id="promo-${p.id}" data-search="${escapeHtml(fold([p.title, p.description, name, p.city, p.profession].join(' ')))}" style="border:2px solid #10b981; position:relative; padding-top:20px;">
      <div style="position:absolute; top:-12px; left:50%; transform:translateX(-50%); background:#ef4444; color:white; padding:5px 15px; border-radius:20px; font-size:12px; font-weight:bold; white-space:nowrap; box-shadow:0 2px 5px rgba(0,0,0,0.2);">
        ⏳ ${daysLeft} jour(s) restant(s)
      </div>
      
      <div style="position:absolute; top:10px; right:10px; background:#10b981; color:white; padding:4px 10px; border-radius:8px; font-size:13px; font-weight:900; box-shadow:0 2px 4px rgba(0,0,0,0.2);">
        -${discount}%
      </div>

      ${p.photo_1 ? `<img src="${p.photo_1}" loading="lazy" style="width:100%; height:180px; object-fit:cover; border-radius:12px; margin-bottom:15px;">` : ''}
      
      <div class="pro-name" style="font-size:20px; color:#1e3a8a;">${escapeHtml(p.title)}</div>
      <div class="pro-meta" style="font-size:13px; margin-bottom:10px;">Par <strong>${escapeHtml(name)}</strong> à ${escapeHtml(p.city)}</div>
      
      <p style="font-size:14px; color:#475569; margin-bottom:15px;">${escapeHtml(p.description)}</p>
      
      <div style="margin-top:auto; background:#f8fafc; padding:15px; border-radius:12px; text-align:center;">
        <div style="text-decoration:line-through; color:#ef4444; font-size:15px; margin-bottom:5px;">
          Prix normal : ${p.old_price} FCFA
        </div>
        <div style="color:#10b981; font-size:26px; font-weight:900;">
          ${p.promo_price} FCFA
        </div>
      </div>
      
      <a href="/pro/${p.pro_id}" class="button success" style="margin-top:15px; width:100%;">Voir le profil du pro</a>

      <div style="display:flex; justify-content:space-between; font-size:13px; color:#64748b; margin-top:14px; padding:0 4px;">
        <span>👍 <span id="likes-${p.id}">${Number(p.likes_count)}</span></span>
        <span><span id="ccount-${p.id}">${Number(p.comments_count)}</span> commentaire(s)</span>
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:6px; border-top:1px solid #e2e8f0; margin-top:8px; padding-top:8px;">
        <button type="button" id="likebtn-${p.id}" onclick="togglePromoLike(${p.id})" style="background:${p.liked ? '#e7f0ff' : 'transparent'}; color:${p.liked ? '#1d4ed8' : '#475569'}; border:none; padding:10px 4px; border-radius:8px; font-weight:700; font-size:14px; cursor:pointer;">👍 J'aime</button>
        <button type="button" onclick="togglePromoComments(${p.id})" style="background:transparent; color:#475569; border:none; padding:10px 4px; border-radius:8px; font-weight:700; font-size:14px; cursor:pointer;">💬 Commenter</button>
        <button type="button" onclick="sharePromo(${p.id}, ${JSON.stringify(p.title).replace(/</g, '\\u003c').replace(/"/g, '&quot;')})" style="background:transparent; color:#475569; border:none; padding:10px 4px; border-radius:8px; font-weight:700; font-size:14px; cursor:pointer;">↪️ Partager</button>
      </div>
      <div id="comments-${p.id}" style="display:none; margin-top:10px;"></div>
    </article>
  `;
}).join("");

  res.send(page("Promotions", `
    <div style="text-align:center; margin: 30px 0;">
      <h1 style="color:#10b981; font-size:36px; margin-bottom:10px;">🔥 Les Bonnes Affaires</h1>
      <p style="color:#64748b; font-size:16px;">Profitez des promotions exclusives de nos professionnels.</p>
    </div>
    
    ${promos.rows.length > 6 ? `<div style="max-width:480px; margin:0 auto 20px;"><input type="search" id="promo-search" placeholder="🔍 Rechercher une promotion, un pro, une ville…" oninput="filterPromos(this.value)" style="width:100%; padding:12px 16px; border:1px solid #cbd5e1; border-radius:999px; box-sizing:border-box;"></div>` : ""}
    <div class="pros-grid">
      ${cards || `
        <div class="card" style="text-align:center; padding:50px 20px; grid-column: 1 / -1;">
          <div style="font-size:40px; margin-bottom:15px;">📭</div>
          <h3>Aucune promotion en cours</h3>
          <p style="color:#64748b;">Revenez bientôt pour découvrir les offres de nos professionnels.</p>
          <a href="/" class="button" style="margin-top:15px;">Retour à l'accueil</a>
        </div>
      `}
    </div>
    <script>
      function foldTxt(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }
      function filterPromos(q) {
        q = foldTxt(q).trim();
        document.querySelectorAll('.promo-item').forEach(function (el) { el.style.display = !q || el.getAttribute('data-search').indexOf(q) !== -1 ? '' : 'none'; });
      }
      function togglePromoLike(id) {
        fetch('/api/promotions/' + id + '/like', { method: 'POST' }).then(function (r) { return r.json(); }).then(function (d) {
          if (!d.ok) return;
          document.getElementById('likes-' + id).textContent = d.count;
          var b = document.getElementById('likebtn-' + id);
          b.style.background = d.liked ? '#e7f0ff' : 'transparent'; b.style.color = d.liked ? '#1d4ed8' : '#475569';
        });
      }
      function renderComments(id, list) {
        var box = document.getElementById('comments-' + id);
        box.querySelectorAll('.cmt').forEach(function (n) { n.remove(); });
        var anchor = box.querySelector('form');
        list.forEach(function (c) {
          var d = document.createElement('div'); d.className = 'cmt';
          d.style.cssText = 'background:#f1f5f9; border-radius:12px; padding:8px 12px; margin-bottom:6px; font-size:13px;';
          var n = document.createElement('strong'); n.textContent = c.author_name; d.appendChild(n);
          d.appendChild(document.createElement('br'));
          d.appendChild(document.createTextNode(c.body));
          box.insertBefore(d, anchor);
        });
        document.getElementById('ccount-' + id).textContent = list.length;
      }
      function togglePromoComments(id) {
        var box = document.getElementById('comments-' + id);
        if (box.style.display === 'block') { box.style.display = 'none'; return; }
        box.style.display = 'block';
        if (!box.querySelector('form')) {
          var f = document.createElement('form');
          f.style.cssText = 'display:grid; gap:6px; margin-top:8px;';
          f.innerHTML = '<input name="name" maxlength="60" placeholder="Votre prénom" required style="padding:9px; border:1px solid #cbd5e1; border-radius:8px;"><textarea name="body" maxlength="500" rows="2" placeholder="Écrire un commentaire…" required style="padding:9px; border:1px solid #cbd5e1; border-radius:8px;"></textarea><button type="submit" style="background:#1e3a8a; color:#fff; border:none; padding:10px; border-radius:8px; font-weight:700; cursor:pointer;">Publier</button>';
          f.onsubmit = function (e) {
            e.preventDefault();
            fetch('/api/promotions/' + id + '/comments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: f.name.value, body: f.body.value }) })
              .then(function (r) { return r.json(); }).then(function (d) {
                if (d.ok) { f.body.value = ''; loadComments(id); } else { Swal.fire({ icon: 'error', title: 'Commentaire non publié', text: d.error || 'Réessayez.', confirmButtonColor: '#ef4444' }); }
              });
          };
          box.appendChild(f);
        }
        loadComments(id);
      }
      function loadComments(id) {
        fetch('/api/promotions/' + id + '/comments').then(function (r) { return r.json(); }).then(function (d) { if (d.ok) renderComments(id, d.comments); });
      }
      function sharePromo(id, title) {
        var url = location.origin + '/promotions#promo-' + id;
        if (navigator.share) { navigator.share({ title: title, text: 'Découvrez cette promotion sur TrouveMoi', url: url }).catch(function () {}); return; }
        var u = encodeURIComponent(url), t = encodeURIComponent(title);
        Swal.fire({ title: 'Partager', showConfirmButton: false, showCloseButton: true,
          html: '<div style="display:grid; gap:8px;"><a href="https://wa.me/?text=' + t + '%20' + u + '" target="_blank" rel="noopener" style="background:#25d366; color:#fff; padding:10px; border-radius:8px; text-decoration:none; font-weight:700;">WhatsApp</a><a href="https://www.facebook.com/sharer/sharer.php?u=' + u + '" target="_blank" rel="noopener" style="background:#1877f2; color:#fff; padding:10px; border-radius:8px; text-decoration:none; font-weight:700;">Facebook</a><a href="https://twitter.com/intent/tweet?text=' + t + '&url=' + u + '" target="_blank" rel="noopener" style="background:#111827; color:#fff; padding:10px; border-radius:8px; text-decoration:none; font-weight:700;">X</a><a href="https://t.me/share/url?url=' + u + '&text=' + t + '" target="_blank" rel="noopener" style="background:#229ed9; color:#fff; padding:10px; border-radius:8px; text-decoration:none; font-weight:700;">Telegram</a><button type="button" onclick="navigator.clipboard.writeText(\'' + url + '\'); Swal.fire({icon:\'success\', title:\'Lien copié\', timer:1200, showConfirmButton:false});" style="background:#64748b; color:#fff; padding:10px; border:none; border-radius:8px; font-weight:700; cursor:pointer;">Copier le lien</button></div>' });
      }
    </script>
  `, proConnected));
});
  // ==========================================
// --- PAGE FAQ / CENTRE D'AIDE ---
// ==========================================
router.get("/faq", async (req, res) => {
  const proConnected = await getConnectedPro(req);

  const faqItem = (question, answer) => `
    <details style="background:white; margin-bottom:12px; padding:16px 20px; border-radius:12px; border:1px solid #e2e8f0; box-shadow:0 2px 4px rgba(0,0,0,0.03);">
      <summary style="cursor:pointer; font-weight:700; color:#1e3a8a; font-size:16px; list-style:none; display:flex; justify-content:space-between; align-items:center;">
        ${question}
        <span style="color:#f59e0b; font-size:20px; font-weight:bold;">+</span>
      </summary>
      <p style="margin-top:12px; color:#475569; font-size:15px; line-height:1.6;">${answer}</p>
    </details>
  `;

  const content = `
    <style>
      details[open] summary span { transform: rotate(45deg); display:inline-block; }
      details summary::-webkit-details-marker { display:none; }
    </style>

    <section style="max-width: 800px; margin: 30px auto;">
      <div style="text-align:center; margin-bottom:30px;">
        <h1 style="color:#1e3a8a; font-size:32px; margin-bottom:10px;">❓ Centre d'Aide (FAQ)</h1>
        <p style="color:#64748b; font-size:16px;">Trouvez rapidement les réponses à vos questions.</p>
      </div>

      <!-- SECTION CLIENTS -->
      <h2 style="color:#10b981; font-size:22px; margin: 25px 0 15px 0; border-bottom: 2px solid #10b981; padding-bottom: 8px;">🤝 Pour les Clients</h2>
      ${faqItem("L'utilisation de TrouveMoi est-elle payante ?", "Non, TrouveMoi est <strong>100% gratuit</strong> pour les clients. Vous pouvez rechercher un professionnel, voir ses avis et le contacter sans rien payer.")}
      ${faqItem("Comment contacter un professionnel ?", "Sur la fiche du professionnel, cliquez sur <strong>Appeler</strong> ou <strong>WhatsApp</strong>. Vous serez directement mis en relation. Si le pro a masqué son numéro, utilisez le bouton Contacter.")}
      ${faqItem("Dois-je payer le professionnel sur le site ?", "Non. Le paiement des prestations se fait directement entre vous et le pro. <strong>⚠️ Attention :</strong> ne payez jamais avant d'avoir rencontré le professionnel.")}
      ${faqItem("Comment laisser un avis ?", "Après avoir contacté un professionnel via TrouveMoi, rendez-vous sur son profil et cliquez sur <strong>Laisser un avis</strong>. Les avis sont vérifiés avant publication.")}

      <!-- SECTION PROS -->
      <h2 style="color:#2563eb; font-size:22px; margin: 35px 0 15px 0; border-bottom: 2px solid #2563eb; padding-bottom: 8px;">💼 Pour les Professionnels</h2>
      ${faqItem("Combien coûte l'inscription sur TrouveMoi ?", "L'inscription est de <strong>1 500 FCFA</strong> (frais de dossier uniques). Ensuite, l'abonnement est de <strong>600 FCFA/mois</strong>, mais les <strong>6 premiers mois sont 100% gratuits</strong> après validation de votre profil !")}
      ${faqItem("Pourquoi mon profil n'apparaît plus dans les recherches ?", "Si votre profil n'est plus visible, c'est que votre abonnement a expiré. Connectez-vous à votre Espace Pro et cliquez sur <strong>Payer mon abonnement</strong> pour le réactiver immédiatement.")}
      ${faqItem("Qu'est-ce que la vérification KYC ?", "C'est la vérification de votre identité (NPI, photo visage, pièce d'identité). Elle est obligatoire pour rassurer les clients. Les pros vérifiés reçoivent un badge bleu ✔️ et plus de clients.")}
      ${faqItem("Comment lancer une promotion ?", "Dans votre Espace Pro, cliquez sur le bandeau orange <strong>Créer une promo</strong>. Choisissez la durée (3j = 2000F, 7j = 3000F, 15j = 5000F, 30j = 8000F), ajoutez vos photos et votre prix barré. Vous apparaîtrez sur la page d'accueil !")}
      ${faqItem("Comment fonctionne le parrainage ?", "Dans votre Espace Pro, copiez votre lien de parrainage. Gagnez <strong>100 FCFA</strong> par professionnel qui s'inscrit et paie avec votre lien. Votre bonus est ajouté à votre solde de parrainage et sert à régler automatiquement vos abonnements, promotions et agences.")}

      <!-- SECTION PAIEMENTS & SÉCURITÉ -->
      <h2 style="color:#f59e0b; font-size:22px; margin: 35px 0 15px 0; border-bottom: 2px solid #f59e0b; padding-bottom: 8px;">💳 Paiements & Sécurité</h2>
      ${faqItem("Quels sont les moyens de paiement acceptés ?", "Nous acceptons les paiements Mobile Money (<strong>MTN, Moov, Celtiis</strong>) via SasPay, ainsi que les cartes bancaires via Kkiapay.")}
      ${faqItem("J'ai payé mais mon profil n'est pas activé, que faire ?", "L'activation est automatique dès que le paiement est confirmé, ce qui peut prendre quelques minutes. Patientez, puis actualisez la page. Si le problème persiste, contactez notre support en indiquant votre numéro de suivi et la référence de la transaction.")}
      ${faqItem("Mes données sont-elles protégées ?", "Oui. TrouveMoi (ADK Services) respecte la loi sur la protection des données (APDP). Vos documents KYC sont chiffrés et ne sont jamais partagés aux clients.")}

      <div style="text-align:center; margin-top:40px; padding:25px; background:#f8fafc; border-radius:16px; border:1px solid #e2e8f0;">
        <h3 style="margin-bottom:10px; color:#1e293b;">Vous n'avez pas trouvé votre réponse ?</h3>
        <a href="/contact" class="button" style="background:#2563eb;">📩 Contactez-nous</a>
      </div>
    </section>
  `;
  res.send(page("FAQ - Centre d'aide", content, proConnected));
});
  return router;
};
