// Design preview only. Injected by preview/vite.config.ts outside #root; product builds never load
// it. Shadow DOM keeps the wallet's global styles and the toolbar's styles apart.
import { install } from './authenticator'

type PreviewState = {
  scenario: string
  signedIn: boolean
  failReads: boolean
  journalKey: string
  prepared: string | null
  scenarios: [name: string, label: string][]
}

// Never create or use a real passkey for this RP while previewing: a software passkey answers
// every ceremony instead (authenticator.ts), so sign-in and signing work on any device.
install()

async function call(path: string, body?: unknown) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? null : JSON.stringify(body),
  })
  const data = response.status === 204 ? null : ((await response.json()) as Record<string, unknown>)

  if (!response.ok)
    throw new Error(String(data?.error ?? `Preview request failed (${response.status})`))

  return data
}

const css = `
:host { all: initial; }
.bar { position: fixed; right: 12px; bottom: 12px; z-index: 2147483647; display: flex;
  flex-direction: column-reverse; align-items: flex-end; gap: 8px;
  font: 12px/1.4 system-ui, -apple-system, sans-serif; color: #e7eaf3; }
button, select { font: inherit; color: inherit; cursor: pointer; }
.toggle { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px;
  border-radius: 999px; border: 1px solid #ffffff2e; background: #111827e0; font-weight: 600;
  box-shadow: 0 4px 14px #0003; }
.toggle::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: #f5b83d; }
.panel { width: 252px; display: grid; gap: 8px; padding: 12px; border-radius: 12px;
  background: #111827f5; border: 1px solid #ffffff26; box-shadow: 0 16px 40px #0006; }
.panel[hidden] { display: none; }
.title { margin: 0; font-weight: 600; }
.title small { display: block; font-weight: 400; color: #9aa3b8; }
label { display: grid; gap: 4px; color: #b8c0d4; }
select { padding: 5px 6px; border-radius: 6px; border: 1px solid #ffffff33; background: #1f2937; }
.act { padding: 6px 10px; border-radius: 7px; border: 1px solid #ffffff33; background: #1f2937;
  text-align: left; }
.act:hover { background: #2b3647; }
.act.primary { background: #3b5bdb; border-color: #3b5bdb; }
.check { display: flex; align-items: center; gap: 6px; }
.note, .msg { margin: 0; color: #9aa3b8; }
.msg:empty { display: none; }
.msg { color: #f5d38a; }
:focus-visible { outline: 2px solid #8ea8ff; outline-offset: 2px; }
`

function mount() {
  const host = document.createElement('div')
  host.id = 'demousd-preview'
  const root = host.attachShadow({ mode: 'open' })
  root.innerHTML = `<style>${css}</style>
<div class="bar">
  <button class="toggle" type="button" aria-expanded="false" aria-controls="panel">Preview</button>
  <div class="panel" id="panel" role="group" aria-label="Design preview controls" hidden>
    <p class="title">Design preview<small>Mock API · software passkey · no chain or bank</small></p>
    <label>Scenario <select name="scenario"></select></label>
    <button class="act primary" type="button" data-act="load">Load scenario</button>
    <button class="act" type="button" data-act="sign">Simulate passkey signature</button>
    <button class="act" type="button" data-act="session">Skip passkey sign-in</button>
    <label class="check"><input type="checkbox" data-act="outage" /> Fail wallet reads (503)</label>
    <p class="msg" aria-live="polite"></p>
  </div>
</div>`
  document.body.append(host)
  const $ = <T extends Element>(selector: string) => root.querySelector(selector) as T
  const toggle = $<HTMLButtonElement>('.toggle'),
    panel = $<HTMLDivElement>('.panel'),
    select = $<HTMLSelectElement>('select'),
    outage = $<HTMLInputElement>('[data-act=outage]'),
    message = $<HTMLParagraphElement>('.msg')
  let state: PreviewState | undefined

  const open = (value: boolean) => {
    panel.hidden = !value
    toggle.setAttribute('aria-expanded', String(value))

    try {
      localStorage.setItem('demousd-preview:open', value ? '1' : '0')
    } catch {
      /* Storage is optional for the toolbar. */
    }
  }

  const run = (task: () => Promise<void>) =>
    task().catch((error: unknown) => {
      message.textContent = error instanceof Error ? error.message : 'Preview request failed.'
    })

  toggle.addEventListener('click', () => open(panel.hidden))
  root.addEventListener('click', (event) => {
    const act = (event.target as Element).closest('[data-act]')?.getAttribute('data-act')

    if (act === 'load') {
      const url = new URL(location.href)
      url.searchParams.set('scenario', select.value)
      location.assign(url)
    } else if (act === 'session') {
      void run(async () => {
        await call('/__preview/session', {})
        location.reload()
      })
    } else if (act === 'sign') {
      void run(async () => {
        const key = state?.journalKey
        const saved = key && localStorage.getItem(key)
        const entry = saved ? (JSON.parse(saved) as { id?: string }) : null

        // Mirror the client: mark the saved instruction handed off before the signature POST,
        // and sign that operation rather than whichever was prepared last.
        if (key && entry?.id)
          localStorage.setItem(key, JSON.stringify({ ...entry, handedOff: true }))

        await call('/__preview/sign', entry?.id ? { id: entry.id } : {})
        location.reload()
      })
    }
  })
  outage.addEventListener('change', () =>
    run(async () => {
      await call('/__preview/outage', { on: outage.checked })
      message.textContent = outage.checked
        ? 'Wallet reads now fail. Use Check status to see stale data.'
        : 'Wallet reads restored.'
    }),
  )

  let saved = '0'

  try {
    saved = localStorage.getItem('demousd-preview:open') ?? '0'
  } catch {
    /* Collapsed by default. */
  }

  open(saved === '1')
  message.textContent = document.documentElement.dataset.previewError ?? ''
  void run(async () => {
    state = (await call('/__preview/state')) as PreviewState

    for (const [name, label] of state.scenarios) select.add(new Option(label, name))

    select.value = state.scenario
    outage.checked = state.failReads
  })
}

// Hidden by default. Open /?toolbar=1 once to show the controls (remembered for this origin) and
// /?toolbar=off to hide them again. The software passkey above is installed either way.
function wanted() {
  const flag = new URLSearchParams(location.search).get('toolbar')

  try {
    if (flag === '1') localStorage.setItem('demousd-preview:toolbar', '1')

    if (flag === 'off') localStorage.removeItem('demousd-preview:toolbar')

    return localStorage.getItem('demousd-preview:toolbar') === '1'
  } catch {
    return flag === '1'
  }
}

if (wanted()) mount()
