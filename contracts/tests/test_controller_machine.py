"""Offline transition tests. All EVM calls go to fresh Boa deployments, never to RPC."""

import boa
import pytest
from hypothesis import seed, settings, strategies as st
from hypothesis.stateful import RuleBasedStateMachine, initialize, rule, run_state_machine_as_test

from contracts.tests.test_controller import CENT, ROOT, ZERO, Ledger, UnexpectedMintRef, runs
from contracts.tests.test_controller import deployed  # Fixture: one checked default Ledger.


@seed(303042431)
class ControllerMachine(RuleBasedStateMachine):
    @initialize(cents=st.integers(1, 10))
    def start(self, cents):
        m = self.model = self.deployed.fork()
        self.signers = (m.admin, m.initial_issuer, m.replacement, m.alice, m.bob)
        self.holders = (m.alice, m.bob)
        units = cents * CENT

        # Leave unrelated inventory in the controller. Burn must depend on a fresh pull.
        assert m.attempt("mint", m.initial_issuer, m.ctrl.address, 1, units)
        assert m.attempt("mint", m.initial_issuer, m.alice, 2, 3 * units)
        m.rotate(m.initial_issuer, ZERO)
        m.rotate(m.admin, ZERO)
        assert not m.attempt("mint", m.initial_issuer, m.bob, 3, units)
        m.approve(m.alice, units)
        assert m.attempt("redeem", m.alice, m.alice, 2, units)  # Still live while paused.
        m.rotate(m.bob, m.replacement)
        m.rotate(m.admin, m.replacement)
        assert not m.attempt("mint", m.initial_issuer, m.bob, 3, units)

        # Only delivery is wrong; recover with the *same* allowance and both original refs.
        m.approve(m.alice, units)
        m.redirect(m.bob)
        assert not m.attempt("mint", m.replacement, m.alice, 3, units)
        assert not m.attempt("redeem", m.alice, m.alice, 3, units)
        m.redirect(ZERO)
        assert m.attempt("mint", m.replacement, m.bob, 3, units)
        assert m.attempt("redeem", m.alice, m.alice, 3, units)

        # Rotate over live balances and consumed refs, without transferring native authority.
        old = m.admin
        m.transfer_admin(old, ZERO)
        m.transfer_admin(old, m.issuer)
        m.transfer_admin(old, m.alice)
        m.transfer_admin(old, m.bob)
        m.transfer_admin(m.issuer, m.bob)
        m.rotate(old, ZERO)
        m.rotate(m.alice, m.alice)
        m.rotate(m.alice, m.initial_issuer)
        m.transfer_admin(m.alice, m.bob)

    @rule(by_admin=st.booleans(), signer=st.integers(0, 4), successor=st.integers(0, 5))
    def transfer_admin(self, by_admin, signer, successor):
        m = self.model
        caller = m.admin if by_admin else self.signers[signer]
        m.transfer_admin(caller, (*self.signers, ZERO)[successor])

    @rule(by_admin=st.booleans(), other=st.integers(1, 4), successor=st.integers(0, 3))
    def rotate(self, by_admin, other, successor):
        m = self.model
        caller = m.admin if by_admin else self.signers[other]
        m.rotate(caller, (m.initial_issuer, m.replacement, ZERO, m.admin)[successor])

    @rule(enabled=st.booleans(), by_admin=st.booleans(), account=st.integers(0, 4))
    def change_native_authority(self, enabled, by_admin, account):
        m = self.model
        accounts = (m.ctrl.address, m.ctrl.address, m.initial_issuer, m.replacement, m.alice)
        m.native_role(enabled, m.token_admin if by_admin else m.replacement, accounts[account])

    @rule(destination=st.integers(0, 2))
    def redirect(self, destination):
        m = self.model
        m.redirect((ZERO, m.bob, m.ctrl.address)[destination])

    @rule(holder=st.integers(0, 1), cents=st.integers(0, 10))
    def approve(self, holder, cents):
        self.model.approve(self.holders[holder], cents * CENT)

    @rule(holder=st.integers(0, 1), cents=st.integers(1, 10), use_current=st.booleans(),
          signer=st.integers(0, 4), reuse=st.booleans())
    def mint(self, holder, cents, use_current, signer, reuse):
        m = self.model
        caller = m.issuer if use_current and m.issuer != ZERO else self.signers[signer]
        i = max(m.minted) + (not reuse)
        m.attempt("mint", caller, self.holders[holder], i, cents * CENT)

    @rule(holder=st.integers(0, 1), cents=st.integers(1, 10), prepare=st.booleans(),
          reuse=st.booleans())
    def redeem(self, holder, cents, prepare, reuse):
        m = self.model
        owner = self.holders[holder]
        units = cents * CENT
        last = max((i for who, i in m.redeemed if who == owner), default=0)

        if prepare:
            units = min(units, m.balances[owner]) or CENT
            m.approve(owner, units)

        m.attempt("redeem", owner, owner, last if reuse else last + 1, units)


def test_controller_machine(deployed):
    ControllerMachine.deployed = deployed  # Each example's start() forks this deployment.

    with boa.env.anchor():
        run_state_machine_as_test(
            ControllerMachine,
            settings=settings(
                max_examples=runs(16, 160), stateful_step_count=14, deadline=None,
                database=None, print_blob=True,
            ),
        )


@pytest.mark.parametrize("mutate", [
    pytest.param(False, id="control"),
    pytest.param(True, id="mutant", marks=pytest.mark.xfail(
        strict=True, raises=UnexpectedMintRef, reason="redirected mint consumed its reference",
    )),
])
def test_redirected_mint_rollback(tmp_path, mutate):

    # Identical one-cent replay for both bytecodes. Do not touch tracked source or build files.
    source = (ROOT / "MintController.vy").read_text()
    guard = "    assert staticcall TIP20(token).balanceOf(recipient) == previous_balance + units\n"
    assert source.count(guard) == 1
    path = tmp_path / "MintController.vy"
    path.write_text(source.replace(guard, "", 1) if mutate else source)

    with boa.env.anchor():
        m = Ledger(controller_path=path)
        m.redirect(m.bob)
        assert not m.attempt("mint", m.initial_issuer, m.alice, 1, CENT)
