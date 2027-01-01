// Mise en forme simple des articles de blog (texte saisi par l'admin, toujours échappé avant transformation).
//   # Titre            -> titre en gras
//   ## Sous-titre      -> sous-titre en gras
//   **texte**          -> texte en gras
//   ![légende](https://...)  -> photo illustrant le bloc
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function inline(line) {
  return escapeHtml(line).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
}

function renderBlogContent(text) {
  const blocks = String(text || "").replace(/\r\n/g, "\n").split(/\n{2,}/);
  return blocks.map((block) => {
    const trimmed = block.trim();
    if (!trimmed) return "";
    const img = trimmed.match(/^!\[([^\]\n]*)\]\((https:\/\/[^\s)]+)\)$/);
    if (img) {
      const alt = escapeHtml(img[1]);
      return `<figure style="margin:24px 0; text-align:center;"><img src="${escapeHtml(img[2])}" alt="${alt}" loading="lazy" style="max-width:100%; height:auto; border-radius:12px;">${alt ? `<figcaption style="font-size:13px; color:#6b7280; margin-top:8px;">${alt}</figcaption>` : ""}</figure>`;
    }
    return trimmed.split("\n").map((line) => {
      const l = line.trim();
      if (/^## /.test(l)) return `<h3 style="font-size:20px; font-weight:800; color:#1e3a8a; margin:22px 0 8px;">${inline(l.slice(3))}</h3>`;
      if (/^# /.test(l)) return `<h2 style="font-size:26px; font-weight:900; color:#0f172a; margin:28px 0 10px;">${inline(l.slice(2))}</h2>`;
      const im = l.match(/^!\[([^\]\n]*)\]\((https:\/\/[^\s)]+)\)$/);
      if (im) return `<figure style="margin:24px 0; text-align:center;"><img src="${escapeHtml(im[2])}" alt="${escapeHtml(im[1])}" loading="lazy" style="max-width:100%; height:auto; border-radius:12px;"></figure>`;
      return `<p style="margin:0 0 12px;">${inline(l)}</p>`;
    }).join("");
  }).join("");
}

module.exports = { renderBlogContent };
