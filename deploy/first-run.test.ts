import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import fc from 'fast-check'
import { getAddress, toHex, zeroAddress, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import type { Client } from '../chain/deploy/network.ts'
import type { Database, Sql } from '../db/index.ts'
import { runFirstRun, firstRunModes } from './runtime/first-run-lane.ts'
import { Refusal } from './runtime/startup.ts'
import type { ChainState } from './runtime/chain.ts'
import {
  handoffCheckpoint,
  issuerProcess,
  matchDeployment,
  nativeServer,
  preSeed,
  readHandoff,
  seeded,
  untouched,
  type Claim,
  type Handoff,
} from '../server/main/first-run.ts'
import { disposableServer, nativeTarget } from '../server/main/first-run.test-support.ts'
import type { Deployment } from '../server/main/ports.ts'
import { runs } from '../sim/budget.ts'
import { system } from '../shared/runtime/index.ts'
import { feeUnits } from '../shared/units.ts'

// Properties of the first-run admission rules: handoff authentication, pre-seed identity, the
// issuer guard, the signing process, the native server and the entry wiring's database gate.
// The shared first-run suite (server/main/first-run.test-support.ts) runs on a disposable native
// PostgreSQL 18.7 server in server/main/first-run.database.test.ts.

const moderato = 42431
const preSeedReasons = ['insufficient demousd sponsor float']
const plannerId = 'moderato:42431:tip-1035:fee-manager-mint-only:v1'
const seedUnits = 20_000_000n
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
type Json = Record<string, any>

// ---------------------------------------------------------------- generated handoffs

const bytes = (n: number) => fc.uint8Array({ minLength: n, maxLength: n })
const hash32 = bytes(32).map((b) => toHex(b))
const actor = bytes(20)
  .map((b) => getAddress(toHex(b)))
  .filter((a) => a !== zeroAddress)
const height = fc.bigInt({ min: 0n, max: 10n ** 18n })
const key = fc.bigInt({ min: 1n, max: 2n ** 252n }).map((k) => toHex(k, { size: 32 }))

// A deployment at its handoff: the authenticated config and pre-seed planner readback, the live
// deployment they name, and the issuer key when the entry wiring needs to sign.
interface World {
  setup: Json
  preflight: Json
  p: Deployment
  key: Hex
}

function worldArb(keyed: boolean): fc.Arbitrary<World> {
  return fc
    .record({
      key: keyed ? key : fc.constant('0x' as Hex),
      actors: fc.uniqueArray(actor, {
        minLength: 9,
        maxLength: 9,
        selector: (a) => a.toLowerCase(),
      }),
      // start <= LP block <= handoff block, including each boundary.
      heights: fc.oneof(
        fc.tuple(height, height, height).map((h) => h.sort((a, b) => (a < b ? -1 : 1))),
        fc.tuple(height, fc.constantFrom(0, 1, 2)).map(([h, same]) =>
          same === 0 ? [h, h, h] : same === 1 ? [h, h, h + 1n] : [h, h + 1n, h + 1n],
        ),
      ),
      hashes: fc.tuple(hash32, hash32, hash32, hash32, hash32, hash32),
    })
    .filter(({ key, actors }) => !keyed || !actors.includes(privateKeyToAddress(key)))
    .map(({ key, actors, heights, hashes }) => {
      const [generated, sponsor, deployer, treasury, admin, validatorToken, token, controller] =
        actors as Address[]
      const validator = actors[8]
      const issuer = keyed ? privateKeyToAddress(key) : generated!
      const [start, lp, block] = heights as [bigint, bigint, bigint]
      const [salt, blockHash, factoryHash, controllerHash, liquidityHash, lpBlockHash] =
        hashes as Hex[]
      const setup = {
        chainId: moderato,
        issuer,
        sponsor,
        deployer,
        treasury,
        admin,
        validatorToken,
        salt,
        minGas: '1',
        minReserve: '1',
        minSponsor: '1',
      }
      const preflight = {
        chainId: moderato,
        ready: false,
        reasons: preSeedReasons,
        lpPlannerId: plannerId,
        state: { supply: '0', issuer, decimals: 6 },
        feeRoute: { validatorToken, validator },
        token,
        controller,
        blockNumber: String(block),
        blockHash,
        startBlock: String(start),
        factoryHash,
        controllerHash,
        liquidityHash,
        liquidityAtReceipt: { blockNumber: String(lp), blockHash: lpBlockHash },
      }
      const p: Deployment = {
        issuer,
        sponsor: sponsor!,
        chainId: moderato,
        controller: controller!,
        token: token!,
        feeToken: validatorToken!,
        feeSymbol: 'testUSD',
        startBlock: start,
        nonceKey: 2n,
        maxFeeUnits: feeUnits(100000n),
      }
      return { setup, preflight, p, key }
    })
}

const world = worldArb(false)

interface Inputs {
  config: Buffer
  preflight: Buffer
  digests: { config: string; preflight: string }
}

function inputs(setup: Json, preflight: Json): Inputs {
  const config = Buffer.from(JSON.stringify(setup)),
    pre = Buffer.from(JSON.stringify(preflight))
  return { config, preflight: pre, digests: { config: sha(config), preflight: sha(pre) } }
}

const read = (i: Inputs) => readHandoff(i.config, i.preflight, i.digests)

// ---------------------------------------------------------------- refusal catalogue

// One defect in an otherwise valid handoff, and the exact refusal it must produce. Every check
// before the defective one passes, so the refusal names that defect and nothing else.
interface Defect {
  name: string
  inputs: Inputs
  message: string
}

const clone = (w: World) => ({
  setup: structuredClone(w.setup),
  preflight: structuredClone(w.preflight),
})
const edit = (w: World, name: string, message: string, change: (s: Json, f: Json) => void) => {
  const { setup, preflight } = clone(w)
  change(setup, preflight)
  return { name, inputs: inputs(setup, preflight), message }
}
const malformedDigest = (digest: string) =>
  fc.constantFrom('', digest.slice(1), digest + '0', 'g' + digest.slice(1), ' ' + digest.slice(1),
    /[a-f]/.test(digest) ? digest.toUpperCase() : 'G'.repeat(64))
const notModerato = fc.oneof(
  fc.integer().filter((n) => n !== moderato),
  fc.constantFrom<unknown>(4217, String(moderato), null),
)
const badHash = fc.constantFrom<unknown>(undefined, null, '', '0x', '0x' + '1'.repeat(63),
  '1'.repeat(64), '0x' + 'g'.repeat(64), '0x' + '1'.repeat(66), 7)
// Just past a boundary, or anywhere beyond it.
const beyond = fc.oneof(fc.constant(1n), fc.bigInt({ min: 1n, max: 10n ** 6n }))
const badHeight = fc.constantFrom<unknown>(undefined, null, '', '01', '-1', '1.0', '1e3', ' 1',
  '1'.repeat(20), 5)
const hashFields: [string, (f: Json) => Json, string, string][] = [
  ['blockHash', (f) => f, 'blockHash', 'block'],
  ['factoryHash', (f) => f, 'factoryHash', 'factory'],
  ['controllerHash', (f) => f, 'controllerHash', 'controller'],
  ['liquidityHash', (f) => f, 'liquidityHash', 'LP receipt'],
  ['liquidityAtReceipt.blockHash', (f) => f.liquidityAtReceipt, 'blockHash', 'LP block'],
]
const heightFields: [string, (f: Json) => Json, string, string][] = [
  ['blockNumber', (f) => f, 'blockNumber', 'block'],
  ['startBlock', (f) => f, 'startBlock', 'start'],
  ['liquidityAtReceipt.blockNumber', (f) => f.liquidityAtReceipt, 'blockNumber', 'LP block'],
]
const actorNames = ['admin', 'issuer', 'deployer', 'sponsor', 'treasury'] as const

function defects(w: World): fc.Arbitrary<Defect> {
  const { config, preflight, digests } = inputs(w.setup, w.preflight)
  const others = actor.filter((a) => a !== w.setup.issuer && a !== w.setup.validatorToken)
  return fc.oneof(
    fc
      .constantFrom('config', 'preflight')
      .chain((which) =>
        malformedDigest(digests[which as 'config']).map((bad) => ({
          name: `malformed ${which} digest`,
          inputs: { config, preflight, digests: { ...digests, [which]: bad } },
          message: 'handoff digests required',
        })),
      ),
    fc
      .oneof(
        hash32.map((h) => ({ ...digests, config: h.slice(2) })),
        hash32.map((h) => ({ ...digests, preflight: h.slice(2) })),
        fc.constant({ config: digests.preflight, preflight: digests.config }),
        fc.constant({ config: digests.preflight, preflight: digests.preflight }),
      )
      .filter((d) => d.config !== digests.config || d.preflight !== digests.preflight)
      .map((d) => ({
        name: 'digest of other bytes',
        inputs: { config, preflight, digests: d },
        message: 'unauthenticated handoff',
      })),
    fc.constantFrom('config', 'preflight').map((which) => ({
      name: `${which} bytes changed after their digest`,
      inputs: {
        digests,
        config: which === 'config' ? Buffer.from(JSON.stringify(w.setup, null, 1)) : config,
        preflight: which === 'preflight' ? Buffer.concat([preflight, Buffer.from(' ')]) : preflight,
      },
      message: 'unauthenticated handoff',
    })),
    notModerato.map((id) => edit(w, 'config chain', 'Moderato only', (s) => (s.chainId = id))),
    fc
      .tuple(fc.constantFrom(...actorNames), fc.constantFrom(...actorNames))
      .filter(([a, b]) => a !== b)
      .map(([a, b]) =>
        edit(w, `${b} reuses ${a}`, 'five distinct actors required', (s) => (s[b] = s[a])),
      ),
    fc
      .oneof(
        notModerato.map((id) => (f: Json) => (f.chainId = id)),
        fc.constantFrom(
          (f: Json) => (f.ready = true),
          (f: Json) => Object.assign(f, { ready: true, reasons: [] }),
          (f: Json) => delete f.ready,
          (f: Json) => (f.lpPlannerId = plannerId.replace('v1', 'v2')),
          (f: Json) => delete f.lpPlannerId,
          (f: Json) => delete f.state,
        ),
        fc
          .oneof(
            fc.bigInt({ min: 1n, max: 10n ** 12n }).map(String),
            fc.constantFrom<unknown>('20000000', '00', '-0', '0x0', 0, ' 0', undefined),
          )
          .map((supply) => (f: Json) => (f.state.supply = supply)),
        fc
          .array(
            fc.constantFrom(...preSeedReasons, 'insufficient issuer gas', 'token caps or pause'),
            { maxLength: 3 },
          )
          .filter((r) => JSON.stringify(r) !== JSON.stringify(preSeedReasons))
          .map((reasons) => (f: Json) => (f.reasons = reasons)),
      )
      .map((change) =>
        edit(w, 'not a pre-seed readback', 'not a pre-seed preflight', (_, f) => change(f)),
      ),
    others.map((a) => edit(w, 'readback issuer', 'wrong issuer', (_, f) => (f.state.issuer = a))),
    fc
      .constantFrom<unknown>(undefined, '0x1234', zeroAddress)
      .map((a) =>
        edit(
          w,
          'readback issuer malformed',
          a === zeroAddress ? 'zero issuer address' : 'invalid issuer address',
          (_, f) => (f.state.issuer = a)),
      ),
    others.map((a) =>
      edit(w, 'fee route', 'wrong route', (_, f) => (f.feeRoute.validatorToken = a)),
    ),
    fc.constant(edit(w, 'fee route missing', 'invalid route address', (_, f) => delete f.feeRoute)),
    fc
      .tuple(fc.constantFrom(...hashFields), badHash)
      .map(([[name, at, field, label], value]) =>
        edit(w, `${name} ${String(value)}`, `invalid ${label}: expected bytes32`,
          (_, f) => (at(f)[field] = value)),
      ),
    fc
      .tuple(fc.constantFrom(...heightFields), badHeight)
      .map(([[name, at, field, label], value]) =>
        edit(w, `${name} ${String(value)}`, `invalid ${label}`, (_, f) => (at(f)[field] = value)),
      ),
    beyond.map((k) =>
      edit(w, 'LP before deployment', 'LP before deployment', (_, f) => {
        f.startBlock = String(BigInt(f.liquidityAtReceipt.blockNumber) + k)
      }),
    ),
    beyond.map((k) =>
      edit(w, 'LP after handoff block', 'LP after handoff block', (_, f) => {
        f.liquidityAtReceipt.blockNumber = String(BigInt(f.blockNumber) + k)
      }),
    ),
    fc.constantFrom('same', 'lowercase').map((form) =>
      edit(w, `controller is token (${form})`, 'overlapping identities', (_, f) => {
        f.controller = form === 'same' ? f.token : f.token.toLowerCase()
      }),
    ),
    fc
      .tuple(
        fc.constantFrom('token', 'controller'),
        fc.constantFrom<unknown>(undefined, '0xabc', zeroAddress),
      )
      .map(([field, value]) =>
        edit(w, `${field} ${String(value)}`,
          `${value === zeroAddress ? 'zero' : 'invalid'} ${field} address`,
          (_, f) => (f[field] = value)),
      ),
  )
}

test('readHandoff accepts exactly an authenticated pre-seed handoff and binds its identity', () => {
  fc.assert(
    fc.property(world, (w) => {
      const i = inputs(w.setup, w.preflight)
      const h = read(i)
      assert.equal(h.digest, sha(Buffer.from(`${i.digests.config}:${i.digests.preflight}`)))
      assert.deepEqual(
        [h.chainId, h.issuer, h.sponsor, h.web.token, h.web.controller, h.c.validatorToken],
        [moderato, w.p.issuer, w.p.sponsor, w.p.token, w.p.controller, w.p.feeToken],
      )
      const f = w.preflight
      assert.deepEqual(
        [h.block, h.start, h.liquidityBlock],
        [f.blockNumber, f.startBlock, f.liquidityAtReceipt.blockNumber].map((n) => BigInt(n)),
      )
      assert.deepEqual(
        [h.blockHash, h.factory, h.controllerTx, h.liquidityHash, h.liquidityBlockHash],
        [w.preflight.blockHash, w.preflight.factoryHash, w.preflight.controllerHash,
          w.preflight.liquidityHash, w.preflight.liquidityAtReceipt.blockHash],
      )
      matchDeployment(w.p, h)
    }),
    { seed: 0xf1a1, numRuns: runs(60, 600) },
  )
})

test('readHandoff refuses every single defect with its own refusal', () => {
  fc.assert(
    fc.property(world.chain(defects), (d) => {
      assert.throws(() => read(d.inputs), { message: d.message }, d.name)
    }),
    { seed: 0xf1a2, numRuns: runs(300, 3000) },
  )
})

const bound = ['chainId', 'token', 'controller', 'issuer', 'sponsor', 'feeToken', 'startBlock',
  'nonceKey'] as const

test('the live deployment must equal the handoff in every bound field', () => {
  fc.assert(
    fc.property(
      world,
      fc.subarray([...bound]),
      fc.record({ feeSymbol: fc.string(), maxFeeUnits: fc.bigInt({ min: 0n, max: 10n ** 9n }) }),
      actor,
      fc.bigInt({ min: 1n, max: 10n ** 6n }),
      (w, changed, unbound, stranger, k) => {
        const h = read(inputs(w.setup, w.preflight))
        const p: Json = { ...w.p, ...unbound }

        for (const field of changed) {
          if (field === 'chainId') p.chainId = 4217
          else if (field === 'startBlock') p.startBlock += k
          else if (field === 'nonceKey') p.nonceKey = k === 2n ? 1n : k
          else p[field] = [stranger, w.p.issuer, w.p.sponsor].find((a) => a !== p[field])
        }

        if (changed.length === 0) matchDeployment(p as Deployment, h)
        else
          assert.throws(() => matchDeployment(p as Deployment, h), {
            message: 'deployment differs from handoff',
          })
      },
    ),
    { seed: 0xf1a3, numRuns: runs(100, 1000) },
  )
})

// ---------------------------------------------------------------- chain acceptance

const reasonsArb = fc.oneof(
  fc.constant(preSeedReasons),
  fc.shuffledSubarray([...preSeedReasons, 'insufficient issuer gas', 'token caps or pause']),
)
const supplyArb = fc.oneof(
  fc.constantFrom(0n, 1n, seedUnits - 1n, seedUnits, seedUnits + 1n, 2n * seedUnits),
  fc.bigInt({ min: 0n, max: 10n ** 12n }),
)

test('pre-seed needs zero supply and the sole missing float; seeded, one contribution', () => {
  fc.assert(
    fc.property(fc.boolean(), reasonsArb, supplyArb, (ready, reasons, supply) => {
      const state: ChainState = { ready, reasons, supply }
      const onlyFloat = JSON.stringify(reasons) === JSON.stringify(preSeedReasons)
      assert.equal(preSeed(state), supply === 0n && onlyFloat)
      assert.equal(seeded(state), supply === seedUnits && (ready || onlyFloat))
    }),
    { seed: 0xf1a4, numRuns: runs(200, 2000) },
  )
})

// ---------------------------------------------------------------- issuer guard

const refusal = (message: string) => (e: unknown) => e instanceof Refusal && e.message === message

const nonce = fc.bigInt({ min: 0n, max: 1000n })
const near = (base: bigint) => fc.integer({ min: -2, max: 2 }).map((d) => base + BigInt(d))

test('a first signature needs zero supply and the issuer exactly at the bound checkpoint', () => {
  fc.assert(
    fc.property(
      nonce.chain((c) =>
        fc.tuple(
          fc.constant(c),
          fc.oneof(fc.constant(0n), supplyArb),
          near(c),
          fc.option(near(c), { nil: undefined }),
        ),
      ),
      world,
      ([checkpoint, supply, current, signing], w) => {
        const claim: Claim = {
          rp: 'bank.example.test',
          handoff: read(inputs(w.setup, w.preflight)),
          nonce: checkpoint,
        }
        const sign = () => untouched({ supply, nonce: current }, claim, signing)

        if (supply === 0n && current === checkpoint && (signing ?? checkpoint) === checkpoint)
          sign()
        else
          assert.throws(sign, refusal('issuer changed since handoff'))
      },
    ),
    { seed: 0xf1a5, numRuns: runs(150, 1500) },
  )
})

test('the checkpoint is read once at the handoff block and binds an untouched issuer', async () => {
  await fc.assert(
    fc.asyncProperty(
      height,
      fc.oneof(fc.constant(0n), supplyArb),
      fc.bigInt({ min: -3n, max: 1000n }),
      async (block, supply, at) => {
        const reads: (bigint | 'latest')[] = []
        const view = {
          read: async (b: bigint | 'latest') => {
            reads.push(b)
            return { supply, nonce: at }
          },
        }
        const result = handoffCheckpoint(view, { block } as unknown as Handoff)

        if (supply !== 0n)
          await assert.rejects(result, refusal('handoff checkpoint changed'))
        else if (at < 0n) await assert.rejects(result, { message: 'invalid issuer nonce' })
        else assert.equal(await result, at)

        assert.deepEqual(reads, [block])
      },
    ),
    { seed: 0xf1a6, numRuns: runs(100, 1000) },
  )
})

// ---------------------------------------------------------------- signing process

const secrets = ['migrator', 'bootstrap', 'sponsor', 'admin']
const access = fc.constantFrom('ENOENT', 'EACCES', 'ENOENT', 'EACCES', 'readable', 'EIO', 'EPERM')

test('the signing process runs as UID 1000 and can read no other credential', () => {
  fc.assert(
    fc.property(
      fc.oneof(fc.constant(1000), fc.constantFrom(0, 999, 1001, undefined), fc.nat(70000)),
      fc.tuple(access, access, access, access),
      (uid, codes) => {
        const probed: string[] = []
        const probe = (path: string) => {
          probed.push(path)
          const code = codes[secrets.indexOf(path.slice('/run/secrets/'.length))]

          if (code !== 'readable') throw Object.assign(new Error('fixture'), { code })
        }
        const check = () => issuerProcess(uid, probe)

        if (uid !== 1000) {
          assert.throws(check, (e) => e instanceof Error && !(e instanceof Refusal) &&
            e.message === 'wrong signing UID')
          assert.deepEqual(probed, [])
          return
        }

        const stop = codes.findIndex((c) => c !== 'ENOENT' && c !== 'EACCES')
        const paths = secrets.map((name) => `/run/secrets/${name}`)

        if (stop === -1) check()
        else
          assert.throws(check, (e) =>
            e instanceof Refusal &&
            e.message ===
              (codes[stop] === 'readable'
                ? 'signing process can read other credentials'
                : 'cannot inspect secret permissions'),
          )

        assert.deepEqual(probed, stop === -1 ? paths : paths.slice(0, stop + 1))
      },
    ),
    { seed: 0xf1a7, numRuns: runs(150, 1500) },
  )
})

// ---------------------------------------------------------------- native server

interface Settings {
  version: string
  name: string
  fsync: string
  pages: string
  commit: string
}

const settings = fc.record({
  version: fc.oneof(
    fc.constant('180007'),
    fc.constantFrom('180006', '170005', '180008', '80007', '1800070', '170004', ''),
    fc.stringMatching(/^\d{5,6}$/),
  ),
  name: fc.constantFrom('demousd', 'demousd', 'postgres', 'demousd_test', 'Demousd'),
  fsync: fc.constantFrom('on', 'on', 'off', 'ON'),
  pages: fc.constantFrom('on', 'on', 'off', ''),
  commit: fc.constantFrom('on', 'on', 'off', 'local', 'remote_write', 'remote_apply', 'ON'),
})

// The first unsafe setting in nativeServer's order, or null for a durable 18.7 server.
function unsafe(s: Settings, database: string) {
  if (s.version !== '180007') return 'native PostgreSQL 18.7 required'
  if (s.name !== database) return 'wrong database'
  if (s.fsync !== 'on' || s.pages !== 'on') return 'durable storage required'
  if (s.commit !== 'on') return 'synchronous commit required'
  return null
}

// A server answering nativeServer's two reads; any other statement is recorded and refused.
function server(s: Settings) {
  const seen: string[] = []
  const tx: Sql = {
    async query(text) {
      if (text.includes('server_version_num')) {
        seen.push('version')
        return { rows: [{ version: s.version, name: s.name }] } as never
      }

      if (text.includes("current_setting('fsync')")) {
        seen.push('durability')
        return { rows: [{ fsync: s.fsync, pages: s.pages, commit: s.commit }] } as never
      }

      seen.push(text)
      throw new Error('unexpected statement')
    },
    async exec(text) {
      seen.push(text)
      throw new Error('unexpected statement')
    },
  }
  return { tx, seen, db: { transaction: (work) => work(tx) } as Database }
}

test('nativeServer admits only a durable PostgreSQL 18.7 named database, read-only', async () => {
  await fc.assert(
    fc.asyncProperty(settings, async (s) => {
      const { tx, seen } = server(s)
      const refusal = unsafe(s, 'demousd')

      if (refusal) await assert.rejects(nativeServer(tx, 'demousd'), { message: refusal })
      else await nativeServer(tx, 'demousd')

      const versionOnly =
        refusal === 'native PostgreSQL 18.7 required' || refusal === 'wrong database'
      assert.deepEqual(seen, versionOnly ? ['version'] : ['version', 'durability'])
    }),
    { seed: 0xf1a8, numRuns: runs(150, 1500) },
  )
})

// The ledgers each mode opens: complete reads the service ledger inside the migrator's.
const ledgers = { prepare: ['migrator'], issue: ['service'], complete: ['service', 'migrator'] }

// The entry wiring checks the ledger's server before any other statement, in every mode: a
// ledger that is not a durable native 18.7 server (PGlite included) is refused unchanged.
test('every first-run mode refuses an unsafe ledger server before any statement', async () => {
  const keyed = worldArb(true)
  await fc.assert(
    fc.asyncProperty(
      keyed,
      fc.constantFrom(...firstRunModes),
      settings.filter((s) => unsafe(s, 'demousd') !== null),
      async (w, mode, s) => {
        const { config, preflight, digests } = inputs(w.setup, w.preflight)
        const handoff = readHandoff(config, preflight, digests)
        const { db, seen } = server(s)
        const roles: string[] = []
        const state: ChainState =
          mode === 'complete'
            ? { ready: true, reasons: [], supply: seedUnits }
            : { ready: false, reasons: preSeedReasons, supply: 0n }
        const result = await runFirstRun([mode], {
          RP_ID: 'bank.example.test',
          ORIGIN: 'https://bank.example.test',
        }, {
          runtime: system,
          database: 'demousd',
          uid: () => (mode === 'issue' ? 1000 : 0),
          access: () => {
            throw Object.assign(new Error('fixture hidden'), { code: 'ENOENT' })
          },
          inputs: () => ({ preflight, handoff }),
          async chain(_, accept) {
            assert.ok(accept(state))
            return state
          },
          deployment: async () => ({ client: {} as Client, p: w.p }),
          view: () => ({ read: async () => ({ supply: 0n, nonce: 0n }) }),
          issuerKey: () => w.key,
          ledger: (role, work) => {
            roles.push(role)
            return work({ db, fence: (f) => f() })
          },
          sheet: () => assert.fail('no sheet before the database gate'),
        })
        assert.deepEqual(result, { code: 1, line: 'First run refused: database' })
        assert.ok(seen.every((s) => s === 'version' || s === 'durability'), seen.join('\n'))
        assert.deepEqual(roles, ledgers[mode])
      },
    ),
    { seed: 0xf1a9, numRuns: runs(12, 120) },
  )
})

// ---------------------------------------------------------------- native suite target guard

const loopback: Record<string, string> = {
  '127.0.0.1': '127.0.0.1',
  localhost: 'localhost',
  '[::1]': '::1',
}
const target = fc.record({
  scheme: fc.constantFrom('postgres', 'postgresql', 'postgres', 'mysql', 'http', 'postgres+ssl'),
  user: fc.constantFrom('', 'u:p@', 'ci_0123:secret@', 'tester:secret@', 'postgres:secret@'),
  host: fc.constantFrom('127.0.0.1', 'localhost', '[::1]', '127.0.0.1', 'db.internal', '10.0.0.5',
    '127.0.0.2', '[::2]', ''),
  port: fc.option(fc.oneof(fc.integer({ min: 1, max: 65535 }), fc.constantFrom(0, 5432, 70000)), {
    nil: undefined,
  }),
  database: fc.oneof(
    fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/),
    fc.constantFrom('demousd_test', 'demousd_recovery', 'scratch', '', 'a/b', 'a b', 'a.b', 'é'),
  ),
  query: fc.constantFrom('', '', '?host=db.internal', '?sslmode=disable'),
  fragment: fc.constantFrom('', '', '#x'),
  options: fc.constantFrom(undefined, undefined, '', '-c search_path=x'),
})

const plain = {
  scheme: 'postgres',
  port: undefined,
  query: '',
  fragment: '',
  options: undefined,
} as const

test('the native suite accepts any disposable loopback target and nothing else', () => {
  fc.assert(
    fc.property(target, (t) => {
      const port = t.port === undefined ? '' : `:${t.port}`
      const url = `${t.scheme}://${t.user}${t.host}${port}/${t.database}${t.query}${t.fragment}`
      // A plain postgres URL to a loopback host naming one database, without parameters,
      // fragment or PGOPTIONS that could redirect the connection or change the session.
      const valid =
        ['postgres', 'postgresql'].includes(t.scheme) &&
        t.host in loopback &&
        !t.query &&
        !t.fragment &&
        /^[A-Za-z0-9_-]+$/.test(t.database) &&
        (t.port === undefined || (t.port > 0 && t.port < 65536))

      if (!valid) assert.throws(() => nativeTarget(url, t.options))
      else if (t.options) assert.throws(() => nativeTarget(url, t.options), /PGOPTIONS/)
      else
        assert.deepEqual(nativeTarget(url, t.options), {
          href: new URL(url).href,
          host: loopback[t.host],
          port: t.port ?? 5432,
        })
    }),
    {
      seed: 0xf1aa,
      numRuns: runs(200, 2000),
      examples: [
        [{ ...plain, user: 'u:p@', host: '[::1]', database: 'scratch' }],
        [{ ...plain, user: '', host: '', database: 'demousd_test' }],
      ],
    },
  )
})

test('the native suite needs 18.7, a superuser login and no existing ledger roles', () => {
  fc.assert(
    fc.property(
      fc.option(
        fc.record({
          version: fc.constantFrom('180007', '180007', '180006', '170005', 180007),
          superuser: fc.constantFrom<unknown>(true, true, false, 'true', 1),
          taken: fc.constantFrom<unknown>(false, false, true, 'false', 0),
        }),
        { nil: undefined },
      ),
      (row) => {
        const check = () => disposableServer(row)

        if (row?.version === '180007' && row.superuser === true && row.taken === false) check()
        else assert.throws(check)
      },
    ),
    { seed: 0xf1ab, numRuns: runs(100, 1000) },
  )
})
