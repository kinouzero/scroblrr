import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../public/theme.js', import.meta.url), 'utf8');

function themePage(saved, { dark = false, blocked = false } = {}) {
  const localStorage = {
    getItem: () => {
      if (blocked) throw new Error('Storage disabled');
      return saved;
    },
    setItem: (key, value) => {
      if (blocked) throw new Error('Storage disabled');
      assert.equal(key, 'streamrr-theme');
      saved = value;
    },
  };
  const root = { dataset: {} };
  const button = () => Object.assign(new EventTarget(), {
    setAttribute(name, value) { this[name] = value; },
  });
  const toggle = button();
  const checkbox = new EventTarget();
  const controls = { 'theme-toggle': toggle, 'theme-system': checkbox, 'theme-system-label': {},
    'theme-light': button(), 'theme-dark': button() };
  const system = Object.assign(new EventTarget(), { matches: dark });
  const window = Object.assign(new EventTarget(), { matchMedia: () => system });
  const document = Object.assign(new EventTarget(), {
    documentElement: root, getElementById: (id) => controls[id], querySelector: () => ({}),
  });
  runInNewContext(script, { document, localStorage, window });
  document.dispatchEvent(new Event('DOMContentLoaded'));
  return {
    active: () => root.dataset.theme,
    saved: () => saved,
    checked: () => toggle['aria-checked'],
    followsSystem: () => checkbox.checked,
    choose(theme) { controls['theme-' + theme].dispatchEvent(new Event('click')); },
    preview(theme) { return controls['theme-' + theme]['aria-pressed']; },
    toggle() {
      toggle.dispatchEvent(new Event('click'));
    },
    followSystem(value) {
      checkbox.checked = value;
      checkbox.dispatchEvent(new Event('change'));
    },
    systemTheme(value) {
      system.matches = value === 'dark';
      system.dispatchEvent(new Event('change'));
    },
  };
}

test('system appearance updates live until a saved explicit theme takes precedence', () => {
  const page = themePage(null, { dark: true });
  assert.equal(page.active(), 'dark');
  assert.equal(page.checked(), 'true');
  assert.equal(page.followsSystem(), true);
  page.systemTheme('light');
  assert.equal(page.active(), 'light');
  assert.equal(page.checked(), 'false');

  page.toggle();
  assert.equal(page.saved(), 'dark');
  assert.equal(page.followsSystem(), false);
  const reloaded = themePage(page.saved());
  assert.equal(reloaded.active(), 'dark');
  reloaded.systemTheme('light');
  assert.equal(reloaded.active(), 'dark');

  reloaded.followSystem(true);
  assert.equal(reloaded.active(), 'light');
  assert.equal(reloaded.saved(), 'system');
});

test('disabling system appearance keeps the displayed theme even if the system changes', () => {
  const page = themePage(null, { dark: true });
  page.followSystem(false);
  page.systemTheme('light');
  assert.equal(page.active(), 'dark');
  assert.equal(page.saved(), 'dark');
});

test('appearance previews stay in sync with the header toggle and system preference', () => {
  const page = themePage(null, { dark: true });
  assert.equal(page.preview('dark'), 'true');
  page.choose('light');
  assert.equal(page.followsSystem(), false);
  assert.equal(page.checked(), 'false');
  assert.equal(page.saved(), 'light');
  page.toggle();
  assert.equal(page.preview('dark'), 'true');
  assert.equal(page.preview('light'), 'false');
  page.choose('dark');
  page.followSystem(true);
  page.systemTheme('light');
  assert.equal(page.preview('light'), 'true');
  assert.equal(page.saved(), 'system');
});

test('theme remains usable when the browser blocks storage', () => {
  const page = themePage(null, { dark: true, blocked: true });
  assert.equal(page.active(), 'dark');
  page.toggle();
  assert.equal(page.active(), 'light');
});
