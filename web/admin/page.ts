// The operator pages are static, script-light documents served by server/admin/routes.ts (and by
// the design preview's mock). Locators in tools/local-journey/admin.ts, the Fee AMM drivers and
// integration/demo-management pin the markup (see Backing.tsx). The stylesheet is styles.ts: the
// wallet's design system (web/design) plus the dashboard's own rules. The CSP allows no font,
// image, inline style or inline script.
//
// The sidebar is the wallet's (web/ui/Shell.tsx): the same class contract, rendered from the same
// components (Logo, Icon, Button, Badge, ThemeSwitchView) to static markup. /admin/tabs.js wires
// what React's handlers do in the wallet: the phone menu, the tabs and the theme switch.

import { createElement as h, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Badge, Button, Icon, Logo, ThemeSwitchView, type IconName, type Tone } from '../design'
import type { Level } from './Backing'
import { consoleCss, layer, managementCss } from './styles.ts'
import { topUpCss } from './TopUps.ts'

export const csp =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
  "form-action 'none'; frame-ancestors 'none'; base-uri 'none'"

// The top-up module's own rules sit in the `demo` layer, under every shared and admin rule;
// managementCss presents the panel.
export const css = consoleCss + layer('demo', topUpCss) + managementCss

const markup = (element: ReactElement) => renderToStaticMarkup(element)

// Served publicly at /admin/page.css on every deployment; /operator/page.css remains an alias
// only where the guarded operator sign-in exists. /admin/tabs.js runs render-blocking after the
// stylesheet and pins the stored theme before the body parses, so no other theme ever paints.
// The theme colours are the light and dark canvas tokens in web/design/tokens.css.
const head = `<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fffff0">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#1e2023">
<link rel="stylesheet" href="/admin/page.css">
<script src="/admin/tabs.js"></script>`

type Audience = 'operator' | 'public' | 'demo'
const audienceLabel = { operator: 'Operator', public: 'Read-only demo', demo: 'Admin dashboard' }

/** The wallet's brand with a second line naming the audience. */
const brand = (audience: Audience) =>
  markup(
    h(
      'div',
      { className: 'brand' },
      h(Logo),
      h('span', { className: 'brand-text' }, 'demoUSD', h('small', null, audienceLabel[audience])),
    ),
  )

export const login = `<!doctype html><html lang="en"><meta charset="utf-8">
<title>Operator sign in</title>
${head}
<main class="login">${brand('operator')}<h1>Operator sign in</h1>
<form method="post"><label>Operator credential <input type="password" required
 autocomplete="current-password"></label><button>Sign in</button></form><p role="status"></p>
<a href="/admin">View the read-only dashboard</a>
<script src="/operator/sign-in.js" defer></script></main></html>`

/** Sign in with the credential form, or out; `signedOut` is where sign-out lands. */
export const signIn = (signedOut: string) => `document.querySelector('form')
  .addEventListener('submit',async event=>{
  event.preventDefault(); const input=event.target.querySelector('input');
  const body=JSON.stringify(input ? {credential:input.value} : {}); if(input) input.value='';
  const path=input?'/api/operator/session':'/api/operator/logout';
  const status=document.querySelector('[role=status]');
  try { const r=await fetch(path,{method:'POST',body,
    headers:{'Content-Type':'application/json'},credentials:'same-origin',redirect:'error'});
    if(r.status===204) location.replace(input?'/admin':${JSON.stringify(signedOut)});
    else status.textContent=r.status===429?'Too many attempts. Try later.':'Request refused.';
  } catch { status.textContent='Operator service unavailable.'; }
});`
export const signInScript = signIn('/operator')

// Navigation items are plain fragment links; /admin/tabs.js upgrades them to tabs. A fragment
// inside a panel (#op-<id>, #sources) or a holder (#holder-<address>) selects its panel.
const tabs: [href: string, label: string, icon: IconName][] = [
  ['overview', 'Overview', 'home'],
  ['sheet', 'Balance sheet', 'redeem'],
  ['holders', 'Holders', 'wallet'],
  ['fee-amm', 'Fee AMM', 'bolt'],
  ['top-ups', 'Top ups', 'topUp'],
]
const navItem = ([href, label, icon]: (typeof tabs)[number]) =>
  markup(h('a', { className: 'nav-item', href: `#${href}` }, h(Icon, { name: icon }), label))

// The phone header's menu button (Shell.tsx's), shown once /admin/tabs.js can work it.
const menuToggle = markup(
  h(
    'button',
    {
      type: 'button',
      className: 'menu-toggle',
      'aria-expanded': false,
      'aria-controls': 'sidebar-menu',
      'aria-label': 'Menu',
    },
    h(Icon, { name: 'menu', className: 'menu-closed' }),
    h(Icon, { name: 'close', className: 'menu-open' }),
  ),
)

// The sidebar's status: the report's level as a Badge tone. /admin/live.js repaints it.
const railTones: Record<Level, Tone> = { ok: 'success', warning: 'warning', critical: 'danger' }
const railStatus = (status: { level: string; label: string }) =>
  `<div class="sidebar-status" data-rail-status="">${markup(
    h(Badge, { tone: railTones[status.level as Level] ?? 'neutral', children: status.label }),
  )}</div>`

// The operator's sign-out revokes the real session (/operator/sign-in.js). Public visitors hold
// no session, so theirs is a plain link back to the landing page: no form, script or request.
// Both look like the wallet's Sign out (a small ghost button with the logout icon).
const signOutForm =
  markup(
    h(
      'form',
      { method: 'post' },
      h(
        Button,
        { type: 'submit', variant: 'ghost', size: 'sm', icon: 'logout' },
        'Sign out',
        h('span', { className: 'sr-only' }, ' operator'),
      ),
    ),
  ) + '<p role="status"></p>'
const leaveLink = markup(
  h('a', { className: 'btn btn-ghost btn-sm', href: '/' }, h(Icon, { name: 'logout' }), 'Sign out'),
)

// The wallet's one appearance control. Hidden until /admin/tabs.js can honour it; without the
// script the system preference decides.
const themeSwitch = markup(h(ThemeSwitchView, { dark: false, hidden: true }))

/**
 * The preview renders an operator session; production supplies the actual session state.
 * `topUps` (the hosted demo's top-up panel) makes this the credential-free demo dashboard: no
 * operator session, the public event stream and the top-up controls. The Top ups tab hides
 * itself when its panel is absent. Every document without an operator session (read-only or
 * demo) offers exactly one way out, a `Sign out` link to `/`, and no sign-in link.
 */
export const adminDocument = (
  backing: string,
  status: { level: string; label: string },
  signedIn = true,
  topUps: string | null = null,
) => {
  const demo = topUps !== null
  const operator = signedIn && !demo
  const account = operator ? signOutForm : leaveLink
  const scripts =
    (operator ? '<script src="/operator/sign-in.js" defer></script>' : '') +
    (demo ? '<script src="/admin/top-ups.js" defer></script>' : '')
  const mode = demo ? 'demo' : operator ? 'operator' : 'public'
  return `<!doctype html>
<html lang="en"><meta charset="utf-8">
${head}
<title>demoUSD ${demo ? 'admin' : 'issuer'} dashboard</title>
<div class="app console" data-events="${operator ? '/api/admin/events' : '/admin/events'}">
<header class="sidebar" data-open="false">
<div class="sidebar-bar">${brand(mode)}${menuToggle}</div>
${railStatus(status)}
<nav class="nav" aria-label="Dashboard sections"><div class="nav-list" data-tabs="">
${tabs
  .filter(([href]) => demo || href !== 'top-ups')
  .map(navItem)
  .join('\n')}
</div></nav>
<div class="sidebar-menu" id="sidebar-menu"><div class="sidebar-menu-inner">
<div class="sidebar-foot">${account}${themeSwitch}</div>
</div></div>
</header>
<div class="main-panel console-body">${backing}${topUps ?? ''}
<script src="/admin/live.js" defer></script>
</div>
</div>
${scripts}</html>`
}

// Loaded render-blocking in <head>: panels stay hidden until the selected one is known, so the
// page never flashes every panel. No timers, so a paused page clock does not affect it. Each
// selection is announced to /admin/live.js as an "admin:tab" event, and each one the user makes
// (click or arrow key) is its own history entry: Back and Forward step between sections, like
// the wallet's views, and the URL's fragment always names the panel on screen.
//
// It also paints the appearance first, as web/design/theme.ts does for the wallet: the validated
// choice stored under demousd:theme:v1, else the system preference (dark without matchMedia).
// Unreadable or refused storage still applies a choice for this page; other values are ignored.
// The switch writes the same key, so the wallet and the dashboard share one preference.
//
// On phones it works the header's Menu button as web/ui/Shell.tsx does: it toggles the menu,
// Escape closes it and returns focus to the button, and the switch inside keeps it open. Without
// the script (no .has-menu) the menu stays open and the button hidden.
export const tabsScript = `(() => {
  'use strict';
  const root = document.documentElement;
  root.classList.add('tabbed', 'has-menu');
  const themeKey = 'demousd:theme:v1';
  const isTheme = value => value === 'light' || value === 'dark';
  let storage = null;
  try { storage = window.localStorage; } catch {}
  const system = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function stored() {
    try {
      const value = storage ? storage.getItem(themeKey) : null;
      return isTheme(value) ? value : null;
    } catch { return null; }
  }
  let choice = stored();
  const resolved = () => choice || (system && !system.matches ? 'light' : 'dark');
  function paint() {
    const theme = resolved();
    root.dataset.theme = theme;
    const canvas = getComputedStyle(root).backgroundColor;
    if (canvas && canvas !== 'rgba(0, 0, 0, 0)')
      for (const meta of document.querySelectorAll('meta[name="theme-color"]'))
        meta.content = canvas;
    const toggle = document.querySelector('.theme-switch');
    if (toggle) toggle.setAttribute('aria-checked', String(theme === 'dark'));
  }
  paint();
  if (system && system.addEventListener)
    system.addEventListener('change', () => { if (!choice) paint(); });
  window.addEventListener('storage', event => {
    if (event.key !== themeKey && event.key !== null) return;
    choice = stored();
    paint();
  });
  document.addEventListener('DOMContentLoaded', () => {
    const header = document.querySelector('.sidebar');
    const menu = document.querySelector('.menu-toggle');
    if (header && menu) {
      const open = value => {
        header.dataset.open = String(value);
        menu.setAttribute('aria-expanded', String(value));
      };
      menu.addEventListener('click', () => open(header.dataset.open !== 'true'));
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.defaultPrevented || header.dataset.open !== 'true')
          return;
        event.preventDefault();
        open(false);
        menu.focus();
      }, true);
    } else root.classList.remove('has-menu');
    const toggle = document.querySelector('.theme-switch');
    if (toggle) {
      toggle.addEventListener('click', () => {
        choice = resolved() === 'dark' ? 'light' : 'dark';
        try { if (storage) storage.setItem(themeKey, choice); } catch {}
        paint();
      });
      paint();
      toggle.hidden = false;
    }
    const list = document.querySelector('[data-tabs]');
    const panelOf = id => {
      if (/^holder-0x[0-9a-f]{40}$/.test(id)) return document.getElementById('holders');
      const target = id ? document.getElementById(id) : null;
      return target ? target.closest('[data-panel]') : null;
    };
    const tabs = [];
    for (const link of list ? list.querySelectorAll('a[href^="#"]') : []) {
      const name = link.getAttribute('href').slice(1), panel = panelOf(name);
      if (!panel) { link.hidden = true; continue; }
      link.id = 'tab-' + name;
      link.setAttribute('role', 'tab');
      link.setAttribute('aria-controls', panel.id);
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', link.id);
      tabs.push({ link, name, panel });
    }
    if (!tabs.length) { root.classList.remove('tabbed'); return; }
    list.setAttribute('role', 'tablist');
    let current = null;
    function select(tab, id) {
      current = tab;
      for (const t of tabs) {
        t.link.setAttribute('aria-selected', String(t === tab));
        t.link.tabIndex = t === tab ? 0 : -1;
        t.panel.hidden = t !== tab;
      }
      tab.link.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      document.dispatchEvent(new CustomEvent('admin:tab', { detail: { name: tab.name, id } }));
    }
    // popstate and hashchange can both report one step through history: handle each URL once.
    let shown = null;
    function fromHash() {
      if (location.hash === shown) return;
      shown = location.hash;
      let id = '';
      try { id = decodeURIComponent(location.hash.slice(1)); } catch {}
      const panel = panelOf(id);
      const tab = tabs.find(t => t.panel === panel) || tabs[0];
      select(tab, panel ? id : tab.name);
      const target = panel && document.getElementById(id);
      if (!target || target === panel) return;
      for (let d = target.closest('details'); d; d = d.parentElement.closest('details'))
        d.open = true;
      target.scrollIntoView();
    }
    function choose(tab) {
      tab.link.focus();
      if (tab === current && location.hash === '#' + tab.name) return;
      history.pushState(null, '', '#' + tab.name);
      shown = location.hash;
      select(tab, tab.name);
      window.scrollTo(0, 0);
    }
    list.addEventListener('click', event => {
      const tab = tabs.find(t => t.link === event.target.closest('a'));
      if (!tab) return;
      event.preventDefault();
      choose(tab);
    });
    list.addEventListener('keydown', event => {
      const at = Math.max(tabs.findIndex(t => t.link === document.activeElement), 0);
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
      const next = step ? tabs[(at + step + tabs.length) % tabs.length]
        : event.key === 'Home' ? tabs[0]
        : event.key === 'End' ? tabs[tabs.length - 1]
        : event.key === ' ' ? tabs[at] : null;
      if (!next) return;
      event.preventDefault();
      choose(next);
    });
    window.addEventListener('hashchange', fromHash);
    window.addEventListener('popstate', fromHash);
    fromHash();
    root.classList.add('tabs-ready');
  });
})();`

// Live updates. The server's /api/admin/events stream says when the ledger changed; this
// re-fetches the rendered report and swaps the [data-region] parts in place, keeping focus,
// open drill-downs and scroll. Falls back to polling, and pauses while the tab is hidden.
export const liveScript = `(() => {
  'use strict';
  const gapMs = 4000, pollMs = 15000;
  let source = null, poll = null, timer = null, busy = false, queued = false, last = 0;
  let holder = null, holderPath = null, sourcePath = null, directoryPath = null;
  const main = () => document.querySelector('main[data-version]');
  async function fetchText(path) {
    const r = await fetch(path,
      { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    if (r.status === 401) throw Object.assign(new Error('signed out'), { signedOut: true });
    if (!r.ok) throw new Error('unavailable');
    return r.text();
  }
  const parse = html => new DOMParser().parseFromString(html, 'text/html');
  const adopt = (target, from) =>
    target.replaceChildren(...[...from.childNodes].map(n => document.importNode(n, true)));
  function say(text) {
    const live = document.querySelector('[data-live]');
    if (live) live.textContent = text;
  }
  function keyOf(el) {
    if (!el || el === document.body) return null;
    if (el.id) return '#' + CSS.escape(el.id);
    if (el.tagName === 'SUMMARY' && el.parentElement.id)
      return '#' + CSS.escape(el.parentElement.id) + ' > summary';
    const href = el.getAttribute && el.getAttribute('href');
    return href ? 'a[href="' + CSS.escape(href) + '"]' : null;
  }
  const tones = ${JSON.stringify(railTones)};
  function rail(m) {
    const badge = document.querySelector('[data-rail-status] > .badge');
    if (!badge) return;
    const tone = tones[m.dataset.status] || tones.ok;
    badge.className = 'badge badge-' + tone;
    badge.textContent = m.dataset.statusLabel || '';
  }
  // Loaded source and holder pages live inside swapped regions: carry their nodes across.
  function carried() {
    return [['[data-source-pages]', sourcePath], ['[data-holder-directory]', directoryPath]]
      .filter(([, path]) => path)
      .map(([selector]) => {
        const box = document.querySelector(selector);
        return box ? [selector, [...box.childNodes]] : null;
      }).filter(Boolean);
  }
  // Replace a box's content; focus inside it returns to the same control when it still exists.
  function adoptKeepingFocus(box, from) {
    const active = document.activeElement;
    const key = active && box.contains(active) ? keyOf(active) : null;
    adopt(box, from);
    const back = key && box.querySelector(key);
    if (back) back.focus({ preventScroll: true });
  }
  function swap(current, next) {
    const focus = keyOf(document.activeElement);
    const open = [...current.querySelectorAll('details[open][id]')].map(d => d.id);
    const kept = carried();
    for (const region of current.querySelectorAll('[data-region]')) {
      const fresh = next.querySelector('[data-region="' + region.dataset.region + '"]');
      if (fresh) adopt(region, fresh);
    }
    for (const [selector, nodes] of kept) {
      const box = current.querySelector(selector);
      if (box) box.replaceChildren(...nodes);
    }
    for (const id of open) { const d = document.getElementById(id); if (d) d.open = true; }
    const announce = next.dataset.content !== current.dataset.content;
    for (const key of ['version', 'content', 'status', 'statusLabel', 'block'])
      current.dataset[key] = next.dataset[key] || '';
    rail(current);
    const back = focus && document.querySelector(focus);
    if (back) back.focus({ preventScroll: true });
    if (announce) say('Updated to block ' + current.dataset.block + '.');
    document.dispatchEvent(new CustomEvent('admin:updated'));
  }
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; refresh(); }, gapMs);
  }
  async function refresh() {
    if (document.hidden) { queued = true; return; }
    if (busy || Date.now() - last < gapMs) { queued = true; schedule(); return; }
    busy = true; queued = false; last = Date.now();
    try {
      const next = parse(await fetchText('/admin/report')).querySelector('main');
      const current = main();
      if (!next || !current || next.dataset.version === current.dataset.version) return;
      const shape = m => [...m.querySelectorAll('[data-region]')].map(r => r.dataset.region).join();
      if (shape(next) !== shape(current)) { location.reload(); return; }
      swap(current, next);
    } catch (error) {
      if (error.signedOut) { say('Signed out. Reload to sign in.'); disconnect(); }
    } finally {
      busy = false;
      if (queued) schedule();
    }
  }
  function startPolling() { if (!poll) poll = setInterval(refresh, pollMs); }
  function stopPolling() { if (poll) { clearInterval(poll); poll = null; } }
  function connect() {
    if (source) return;
    if (!window.EventSource) { startPolling(); return; }
    source = new EventSource(document.querySelector('.console').dataset.events);
    source.addEventListener('ledger', () => { stopPolling(); refresh(); });
    source.addEventListener('error', () => {
      if (source && source.readyState === EventSource.CLOSED) { source = null; startPolling(); }
    });
  }
  function disconnect() { if (source) { source.close(); source = null; } stopPolling(); }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) disconnect();
    else { connect(); refresh(); }
  });

  // A holder view is one fragment URL: /admin/holders/<wallet>[?events=..&operations=..]. Live
  // updates re-read that same URL, so an older page stays where the operator put it.
  async function showHolder(wallet, focus, path) {
    const from = path || '/admin/holders/' + wallet;
    holder = wallet; holderPath = from;
    const view = document.querySelector('[data-holder-view]');
    const index = document.querySelector('.holders-index');
    if (!view || !index) return;
    view.hidden = false; index.hidden = true;
    view.setAttribute('aria-busy', 'true');
    try {
      const doc = parse(await fetchText(from));
      if (holderPath !== from) return;
      adopt(view, doc.body);
      const target = view.querySelector(focus || '#holder-title');
      if (focus !== false && target) {
        target.focus({ preventScroll: true });
        if (focus) target.scrollIntoView({ block: 'nearest' }); else window.scrollTo(0, 0);
      }
    } catch (error) {
      if (error.signedOut) { say('Signed out. Reload to sign in.'); disconnect(); }
      else if (holderPath === from) view.textContent = 'Holder history unavailable.';
    } finally { view.removeAttribute('aria-busy'); }
  }
  document.addEventListener('click', event => {
    const link = event.target.closest && event.target.closest('a[data-holder-page]');
    if (!link || !holder || event.button !== 0 || event.metaKey || event.ctrlKey) return;
    const path = link.getAttribute('href');
    if (!/^\\/admin\\/holders\\/0x[0-9a-f]{40}(\\?[\\w=&.-]{0,200})?$/.test(path)) return;
    event.preventDefault();
    const list = link.dataset.holderPage === 'events' ? '#holder-moves' : '#holder-bank';
    showHolder(holder, list, path);
  });
  // Bank sources after the report's bounded list: one page at a time in the drill-down, kept
  // across live updates by re-reading the same cursor URL.
  async function showSources(path, focus) {
    const box = document.querySelector('[data-source-pages]');
    if (!box) return;
    sourcePath = path;
    box.setAttribute('aria-busy', 'true');
    try {
      const doc = parse(await fetchText(path));
      if (sourcePath !== path) return;
      adoptKeepingFocus(box, doc.body);
      const title = box.querySelector('#source-page-title');
      if (focus && title) {
        title.focus({ preventScroll: true });
        title.scrollIntoView({ block: 'nearest' });
      }
    } catch (error) {
      if (error.signedOut) { say('Signed out. Reload to sign in.'); disconnect(); }
      else if (sourcePath === path) box.textContent = 'Source page unavailable.';
    } finally { box.removeAttribute('aria-busy'); }
  }
  document.addEventListener('click', event => {
    const link = event.target.closest && event.target.closest('a[data-source-page]');
    if (!link || event.button !== 0 || event.metaKey || event.ctrlKey) return;
    const path = link.getAttribute('href');
    if (!/^\\/admin\\/sources\\?after=[0-9a-f.-]{1,96}$/.test(path)) return;
    event.preventDefault();
    showSources(path, true);
  });
  // Every holder at a pinned block, one page at a time, by address. The page is fixed by its
  // URL, so live updates re-read it only to say whether the report has moved on.
  async function showDirectory(path, focus) {
    const box = document.querySelector('[data-holder-directory]');
    if (!box) return;
    directoryPath = path;
    box.setAttribute('aria-busy', 'true');
    try {
      const doc = parse(await fetchText(path));
      if (directoryPath !== path) return;
      adoptKeepingFocus(box, doc.body);
      const title = box.querySelector('#holder-directory-title');
      if (focus && title) {
        title.focus({ preventScroll: true });
        title.scrollIntoView({ block: 'nearest' });
      }
    } catch (error) {
      if (error.signedOut) { say('Signed out. Reload to sign in.'); disconnect(); }
      else if (directoryPath === path) box.textContent = 'Holder page unavailable.';
    } finally { box.removeAttribute('aria-busy'); }
  }
  document.addEventListener('click', event => {
    const link = event.target.closest && event.target.closest('a[data-holder-directory-page]');
    if (!link || event.button !== 0 || event.metaKey || event.ctrlKey) return;
    const path = link.getAttribute('href');
    if (!/^\\/admin\\/holders\\?at=\\d{1,19}\\.0x[0-9a-f]{64}(&after=0x[0-9a-f]{40})?$/.test(path))
      return;
    event.preventDefault();
    showDirectory(path, true);
  });
  function hideHolder() {
    holder = null; holderPath = null;
    const view = document.querySelector('[data-holder-view]');
    const index = document.querySelector('.holders-index');
    if (view) { view.hidden = true; view.replaceChildren(); }
    if (index) index.hidden = false;
  }
  document.addEventListener('admin:tab', event => {
    const { name, id } = event.detail;
    if (/^holder-0x[0-9a-f]{40}$/.test(id)) showHolder(id.slice(7), '');
    else if (name === 'holders') hideHolder();
  });
  document.addEventListener('admin:updated', () => {
    if (holder) showHolder(holder, false, holderPath);
    if (sourcePath) showSources(sourcePath, false);
    if (directoryPath) showDirectory(directoryPath, false);
  });
  connect();
})();`
