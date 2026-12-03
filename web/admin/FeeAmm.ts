import { explorerBase, identifier } from '../ui/explorer'

export const panel = `<section id="fee-amm" aria-labelledby="amm-title">
<h2 id="amm-title">Fee AMM</h2>
<div id="fee-insight" class="insight-slot"></div>
<h3>Pool</h3>
<p id="amm-pool">Checking finalized pool…</p>
<button id="amm-refresh">Refresh finalized state</button>
<h3>Review a treasury operation</h3>
<label>Operation <select id="amm-kind">
<option value="mint">Top up · validator token in for LP</option>
<option value="rebalance">Rebalance · exact accumulated demousd out</option></select></label>
<label>Amount (validator in for top-up; demousd out for rebalance)
<input id="amm-amount" inputmode="decimal" maxlength="12" placeholder="0.01"></label>
<button id="amm-preview" disabled>Preview</button>
<p id="amm-review">No instruction selected.</p>
<p class="note">Previews are simulations. Submit only a matching, unexpired instruction.</p>
<a id="amm-download" hidden>Download exact instruction for offline confirmation</a>
<p><label>Import signed transaction file (never a key) <input id="amm-file" type="file"></label>
<button id="amm-submit" disabled>Confirm and submit signed bytes</button>
<button id="amm-retry" hidden>Retry stored bytes only</button></p>
<p id="amm-message" aria-live="polite"></p>
<a id="amm-receipt" target="_blank" rel="noreferrer" hidden>View transaction on explorer</a>
</section>`

// Served as an external same-origin script on the static operator page. No secrets in DOM storage;
// the authenticated journal, not a browser session or an automatically repeated POST, resumes work.
export const controls = `(() => {
  'use strict';
  const el = name => document.getElementById('amm-' + name);
  const root = '/api/admin/fee-amm';
  let busy = false, ready = false, op = null, draft = null, epoch = 0, polling = false;
  // Rewrite a node only when its content changed; an unchanged poll leaves the DOM alone.
  const write = (name, value) => {
    if (el(name).textContent !== value) el(name).textContent = value;
  };
  const base = '${explorerBase}';
  function address(value) {
    if (typeof value !== 'string' || !${identifier.address}.test(value)) return String(value);
    const link = document.createElement('a');
    link.href = base + '/address/' + value;
    link.target = '_blank'; link.rel = 'noreferrer'; link.textContent = value;
    return link;
  }
  // Only explicitly marked fields become links. Preserve the current DOM on unchanged polls.
  function writeLines(name, lines) {
    const parts = lines.filter(Boolean).flatMap((line, i) => i ? ['\\n', line].flat() : line);
    if (el(name).textContent !== parts.map(p => p.textContent ?? p).join(''))
      el(name).replaceChildren(...parts);
  }
  const decimal = n => (BigInt(n) / 1000000n) + '.' +
    (BigInt(n) % 1000000n).toString().padStart(6,'0');
  const utc = seconds => new Date(seconds*1000).toISOString();
  async function api(path, body) {
    const r = await fetch(root + path, {method:body ? 'POST':'GET', credentials:'same-origin',
      cache:'no-store',redirect:'error', headers:body ? {'Content-Type':'application/json'}:{},
      body:body ? JSON.stringify(body) : undefined});
    const data = await r.json();
    if (!r.ok) throw Error(data.error || 'Operator request refused');
    return data;
  }
  function buttons() {
    const live = op && op.intent.validBefore > Date.now()/1000;
    const review = ready && live && op.state === 'preview';
    el('preview').disabled = busy || !ready || review || (op && op.state === 'pending');
    el('kind').disabled = el('amount').disabled = busy || review || op?.state === 'pending';
    el('download').hidden = !review;
    el('submit').disabled = busy || !review || !el('file').files.length;
    el('retry').hidden = !ready || !live || op?.state !== 'pending';
    el('retry').disabled = busy;
  }
  function show(next) {
    op = next;
    const receipt = el('receipt');
    receipt.hidden = !op || op.state === 'expired' || !${identifier.tx}.test(op.hash);
    if (receipt.hidden) receipt.removeAttribute('href');
    else receipt.href = base + '/tx/' + op.hash;
    if (!op) { write('review', 'No treasury instruction yet.'); return; }
    const r = op.intent, e = op.effects;
    const proof = op.proof, after = proof?.after;
    const stale = op.state === 'preview' && r.validBefore <= Date.now()/1000;
    const state = stale ? 'review window closed' : op.state;
    writeLines('review', [r.kind + ' · ' + state + ' · ' + r.id,
      'Preview: spend ' + decimal(e.validatorSpendUnits) + ' validator token; treasury receives ' +
      (r.kind === 'mint' ? e.lpReceiveShares + ' LP shares' :
        decimal(e.demousdReceiveUnits) + ' demousd'),
      'Expected reserves: ' + decimal(e.afterUserUnits) + ' demousd / ' +
      decimal(e.afterValidatorUnits) + ' validator',
      'Expected treasury LP share ' + e.afterShares + '/' + e.afterTotalShares,
      ['Treasury ', address(r.treasury), '; lane 0 nonce ' + r.nonce],
      'Gas ' + r.gas + '; max price ' + r.maxFeePerGas + '; priority ' + r.maxPriorityFeePerGas +
      '; maximum fee ' + decimal(e.maximumFeeUnits) + ' validator',
      'Expires ' + utc(r.validBefore), op.notice || '',
      op.reviewSha256 ? 'Compare offline SHA-256: ' + op.reviewSha256 : '',
      proof ? 'Finalized evidence at block ' + proof.block : '',
      proof?.timestamp ? utc(proof.timestamp) + ' · finalized lane nonce ' + proof.nonce : '',
      proof?.receipt === 'absent' ? 'Stored hash absent; signed nonce unused at expiry.' : '',
      proof?.feeUnits ? 'Actual fee ' + decimal(proof.feeUnits) + ' validator' : '',
      after ? 'Observed spend ' + decimal(proof.validatorSpendUnits) + ' validator; minted ' +
        proof.lpReceiveShares + ' LP shares' : '',
      after ? 'Receipt-block reserves ' + decimal(after.userUnits) + ' demousd / ' +
        decimal(after.validatorUnits) + ' validator; treasury LP ' +
        after.shares + '/' + after.totalShares : '',
      proof?.previewMatch === false ? 'Warning: finalized observations differ from preview.' : ''
    ]);
    el('download').href = root + '/' + r.id + '/instruction';
  }
  function showPool(p) {
      const a = p.at;
      writeLines('pool', [['Ordered route ', address(p.token), ' → ', address(p.validatorToken)],
        ['Validator ', address(a.validator), '; pool ' + p.poolId],
        'Accumulated ' + decimal(a.userUnits) + ' demousd',
        'Fee-paying capacity (pool inventory): ' + decimal(a.validatorUnits) + ' validator token',
        'Treasury LP share ' + a.shares + '/' + a.totalShares,
        'Native fee parameters: M ' + a.m + ', N ' + a.n + ', scale ' + a.scale,
        'Finalized ' + a.block + ' · ' + a.blockHash + ' at ' + utc(a.timestamp),
        p.writable ? '' : 'Read only: initialize or restore the private journal and restart.'
      ]);
      ready = p.writable;
      if (!ready && !op) write('review', 'Journal unavailable: operation status unknown.');
  }
  function stale() {
    ready = false;
    write('pool', 'Stale or unavailable: no verified current pool state.');
  }
  async function pool() {
    ready = false;
    try { showPool(await api('/pool')); }
    catch { stale(); }
  }
  async function latest() {
    const last = await api('/latest');
    return last && last.state === 'pending' ? api('/' + last.intent.id + '/status') : last;
  }
  async function run(action) {
    if (busy) return;
    epoch++; busy = true; buttons();
    try { await action(); }
    catch (e) { el('message').textContent = e.message || 'Unavailable. Refresh before retry.'; }
    finally { busy = false; buttons(); }
  }
  async function refresh() {
    ready = false;
    el('pool').textContent = 'Verifying current finalized state…';
    let last;
    try { last = await latest(); }
    catch (e) { el('pool').textContent = 'Unavailable: refresh after operator sign-in.'; throw e; }
    show(last);
    await pool();
  }
  // The timer never sets busy or a placeholder: disabling a focused field blurs it and interrupts
  // the operator's draft. Read everything first; an operator action started meanwhile wins.
  // Failures keep the manual refresh outcomes: a journal read failure (usually an expired operator
  // session) asks for sign-in; a pool failure still shows the latest operation state.
  async function poll() {
    if (busy || polling || document.hidden) return;
    polling = true;
    const at = epoch, current = () => !busy && at === epoch;
    try {
      let last, p = null;
      try { last = await latest(); }
      catch (e) {
        if (current()) {
          ready = false;
          write('pool', 'Unavailable: refresh after operator sign-in.');
          write('message', e.message || 'Unavailable. Refresh before retry.');
          buttons();
        }
        return;
      }
      try { p = await api('/pool'); } catch {}
      if (!current()) return;
      show(last);
      if (p) showPool(p); else stale();
      buttons();
    } catch { if (current()) { stale(); buttons(); } }
    finally { polling = false; }
  }
  el('refresh').onclick = () => run(refresh);
  el('preview').onclick = () => run(async () => {
    const kind = el('kind').value, amount = el('amount').value;
    if (!draft || draft.kind !== kind || draft.amount !== amount)
      draft = {kind,amount,id:crypto.randomUUID()};
    show(await api('/preview',draft)); draft = null; el('message').textContent = '';
  });
  el('file').onchange = buttons;
  el('submit').onclick = () => run(async () => {
    const file = el('file').files[0];
    if (!file || file.size > 4098) throw Error('Expected a small signed transaction file');
    const bytes = (await file.text()).trim(); el('file').value = '';
    if (!/^0x76(?:[0-9a-f]{2}){100,2046}$/i.test(bytes))
      throw Error('Not a signed Tempo transaction file');
    show(await api('/' + op.intent.id + '/submit',{bytes}));
    el('message').textContent = ''; await pool();
  });
  el('retry').onclick = () => run(async () => {
    show(await api('/' + op.intent.id + '/retry',{})); await pool();
  });
  run(refresh);
  // Poll only while visible, one background read at a time; never rebroadcast on a timer.
  setInterval(poll,15000);
})();`
