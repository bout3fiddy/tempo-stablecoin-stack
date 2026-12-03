"""Reproducible ABI + local creation bytecode. Run from any directory."""

import argparse
import json
from pathlib import Path

import vyper

ROOT = Path(__file__).resolve().parent
ABI = ROOT / "MintController.abi.json"
BYTECODE = ROOT / "build" / "MintController.hex"


def compile_controller():
    if vyper.__version__ != "0.4.3":
        raise RuntimeError("expected Vyper 0.4.3")

    return vyper.compile_code(
        (ROOT / "MintController.vy").read_text(), output_formats=["abi", "bytecode"]
    )


def check_artifact(path, expected, label):
    with path.open("rb") as artifact:
        if artifact.read(len(expected) + 1) != expected:
            raise ValueError(f"{label} differs from current Vyper build")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--verify", action="store_true", help="verify without writing artifacts")
    args = parser.parse_args()
    compiled = compile_controller()
    code = (compiled["bytecode"] + "\n").encode("ascii")
    abi = (json.dumps(compiled["abi"], indent=2) + "\n").encode("utf-8")

    if args.verify:
        check_artifact(BYTECODE, code, "creation bytecode")
        check_artifact(ABI, abi, "ABI")
        print(json.dumps(compiled))
    else:
        ABI.write_bytes(abi)
        BYTECODE.parent.mkdir(exist_ok=True)
        BYTECODE.write_bytes(code)
