# Wallet design system

Use this file for styling or layout work anywhere in `web/`. It is also the server-rendered `/admin`
page's design system: `web/admin/styles.ts` serves `tokens.css`, `base.css`, `components.css` and
`shell.css` as they are (not the fonts, which its CSP refuses), then only the dashboard's own rules
(`web/admin/AGENTS.md`).

## Layout

- `tokens.css`: every colour, type size, space, radius, shadow, focus and layout value. The only
  file that may contain colour literals (the inline SVG data URIs in `components.css` are the
  exception).
- `fonts.css` + `fonts/`: one typeface. Berkeley Mono is licensed and git-ignored
  (`fonts/licensed/`, provisioned by `fonts/provision.ts`, admitted to the image by
  `.dockerignore`); Geist Mono (OFL 1.1, `fonts/OFL.txt`) is the committed fallback.
- `base.css`: reset, element defaults, focus ring and utilities (`.sr-only`, `.muted`).
- `components.css`: reusable pieces: buttons, cards, badges, facts (`dl`), fields, callouts, tabs,
  activity rows, avatars, steps, quick actions.
- `shell.css`: the app shell (unboxed left column + main panel; on phones a sticky header with a
  `Menu` button), balance, saved instruction, review/receipt, details inspector, signed-out landing
  and responsive rules.
- `landing-art.css`: the landing's drawing (`ui/LandingArt.tsx`): its pen classes and motion, bare
  `la-` class names (selectors with an ancestor do not reach `<use>` clones). Not served to
  `/admin`.
- `index.css`: the single stylesheet entrypoint, imported once by `web/main.tsx`.
- `index.ts`: the public React surface (`Button`, `Badge`, `Fact`, `CopyButton`, `Icon`, `Logo`,
  `TokenIcon`, `ThemeSwitch`, `ThemeSwitchView`, `cn`, `shortAddress`). Import from `../design`, not
  from individual files.
- `theme.ts` + `ThemeSwitch.tsx`: the appearance controller (started once by `web/main.tsx`) and its
  one shared switch. The controller writes the resolved theme to `html[data-theme]` (`light` or
  `dark`) and keeps a manual choice under the local storage key `demousd:theme:v1`.

## Rules

- A financial workstation: flat, square, dense but evenly spaced, with amounts as the loudest thing
  on any screen.
- Two themes from one token set: light on an ivory `#fffff0` canvas with white paper, and dark on a
  light graphite `#1e2023` (never near-black). Every colour token that differs by theme is
  `light-dark(<light>, <dark>)` in `tokens.css`; a few (white ink-inverse, the accent fill and
  highlights) are intentionally shared. Never write a theme-specific colour or a `[data-theme]`
  selector outside `tokens.css`.
- The system preference decides, and live changes apply, until the user flips the switch. Only a
  validated manual choice (`light` or `dark`) is remembered locally; anything else in storage is
  ignored. When storage is unavailable or refuses writes, the choice still applies for the page.
- `ThemeSwitch` is the only appearance control: a small labelled `role="switch"` (`Dark mode`) that
  is keyboard operable and keeps the shared focus ring. Label first, a square track at the end (the
  button's `::after`, knob `::before`); on, the accent fill inside an accent-ink edge. In the
  sidebar foot it is a whole row. It must stay reachable signed out, signed in and on redemption, on
  desktop and on phones (inside the header menu). Switching repaints through CSS only: no reload,
  remount, lost draft or moved focus.
- Less chrome, less text: the balance, address and activity list sit on the canvas; cards are only
  for work in flight (saved instruction, form, details). One short line of guidance at most; no
  explainer cards.
- Square everything a reader works with: panels, cards, fields, callouts, buttons, tabs, badges, the
  switch and the receipt (the radius scale is 0). Only marks are round (`--radius-full`): avatars,
  status dots and step markers.
- Flat, not raised: hairline rings (`--ring-inset-*`, `--ring-control` for secondary buttons and
  phone quick actions) separate things. Buttons change fill on hover and press; nothing lifts,
  bounces, bevels or uses a gradient. Only floating layers cast a drop: the receipt sheet
  (`--shadow-paper`), toasts and the open phone menu (`--shadow-md`).
- The landing's coyote scene (`LandingArt`) is the one drawing and the only thing that moves on its
  own: ink on the surface under it (`--la-ink`, `--la-paper`, from tokens), `aria-hidden` and
  `data-decoration`, its motion all CSS on one 6 s cycle. Its base styles are a complete still
  frame, which reduced motion and the pixel baselines show. Beside sign-in it bleeds across the
  showcase above the heading and statement; on phones it is the backdrop under sign-in, panning from
  the bank to Demo Issuer, the statement goes and the heading stays for screen readers.
- Selection (the current tab, navigation item and open activity row) is a flat `--color-selected`
  highlight with bold ink, flush with its neighbours: never a raised or protruding pill, accent bar
  or underline. Focus on tabs and navigation items draws inside the item (`outline-offset: -2px`) so
  it is never clipped.
- Sentence case everywhere, in one mono voice: controls are bold, data labels regular and muted,
  values in ink. No `text-transform` anywhere (the drivers read values back with `innerText`).
  Labels are short: `Cancel`, `Back`, `Dismiss`, not sentences.
- Amounts use tabular figures, bold, with slight tracking (`--tracking-display`). Say what an amount
  is beside it (`.figure-label`: `You send`, `You burn`, `Credited`, `Burned`), never inside
  `.figure`.
- Facts are statement lines: label left, value right (`text-align: right` on `dd`); in one-column
  layouts (phones, the inspector) values read from the left, except on the receipt.
- The receipt is a thermal slip: a narrow (`--layout-receipt`) paper sheet centred in its card,
  centred title, mono statement lines, dotted rules (`--rule-dotted`) under the title and above a
  strong total, a subtle paper shadow. The sheet is `--color-paper` (warm paper one step off its
  card in light, a related graphite in dark), never stark white; its edge is `--shadow-paper`. Its
  `View on Tempo Explorer` is an ordinary underlined text link (`.link-external`) with a small
  aria-hidden external mark, never a button. It prints only real evidence: no barcode, logo, fake
  numbers or decoration. A redemption's total is `Burned`; its payout is shown only by the
  `Bank receipt` line and the finalized `Redemption paid` title.
- Touch: on phone layouts (54rem) and coarse pointers every button, tab and navigation item is at
  least 44px tall; inline link buttons at least 24px; icon-only buttons keep a 44px hit area.
- Cancel versus leave. A draft or an unsent step can be cancelled with no write: the form's `Back`
  discards the draft, `Cancel` after a sponsor refusal returns to the draft, checkout's `Cancel`
  link leaves before anything is prepared. An unsigned review has `Cancel` beside
  `Sign with passkey`: the server expires it early (`POST /api/operations/:id/cancel`) and the form
  returns with what was entered. Leaving a review is not a cancellation: it stays saved, with a live
  countdown, until it expires unsigned. A signed, submitted or uncertain instruction never offers
  cancel, discard, retry or a second signature. Checkout uses the wallet's eligibility
  (`moneyPanel`): a saved request whose own operation (same ID) is verified terminal does not block
  `Review payment`, and only that explicit submit closes it there; navigating never closes
  unfinished work.
- Signature delivery (`useDelivery` in `ui/status.tsx`). While this tab's own signature request is
  in flight it reads `Sending signature`, and once accepted `Signature sent` until the next read;
  never the warning. Only a handed-off instruction this tab cannot account for (a failed request, a
  reload, another tab) shows `Signature delivery is uncertain. Do not sign again.`
- No unnecessary buttons: anything the owner can close gets one icon-only × at its top right (a bare
  ghost `btn-square` glyph: no fill, ring or shadow at rest or on hover, 44px hit area, shared focus
  ring), never a `Done`, `OK` or `New …` button that duplicates closing.
- A finished payment (finalized, failed or expired) shows on its own view only, while the owner is
  there, with `Dismiss receipt` (×) in the card's top right; closing leaves an empty form. Leaving
  that view, or finishing while the owner is elsewhere, closes it too (the journal entry is verified
  terminal); Overview only shows work in flight and Activity keeps every receipt.
- Forms start empty (a placeholder shows the shape). Amounts accept surrounding spaces, a leading
  `$`, a decimal comma and a bare point (`normalizeAmount`); anything ambiguous (`1,000`) is refused
  with a message, never guessed. Forms are `noValidate`: every refusal is the form's own inline
  message. A disabled submit says why right under it (`.form-blocked`).
- Long values (addresses, hashes, references) use `Hex`: the middle elides when space runs out, the
  text stays whole. The wallet's own `p.address` wraps instead.

- One sidebar for both surfaces. `/admin` renders the same components (`Logo`, `Icon`, `Button`,
  `Badge`, `ThemeSwitchView`) to static markup under the same classes (`.sidebar`, `.brand` with an
  optional `.brand-text small` second line, `.nav-item`, `.sidebar-foot`, `.menu-toggle`); a
  navigation item is current by `aria-current="page"` (wallet) or `aria-selected="true"` (the
  admin's tabs). A class added here also styles `/admin`: run its design journeys
  (`web/tests/admin-design-e2e`) after changing these files.
- Search `tokens.css` before writing a literal; add a token only when the value recurs and migrate
  every consumer in the same change. No `!important`: cascade layers
  (`tokens, base, components, layout, utilities`) order the files.
- Use `Button` for every button (default `type="button"`; pass `type="submit"` in forms) and give
  icon-only buttons an `aria-label`. Every interactive element keeps the shared `:focus-visible`
  outline.
- Fields are square wells with a `--color-field-border` boundary (3:1 on every surface) and a faint
  `--field-well` inset; the focused field shows the shared focus ring and a
  `--color-field-border-focus` border (the focus ink; never the accent fill, which is below 3:1 on
  dark surfaces).
- Field to action: a form's buttons sit in one `.form-actions` row, `--space-4` (16px) below the
  bottom of the last field group, whatever that group ends with (control, echo, error or hint);
  nothing may touch the button. Inside a `.field` the label, control, errors and hints stay attached
  (`--space-2`, 8px), so the action gap is always the larger one. `web/tests/ui/layout.spec.ts`
  measures it on Receive, Deposit, Send and Redeem at the project width and at 320px.
- Show a pager only when there is another page; never a row of disabled no-op buttons.
- Phones never zoom into a field (16px minimum on phones and coarse pointers), never scroll
  sideways, and opening a form there focuses its heading, not the field (no surprise keyboard).
- Wide screens reserve the details column, so opening a receipt never moves the page.
- Columns follow the screen (fluid `--layout-*` tokens, same breakpoints): the sidebar narrows on
  laptops, the details column is narrow where space is short, and content and details grow on wide
  screens rather than floating in empty canvas. On phones the two activity tabs share one row
  (`.tabs-fill`).
- The demoUSD token is `TokenIcon` (a flat Đ coin, also the brand `Logo`). Place it beside an
  amount, never inside `.figure` or the balance heading, and never as the only label.
- Live regions (`.notice`, `.aside-status`) stay mounted; when empty they must draw nothing
  (`web/tests/ui` fails on empty boxes that still paint a border, shadow or background).
- No separator glyphs (`·`, `|`, em dashes) between phrases: use space, a comma or parentheses.
- Status is always text plus colour (`Badge`, step labels), never colour alone. Pending is never
  styled or worded as paid; only a finalized receipt may say “Deposit issued”, “Transfer credited”
  or “Redemption paid”.
- Keep components presentational. Payment state, polling and journal logic stay in `payments/` and
  `wallet/`; do not move logic into the design system.
- Every wallet view has its own path (`web/navigation/router.ts`: `/`, `/activity`, `/deposit`,
  `/send`, `/receive`, `/redeem`, `/settings`; operation details as `?details=<id>`). The Profile
  link opens `/settings`. Signed out, `Lost your passkey?` opens `/recover`. Destinations are real
  links; choosing one pushes history, Back and Forward move between views without a reload, and an
  unknown path renders `This page doesn’t exist.` (served with status 404).

## DOM contract for evidence drivers

`tools/local-journey`, `tools/replay/chromium.ts`, `tools/passkey-browser`,
`tools/performance/journey.ts` and `web/tests/history.chromium.ts` drive the real UI with strict
Playwright locators. Restyle freely, but keep these unique and intact (or update every driver in the
same change and rerun it):

- Exactly one visible button for each of: `Create a wallet`, `Sign in with passkey`, `Sign out`,
  `Confirm deposit`, `Prepare for review`, `Sign with passkey`, `Check status`, `Close details`; and
  exactly one visible link for each destination: `Overview`, `Activity`, `Deposit`, `Send`,
  `Receive`, `Redeem`. On desktop they are the sidebar; on phones the header menu (collapsed with
  `visibility: hidden`: click `Menu` first) holds all of them, and Overview also shows the four
  money destinations as quick actions under the balance (only while the menu is closed are names
  unique there). A finished payment's card has one icon-only `Dismiss receipt` button.
- One `p.address` whose text is the full wallet address, visible on the default view, followed by an
  icon-only button named `Copy address` (it turns into a check once copied).
- Finalized balance as a heading named exactly `<amount> demoUSD`, and the text
  `Last confirmed at block N.` in exactly one element.
- One `.operation` element for the saved instruction on its own view (on Overview only while in
  flight), kept with its receipt until the owner leaves that view or presses `Dismiss receipt`,
  whose direct child `p.mono` contains only the operation UUID once bound (`Request key: <key>`
  before, visually hidden); review inside it as `region "Payment review"`, receipt as
  `.operation .receipt`.
- Review and receipt values as `<dt>label</dt><dd>value</dd>` siblings (`Fact`), with `dd` text
  exactly the value (`Fee payer` is `Demo Issuer 0x…`, `Actual fee` is `<amount> <symbol>`,
  `Payout account` / `Bank account` is `accountLabel(alias)`: `Checking` or `Savings`); one
  `.figure` with inline `<amount> <small>demoUSD</small>` (in a receipt, inside `.receipt-total`
  after its `.figure-label`); one `View on Tempo Explorer` transaction link in a receipt.
- Tabs named `Pending work` and `Transaction history`. History is one paged list (`[data-entry]`
  rows, 25 a page, `Older` / `Newer` / `Newest` buttons and a `role="status"` page line): movement
  rows contain `Received N demoUSD` / `Sent N demoUSD`; every row with a request (alone or proven on
  its movement) has a button named by the full operation UUID in `.activity-id`; a movement alone
  has `Details, <title>, block N, log L` and `View transaction`. Row buttons carry `aria-expanded`.
  Operation details open as `region "Operation details"` with exactly one tx link; a movement opens
  `region "Movement details"`. Wide: beside the list; narrow (78rem): directly after its row
  (`.activity-inline`), on any page.
- Inputs `#amount` (label `Amount in USD` for deposits) and `#target` (label `Bank account`, option
  values `fake:checking` / `fake:savings`, or `Recipient address`).
- Signed-out notices are a `role="status"` inside `<main>`. Signed in, the wallet's own status line
  is the **first** `main > p.notice` (before the app-level one), with a `Dismiss message` button
  while it has text, and the form's close button is named `Back`; `/redeem` is the wallet's Redeem
  view, its form the region `Redeem to USD` (`web/tests/blockPoll.chromium.ts`). Checkout keeps
  `Review payment` and the `Return to wallet` link (`tools/hosted-journey/links.ts`).
- The Activity tabs open on `Pending work` and change only when the user picks a tab
  (`tools/performance/journey.ts` checks `Transaction history` starts unselected).
- No duplicate `.figure`, `.receipt` or `.operation` inside those roots, and no `→` or the word
  “simulation” in a direct-credit review.
- Wallet recovery (`web/recovery`), driven by `integration/recovery-ui` and
  `tools/hosted-journey/recovery`: the `recovery-panel` and `recovery-email-action` test IDs; the
  one field `Recovery email`; buttons `Set up recovery`, `Recover with backup key`, `Review change`,
  `Check status`, one button per passkey prompt (`Add backup key`, `Test backup key`, `Confirm with
  backup key`, `Create new passkey`, `Confirm with new passkey`, `Verify replacement passkey`),
  `Sign with daily passkey`, `Sign with backup key`, `Request full access`, `Check full access
  status`, `Approve with backup key`, `Stop recovery`, `Confirm this email`; regions `Recovery
  transaction review` and `Full access review`. The page shows no codes: the open request is kept in
  `localStorage` under `demousd.recovery.v1:<scope>` and reopened on load, and the email link
  (`/recovery/mail#<action>:<id>:<token>`) opens the same app. Return times as `<time datetime>` in
  `Come back after`, `Request ends` and `Limited access ends`. The integration journeys run these at
  320px with axe-core and focus checks; that is automated evidence only, not a user study or a test
  with a real screen reader.

## Checks

From the repository root: `npx tsc --noEmit`, `npx oxlint --deny-warnings .` and
`node --import tsx web/tests/history.chromium.ts`, plus the Playwright suite in `web/tests/ui`. Use
the preview (`npm run preview` in `web`) to look at every screen state without the live stack.

For visual changes, also run the redesign journeys and look at their renders (light and dark,
desktop and phone, receipts and cancellation), then refresh the pixel baselines in
`web/tests/ui/__screenshots__` with `--update-snapshots` only after that review:
`cd web && npx playwright test -c tests/design-e2e/playwright.config.ts`.

For theme-only changes (tokens, `theme.ts`, `ThemeSwitch`), run `npx tsc --noEmit`,
`cd web && npm run test:ui -- theme.spec.ts` and spot-check WCAG AA contrast in both themes (4.5:1
text, 3:1 control boundaries and focus; keep the summary in the `tokens.css` header). This focused
set does not replace the checks above for changes beyond the theme.
