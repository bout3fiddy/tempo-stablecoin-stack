"""Classify collected pytest items before any test body runs (including parametrizations)."""

from pathlib import Path

from hypothesis import is_hypothesis_test
import pytest


# These drive deployed contracts in the EVM, including the strict expected mutation result.
# @given cases are recognized by Hypothesis itself, not by their module's other imports.
INTEGRATION = {
    'contracts/tests/test_controller.py': {
        'test_supply_headroom', 'test_atomic_redemption_and_replay',
        'test_held_delivery_is_not_mint_or_redemption', 'test_call_bounds', 'test_zero_ref',
        'test_invalid_constructor_bindings', 'test_offline_rotation_revoke',
    },
    'contracts/tests/test_controller_machine.py': {
        'test_controller_machine', 'test_redirected_mint_rollback',
    },
    'tools/ci/test_selector.py': {'test_push_selector_and_children',
                                  'test_push_admission_and_deadline'},
}


def pytest_collection_finish(session):
    root = Path(__file__).resolve().parents[2]

    for item in session.items:
        if isinstance(item, pytest.Function):
            path = item.path.relative_to(root).as_posix()

            if is_hypothesis_test(item.obj) or item.originalname in INTEGRATION.get(path, ()):
                continue

        raise pytest.UsageError(f'unclassified Python case: {item.nodeid}')
