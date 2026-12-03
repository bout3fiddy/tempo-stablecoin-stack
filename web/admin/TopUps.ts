// The demo dashboard's public top-up panel (server/admin/demo-routes.ts serves it only on the
// hosted demo). Static markup; /admin/top-ups.js fills it from /api/demo/top-ups. The CSP allows
// no inline script or style, so the script builds nodes and never parses server text as HTML.
// Every request runs with the panel's buttons disabled; focus moves only after they are enabled
// again (a disabled button cannot take focus): to Confirm when a review opens, and back to the
// target's own button when the review is cancelled or confirmed.

export const topUpPanel = `<div class="panel" id="top-ups" data-panel="">
<section aria-labelledby="top-ups-title" class="top-ups">
<h2 id="top-ups-title">Top ups</h2>
<p class="note">Testnet demo. Each top-up sends a fixed, small amount to this deployment's own \
service wallets or Fee AMM pool on Tempo Moderato. Shared daily limits apply to every visitor.</p>
<ul id="top-up-targets" class="top-up-targets"><li class="note">Loading top-ups…</li></ul>
<div id="top-up-review" class="top-up-review" hidden>
<h3 id="top-up-review-title">Review top-up</h3>
<dl id="top-up-terms" class="top-up-terms"></dl>
<p><button id="top-up-confirm" type="button">Confirm top-up</button>
<button id="top-up-cancel" type="button">Cancel</button></p>
</div>
<p id="top-up-message" role="status" aria-live="polite"></p>
<h3>Recent top-ups</h3>
<ul id="top-up-recent" class="top-up-recent"><li class="note">None yet.</li></ul>
</section>
</div>`

export const topUpCss = `
.top-up-targets, .top-up-recent { display: grid; gap: 0.5rem; margin: 1rem 0; padding: 0;
  list-style: none; }
.top-up-targets li, .top-up-recent li {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center;
  gap: 0.25rem 1rem; padding: 0.75rem 0; border-top: 1px solid var(--line);
}
.top-up-targets li:first-child, .top-up-recent li:first-child { border-top: 0; }
.top-up-targets small, .top-up-recent small { display: block; }
.top-up-review { margin: 1rem 0; padding: 1rem 1.25rem; background: var(--surface); }
.top-up-terms { display: grid; grid-template-columns: max-content minmax(0, 1fr);
  gap: 0.375rem 1rem; margin: 0.75rem 0; }
.top-up-terms dt { color: var(--subtle); font-size: 0.75rem; }
.top-up-terms dd { margin: 0; color: var(--ink); overflow-wrap: anywhere; }
#top-up-confirm { background: var(--accent); color: #fff; }
#top-up-confirm:hover:not(:disabled) { background: var(--accent-hover); }
`

export const topUpScript = `(() => {
  'use strict';
  const root = '/api/demo/top-ups';
  const el = name => document.getElementById('top-up-' + name);
  const words = {
    proposed: 'Awaiting confirmation', confirmed: 'Sending', executing: 'Sending',
    submitted: 'Submitted, waiting for finality', settled: 'Done', failed: 'Failed',
    uncertain: 'Outcome unknown; not repeated'
  };
  const final = state => state === 'settled' || state === 'failed' || state === 'uncertain';
  let busy = false, review = null, watching = null, polls = 0;
  async function api(path, body) {
    const r = await fetch(root + path, { method: body ? 'POST' : 'GET', cache: 'no-store',
      credentials: 'same-origin', redirect: 'error',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await r.json(); } catch {}
    if (!r.ok) throw Error(data && typeof data.error === 'string' ? data.error
      : 'Top-up service unavailable. Try again.');
    return data;
  }
  function node(tag, text, className) {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = String(text);
    if (className) n.className = className;
    return n;
  }
  const say = text => { el('message').textContent = text; };
  const amountOf = t => t.amount ? t.amount + ' ' + t.token : 'Faucet grant of ' + t.token;
  function link(tx) {
    const a = node('a', tx.hash.slice(0, 10) + '…' + tx.hash.slice(-8));
    a.href = tx.url; a.target = '_blank'; a.rel = 'noreferrer';
    return a;
  }
  // Re-rendering keeps focus on the same target's button when it still has one.
  function targets(catalog) {
    const active = document.activeElement;
    const focused = active && el('targets').contains(active) && active.closest('li')
      ? active.closest('li').dataset.target : null;
    const items = catalog.targets.map(t => {
      const li = node('li');
      li.dataset.target = t.target;
      const about = node('span');
      about.append(node('strong', t.label), node('small', amountOf(t) + ' · ' + t.method),
        node('small', t.recipient, 'mono'));
      let action;
      if (!t.available) action = node('span', 'Not configured on this deployment', 'note');
      else if (t.remainingToday <= 0) action = node('span', 'Daily limit reached', 'note');
      else {
        action = node('button', 'Top up ' + t.label);
        action.type = 'button';
        action.onclick = event => run(() => propose(t.target), event.currentTarget);
      }
      li.append(about, action);
      return li;
    });
    el('targets').replaceChildren(...items);
    const again = focused ? targetButton(focused) : null;
    if (again) again.focus();
  }
  function recent(list) {
    if (!list.length) { el('recent').replaceChildren(node('li', 'None yet.', 'note')); return; }
    el('recent').replaceChildren(...list.map(item => {
      const li = node('li');
      const about = node('span');
      about.append(node('strong', item.label), node('small', amountOf(item)));
      const state = node('span', words[item.state] || item.state);
      state.dataset.state = item.state;
      for (const tx of item.transactions) state.append(' ', link(tx));
      li.append(about, state);
      return li;
    }));
  }
  async function refresh() {
    const catalog = await api('');
    targets(catalog);
    recent(catalog.recent);
  }
  function terms(t) {
    const rows = [['Wallet', t.label], ['Recipient', t.recipient], ['Amount', amountOf(t)],
      ['Method', t.method], ['Network', 'Tempo Moderato testnet'],
      ['Review expires', new Date(t.expiresAt).toLocaleTimeString()]];
    el('terms').replaceChildren(...rows.flatMap(([k, v]) => [node('dt', k), node('dd', v)]));
  }
  async function propose(target) {
    review = await api('', { id: crypto.randomUUID(), target });
    terms(review);
    el('review').hidden = false;
    say('Review the top-up, then confirm.');
    return el('confirm');
  }
  // The target's Top up button, or null once the target has no button (limit reached).
  function targetButton(target) {
    const li = [...el('targets').children].find(item => item.dataset.target === target);
    return li ? li.querySelector('button') : null;
  }
  function show(item) {
    const text = (words[item.state] || item.state) + (item.notice ? '. ' + item.notice : '');
    const message = el('message');
    message.replaceChildren(node('span', item.label + ': ' + text + '.'));
    for (const tx of item.transactions) message.append(' ', link(tx));
    message.dataset.state = item.state;
  }
  async function confirm() {
    const reviewed = review;
    if (!reviewed) return;
    const item = await api('/' + reviewed.id + '/confirm',
      { confirmation: reviewed.confirmation });
    review = null;
    el('review').hidden = true;
    show(item);
    watch(item);
    await refresh();
    return targetButton(reviewed.target);
  }
  // One status read at a time, bounded; reads only observe and never send anything.
  function watch(item) {
    clearTimeout(watching);
    polls = 0;
    if (final(item.state)) return;
    const tick = async () => {
      polls++;
      try {
        const next = await api('/' + item.id);
        show(next);
        if (final(next.state)) { await refresh(); return; }
      } catch (e) { say(e.message); }
      if (polls < 90) watching = setTimeout(tick, 4000);
    };
    watching = setTimeout(tick, 2000);
  }
  // One action at a time. An action may return the control to focus once the panel is enabled;
  // a failed one hands focus back to the control that started it. Disabling that control drops
  // its focus, so focus moves only while it is still lost or inside the panel.
  async function run(action, origin) {
    if (busy) return;
    busy = true;
    const panel = document.getElementById('top-ups');
    for (const b of panel.querySelectorAll('button')) b.disabled = true;
    let next = null;
    try { next = await action(); }
    catch (e) { say(e.message || 'Top-up service unavailable. Try again.'); next = origin; }
    finally {
      busy = false;
      for (const b of panel.querySelectorAll('button')) b.disabled = false;
    }
    const active = document.activeElement;
    const lost = !active || active === document.body || panel.contains(active);
    if (next && next.isConnected && lost) next.focus();
  }
  el('confirm').onclick = event => run(confirm, event.currentTarget);
  el('cancel').onclick = () => {
    const target = review ? review.target : null;
    review = null; el('review').hidden = true; say('Top-up cancelled. Nothing was sent.');
    const opener = targetButton(target);
    if (opener) opener.focus();
  };
  run(refresh);
})();`
