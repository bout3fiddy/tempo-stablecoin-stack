// The dashboard's stylesheet, served as /admin/page.css (page.ts) under a CSP that allows no font,
// image or inline style: type falls back to a local monospace and charts colour through classes.
//
// It is the wallet's design system first (web/design: tokens, base, components and the shell,
// read from disk so there is one copy), then only what the dashboard adds. Every colour, size,
// space and motion value is a token from web/design/tokens.css (contrast summary there); the
// sidebar is the wallet's own `.sidebar` / `.nav-item` / `.sidebar-foot` / `.theme-switch`.
//
// Layers, in order: the wallet's tokens and base; `admin-base`, the dashboard's element defaults
// for its content (fields and plain buttons the demo script builds), so every shared component
// overrides them; `demo`, the top-up module's own rules (TopUps.ts), which managementCss restyles;
// the wallet's components and layout; `admin`, the dashboard's panels and phone header; and the
// wallet's utilities last.
//
// consoleCss is everything the read-only and operator dashboards use. managementCss presents the
// demo's management panels (TopUps.ts) and the parked treasury panel (FeeAmm.ts); a dashboard
// without them can drop it and TopUps.ts's own topUpCss.
import { readFileSync } from 'node:fs'

const design = (file: string) => readFileSync(new URL(`../design/${file}`, import.meta.url), 'utf8')

/** The wallet's design system, minus its fonts (the CSP loads none). */
const shared = ['tokens.css', 'base.css', 'components.css', 'shell.css'].map(design).join('\n')

/** Wraps rules in a layer of the order below. */
export const layer = (name: 'admin-base' | 'demo' | 'admin', rules: string) =>
  `@layer ${name} {\n${rules}\n}\n`

const elements = `
body { overflow-wrap: break-word; }
[id] { scroll-margin-top: var(--space-6); }

/* Type: one face, values in ink with tabular figures, labels small and muted. */
h1 { font-size: var(--text-lg); }
h2 { margin: 0 0 var(--space-2); font-size: var(--text-xl); line-height: 1.25; }
h3 { font-size: var(--text-md); line-height: 1.35; }
h4, h5 { margin: 0; font-size: var(--text-sm); line-height: 1.4; font-weight: 700; }
p { margin: var(--space-2) 0; color: var(--color-ink-muted); }
p strong { color: var(--color-ink); }
code, .mono { font: inherit; }
code { color: var(--color-ink); }
p, li, dd, h3, h4, h5, a, code { overflow-wrap: anywhere; }
a { text-decoration-line: underline; text-decoration-thickness: 1px; }
a:hover { text-decoration-thickness: 2px; }
small { color: var(--color-ink-subtle); font-size: var(--text-xs); font-weight: 400; }

/* Plain buttons in the report and the demo panels: square, flat, sentence case, 44px, the
   boundary 3:1 against every surface. Shared components (.btn, the menu button) skip this. */
:where(button:not(.btn, .menu-toggle)) {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2);
  min-height: var(--control-height-lg); padding: 0 var(--space-4);
  border: 1px solid var(--color-field-border); border-radius: 0;
  background: var(--color-surface-raised); color: var(--color-ink);
  font: 700 var(--text-sm)/1.2 var(--font-mono); cursor: pointer;
  transition: background-color var(--duration-fast), border-color var(--duration-fast),
    color var(--duration-fast);
}
:where(button:not(.btn, .menu-toggle)):hover:not(:disabled) {
  background: color-mix(in srgb, var(--color-surface-raised), var(--color-ink) 7%);
}
:where(button:not(.btn, .menu-toggle)):active:not(:disabled) {
  background: color-mix(in srgb, var(--color-surface-raised), var(--color-ink) 12%);
}
:where(button:not(.btn)):disabled { opacity: 0.5; cursor: not-allowed; }
label {
  display: grid; gap: var(--space-2); margin: var(--space-4) 0; color: var(--color-ink-muted);
  font-size: var(--text-sm);
}
input, select { font: 400 var(--text-base)/1.4 var(--font-mono); color: var(--color-ink); }
input:not([type='file']), select {
  display: block; width: 100%; max-width: 28rem; min-height: var(--control-height-lg); margin: 0;
  padding: 0 0.875rem; border: 1px solid var(--color-field-border); border-radius: 0;
  background: var(--color-surface-sunken);
}
input:not([type='file']):focus-visible, select:focus-visible {
  outline-offset: 1px; border-color: var(--color-field-border-focus);
}
input::placeholder { color: var(--color-ink-subtle); opacity: 1; }
select { appearance: none; padding-right: var(--space-10); cursor: pointer; }
label:has(> select) { position: relative; max-width: 28rem; }
label:has(> select)::after {
  content: '\\25BE'; content: '\\25BE' / ''; position: absolute; right: 0.875rem; bottom: 0;
  display: flex; align-items: center; height: var(--control-height-lg);
  color: var(--color-ink-subtle); pointer-events: none;
}
input:disabled, select:disabled { opacity: 0.55; cursor: not-allowed; }
input[type='file'] { max-width: 100%; color: var(--color-ink-muted); font-size: var(--text-sm); }
input[type='file']::file-selector-button {
  margin-right: var(--space-3); min-height: var(--control-height-lg); padding: 0 var(--space-4);
  border: 1px solid var(--color-field-border); border-radius: 0;
  background: var(--color-surface-raised); color: var(--color-ink);
  font: 700 var(--text-sm)/1.2 var(--font-mono); cursor: pointer;
}
`

const dashboard = `
/* The hidden attribute always hides, whatever display a shared component sets. */
[hidden] { display: none; }
:root { --section: var(--space-10); }
.note, .empty { color: var(--color-ink-subtle); font-size: var(--text-sm); }

/* The primary actions: the accent fill, as the wallet's primary button. */
.login button, #amm-preview, #amm-submit, #top-up-confirm {
  border-color: var(--color-accent); background: var(--color-accent);
  color: var(--color-ink-inverse);
}
:is(.login button, #amm-preview, #amm-submit, #top-up-confirm):hover:not(:disabled) {
  border-color: var(--color-accent-hover); background: var(--color-accent-hover);
}

/* Links that act as controls (pages, drill-downs): a square outline at touch height. */
.action-link, .holder-pager a, [data-source-pages] > a, .source-page > a,
[data-holder-directory] > a, .holder-directory-page > a {
  display: inline-flex; align-items: center; min-height: var(--control-height-lg);
  padding: 0 var(--space-4); border: 1px solid var(--color-field-border); color: var(--color-ink);
  font-weight: 700; text-decoration: none;
}
:is(.action-link, .holder-pager a, [data-source-pages] > a, .source-page > a,
[data-holder-directory] > a, .holder-directory-page > a):hover {
  background: var(--color-ink-a05);
}

/* Operator sign in (production): one narrow column, brand at the top, form centred. */
.login {
  display: flex; flex-direction: column; max-width: calc(24rem + 2 * var(--layout-gutter));
  min-height: 100vh; min-height: 100dvh; margin: 0 auto;
  padding: var(--space-6) var(--layout-gutter) var(--space-12);
}
.login > .brand { margin-bottom: auto; }
.login h1 {
  margin: var(--space-12) 0 var(--space-6); font-size: clamp(1.75rem, 5vw, 2.5rem);
  line-height: 1.1;
}
.login form { display: grid; gap: var(--space-5); }
.login label { margin: 0; }
.login input { max-width: none; }
.login button { width: 100%; }
.login > [role='status'] {
  min-height: 1.6em; margin: var(--space-4) 0 auto; color: var(--color-danger);
}
.login > a {
  display: inline-flex; align-items: center; align-self: flex-start;
  min-height: var(--control-height-lg);
}

/* The sidebar is the wallet's; it adds the backing status under the brand, and the account
   controls (Sign out, the switch) are its foot. */
.sidebar-status { display: flex; padding: 0 var(--space-2); }
/* Positioned, so the hidden " operator" (.sr-only) stays inside the closed phone menu's clip. */
.sidebar-foot form { position: relative; margin: 0; }
.sidebar-foot [role='status'] { margin: 0; color: var(--color-danger); font-size: var(--text-sm); }
.sidebar-foot [role='status']:empty { display: none; }
.menu-toggle[aria-expanded='true'] .menu-closed,
.menu-toggle:not([aria-expanded='true']) .menu-open { display: none; }

/* The report beside it: the wallet's main panel, wider for tables. */
.console-body > * { max-width: 72rem; margin-inline: auto; }
.report-head {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: baseline;
  gap: var(--space-1) var(--space-4); padding: var(--space-6) 0 var(--space-4);
  border-bottom: 1px solid var(--color-ink-a12);
}
.report-meta { grid-column: 1 / -1; grid-row: 2; }
.as-of { margin: 0; color: var(--color-ink-subtle); font-size: var(--text-sm); }
.as-of strong { color: var(--color-ink); font-weight: 700; }
.live {
  grid-column: 2; grid-row: 1; margin: 0; color: var(--color-ink-subtle);
  font-size: var(--text-xs);
}

/* Warnings: on every tab until the report no longer shows them. */
.banner {
  margin-top: var(--space-6); padding: var(--space-4) var(--space-5);
  border: 1px solid var(--color-warning);
  background: var(--color-warning-soft);
}
.banner-critical { border-color: var(--color-danger); background: var(--color-danger-soft); }
.banner ul { display: grid; gap: 0.625rem; margin: 0; padding: 0; list-style: none; }
.banner li { display: grid; gap: var(--space-1); }
.banner strong { color: var(--color-ink); }
.warning-critical strong { color: var(--color-danger); }
.warning-warning strong { color: var(--color-warning); }
.warning-items {
  display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); color: var(--color-ink-muted);
  font-size: var(--text-sm);
}

/* Without the tab script every panel stacks; with it, only the selected one shows. */
.tabbed:not(.tabs-ready) [data-panel] { display: none; }
[data-panel][hidden] { display: none; }
.panel { padding-top: var(--space-8); }
.panel-head { display: grid; gap: var(--space-1); margin: 0 0 var(--space-7); }
.panel-head h2 { margin: 0; }
.panel-head p { margin: 0; }

/* Sections: a strong rule, a heading that states the finding, then the figures behind it. */
.block {
  display: grid; gap: var(--space-4); align-content: start; margin: 0 0 var(--section);
  padding-top: var(--space-4); border-top: 1px solid var(--color-ink-a24);
}
.block-head { display: grid; gap: var(--space-1); }
.block-head p { margin: 0; font-size: var(--text-sm); }

/* The backing statement: status, then bank cash less obligations, then coverage. */
.hero {
  display: grid; gap: var(--space-6); margin: 0 0 var(--section); padding: var(--space-6);
  border: 1px solid var(--color-ink-a24); background: var(--color-surface);
}
.hero-head { display: grid; gap: 0.375rem; }
.hero-status {
  display: flex; align-items: center; gap: 0.875rem; margin: 0; color: var(--color-ink);
  font-size: clamp(2rem, 5vw, 2.75rem); font-weight: 700; line-height: 1.05;
  letter-spacing: -0.02em;
}
.hero-status::before {
  content: ''; flex: none; width: 0.875rem; height: 0.875rem; background: var(--color-success);
}
.hero-critical .hero-status, .hero-unavailable { color: var(--color-danger); }
.hero-critical .hero-status::before, .hero-unavailable::before { background: var(--color-danger); }
.hero-note { margin: 0; color: var(--color-ink-muted); }
.reconcile {
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) minmax(0, 0.8fr);
  gap: var(--space-4) var(--space-12); margin: 0; padding-top: var(--space-5);
  border-top: 1px solid var(--color-ink-a12);
}
.reconcile div {
  position: relative; display: grid; gap: 0.375rem; align-content: start; min-width: 0;
}
.reconcile dt { color: var(--color-ink-subtle); font-size: var(--text-sm); }
.reconcile dd {
  margin: 0; font-size: clamp(1.25rem, 2vw, 1.5rem); font-weight: 700; line-height: 1.2;
}
.reconcile-owed::before, .reconcile-result::before {
  position: absolute; bottom: 0; left: -1.5rem; transform: translateX(-50%);
  color: var(--color-ink-subtle); font-size: var(--text-2xl); line-height: 1.2;
}
.reconcile-owed::before { content: '\\2212'; content: '\\2212' / ''; }
.reconcile-result::before { content: '='; content: '=' / ''; }
.hero-critical .reconcile-result dd { color: var(--color-danger); }
.reconcile-cover { padding-left: var(--space-6); border-left: 1px solid var(--color-ink-a12); }

/* Figures: label above, value large, unit small. */
.figures {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--space-4) var(--space-6);
  margin: 0 0 var(--section); padding: 0;
}
.figures div, .facts div {
  display: grid; gap: 0.375rem; align-content: start; min-width: 0; padding-top: var(--space-3);
  border-top: 1px solid var(--color-ink-a24);
}
.figures dt, .facts dt { color: var(--color-ink-subtle); font-size: var(--text-sm); }
.figures dd {
  margin: 0; color: var(--color-ink); font-size: var(--text-xl); font-weight: 700;
  line-height: 1.25;
}
.figures .figure-text { font-size: var(--text-lg); }

/* Charts: flat series colours, 2px canvas gaps, numbers beside every mark. */
.charts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 var(--section); }
.series-1 {
  fill: var(--color-series-1); } .series-2 { fill: var(--color-series-2);
  } .series-3 { fill: var(--color-series-3);
}
.series-4 {
  fill: var(--color-series-4); } .series-5 { fill: var(--color-series-5);
  } .series-6 { fill: var(--color-series-6);
}
.series-7 { fill: var(--color-series-7); }
.gap { fill: var(--color-canvas); }
.track { fill: var(--color-ink-a12); }
.segment-bar, .stack-bar, .ranked-bar, .meter { display: block; width: 100%; overflow: visible; }
.stack-rows { display: grid; gap: var(--space-4); }
.stack-row {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0.375rem var(--space-4);
}
.stack-label { color: var(--color-ink-muted); font-size: var(--text-sm); }
.stack-total { color: var(--color-ink); font-weight: 700; }
.stack-bar { grid-column: 1 / -1; }
.key { display: grid; margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
.key li {
  display: grid; grid-template-columns: 0.625rem minmax(0, 1fr) auto auto; align-items: center;
  gap: var(--space-3); padding: var(--space-2) 0; border-top: 1px solid var(--color-ink-a12);
}
.key li:not(:has(.key-share)) { grid-template-columns: 0.625rem minmax(0, 1fr) auto; }
.swatch { display: block; }
.key-inline { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-6); }
.key-inline li { display: flex; align-items: center; gap: var(--space-2); padding: 0; border: 0; }
.key-inline .key-value { color: var(--color-ink-subtle); }
.key-label { color: var(--color-ink-muted); }
.key-value { color: var(--color-ink); text-align: right; }
.key-share { min-width: 4.5rem; color: var(--color-ink-subtle); text-align: right; }
.ranked { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.ranked li {
  display: grid; grid-template-columns: 10rem minmax(0, 1fr) 8rem; align-items: center;
  gap: var(--space-4); min-height: 2rem;
}
/* A name may hold two links (address, history): each its own 44px target, never stacked tight. */
.ranked-name {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0 var(--space-4);
  font-size: var(--text-sm);
}
.ranked-name a { display: inline-flex; align-items: center; min-height: var(--control-height-lg); }
.ranked-value { color: var(--color-ink); text-align: right; }
.meter-fill.meter-ok { fill: var(--color-success); }
.meter-fill.meter-warning { fill: var(--color-warning); }
.meter-fill.meter-critical { fill: var(--color-danger); }
.meter-mark { fill: var(--color-ink); }
.meter-key {
  display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-6); margin: 0; padding: 0;
  list-style: none;
  color: var(--color-ink-subtle); font-size: var(--text-sm);
}
.meter-key li::before {
  content: ''; display: inline-block; width: 2px; height: 0.75rem; margin-right: var(--space-2);
  background: var(--color-ink); vertical-align: -0.0625rem;
}

/* Tables: right-aligned tabular figures; the first column names the row. */
table.data { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
table.data th {
  padding: 0 0 var(--space-2) var(--space-4); border-bottom: 1px solid var(--color-ink-a24);
  color: var(--color-ink-subtle);
  font-size: var(--text-xs); font-weight: 400; text-align: right; white-space: nowrap;
}
table.data td {
  padding: var(--space-3) 0 var(--space-3) var(--space-4);
  border-top: 1px solid var(--color-ink-a12); color: var(--color-ink);
  text-align: right; white-space: nowrap;
}
table.data :is(th, td):first-child { padding-left: 0; text-align: left; }
table.data th[scope='row'] {
  padding: var(--space-3) 0; border-top: 1px solid var(--color-ink-a12); color: var(--color-ink);
  font-size: var(--text-sm);
  font-weight: 700; text-align: left; white-space: normal;
}
table.data tbody tr:first-child > * { border-top: 0; }
table.data td small, table.data th small { margin-left: var(--space-1); }
.services th[scope='row'] small { display: block; margin: 0.125rem 0 0; font-weight: 400; }

/* Status words carry a square of their colour; the word, not the colour, is the signal. */
.status { display: inline-flex; align-items: center; gap: var(--space-2); white-space: nowrap; }
.status::before { content: ''; width: 0.5rem; height: 0.5rem; background: var(--color-success); }
.status-ok { color: var(--color-ink-muted); }
.status-low { color: var(--color-warning); font-weight: 700; }
.status-low::before { background: var(--color-warning); }
.status-topup { color: var(--color-danger); font-weight: 700; }
.status-topup::before { background: var(--color-danger); }
.status-unknown { color: var(--color-ink-subtle); }
.status-unknown::before { background: var(--color-ink-subtle); }

/* Fee AMM: the top-up answer leads with its meter; the other answers follow as figures. */
.answers {
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-6);
  margin: 0 0 var(--section);
}
.answer {
  display: grid; gap: var(--space-2); align-content: start; min-width: 0;
  padding-top: var(--space-3);
  border-top: 1px solid var(--color-ink-a24);
}
.answer h3 { color: var(--color-ink-subtle); font-size: var(--text-sm); font-weight: 400; }
.answer-lead {
  grid-column: 1 / -1; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr);
  gap: var(--space-4) var(--space-12);
  padding: var(--space-6); border: 1px solid var(--color-ink-a24); background: var(--color-surface);
}
.answer-lead > :not(.answer-chart) { grid-column: 1; }
.answer-chart {
  display: grid; grid-column: 2; grid-row: 1 / span 3; gap: var(--space-3); align-content: center;
}
.answer-value {
  margin: 0; color: var(--color-ink); font-size: var(--text-2xl); font-weight: 700;
  line-height: 1.2;
}
.answer-lead .answer-value { font-size: var(--text-3xl); }
.answer-value.is-ok { color: var(--color-success); }
.answer-value.is-warning { color: var(--color-warning); }
.answer-value.is-critical { color: var(--color-danger); }
.answer-facts {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1) var(--space-4);
  margin: 0;
  font-size: var(--text-sm);
}
.answer-facts dt { color: var(--color-ink-subtle); }
.answer-facts dd { margin: 0; color: var(--color-ink); text-align: right; }

/* Balance sheet: a statement of line items; each opens to its raw evidence. */
.sheet { display: grid; max-width: 52rem; }
.sheet-group {
  margin: var(--section) 0 0; padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--color-ink-a24);
}
.sheet-group:first-child { margin-top: 0; }
details { border-top: 1px solid var(--color-ink-a12); }
.sheet-group + details { border-top: 0; }
.line > summary {
  display: grid; grid-template-columns: 1rem minmax(0, 1fr) auto; align-items: center;
  gap: var(--space-2); min-height: var(--control-height-lg); padding: var(--space-2) 0;
  cursor: pointer; list-style: none;
}
.line > summary:hover { background: var(--color-ink-a05); }
.line > summary::-webkit-details-marker { display: none; }
.line > summary::before {
  content: '\\25B8'; content: '\\25B8' / ''; color: var(--color-ink-subtle);
  font-size: var(--text-xs);
  text-align: center;
}
.line[open] > summary::before { content: '\\25BE'; content: '\\25BE' / ''; }
.line-label { color: var(--color-ink); }
.line-value {
  color: var(--color-ink); font-size: var(--text-lg); font-weight: 700; text-align: right;
}
.line-critical .line-value, .line-critical .line-label { color: var(--color-danger); }
.line-detail {
  display: grid; gap: var(--space-3); margin: 0 0 var(--space-4) var(--space-6);
  padding: var(--space-4);
  border-left: 1px solid var(--color-ink-a24); background: var(--color-surface);
}
.sheet-total {
  display: flex; justify-content: space-between; gap: var(--space-4); margin: 0;
  padding: var(--space-3) 0 0 var(--space-6);
  border-top: 1px solid var(--color-ink); color: var(--color-ink); font-weight: 700;
}
.evidence {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0.375rem var(--space-6);
  margin: 0;
  font-size: var(--text-sm);
}
.evidence dt { color: var(--color-ink-subtle); }
.evidence dd { margin: 0; color: var(--color-ink); text-align: right; }
.line-detail p { margin: 0; font-size: var(--text-sm); }
.line-detail h4 { margin-top: var(--space-2); }
.source { padding: var(--space-3) 0; border-top: 1px solid var(--color-ink-a12); }
.source h5 { color: var(--color-ink); }
.source p { margin: var(--space-1) 0; font-size: var(--text-xs); }
.source:target { outline: 1px solid var(--color-accent-ink); outline-offset: 0.25rem; }
.refs {
  margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); color: var(--color-ink-muted);
}
.refs li { padding: var(--space-1) 0; }

/* Holders */
.holder-groups { display: grid; gap: var(--section); margin: 0 0 var(--section); }
.holder-group h3 {
  display: flex; gap: var(--space-2); padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--color-ink-a24);
}
.count { color: var(--color-ink-subtle); font-weight: 400; }
.holder-list { margin: 0; padding: 0; list-style: none; }
.holder-list li {
  display: grid; grid-template-columns: minmax(0, 1fr) 13rem 9rem; align-items: center;
  gap: var(--space-4); min-height: var(--control-height-lg); padding: var(--space-1) 0;
  border-top: 1px solid var(--color-ink-a12);
}
.holder-list li:first-child { border-top: 0; }
.holder-links { display: flex; flex-wrap: wrap; align-items: center; gap: 0 var(--space-4); }
.holder-links a { display: inline-block; padding: 0.625rem 0; font-size: var(--text-sm); }
.holder-amount { color: var(--color-ink); text-align: right; }
.holder-share { color: var(--color-ink-subtle); text-align: right; font-size: var(--text-sm); }
.holder-pager, .source-pages {
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4);
  padding: var(--space-3) 0;
  font-size: var(--text-sm);
}
.holder-pager .note { flex-basis: 100%; margin: 0; }
.holder-directory-page { display: grid; gap: var(--space-3); }
.holder { display: grid; gap: var(--space-6); }
/* Grid items keep their content's width by default: a holder's address heading would push the
   page sideways on a phone instead of ending in its ellipsis. */
.holder > * { min-width: 0; }
.holder-back { margin: 0; }
.holder > h3 { font-size: 1.125rem; }
.holder .figures { margin: 0; }
.history { display: grid; gap: var(--space-2); }
.history > h4 { padding-bottom: var(--space-2); border-bottom: 1px solid var(--color-ink-a24); }
.rows { margin: 0; padding: 0; list-style: none; }
.history-row {
  display: grid; grid-template-columns: 8rem 10rem minmax(0, 1fr) 8rem 9rem; align-items: baseline;
  gap: var(--space-4); padding: 0.625rem 0; border-top: 1px solid var(--color-ink-a12);
  font-size: var(--text-sm);
}
.history-row:first-child { border-top: 0; }
.history-kind { color: var(--color-ink-muted); }
.history-amount { color: var(--color-ink); font-weight: 700; text-align: right; }
.history-amount.out { color: var(--color-ink-muted); font-weight: 400; }
.history-block { color: var(--color-ink-subtle); }
.history-tx { display: block; padding: var(--space-1) 0; text-align: right; }


@media (max-width: 64rem) {
  .charts { grid-template-columns: minmax(0, 1fr); }
  .reconcile { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .reconcile-cover {
    grid-column: 1 / -1; padding: var(--space-3) 0 0; border-top: 1px solid var(--color-ink-a12);
    border-left: 0;
  }
  .answers { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .answer-lead { grid-template-columns: minmax(0, 1fr); }
  .answer-chart { grid-column: 1; grid-row: auto; }
  .holder-list li { grid-template-columns: minmax(0, 1fr) 11rem 7rem; }

  /* History rows: what and how much; with whom and the transaction; then when. */
  .history-row { grid-template-columns: minmax(0, 1fr) auto; row-gap: var(--space-1); }
  .history-kind { grid-area: 1 / 1; }
  .history-amount { grid-area: 1 / 2; }
  .history-party { grid-area: 2 / 1; }
  .history-tx { grid-area: 2 / 2; }
  .history-block { grid-area: 3 / 1 / 4 / 3; }
}
@media (max-width: 54rem) {
  /* Phones: the wallet's header (brand and Menu, the account controls inside the menu), but it
     scrolls with the page: the backing status and every section tab stay on screen under the
     bar, which would be too tall to pin. The tabs wrap as a flush strip, like the wallet's. */
  html { scroll-padding-top: 0; }
  .console > .sidebar,
  .console > .sidebar[data-open='true'] {
    position: relative; z-index: auto; box-shadow: inset 0 -1px 0 var(--color-ink-a08);
  }
  .sidebar-status { padding: 0 var(--space-4) var(--space-3); }
  .sidebar > .nav { padding: 0 var(--space-4) var(--space-4); }
  .sidebar .nav-list { display: flex; flex-wrap: wrap; gap: 0; }
  .sidebar .nav-item { width: auto; }
  .sidebar .nav-item .icon { display: none; }
  .sidebar-foot [role='status'] { grid-column: 1 / -1; }

  /* Without /admin/tabs.js nothing can open the menu: keep it open and its button hidden. */
  :root:not(.has-menu) .menu-toggle { display: none; }
  :root:not(.has-menu) .sidebar-menu { grid-template-rows: 1fr; visibility: visible; }

  :root { --section: var(--space-8); }
  .report-head { padding-top: var(--space-5); }
  .hero { padding: var(--space-5); }
  .figures { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 34rem) {
  /* iOS zooms into fields set below 16px. */
  input, select { font-size: var(--text-lg); }
  .reconcile { grid-template-columns: minmax(0, 1fr); gap: 0; padding-top: var(--space-2); }
  .reconcile div {
    grid-template-columns: minmax(0, 1fr) auto; align-items: baseline; gap: var(--space-4);
    padding: var(--space-2) 0;
  }
  .reconcile-owed::before, .reconcile-result::before { content: none; }
  .reconcile-result { border-top: 1px solid var(--color-ink); }
  .reconcile dd { font-size: 1.125rem; text-align: right; }
  .answers { grid-template-columns: minmax(0, 1fr); }
  .answer-lead { padding: var(--space-4); }
  /* Phones: the name and its links take a row of their own above the bar and value. */
  .ranked li { grid-template-columns: minmax(0, 1fr) 6rem; gap: 0 var(--space-3); }
  .ranked-name { grid-column: 1 / -1; }

  /* Services read as two lines: name and status, then balance and runway. */
  .services thead { display: none; }
  .services tr {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1) var(--space-4);
    padding: var(--space-3) 0; border-top: 1px solid var(--color-ink-a12);
  }
  .services tbody tr:first-child { border-top: 0; }
  .services table.data tr > :is(th, td) {
    padding: 0; border: 0; text-align: left; white-space: normal;
  }
  .services table.data td:nth-of-type(n + 2) { text-align: right; }
  .services td:nth-of-type(1) { grid-row: 2; }
  .services td:nth-of-type(2) { grid-row: 2; }
  .services td:nth-of-type(3) { grid-row: 1; grid-column: 2; }
  .holder-list li {
    grid-template-columns: minmax(0, 1fr) auto; gap: 0 var(--space-4); padding: 0.375rem 0;
  }
  .holder-links { grid-column: 1 / -1; }
  .holder-amount { text-align: left; }
  .evidence { grid-template-columns: minmax(0, 1fr); gap: 0.125rem; }
  .evidence dd { text-align: left; margin-bottom: var(--space-2); }
  .line-detail { margin-left: 0; padding: var(--space-3); }
  .sheet-total { padding-left: 0; }
}
@media (forced-colors: active) {
  .hero-status::before, .status::before { forced-color-adjust: none; }
}
`

export const consoleCss =
  '@layer tokens, base, admin-base, demo, components, layout, admin, utilities;\n' +
  shared +
  layer('admin-base', elements) +
  layer('admin', dashboard)

export const managementCss = layer(
  'admin',
  `
/* Top ups (demo only): a disclosure first, then each target, the review and the receipts. */
.top-ups { display: grid; gap: var(--space-4); max-width: 52rem; }
.top-ups > h2 { margin: 0; }
.top-ups > .note:first-of-type {
  margin: 0; padding: var(--space-3) var(--space-4); border: 1px solid var(--color-ink-a24);
  background: var(--color-surface); color: var(--color-ink-muted);
}
.top-ups > h3 {
  margin-top: var(--space-4); padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--color-ink-a24);
}
#top-up-targets, #top-up-recent { display: grid; gap: 0; margin: 0; padding: 0; list-style: none; }
#top-up-targets > li, #top-up-recent > li {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center;
  gap: var(--space-2) var(--space-6); padding: var(--space-4) 0;
  border-top: 1px solid var(--color-ink-a12);
}
#top-up-targets > li:first-child, #top-up-recent > li:first-child { border-top: 0; }
#top-up-targets strong, #top-up-recent strong {
  color: var(--color-ink); font-size: var(--text-md);
}
#top-up-targets small, #top-up-recent small {
  display: block; margin-top: 0.125rem; font-size: var(--text-sm);
}
#top-up-targets small.mono { overflow-wrap: anywhere; }
#top-up-targets > li > button { min-width: 12rem; }
#top-up-targets > li > .note { text-align: right; }
#top-up-recent [data-state] {
  color: var(--color-ink-muted); font-size: var(--text-sm); text-align: right;
}
#top-up-recent [data-state]::before {
  content: ''; display: inline-block; width: 0.5rem; height: 0.5rem; margin-right: var(--space-2);
  background: var(--color-ink-subtle);
}
#top-up-recent [data-state='settled'] { color: var(--color-success); font-weight: 700; }
#top-up-recent [data-state='settled']::before { background: var(--color-success); }
#top-up-recent [data-state='failed'] { color: var(--color-danger); font-weight: 700; }
#top-up-recent [data-state='failed']::before { background: var(--color-danger); }
#top-up-recent [data-state='uncertain'] { color: var(--color-warning); font-weight: 700; }
#top-up-recent [data-state='uncertain']::before { background: var(--color-warning); }
#top-up-recent [data-state] a { font-weight: 400; }

/* Transaction links never wrap inside the hash, so each is one 44px box clear of its status:
   beside the words when the row has room, else on a line of its own. */
:is(#top-up-message, #top-up-recent [data-state]) a {
  display: inline-flex; flex: none; align-items: center; min-height: var(--control-height-lg);
  white-space: nowrap; overflow-wrap: normal;
}
#top-up-review {
  margin: 0; padding: var(--space-5); border: 1px solid var(--color-field-border);
  border-top: 3px solid var(--color-accent);
  background: var(--color-surface);
}
#top-up-review h3 { font-size: var(--text-lg); }
#top-up-terms {
  display: grid; grid-template-columns: max-content minmax(0, 1fr);
  gap: var(--space-2) var(--space-6);
  margin: var(--space-4) 0; font-size: var(--text-sm);
}
#top-up-terms dt { color: var(--color-ink-subtle); }
#top-up-terms dd { margin: 0; color: var(--color-ink); overflow-wrap: anywhere; }
#top-up-review p { display: flex; flex-wrap: wrap; gap: var(--space-3); margin: 0; }
#top-up-message { margin: 0; color: var(--color-ink); }
#top-up-message:not(:empty) {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0 var(--space-3);
  min-height: var(--control-height-lg);
  padding: var(--space-1) var(--space-4); border: 1px solid var(--color-ink-a24);
  background: var(--color-surface);
}

/* Parked treasury operations (FeeAmm.ts, /admin/treasury): one column of plain controls. */
main > #fee-amm {
  max-width: 46rem; margin: 0 auto; padding: var(--space-8) var(--layout-gutter) var(--space-16);
}
#amm-pool, #amm-review {
  white-space: pre-line; color: var(--color-ink); font-variant-numeric: tabular-nums;
}
#amm-download, #amm-receipt {
  display: inline-flex; align-items: center; min-height: var(--control-height-lg);
}

@media (max-width: 34rem) {
  #top-up-targets > li, #top-up-recent > li { grid-template-columns: minmax(0, 1fr); }
  #top-up-targets > li > button { width: 100%; min-width: 0; }
  #top-up-targets > li > .note, #top-up-recent [data-state] { text-align: left; }
  #top-up-terms { grid-template-columns: minmax(0, 1fr); gap: 0.125rem; }
  #top-up-terms dd { margin-bottom: var(--space-2); }
  #top-up-review p > button { flex: 1 1 8rem; }
}
`,
)
