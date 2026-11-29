// Applied as a separate module (not inline) so the renderer CSP can stay
// `script-src 'self'`. Module scripts execute in document order, so the
// theme lands before main.tsx renders anything — no wrong-theme flash.
const LIGHT_THEME_IDS = new Set(["alabaster", "daylight"]);

try {
  const theme = localStorage.getItem("nexus-theme");
  if (theme) {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("theme-light", LIGHT_THEME_IDS.has(theme));
  }
} catch {
  /* storage unavailable (private mode) — default theme applies */
}
