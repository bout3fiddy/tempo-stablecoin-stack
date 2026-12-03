"""Property of the planner's read-only verifier, run as the real CLI around the real Vyper compiler.

Only a temporary build directory is used. Two builds produce the artifacts of the current source
and of a stale source; the property then puts the verifier in front of any combination of
artifact states. The run count follows SIM_SWEEP like sim/budget.ts.
"""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from hypothesis import example, given, settings, strategies as st

ROOT = Path(__file__).resolve().parents[1]


def runs(push, sweep):
    return sweep if os.environ.get("SIM_SWEEP") == "1" else push


def cli(home, *args):
    return subprocess.run(
        [sys.executable, "-I", "-B", home / "build.py", *args], cwd=home,
        capture_output=True, text=True, timeout=60, check=False,
    )


@pytest.fixture(scope="module")
def builds(tmp_path_factory):
    home = tmp_path_factory.mktemp("build")
    shutil.copy(ROOT / "build.py", home)
    source = home / "MintController.vy"
    current = (ROOT / source.name).read_text()
    code, abi = home / "build/MintController.hex", home / "MintController.abi.json"

    # A different internal constant leaves the ABI intact. Its build must not attest the current
    # source even if that stale creation input appears on chain.
    old = current.replace("CENT: constant(uint256) = 10_000", "CENT: constant(uint256) = 100")
    assert old != current
    source.write_text(old)
    cli(home).check_returncode()
    stale = code.read_bytes(), abi.read_bytes()
    source.write_text(current)
    cli(home).check_returncode()
    fresh = code.read_bytes(), abi.read_bytes()
    assert fresh[1] == stale[1] and fresh[0] != stale[0]
    return home, code, abi, fresh, stale


# How an artifact can stand relative to the current build. Only the bytecode has a stale form:
# the stale build's ABI is the current one.
def states(stale):
    forms = [
        st.just(("fresh",)),
        st.just(("missing",)),
        st.tuples(st.just("truncate"), st.integers(1, 1 << 16)),
        st.tuples(st.just("extend"), st.binary(min_size=1, max_size=8)),
        st.tuples(st.just("flip"), st.integers(0, 1 << 16), st.integers(1, 255)),
        st.tuples(st.just("replace"), st.binary(max_size=64)),
    ]
    return st.one_of(*forms, *([st.just(("stale",))] if stale else []))


def bytes_of(state, fresh, stale):
    kind = state[0]

    if kind == "missing":
        return None

    if kind == "stale":
        return stale

    if kind == "truncate":
        return fresh[: -min(state[1], len(fresh))]

    if kind == "extend":
        return fresh + state[1]

    if kind == "flip":
        index = state[1] % len(fresh)
        return fresh[:index] + bytes([fresh[index] ^ state[2]]) + fresh[index + 1:]

    return state[1] if kind == "replace" else fresh


def place(path, content):
    if content is None:
        path.unlink(missing_ok=True)
        return None

    path.parent.mkdir(exist_ok=True)
    path.write_bytes(content)
    return path.stat().st_mtime_ns


# --verify attests the current source only: it succeeds and prints the build exactly when both
# artifacts are byte-identical to a fresh build of the current source; otherwise it fails naming
# the first artifact that differs (or is missing) and prints nothing. It never writes either one.
@settings(derandomize=True, database=None, deadline=None, max_examples=runs(1, 40))
@given(code_state=states(stale=True), abi_state=states(stale=False))
@example(code_state=("fresh",), abi_state=("fresh",))
@example(code_state=("stale",), abi_state=("fresh",))
@example(code_state=("missing",), abi_state=("fresh",))
@example(code_state=("fresh",), abi_state=("extend", b"[]\n"))
def test_verify_attests_exactly_the_current_build(builds, code_state, abi_state):
    home, code, abi, fresh, stale = builds
    contents = (bytes_of(code_state, fresh[0], stale[0]), bytes_of(abi_state, fresh[1], fresh[1]))
    stamps = (place(code, contents[0]), place(abi, contents[1]))
    result = cli(home, "--verify")

    if contents[0] is None:
        refusal = "FileNotFoundError"
    elif contents[0] != fresh[0]:
        refusal = "creation bytecode differs"
    elif contents[1] is None:
        refusal = "FileNotFoundError"
    elif contents[1] != fresh[1]:
        refusal = "ABI differs"
    else:
        refusal = None

    if refusal is None:
        result.check_returncode()
        assert json.loads(result.stdout) == {
            "bytecode": fresh[0].decode().strip(), "abi": json.loads(fresh[1]),
        }
    else:
        assert result.returncode != 0 and not result.stdout
        assert refusal in result.stderr

    for path, content, stamp in zip((code, abi), contents, stamps, strict=True):
        if content is None:
            assert not path.exists()
        else:
            assert (path.read_bytes(), path.stat().st_mtime_ns) == (content, stamp)
