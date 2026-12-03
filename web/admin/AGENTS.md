# Admin dashboard

The `/admin` documents are static, server-rendered HTML under the strict CSP in `page.ts`: no inline
script, inline style, font or image. `styles.ts` serves the wallet's design system (`web/design`
tokens, base, components and shell, read from disk) and then only the dashboard's own rules, in
cascade layers; `page.ts` holds the shell and the scripts it serves (`tabs.js`, `live.js`, the
sign-in script).

## Design

- One design language with the wallet (`web/design/AGENTS.md`). Every colour, size, space and motion
  value is a token from `web/design/tokens.css` (contrast summary there); no local palette.
- The sidebar is the wallet's, rendered from its components (see `page.ts`): brand with the audience
  as a second line, the backing status as a `Badge`, the sections as `.nav-item` tabs, and the foot
  with the wallet's `Sign out` (ghost, logout icon) and the shared `Dark mode` switch. On phones it
  is the wallet's header (brand and `Menu`; the account controls fold into the menu), but the status
  and every section tab stay on screen under the bar, so the header scrolls with the page.
- Lead each panel with what needs attention: the backing statement, then funding findings, then the
  figures behind them. Section headings state the finding. Never trim a warning or disclosure.
- Charts carry their numbers in text beside them; colour is never the only signal.
- Content controls and drill-down summaries are at least 44px; the sidebar follows the wallet's
  touch rule (44px on phones and coarse pointers). Every focusable keeps the focus outline.
- Admin-only classes must not reuse a wallet class name (`web/design/*.css`) unless they mean the
  same component.

## Theme

`tabs.js` loads render-blocking after the stylesheet and pins `html[data-theme]` to the wallet's
validated choice under `demousd:theme:v1` (see `web/design/theme.ts`), else the system preference.
The `Dark mode` switch writes the same key. Do not add an inline script or a new route for this.
`tabs.js` also works the phone `Menu` (Escape closes it) and makes each section the user picks a
history entry, so Back and Forward step between sections.

## Contracts

`tools/local-journey/admin.ts`, `tools/replay/chromium.ts`, `web/tests/blockPoll.chromium.ts`,
`integration/demo-management/` and the Fee AMM drivers read this markup. Keep the h1
`Issuer balance sheet`, the `As of block` line, `#sources + p`, unique evidence `dt` labels, the
`line-*` details ids, `data-region`, `data-warning`, `data-holders`, `data-wallet`,
`data-pool-block`, `data-pool-reserve`, `[data-rail-status] > .badge`, `.sidebar .brand`, tab names
(visible at rest on every viewport: `tools/hosted-journey` clicks them at phone width), and the
demo's top-up ids and button names.
`TopUps.ts` is the demo's API and behaviour: present it from `managementCss`, not by editing it.

Every `/admin` document without an operator session (read-only and demo) has exactly one
`Sign out` link (to `/`) and no sign-in link. Only the operator document has the
`Sign out operator` form, which revokes the real session through `/operator/sign-in.js`.

## Porting without top-ups

A dashboard without demo management needs `web/design` (its CSS and components), `styles.ts`
`consoleCss`, `page.ts` (with `css = consoleCss` and no `TopUps.ts` import or `topUps` parameter),
`Backing.tsx`, `Charts.tsx` and `FeeAnswers.tsx`. In `web/tests/admin-design-e2e`, drop `demo.ts`, its two routes in `server.ts` and
`management.spec.ts`.

## Checks

`npm run typecheck`, `npm run lint`, then the browser journeys:
`npx playwright test -c web/tests/admin-design-e2e/playwright.config.ts`.
