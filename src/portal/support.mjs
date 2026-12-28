// Backd's public pages with a Support popup on them (src/supportpage.mjs, src/renewal.mjs): once the payment lands, the
// words around the popup give way to what comes next.
document.addEventListener('backd:unlocked', (e) => {
  const who = document.getElementById('who');
  if (who) who.textContent = e.detail.email;
  document.querySelectorAll('[data-before]').forEach((el) => { el.hidden = true; });
  document.querySelectorAll('[data-after]').forEach((el) => { el.hidden = false; });
});
