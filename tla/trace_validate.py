#!/usr/bin/env python3
"""Pure-TLC trace validator linking real DST execution traces to MintRedemptionAccounting.tla.

Runs real seeded DST workloads (sim/trace/emit.ts) against PostgreSQL + the simulated Tempo chain,
translates each emitted NDJSON trace into a temporary TraceData.tla + Trace.cfg inside a private
temp directory (never writing temp files into the repository), and runs stock tla2tools.jar
WITHOUT -deadlock against tla/trace/MintRedemptionAccountingTrace.tla.

Also runs non-vacuity negative witness checks by mutating a real emitted trace (unbacked credit,
duplicate bank payout, skipped on-chain mint, premature settlement cursor advance) and asserting
that TLC rejects every mutated trace at the exact diverging step.

Usage:
    DATABASE_URL=postgres://... python3 -I -B tla/trace_validate.py
    DATABASE_URL=postgres://... python3 -I -B tla/trace_validate.py --seeds 1,2
    python3 -I -B tla/trace_validate.py --trace /path/to/trace.ndjson
    DATABASE_URL=postgres://... python3 -I -B tla/trace_validate.py --keep-traces /tmp/traces

Toolchain discovery: reuses tla/run.py (TLA2TOOLS_JAR / TLA_CACHE_DIR / standard paths + Java 21).
Exit status: 0 if every positive trace passes TLC (reaching l = Len(Trace) with Safety holding),
determinism holds across fresh processes, and every negative mutant is rejected by TLC; 1 otherwise.
"""

import argparse
from copy import deepcopy
from dataclasses import dataclass
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

TLA_DIR = Path(__file__).resolve().parent
ROOT = TLA_DIR.parent
ACCOUNTING_SPEC = TLA_DIR / 'accounting' / 'MintRedemptionAccounting.tla'
TRACE_SPEC = TLA_DIR / 'trace' / 'MintRedemptionAccountingTrace.tla'
EMITTER_SCRIPT = ROOT / 'sim' / 'trace' / 'emit.ts'

IDENT_RE = re.compile(r'^[A-Za-z][A-Za-z0-9_]*$')
STATES_RE = re.compile(r'^(\d+) states generated, (\d+) distinct states found', re.M)
TRACE_CURSOR_RE = re.compile(r'^/\\\s*l\s*=\s*(\d+)\s*$', re.M)
TLC_TIMEOUT_SECONDS = 120
EMIT_TIMEOUT_SECONDS = 300


@dataclass(frozen=True)
class Scenario:
    name: str
    seed: int
    crashes: bool
    db_faults: bool
    actors: int
    operations: int


@dataclass(frozen=True)
class TlcRun:
    ok: bool
    reason: str
    states: str
    diverged_at: int | None
    elapsed_seconds: float
    output_tail: str


DEFAULT_SCENARIOS = (
    Scenario('seed4-adversity', seed=4, crashes=False, db_faults=False, actors=3, operations=8),
    Scenario('seed3-dbfaults', seed=3, crashes=False, db_faults=True, actors=3, operations=8),
    Scenario('seed4-crashes', seed=4, crashes=True, db_faults=False, actors=3, operations=8),
)


def load_run_module():
    """Load tla/run.py under python3 -I isolation to share toolchain discovery."""
    run_path = TLA_DIR / 'run.py'
    assert run_path.is_file(), f'missing {run_path}'
    spec = importlib.util.spec_from_file_location('tla_run', run_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def parse_ndjson(raw_text):
    """Parse an NDJSON trace into (meta, steps) and validate structural invariants."""
    assert isinstance(raw_text, str) and len(raw_text.strip()) > 0
    lines = [line for line in raw_text.splitlines() if line.strip()]
    assert len(lines) >= 2, 'trace must contain meta header and at least Init'
    meta = json.loads(lines[0])
    assert meta.get('kind') == 'meta', 'first NDJSON line must be kind=meta'
    assert meta.get('spec') == 'MintRedemptionAccounting'
    steps = [json.loads(line) for line in lines[1:]]
    assert len(steps) == meta.get('steps'), 'meta.steps disagrees with step record count'
    assert steps[0].get('action') == 'Init', 'first step must be Init'
    return meta, steps


def quote_str(value):
    """Encode a plain ASCII string as a TLA+ string literal."""
    assert isinstance(value, str)
    assert '"' not in value and '\\' not in value
    return f'"{value}"'


def format_seq_strings(mapping, size):
    """Render an integer-indexed state map (1..size) as a TLA+ tuple literal."""
    assert isinstance(size, int) and size >= 0
    assert isinstance(mapping, dict)

    if size == 0:
        return '<<>>'

    items = [quote_str(mapping[str(i)]) for i in range(1, size + 1)]
    return '<<' + ', '.join(items) + '>>'


def format_bal_record(bal_map, wallets):
    """Render wallet balances as a TLA+ record literal over Wallets."""
    assert isinstance(wallets, list) and len(wallets) > 0
    assert isinstance(bal_map, dict)
    fields = []

    for wallet in wallets:
        assert IDENT_RE.match(wallet), f'invalid TLA+ wallet identifier: {wallet!r}'
        amount = bal_map[wallet]
        assert isinstance(amount, int) and amount >= 0
        fields.append(f'{wallet} |-> {amount}')

    return '[' + ', '.join(fields) + ']'


def format_step_record(step, meta):
    """Render one NDJSON step record as a TLA+ record matching TraceData."""
    assert isinstance(step, dict)
    state = step['state']
    args = step.get('args', {})
    assert isinstance(state, dict) and isinstance(args, dict)
    fields = [f'action |-> {quote_str(step["action"])}']

    for key in sorted(args):
        val = args[key]
        assert IDENT_RE.match(key), f'invalid arg field {key!r}'
        encoded = quote_str(val) if isinstance(val, str) else str(int(val))
        fields.append(f'{key} |-> {encoded}')

    fields.extend(
        [
            f'headBlock |-> {int(state["headBlock"])}',
            f'pinBlock |-> {int(state["pinBlock"])}',
            f'totalSupply |-> {int(state["totalSupply"])}',
            f'feeManagerBal |-> {int(state["feeManagerBal"])}',
            f'cash |-> {int(state["cash"])}',
            f'totalDeposited |-> {int(state["totalDeposited"])}',
            f'totalPaidOut |-> {int(state["totalPaidOut"])}',
            f'bal |-> {format_bal_record(state["bal"], meta["wallets"])}',
            f'depState |-> {format_seq_strings(state["depState"], meta["maxDeposits"])}',
            f'appState |-> {format_seq_strings(state["appState"], meta["maxAppRedeems"])}',
            f'dirState |-> {format_seq_strings(state["dirState"], meta["maxDirectRedeems"])}',
        ]
    )
    return '  [' + ', '.join(fields) + ']'


def render_trace_module(meta, steps):
    """Generate the temporary TraceData.tla module containing Trace == <<...>>."""
    assert isinstance(meta, dict) and isinstance(steps, list)
    assert len(steps) >= 1
    body = ',\n'.join(format_step_record(step, meta) for step in steps)
    return (
        '--------------------------- MODULE TraceData ---------------------------\n'
        'EXTENDS Integers, Sequences\n\n'
        'Trace == <<\n'
        f'{body}\n'
        '>>\n'
        '=========================================================================\n'
    )


def render_trace_cfg(meta):
    """Generate the temporary Trace.cfg binding concrete trace constants."""
    assert isinstance(meta, dict)
    wallets = meta['wallets']
    assert isinstance(wallets, list) and len(wallets) > 0
    wallet_set = '{' + ', '.join(quote_str(w) for w in wallets) + '}'
    return '\n'.join(
        [
            'SPECIFICATION TraceSpec',
            'CONSTANTS',
            f'  Wallets = {wallet_set}',
            f'  CALL_CAP = {int(meta["callCap"])}',
            f'  SUPPLY_CAP = {int(meta["supplyCap"])}',
            f'  MaxDeposits = {int(meta["maxDeposits"])}',
            f'  MaxAppRedeems = {int(meta["maxAppRedeems"])}',
            f'  MaxDirectRedeems = {int(meta["maxDirectRedeems"])}',
            f'  MaxReverts = {int(meta["maxReverts"])}',
            '  ALLOW_MINT_REVERT = TRUE',
            '  ALLOW_DIRECT_REDEEM = FALSE',
            '  FIX_DIRECT_PAYOUT = FALSE',
            '  FIX_QUARANTINE_REFUND = FALSE',
            'INVARIANT Safety',
            'PROPERTY TraceComplete',
            '',
        ]
    )


def run_tlc_on_trace(java, jar, meta, steps):
    """Run stock tlc2.TLC WITHOUT -deadlock against a concrete trace in a private temp dir."""
    assert ACCOUNTING_SPEC.is_file(), f'missing {ACCOUNTING_SPEC}'
    assert TRACE_SPEC.is_file(), f'missing {TRACE_SPEC}'
    started = time.monotonic()

    with tempfile.TemporaryDirectory(prefix='tlc-trace-') as work:
        work_dir = Path(work)
        meta_dir = work_dir / 'meta'
        shutil.copy2(ACCOUNTING_SPEC, work_dir / ACCOUNTING_SPEC.name)
        shutil.copy2(TRACE_SPEC, work_dir / TRACE_SPEC.name)
        (work_dir / 'TraceData.tla').write_text(
            render_trace_module(meta, steps), encoding='utf-8'
        )
        cfg_path = work_dir / 'Trace.cfg'
        cfg_path.write_text(render_trace_cfg(meta), encoding='utf-8')

        cmd = [
            java,
            '-XX:+UseParallelGC',
            '-cp',
            str(jar),
            'tlc2.TLC',
            '-workers',
            '1',
            '-cleanup',
            '-noGenerateSpecTE',
            '-metadir',
            str(meta_dir),
            '-config',
            str(cfg_path),
            str(work_dir / TRACE_SPEC.name),
        ]
        proc = subprocess.run(
            cmd,
            cwd=work_dir,
            capture_output=True,
            text=True,
            timeout=TLC_TIMEOUT_SECONDS,
            check=False,
        )

    elapsed = time.monotonic() - started
    output = (proc.stdout or '') + '\n' + (proc.stderr or '')
    match = STATES_RE.search(output)
    states = f'{match.group(2)} distinct' if match else 'n/a'
    cursors = [int(m.group(1)) for m in TRACE_CURSOR_RE.finditer(output)]
    diverged_at = cursors[-1] if cursors else None
    tail = '\n'.join(output.strip().splitlines()[-20:])

    if proc.returncode == 0 and 'Model checking completed. No error has been found.' in output:
        return TlcRun(True, 'pass', states, None, elapsed, tail)

    reason = 'deadlock' if 'Error: Deadlock reached.' in output else f'rc={proc.returncode}'

    if 'Error: Invariant ' in output:
        reason = 'invariant-violated'
    elif 'Error: Temporal properties' in output or 'Error: Temporal property' in output:
        reason = 'temporal-violated'

    return TlcRun(False, reason, states, diverged_at, elapsed, tail)


def emit_dst_trace(scenario, out_path):
    """Run sim/trace/emit.ts in a fresh Node process and return the emitted NDJSON text."""
    assert EMITTER_SCRIPT.is_file(), f'missing {EMITTER_SCRIPT}'
    assert isinstance(scenario, Scenario)
    cmd = [
        'node',
        '--import',
        'tsx',
        str(EMITTER_SCRIPT),
        '--seed',
        str(scenario.seed),
        '--actors',
        str(scenario.actors),
        '--operations',
        str(scenario.operations),
        '--out',
        str(out_path),
    ]

    if scenario.crashes:
        cmd.append('--crashes')

    if scenario.db_faults:
        cmd.append('--db-faults')

    proc = subprocess.run(
        cmd,
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=EMIT_TIMEOUT_SECONDS,
        check=False,
    )

    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or '').strip()
        raise RuntimeError(f'emitter failed for {scenario.name}: {detail}')

    return out_path.read_text(encoding='utf-8'), proc.stderr.strip()


def mutate_unbacked_credit(meta, steps):
    """Inflate a wallet balance & totalSupply on a MintOnChainSuccess without backing cash."""
    mut_meta = deepcopy(meta)
    mut_steps = deepcopy(steps)
    idx = next(i for i, s in enumerate(mut_steps) if s['action'] == 'MintOnChainSuccess')
    target_wallet = mut_meta['wallets'][0]
    mut_steps[idx]['state']['bal'][target_wallet] += 10_000
    mut_steps[idx]['state']['totalSupply'] += 10_000
    return ('unbacked-credit', idx, mut_meta, mut_steps)


def mutate_duplicate_payout(meta, steps):
    """Replay a BankPayCommit immediately after an existing BankPayCommit (double bank debit)."""
    mut_meta = deepcopy(meta)
    mut_steps = deepcopy(steps)
    idx = next(
        (i for i, s in enumerate(mut_steps) if s['action'] == 'BankPayCommit'),
        None,
    )
    assert idx is not None, 'trace must include BankPayCommit for duplicate-payout mutant'
    dup = deepcopy(mut_steps[idx])
    amt = mut_steps[idx - 1]['state']['cash'] - mut_steps[idx]['state']['cash']
    assert amt > 0
    dup['state']['cash'] = max(0, dup['state']['cash'] - amt)
    dup['state']['totalPaidOut'] += amt
    mut_steps.insert(idx + 1, dup)
    mut_meta['steps'] = len(mut_steps)
    return ('duplicate-payout', idx + 1, mut_meta, mut_steps)


def mutate_skipped_mint(meta, steps):
    """Delete a MintOnChainSuccess step while keeping its subsequent PostMint step."""
    mut_meta = deepcopy(meta)
    mut_steps = deepcopy(steps)
    idx = next(i for i, s in enumerate(mut_steps) if s['action'] == 'MintOnChainSuccess')
    del mut_steps[idx]
    mut_meta['steps'] = len(mut_steps)
    return ('skipped-mint', idx, mut_meta, mut_steps)


def mutate_premature_pin(meta, steps):
    """Insert AdvancePin right after MintOnChainSuccess while depState is still minted_unposted."""
    mut_meta = deepcopy(meta)
    mut_steps = deepcopy(steps)
    idx = next(i for i, s in enumerate(mut_steps) if s['action'] == 'MintOnChainSuccess')
    premature = deepcopy(mut_steps[idx])
    premature['action'] = 'AdvancePin'
    premature['args'] = {}
    premature['state']['pinBlock'] += 1
    mut_steps.insert(idx + 1, premature)
    mut_meta['steps'] = len(mut_steps)
    return ('premature-pin', idx + 1, mut_meta, mut_steps)


def build_mutants(meta, steps):
    """Construct all negative non-vacuity trace mutants from a real valid trace."""
    assert len(steps) >= 5
    mutants = [
        mutate_unbacked_credit(meta, steps),
        mutate_skipped_mint(meta, steps),
        mutate_premature_pin(meta, steps),
    ]

    if any(s['action'] == 'BankPayCommit' for s in steps):
        mutants.append(mutate_duplicate_payout(meta, steps))

    assert len(mutants) >= 3
    return mutants


def run_negative_witnesses(java, jar, meta, steps):
    """Assert TLC rejects every mutated trace at its exact diverging trace cursor."""
    failures = 0

    for name, expected_cursor, mut_meta, mut_steps in build_mutants(meta, steps):
        res = run_tlc_on_trace(java, jar, mut_meta, mut_steps)
        cursor_ok = res.diverged_at == expected_cursor
        rejected = (not res.ok) and cursor_ok
        status = 'PASS (rejected)' if rejected else 'FAIL'
        print(
            f'  [NEG] {name:18s} {status:16s} reason={res.reason}'
            f' l={res.diverged_at} (expected {expected_cursor}, {res.elapsed_seconds:.2f}s)'
        )

        if not rejected:
            print(res.output_tail, file=sys.stderr)
            failures += 1

    return failures


def validate_single_file(java, jar, trace_path, skip_mutants):
    """Validate one pre-existing NDJSON trace file plus negative witnesses."""
    assert trace_path.is_file(), f'trace file not found: {trace_path}'
    raw = trace_path.read_text(encoding='utf-8')
    meta, steps = parse_ndjson(raw)
    res = run_tlc_on_trace(java, jar, meta, steps)
    status = 'PASS' if res.ok else 'FAIL'
    print(
        f'  [POS] {trace_path.name:24s} {status:4s} steps={len(steps)} '
        f'({res.states}, {res.elapsed_seconds:.2f}s)'
    )

    if not res.ok:
        print(res.output_tail, file=sys.stderr)
        return 1

    if skip_mutants:
        return 0

    return run_negative_witnesses(java, jar, meta, steps)


def parse_args():
    """Parse CLI options."""
    parser = argparse.ArgumentParser(description='Validate real DST traces with TLC')
    parser.add_argument('--trace', type=Path, help='Validate an existing NDJSON trace file')
    parser.add_argument('--seeds', help='Comma-separated DST seeds (default: built-in scenarios)')
    parser.add_argument('--keep-traces', type=Path, help='Directory to copy emitted NDJSON traces')
    parser.add_argument('--skip-mutants', action='store_true', help='Skip negative witness checks')
    return parser.parse_args()


def select_scenarios(seeds_arg):
    """Return built-in scenarios or custom seed scenarios."""
    if not seeds_arg:
        return DEFAULT_SCENARIOS

    out = []

    for token in seeds_arg.split(','):
        seed = int(token.strip())
        assert seed >= 0
        out.append(Scenario(f'seed{seed}-adversity', seed, False, False, 3, 5))

    assert len(out) > 0
    return tuple(out)


def run_dst_suite(java, jar, scenarios, keep_dir, skip_mutants):
    """Emit real DST traces, verify determinism, validate with TLC, and run negative witnesses."""
    assert os.environ.get('SIM_DATABASE_URL') or os.environ.get('DATABASE_URL'), (
        'SIM_DATABASE_URL or DATABASE_URL is required for DST trace validation'
    )
    failures = 0
    witness_source = None

    with tempfile.TemporaryDirectory(prefix='dst-traces-') as tmp:
        tmp_dir = Path(tmp)

        for idx, scenario in enumerate(scenarios):
            out_path = tmp_dir / f'{scenario.name}.ndjson'
            ndjson, emit_info = emit_dst_trace(scenario, out_path)

            if keep_dir:
                keep_dir.mkdir(parents=True, exist_ok=True)
                shutil.copy2(out_path, keep_dir / out_path.name)

            if idx == 0:
                replay_path = tmp_dir / f'{scenario.name}-replay.ndjson'
                replay_ndjson, _ = emit_dst_trace(scenario, replay_path)
                assert ndjson == replay_ndjson, (
                    f'non-deterministic trace emission for {scenario.name}'
                )
                print(f'  [DET] {scenario.name:24s} PASS byte-identical across fresh processes')

            meta, steps = parse_ndjson(ndjson)
            res = run_tlc_on_trace(java, jar, meta, steps)
            status = 'PASS' if res.ok else 'FAIL'
            print(
                f'  [POS] {scenario.name:24s} {status:4s} steps={len(steps)} '
                f'({res.states}, {res.elapsed_seconds:.2f}s) {emit_info}'
            )

            if not res.ok:
                print(res.output_tail, file=sys.stderr)
                failures += 1
            elif witness_source is None or (
                any(s['action'] == 'BankPayCommit' for s in steps)
                and not any(s['action'] == 'BankPayCommit' for s in witness_source[1])
            ):
                witness_source = (meta, steps)

    if not skip_mutants and witness_source is not None:
        failures += run_negative_witnesses(java, jar, witness_source[0], witness_source[1])

    return failures


def main():
    args = parse_args()
    tla_run = load_run_module()

    try:
        jar = tla_run.find_tla_jar()
        java = tla_run.find_java(jar)
    except RuntimeError as error:
        print(f'tla/trace_validate.py: {error}', file=sys.stderr)
        return 1

    if args.trace:
        failures = validate_single_file(java, jar, args.trace, args.skip_mutants)
    else:
        scenarios = select_scenarios(args.seeds)
        failures = run_dst_suite(java, jar, scenarios, args.keep_traces, args.skip_mutants)

    return 0 if failures == 0 else 1


if __name__ == '__main__':
    raise SystemExit(main())
