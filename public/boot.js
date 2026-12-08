// Hides the page for a moment while the saved tab is applied, so it does not flash.
// Runs from a file because the CSP blocks inline scripts. Always reveals within 2s.
(function () {
  const h = document.documentElement;
  h.classList.add('booting');
  window.dpReveal = function () { h.classList.remove('booting'); };
  setTimeout(window.dpReveal, 2000);
  window.addEventListener('error', window.dpReveal);
})();
