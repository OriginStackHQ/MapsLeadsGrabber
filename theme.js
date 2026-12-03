/*
 * theme.js - applies the saved dashboard theme before first paint.
 *
 * Loaded synchronously in dashboard.html's <head> so the page never flashes
 * the wrong theme. The actual switcher lives in dashboard.js; this only reads
 * the stored choice and sets <html data-theme="light|dark">. "auto" (or no
 * value) leaves the attribute off, so the CSS media query follows the OS.
 */
(() => {
  try {
    const theme = localStorage.getItem('mapsLeadGrabber.theme');
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.setAttribute('data-theme', theme);
    }
  } catch (e) {
    /* localStorage unavailable - fall back to the OS theme */
  }
})();