// Tema claro / oscuro / sistema. Se carga en <head> para que no haya parpadeo.
// La preferencia vive en localStorage, compartido por la ventana principal y la paleta.

const THEME_KEY = 'tablero.theme';
const THEMES = ['system', 'light', 'dark'];
const SYSTEM_DARK = matchMedia('(prefers-color-scheme: dark)');

function getThemePref() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return THEMES.includes(v) ? v : 'system';
  } catch {
    return 'system';
  }
}

function setThemePref(pref) {
  try { localStorage.setItem(THEME_KEY, pref); } catch {}
  const root = document.documentElement;
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    root.classList.add('theme-anim');
    clearTimeout(setThemePref.t);
    setThemePref.t = setTimeout(() => root.classList.remove('theme-anim'), 250);
  }
  applyTheme();
}

function applyTheme() {
  const pref = getThemePref();
  const dark = pref === 'dark' || (pref === 'system' && SYSTEM_DARK.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  // Barra de título nativa de Windows: null = seguir al sistema.
  window.__TAURI__?.window?.getCurrentWindow()
    .setTheme(pref === 'system' ? null : pref)
    .catch(() => {});
  document.dispatchEvent(new CustomEvent('themechange', { detail: pref }));
}

applyTheme();
SYSTEM_DARK.addEventListener('change', applyTheme);
// Si se cambia en la otra ventana, este evento llega acá.
window.addEventListener('storage', (e) => { if (e.key === THEME_KEY) applyTheme(); });
