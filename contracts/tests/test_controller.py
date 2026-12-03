"""Model the effects of compiled controller calls, including native success without delivery."""

import copy
import os
from functools import cache
from pathlib import Path

import boa
import pytest
import vyper
from hypothesis import given, seed, settings, strategies as st

ROOT = Path(__file__).resolve().parents[1]
ZERO = "0x" + "00" * 20
CENT = 10_000
CALL = 100_000_000
CAP = 10_000_000_000


def runs(push, sweep):
    """Examples of a property: `push` on the push path, `sweep` in a sweep (sim/budget.ts)."""
    return sweep if os.environ.get("SIM_SWEEP") == "1" else push


def ref(i):
    return i.to_bytes(32, "big")


@cache
def _compiled(filename, source):
    return boa.loads_partial(source, Path(filename).stem, filename=filename)


def deploy(path, *args):
    """Same as boa.load(path, *args), but compile each distinct source once per process.

    Every call still runs the constructor and deploys fresh bytecode into the current EVM state;
    only the deterministic Vyper compilation (the same bytes every time) is shared.
    """
    filename = str(path)
    return _compiled(filename, Path(filename).read_text()).deploy(
        *args, contract_name=Path(filename).stem
    )


class UnexpectedMintRef(AssertionError):
    """A mint consumed a reference that should still be available."""


class Ledger:
    def __init__(self, initial=0, controller_path=ROOT / "MintController.vy"):
        assert vyper.__version__ == "0.4.3"
        actors = [boa.env.generate_address() for _ in range(4)]
        self.admin, self.initial_issuer, self.alice, self.bob = actors
        self.token_admin = self.admin
        self.issuer = self.initial_issuer
        self.replacement = boa.env.generate_address()
        self.token = deploy(ROOT / "tests/fixtures/NativeSubset.vy", self.token_admin)
        self.ctrl = deploy(controller_path, self.token.address, self.admin, self.issuer)
        self.role = self.token.ISSUER_ROLE()
        self.native_issuers = set()
        self.hold = ZERO
        self.accounts = [*actors, self.ctrl.address, ZERO, self.replacement]
        assert len(set(self.accounts)) == len(self.accounts)
        self.balances = dict.fromkeys(self.accounts, 0)
        self.allowances = dict.fromkeys(self.accounts, 0)
        self.memo = ref(0)

        self.minted = set()
        self.redeemed = set()
        self.tracked = set(range(7))
        self.native_role(True)  # Ends with self.check().

        if initial:

            # Test-only inventory isolates exact remaining headroom, even fractional cents.
            with boa.env.prank(self.token_admin):
                self.token.grantRole(self.role, self.token_admin)
                self.token.mintWithMemo(self.alice, initial, self.memo)
                self.token.revokeRole(self.role, self.token_admin)

            self.balances[self.alice] = initial
            self.check()

    def fork(self):
        """Copy the model of this deployment; the copy shares only the contract handles."""
        return copy.deepcopy(self, {id(self.token): self.token, id(self.ctrl): self.ctrl})

    def native_role(self, enabled, caller=None, account=None):
        caller = self.token_admin if caller is None else caller
        account = self.ctrl.address if account is None else account
        action = self.token.grantRole if enabled else self.token.revokeRole

        with boa.env.prank(caller):
            if caller == self.token_admin:
                action(self.role, account)

                if enabled:
                    self.native_issuers.add(account)
                else:
                    self.native_issuers.discard(account)
            else:
                with boa.reverts():
                    action(self.role, account)

        self.check()

    def transfer_admin(self, caller, successor):
        with boa.env.prank(caller):
            if caller == self.admin and successor not in (ZERO, self.issuer):
                self.ctrl.setAdmin(successor)
                log = self.ctrl.get_logs()[-1]
                assert (log.previous, log.current) == (caller, successor)
                self.admin = successor
            else:
                with boa.reverts():
                    self.ctrl.setAdmin(successor)

        self.check()

    def rotate(self, caller, successor):
        with boa.env.prank(caller):
            if caller == self.admin and successor != self.admin:
                self.ctrl.setIssuer(successor)
                self.issuer = successor
            else:
                with boa.reverts():
                    self.ctrl.setIssuer(successor)

        self.check()

    def redirect(self, destination):
        with boa.env.prank(self.token_admin):
            self.token.setHold(destination)

        self.hold = destination
        self.check()

    def check(self):
        for i in self.tracked:
            used = self.ctrl.minted(ref(i))

            if used and i not in self.minted:
                raise UnexpectedMintRef(f"unexpected consumed mint reference: {i}")

            assert used == (i in self.minted)

        assert self.token.totalSupply() == sum(self.balances.values())
        assert self.token.lastMemo() == self.memo
        assert self.token.hold() == self.hold
        assert self.ctrl.admin() == self.admin
        assert self.ctrl.issuer() == self.issuer

        for account in self.accounts:
            assert self.token.hasRole(account, ref(0)) == (account == self.token_admin)
            assert self.token.hasRole(account, self.role) == (account in self.native_issuers)
            assert self.token.balanceOf(account) == self.balances[account]
            assert self.token.allowance(account, self.ctrl.address) == self.allowances[account]

            for i in self.tracked:
                assert self.ctrl.redeemed(account, ref(i)) == ((account, i) in self.redeemed)

    def approve(self, owner, amount):
        with boa.env.prank(owner):
            assert self.token.approve(self.ctrl.address, amount)

        self.allowances[owner] = amount
        self.check()

    def attempt(self, op, caller, recipient, i, amount):
        self.tracked.add(i)
        assert op in ("mint", "redeem")
        ok = self.ctrl.address in self.native_issuers
        ok = ok and i != 0 and 0 < amount <= CALL and amount % CENT == 0

        if op == "mint":
            ok = ok and caller == self.issuer and recipient != ZERO and i not in self.minted
            ok = ok and self.hold in (ZERO, recipient)
            ok = ok and sum(self.balances.values()) + amount <= CAP
            method, args = self.ctrl.mint, [ref(i), recipient, amount]
        else:
            ok = ok and self.hold in (ZERO, self.ctrl.address) and caller != self.ctrl.address
            ok = ok and (caller, i) not in self.redeemed
            ok = ok and self.balances[caller] >= amount and self.allowances[caller] == amount
            method, args = self.ctrl.redeem, [ref(i), amount]

        with boa.env.prank(caller):
            if ok:
                method(*args)

                if op == "mint":
                    self.minted.add(i)
                    self.balances[recipient] += amount
                    self.memo = ref(i)
                else:
                    self.redeemed.add((caller, i))
                    self.balances[caller] -= amount
                    self.allowances[caller] = 0

                log = self.ctrl.get_logs()[-1]
                assert (log.ref, log.account, log.units) == (
                    ref(i), recipient if op == "mint" else caller, amount
                )
            else:

                # Compare observable state even if the call unexpectedly returns normally.
                try:
                    with boa.reverts():
                        method(*args)
                finally:
                    self.check()

                return False

        self.check()
        return ok


amounts = st.one_of(
    st.sampled_from([0, 1, CENT - 1, CENT, CALL, CALL + 1, CALL + CENT, 2**256 - 1]),
    st.integers(1, CALL // CENT).map(lambda cents: cents * CENT),
)
actions = st.tuples(
    st.sampled_from(["mint", "redeem", "approve", "native_role"]),
    st.integers(0, 3), st.integers(0, 5), st.integers(0, 6), amounts,
)


@pytest.fixture(scope="module")
def deployed():
    """Deploy and check the default Ledger once per module.

    Boa runs every Hypothesis example under an EVM snapshot that it reverts afterwards, so each
    example starts from exactly this checked state with its own Ledger.fork() of the model.
    """
    return Ledger()


@seed(303042431)
@settings(max_examples=runs(60, 600), deadline=None, print_blob=True)
@given(st.lists(actions, min_size=1, max_size=20), st.integers(0, 3), st.integers(1, CALL // CENT))
def test_sequences(deployed, steps, funded, cents):
    with boa.env.anchor():
        ledger = deployed.fork()
        holder = ledger.accounts[funded]
        units = CENT * cents
        assert ledger.attempt("mint", ledger.issuer, holder, 1, CALL)
        ledger.approve(holder, units)
        assert ledger.attempt("redeem", holder, holder, 2, units)

        for op, c, r, i, amount in steps:
            caller, recipient = ledger.accounts[c], ledger.accounts[r]

            if op == "approve":
                ledger.approve(caller, amount)
            elif op == "native_role":
                ledger.native_role(bool(i % 2))  # Ends with ledger.check().
            else:
                ledger.attempt(op, caller, recipient, i, amount)


@pytest.mark.parametrize("initial,success", [(CAP - CENT, True), (CAP - CENT + 1, False),
                                             (CAP, False)])
def test_supply_headroom(initial, success):
    ledger = Ledger(initial)
    assert ledger.attempt("mint", ledger.issuer, ledger.bob, 1, CENT) is success


def test_atomic_redemption_and_replay():
    ledger = Ledger()
    a, b = ledger.alice, ledger.bob
    assert ledger.attempt("mint", ledger.issuer, a, 1, CALL)
    assert not ledger.attempt("mint", ledger.issuer, b, 1, CALL)
    assert not ledger.attempt("mint", ledger.admin, b, 2, CENT)
    assert not ledger.attempt("mint", ledger.issuer, ZERO, 2, CENT)
    ledger.approve(b, CALL)
    assert not ledger.attempt("redeem", b, b, 2, CALL)  # Insufficient balance during pull.
    assert not ledger.attempt("redeem", a, a, 2, CALL)  # Missing approval.
    ledger.approve(a, CALL + CENT)
    assert not ledger.attempt("redeem", a, a, 2, CALL)
    ledger.approve(a, CALL)
    ledger.native_role(False)
    assert not ledger.attempt("redeem", a, a, 2, CALL)  # Burn reverts after successful pull.
    assert not ledger.attempt("mint", ledger.issuer, b, 3, CENT)
    ledger.native_role(True)
    assert ledger.attempt("redeem", a, a, 2, CALL)

    # Permissionless redemption cannot reserve a future deposit or another wallet's intent.
    assert ledger.attempt("mint", ledger.issuer, b, 2, CALL)
    assert ledger.attempt("redeem", b, b, 2, CALL)
    assert ledger.attempt("mint", ledger.issuer, b, 3, CALL)
    ledger.approve(b, CALL)
    assert not ledger.attempt("redeem", b, b, 2, CALL)


def test_held_delivery_is_not_mint_or_redemption():
    ledger = Ledger()
    holder = deploy(ROOT / "tests/fixtures/BatchHolder.vy")
    ledger.accounts.append(holder.address)
    ledger.balances[holder.address] = 0
    ledger.allowances[holder.address] = 0
    assert ledger.attempt("mint", ledger.issuer, holder.address, 1, CALL)
    assert ledger.attempt("mint", ledger.issuer, ledger.ctrl.address, 2, CALL)
    ledger.approve(holder.address, CENT)

    ledger.redirect(ledger.bob)

    with boa.env.prank(ledger.issuer), boa.reverts():
        ledger.ctrl.mint(ref(3), holder.address, CALL)

    ledger.check()

    # transferFrom returns true, and controller inventory would suffice for burn without the delta.
    with boa.reverts():
        holder.batch(ledger.token.address, ledger.ctrl.address, ref(3), CALL)

    ledger.check()  # Includes hold address, old nonzero approval, both ref spaces and total supply.

    ledger.redirect(ZERO)

    holder.batch(ledger.token.address, ledger.ctrl.address, ref(3), CALL)
    ledger.balances[holder.address] -= CALL
    ledger.allowances[holder.address] = 0
    ledger.redeemed.add((holder.address, 3))
    ledger.check()


@pytest.mark.parametrize("amount", [0, 1, CALL + 1, CALL + CENT])
def test_call_bounds(amount):
    ledger = Ledger(CALL + CENT)
    assert not ledger.attempt("mint", ledger.issuer, ledger.alice, 1, amount)
    ledger.approve(ledger.alice, amount)
    assert not ledger.attempt("redeem", ledger.alice, ledger.alice, 1, amount)


def test_zero_ref():
    ledger = Ledger(CENT)
    assert not ledger.attempt("mint", ledger.issuer, ledger.alice, 0, CENT)
    ledger.approve(ledger.alice, CENT)
    assert not ledger.attempt("redeem", ledger.alice, ledger.alice, 0, CENT)


def test_invalid_constructor_bindings():
    token, admin, issuer = [boa.env.generate_address() for _ in range(3)]

    for args in [(ZERO, admin, issuer), (token, ZERO, issuer), (token, admin, ZERO),
                 (token, admin, admin)]:
        with boa.reverts():
            deploy(ROOT / "MintController.vy", *args)


def test_offline_rotation_revoke():
    ledger = Ledger()

    for caller, new in [(ledger.issuer, ledger.bob), (ledger.admin, ledger.admin)]:
        with boa.env.prank(caller), boa.reverts():
            ledger.ctrl.setIssuer(new)

        ledger.check()

    old = ledger.issuer

    for new in [ZERO, ledger.bob]:
        with boa.env.prank(ledger.admin):
            ledger.ctrl.setIssuer(new)

        ledger.issuer = new
        ledger.check()
        assert not ledger.attempt("mint", old, ledger.alice, 1, CENT)

    assert ledger.attempt("mint", ledger.bob, ledger.alice, 1, CENT)
