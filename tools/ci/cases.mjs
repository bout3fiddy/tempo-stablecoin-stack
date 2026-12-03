// Read tracked source paths as JSON on stdin. Inspect registrations, never import a test to
// discover it. An unclassified registration is an error, not a reason to run or omit its file.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import ts from 'typescript'

// Cases that exercise real components without calling fast-check or a pinned witness directly.
const integration = {
  'sim/sponsored/fee-payment.database.test.ts': [
    'the sponsor bounds its price at its per-gas cap and co-signs once',
    'a sponsor refusal leaves nothing and permits only an explicit wallet-paid fee',
    'no wallet-paid preparation while the sponsor would pay',
    'an unsafe route is its own refusal, whoever would pay',
    'a paused sender is refused at review and at signature, and nothing is reserved',
    'an idempotency key never switches its fee payer',
    'a refused sponsored redemption binds only as an explicit wallet-paid one',
    'an underfunded issuer refuses no payment, whoever pays the fee',
  ],
  'sim/payment-links/links.database.test.ts': [
    'two wallets: request, share URL, passkey checkout, finalized fill, history',
    'uncertain broadcast is resent unchanged and fills once',
    'a link filled while a checkout awaits signature refuses that signature',
    'external senders: only an exact, paired, finalized, timely delivery fills',
    'stray deliveries leave a link payable, and no receipt stalls the scan',
    'sponsor refusal, payer-approved fee, QR equals the link, finalized fill',
    'checkout revalidates stored terms: own, expired, other chain, racing payers',
  ],
  'integration/admin-access.database.test.ts': [
    'the demo report is public; operator and wallet capabilities remain separate',
    'public pool follows the serving release, not the local treasury manifest',
    'slow public reads shed load without consuming the operator gate, and recover',
  ],
  'integration/demo-management/top-ups.database.test.ts': [
    'anonymous visitors use the whole admin dashboard; operator pages do not exist',
    'every top-up acts once on its fixed target; repeats reconcile',
    'a crashed execution is reclaimed; no faucet call or deposit repeats',
    'refused and reverted top-ups fail once; only a refusal returns the slot',
    'a faucet grant settles only from a final, canonical credit of the fee token',
    'the disabled pool cannot write or consume budget',
    'shared limits hold across service processes and concurrent confirmations',
    'unauthorized and malformed requests change nothing',
    'the demo clause is the trusted Stockholm origin on chain 42431, nothing else',
    'the serving wiring mints the sponsor deposit to the payment sponsor; no pool',
    'the pool tops up through the host relay to its final receipt, once',
    'pool refusals free the slot; reverted and uncertain ones keep it and the hash',
    'a lost pool answer never duplicates; status reads ask only the same request',
    'pool availability follows the relay and the manifest it pins',
  ],
  'integration/demo-management/dashboard.chromium.ts': [
    'an anonymous visitor reaches the admin dashboard and tops up issuer gas',
    'a visitor funds the Fee AMM pool to its final receipt; refusal and loss show',
  ],
  'integration/recovery-bridge/private.database.test.ts': [
    'session and inbox commitment over pinned private TLS',
  ],
  'integration/recovery-history/history.test.ts': [
    'old wallet: replace and activate by finalized authority without grant history',
  ],
  'integration/recovery-history/used-wallet.test.ts': [
    'used wallet retains its app approval through post-expiry promotion',
  ],
  'integration/recovery-promotion-service/identity.database.test.ts': [
    'explicit promotion POSTs survive restart and record only finalized ownership',
    'a sealed promotion that never lands lapses only on a finalized absence proof',
  ],
  'integration/recovery-ui/email.test.ts': [
    'mobile email veto needs deliberate confirmation, survives decline and delivery failure',
  ],
  'integration/recovery-ui/journey.database.test.ts': [
    'post-week promotion with distinct native assertions and finalized ledger cutover',
    'promotion expires between native B possession and H approval',
    'profile enrollment to signed-out replacement and scoped veto',
  ],
  'deploy/sql.test.ts': ['protected receipts, atomic upgrade, projected reader and runtime ACLs'],
  'sim/claim.database.test.ts': ['a seed replays byte for byte in two fresh processes'],
  'sim/faults.database.test.ts': ['a faulted seed replays byte for byte in two fresh processes'],
  'sim/service.database.test.ts': ['a service seed replays byte for byte in two fresh processes'],
  'sim/lane.database.test.ts': [
    'the push lane replays a recorded failure and prints how to reproduce it',
  ],
  'sim/issuance/replay.database.test.ts': ['an issuance seed replays to the same log'],
  'sim/observability/wallet.database.test.ts': [
    'the same seed gives the same wallet diagnostics log',
  ],
  'sim/domain/identity/upgrade.database.test.ts': [
    '004 preserves a populated 003 ledger including bound sessions and payments',
    '005 preserves populated 004 receipts without promoting B',
  ],
  'sim/domain/ledger/immutable.database.test.ts': [
    'the guards cover every record the domain named immutable, and nothing it advances',
  ],
  'server/main/first-run.test-support.ts': [
    'used, migrated or ambiguous databases are refused unchanged',
    'stalled or expired issuer outcomes refuse instead of pending again',
    'a reverted receipt for the stored attempt is never this ledger mint',
    'a second ledger from the same handoff cannot mint after the first',
    'the issuer guard runs immediately before the first signature',
    'two ledgers signing the same checkpoint nonce mint at most once',
    'accepted bytes with a lost acknowledgement are never signed again',
    'first run reaches protected startup through the ordinary issuance lane',
    'entry wiring checks process, site, checkpoint, database and identity',
  ],
}

// Isolated examples with faked API, storage or signer. Do not register them as passes or skips.
const isolated = {
  'web/payments/history.test.ts': [
    'pages validate keys, links, chain order, head and cursor shape',
    'an older page stays fixed while polls bring new records, which are announced',
    'a failed read keeps the page on screen; a late page never overwrites newest',
    'a rolling cursor window reaches the oldest entry with bounded memory',
    'a status change mid-walk refuses the cursor; newest restarts a consistent walk',
  ],
  'web/payments/review.test.ts': [
    'tampered quote or calldata never reaches the signer',
    'quote expiry is strictly future and at most 300 seconds from client time',
    'signer mismatch and expiry during the prompt prevent submission',
    'redemption is an exact ordered two-call batch with an operation-derived reference',
    'no rounding bank or token input; unavailable finalized snapshot is not a zero',
  ],
}

// Entries with no local registrations call one of these property suite factories. Their test
// declarations are classified by the very same rule as the entry modules.
const factories = new Map([
  ['sim/domain/admin/suite.ts', 'suite'],
  ['sim/faults/classes.ts', 'classProperties'],
])

function* nodes(root, descendIntoFunctions = true) {
  const stack = [root]

  while (stack.length) {
    const node = stack.pop()
    yield node
    ts.forEachChild(node, (child) => {
      if (descendIntoFunctions || !ts.isFunctionLike(child)) stack.push(child)
    })
  }
}

function checkedImport(node, fail) {
  const clause = node.importClause

  if (!ts.isImportDeclaration(node) || !clause) fail('unsupported node:test import')

  if (clause.isTypeOnly) return false

  const names = clause.namedBindings

  if (clause.name && clause.name.text !== 'test') fail('use the direct test import')

  if (
    names &&
    (!ts.isNamedImports(names) ||
      names.elements.some(
        (e) => e.propertyName || !['test', 'after', 'before'].includes(e.name.text),
      ))
  ) {
    fail('use direct node:test registrations')
  }

  return !!clause.name || names?.elements.some((e) => e.name.text === 'test')
}

function moduleSpecifier(n) {
  if (!ts.isStringLiteral(n)) return false

  const parent = n.parent
  return (
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent) ||
    (ts.isCallExpression(parent) && ['require', 'import'].includes(parent.expression.getText()))
  )
}

function directUse(n) {
  const p = n.parent
  return (
    ts.isImportClause(p) ||
    ts.isImportSpecifier(p) ||
    (ts.isCallExpression(p) && p.expression === n) ||
    (ts.isPropertyAccessExpression(p) && p.name === n)
  )
}

function importsOf(path, tree) {
  const imports = tree.statements.filter(ts.isImportDeclaration)
  const named = (decl, name) =>
    decl.importClause?.namedBindings?.elements?.some(
      (spec) => !spec.isTypeOnly && !spec.propertyName && spec.name.text === name,
    )
  const fc = imports.some(
    (d) => d.moduleSpecifier.text === 'fast-check' && d.importClause?.name?.text === 'fc',
  )
  const witness = imports.some(
    (d) =>
      join(dirname(path), d.moduleSpecifier.text) === 'sim/witnesses.ts' &&
      named(d, 'confirmPinned'),
  )
  const factoryName = (d) => factories.get(join(dirname(path), d.moduleSpecifier.text))
  const factory = imports.find((d) => factoryName(d) && named(d, factoryName(d)))
  return {
    fc,
    witness,
    factory: factory && factoryName(factory),
    nodeTest: imports.some((d) => d.moduleSpecifier.text === 'node:test'),
  }
}

function isProperty(callback, imports) {

  // A property in a different registration or an uncalled helper is not this case's evidence.
  for (const node of nodes(callback.body, false)) {
    if (!ts.isCallExpression(node)) continue

    const called = node.expression.getText()

    if (imports.fc && ['fc.assert', 'fc.check'].includes(called)) return true

    if (imports.witness && called === 'confirmPinned') return true
  }

  return false
}

// Nested first-run cases exercise real database phases. Do not let a new isolated subtest hide
// under an admitted parent: split other nested registrations before classifying them.
const subtests = new Set([
  'label',
  "'interrupted and pending issuance never duplicates effects'",
  "'fence excludes concurrent owner and signer phases'",
  "'protected composition serves readiness on the initialized ledger'",
])

function checkNestedSubtests(path, callback, fail) {
  const context = callback.parameters[0]?.name

  if (context && !ts.isIdentifier(context)) fail('use a named test context')

  if (!context) return

  for (const child of nodes(callback.body)) {
    if (
      !ts.isPropertyAccessExpression(child) ||
      child.name.text !== 'test' ||
      child.expression.getText() !== context.text
    )
      continue

    const call = child.parent

    if (
      path !== 'server/main/first-run.test-support.ts' ||
      !ts.isCallExpression(call) ||
      !subtests.has(call.arguments[0]?.getText())
    )
      fail('unclassified nested test')
  }
}

function classifyTestCall(path, tree, call, imports, allowed, fail) {
  const title = call.arguments[0]
  const name = ts.isStringLiteralLike(title) ? title.text : null
  const callback = call.arguments.at(-1)

  if (!callback || !(ts.isFunctionExpression(callback) || ts.isArrowFunction(callback)))
    fail('use an inline test callback')

  checkNestedSubtests(path, callback, fail)
  const key = name ?? title.getText(tree)

  if (allowed.has(key)) fail(`ambiguous test name: ${key}`)

  if (isProperty(callback, imports) || integration[path]?.includes(name)) allowed.set(key, true)
  else if (isolated[path]?.includes(name)) allowed.set(key, false)
  else fail(`unclassified test: ${key}`)

  return name === null
}

function classify(path, source, entry) {
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const fail = (reason) => {
    throw new Error(`${path}: ${reason}`)
  }

  if (tree.parseDiagnostics.length) fail('cannot parse registrations')

  const imports = importsOf(path, tree)
  const allowed = new Map()
  let registration = false
  let delegated = false
  let dynamic = false

  for (const n of nodes(tree)) {
    if (moduleSpecifier(n)) {
      if (n.text === 'node:test') registration = checkedImport(n.parent, fail) || registration

      if (/\.test(?:\.(?:ts|js|mjs))?$/.test(n.text)) fail('import a helper, not a test entry')
    }

    if (!ts.isCallExpression(n)) continue

    const callee = n.expression.getText(tree)

    if (callee === imports.factory) delegated = true

    if (callee === 'test' && imports.nodeTest)
      dynamic = classifyTestCall(path, tree, n, imports, allowed, fail) || dynamic
  }

  if (registration) {
    for (const n of nodes(tree)) {
      if (ts.isIdentifier(n) && n.text === 'test' && !directUse(n))
        fail('test registration must be a direct call')
    }
  }

  if (entry && !(registration && allowed.size) && !delegated) fail('no classified registrations')

  if (![...allowed.values()].includes(false)) return null

  if (!entry || delegated || dynamic)
    fail('separate mixed suite factories before selecting their cases')

  return [...allowed]
    .filter(([, permit]) => permit)
    .map(([name]) => name)
    .sort()
}

const cases = {}

for (const path of JSON.parse(readFileSync(0, 'utf8')).sort()) {
  if (!/\.(?:[cm]?[jt]s|tsx)$/.test(path)) continue

  const entry = /\.test\.(?:ts|mjs)$/.test(path)
  const source = readFileSync(path, 'utf8')

  if (!entry && !source.includes('node:test') && !source.includes('.test')) continue

  const selection = classify(path, source, entry)

  if (entry) cases[path] = selection
}

console.log(JSON.stringify(cases))
