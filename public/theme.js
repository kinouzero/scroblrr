(() => {
  const key = 'streamrr-theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  const preference = (value) => value === 'light' || value === 'dark' ? value : 'system';

  let selected = 'system';
  let toggle;
  let followSystem;
  const choices = new Map();
  try {
    selected = preference(localStorage.getItem(key));
  } catch {
    // The theme works for this page even if the browser blocks storage.
  }

  function applyTheme() {
    const theme = selected === 'system' ? (system.matches ? 'dark' : 'light') : selected;
    root.dataset.theme = theme;
    themeColor.content = theme === 'dark' ? '#18191f' : '#ffffff';
    toggle?.setAttribute('aria-checked', String(theme === 'dark'));
    if (followSystem) followSystem.checked = selected === 'system';
    for (const [value, button] of choices) button.setAttribute('aria-pressed', String(theme === value));
  }

  function chooseTheme(theme) {
    selected = theme;
    applyTheme();
    try {
      localStorage.setItem(key, selected);
    } catch {
      // The selected theme remains applied to the current page.
    }
  }

  applyTheme();
  system.addEventListener('change', applyTheme);
  document.addEventListener('DOMContentLoaded', () => {
    toggle = document.getElementById('theme-toggle');
    followSystem = document.getElementById('theme-system');
    for (const value of ['light', 'dark']) {
      const button = document.getElementById('theme-' + value);
      choices.set(value, button);
      button.addEventListener('click', () => chooseTheme(value));
    }
    applyTheme();
    toggle.hidden = false;
    document.getElementById('theme-system-label').hidden = false;

    toggle.addEventListener('click', () => {
      chooseTheme(root.dataset.theme === 'dark' ? 'light' : 'dark');
    });
    followSystem.addEventListener('change', () => {
      chooseTheme(followSystem.checked ? 'system' : root.dataset.theme);
    });

    window.addEventListener('storage', (event) => {
      if (event.storageArea !== localStorage || (event.key !== key && event.key !== null)) return;
      selected = preference(event.newValue);
      applyTheme();
    });
  });
})();
