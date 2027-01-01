// Bloc de paiement Saspay réutilisable (styles en ligne) pour les pages de paiement de l'espace pro.
// Le paiement est confirmé par le webhook ; la page interroge ensuite `statusUrl` jusqu'à confirmation.
const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function saspayBlock({ desc, amount, pro, statusUrl, successTitle, successText, redirectTo }) {
  const networks = [["mtn_bj", "MTN"], ["moov_bj", "Moov"], ["celtiis_bj", "Celtiis"]];
  const phone = String(pro.phone || "").replace(/^\+?229/, "");
  return `
  <div style="margin-top:14px; text-align:left;">
    <button type="button" id="sp-toggle" onclick="document.getElementById('sp-form').style.display='block'; this.style.display='none';" style="width:100%; padding:16px; background:#0f766e; color:#fff; border:none; border-radius:8px; font-size:18px; font-weight:bold; cursor:pointer;">📱 Payer ${Number(amount).toLocaleString("fr-FR")} FCFA avec Saspay</button>
    <div id="sp-form" style="display:none; background:#f8fafc; border:1px solid #e2e8f0; padding:16px; border-radius:12px;">
      <div style="font-weight:bold; margin-bottom:8px;">Réseau Mobile Money</div>
      <div style="display:flex; gap:10px; margin-bottom:12px;">
        ${networks.map(([v, l], i) => `<label style="flex:1; text-align:center; border:2px solid #e2e8f0; border-radius:10px; padding:10px 4px; cursor:pointer; background:#fff;"><input type="radio" name="sp-network" value="${v}" ${i === 0 ? "checked" : ""}> ${l}</label>`).join("")}
      </div>
      <input type="tel" id="sp-phone" placeholder="Numéro Mobile Money (01XXXXXXXX)" maxlength="10" value="${esc(phone)}" style="width:100%; box-sizing:border-box; padding:12px; border:1px solid #cbd5e1; border-radius:8px;">
      <button type="button" id="sp-pay" onclick="spPayer()" style="width:100%; margin-top:12px; padding:14px; background:#0f766e; color:#fff; border:none; border-radius:10px; font-weight:bold; font-size:16px; cursor:pointer;">Confirmer le paiement</button>
    </div>
  </div>
  <script>
    var SP_SINCE = ${Date.now()};
    async function spPayer() {
      var phone = document.getElementById('sp-phone').value.trim();
      if (!/^01[0-9]{8}$/.test(phone)) { Swal.fire({ icon: 'error', title: 'Numéro invalide', text: 'Entrez un numéro au format 01XXXXXXXX.', confirmButtonColor: '#ef4444' }); return; }
      var btn = document.getElementById('sp-pay'); btn.disabled = true; btn.innerText = '⏳ Traitement...';
      try {
        var r = await fetch('/api/paiement/saspay/initier', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          montant: ${Number(amount)}, telephone: '+229' + phone, nom: ${JSON.stringify(pro.full_name || "Pro")}, email: ${JSON.stringify(pro.contact_email || "")},
          network: document.querySelector('input[name="sp-network"]:checked').value, description: ${JSON.stringify(desc)} }) });
        var d = await r.json();
        if (!d.ok) throw new Error(d.error || 'Échec');
        Swal.fire({ icon: 'info', title: 'Confirmez sur votre téléphone', text: 'Entrez votre code secret Mobile Money pour valider.', showConfirmButton: false, allowOutsideClick: false, didOpen: function () { Swal.showLoading(); } });
        spAttendre(0);
      } catch (e) {
        btn.disabled = false; btn.innerText = 'Confirmer le paiement';
        Swal.fire({ icon: 'error', title: 'Paiement échoué', text: e.message || 'Échec de l\\'initiation.', confirmButtonColor: '#ef4444' });
      }
    }
    async function spAttendre(n) {
      if (n > 40) { Swal.fire({ icon: 'warning', title: 'Paiement non confirmé', text: 'Nous n\\'avons pas reçu la confirmation. Si vous avez été débité, le service sera activé automatiquement.', confirmButtonColor: '#f59e0b' }); var b = document.getElementById('sp-pay'); b.disabled = false; b.innerText = 'Confirmer le paiement'; return; }
      try {
        var r = await fetch(${JSON.stringify(statusUrl)} + '&since=' + SP_SINCE); var d = await r.json();
        if (d.done) {
          Swal.fire({ icon: 'success', title: ${JSON.stringify(successTitle)}, text: ${JSON.stringify(successText)}, confirmButtonText: 'Continuer', confirmButtonColor: '#10b981', allowOutsideClick: false }).then(function () { location.href = ${JSON.stringify(redirectTo)}; });
          return;
        }
      } catch (e) {}
      setTimeout(function () { spAttendre(n + 1); }, 4000);
    }
  </script>`;
}

module.exports = { saspayBlock };
