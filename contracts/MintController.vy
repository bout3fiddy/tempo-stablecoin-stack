# pragma version 0.4.3
# pragma evm-version cancun

"""
@title Capped issuance and holder redemption for a six-decimal TIP-20.
@notice The issuer is trusted to authorize only funded mints; bank backing is not checked onchain.
@dev Caps limit exposure, not backing risk. Token issuer privileges must be configured separately.
"""


interface TIP20:
    def balanceOf(account: address) -> uint256: view
    def totalSupply() -> uint256: view
    def allowance(owner: address, spender: address) -> uint256: view
    def transferFrom(owner: address, recipient: address, amount: uint256) -> bool: nonpayable
    def mintWithMemo(recipient: address, amount: uint256, memo: bytes32): nonpayable
    def burn(amount: uint256): nonpayable


event Minted:
    ref: indexed(bytes32)
    account: indexed(address)
    units: uint256


event Redeemed:
    ref: indexed(bytes32)
    account: indexed(address)
    units: uint256


event AdminChanged:
    previous: indexed(address)
    current: indexed(address)


event IssuerChanged:
    previous: indexed(address)
    current: indexed(address)


# Amounts are base units: 10,000 per cent; caps are $100 per call and $10,000 total supply.
CENT: constant(uint256) = 10_000
CALL_CAP: public(constant(uint256)) = 100_000_000
SUPPLY_CAP: public(constant(uint256)) = 10_000_000_000

token: public(immutable(address))
admin: public(address)
issuer: public(address)
# Mint references are global to this controller; redemption references are scoped by holder.
minted: public(HashMap[bytes32, bool])
redeemed: public(HashMap[address, HashMap[bytes32, bool]])


@deploy
def __init__(token_: address, admin_: address, issuer_: address):
    """
    @notice Bind this controller to one token and initialize its admin and issuer.
    @param token_ Six-decimal TIP-20. Deployment does not grant native token roles.
    @param admin_ Initial address authorized to replace the admin or issuer; cannot mint.
    @param issuer_ Initial signer for funded deposits. Must differ from the admin.
    """
    assert token_ != empty(address) and admin_ != empty(address)
    assert issuer_ != empty(address) and issuer_ != admin_
    token = token_
    self.admin = admin_
    self.issuer = issuer_
    log IssuerChanged(previous=empty(address), current=issuer_)


@external
def setAdmin(next_admin: address):
    """@notice Transfer controller administration immediately. Native token roles are unchanged."""
    previous: address = self.admin
    assert msg.sender == previous
    assert next_admin != empty(address) and next_admin != self.issuer
    self.admin = next_admin
    log AdminChanged(previous=previous, current=next_admin)


@external
def setIssuer(next_issuer: address):
    """
    @notice Replace the only address allowed to call mint; native token roles are unchanged.
    @param next_issuer Replacement signer, or the zero address to pause new mints.
    """
    # Zero disables issuance without disabling holder redemption.
    assert msg.sender == self.admin and next_issuer != self.admin
    previous: address = self.issuer
    self.issuer = next_issuer
    log IssuerChanged(previous=previous, current=next_issuer)


@internal
@pure
def _validate(ref: bytes32, units: uint256):
    """@dev Both flows require a nonzero reference and positive whole cents within the call cap."""
    assert ref != empty(bytes32)
    assert units > 0 and units <= CALL_CAP and units % CENT == 0


@external
@nonreentrant
def mint(ref: bytes32, recipient: address, units: uint256):
    """
    @notice Issue tokens for one funded deposit. A repeated reference reverts, even on retry.
    @param ref Offchain deposit reference; also written to the token memo for reconciliation.
    @param recipient Wallet that must receive the full credit for this transaction to succeed.
    @param units Token base units (1 USD = 1,000,000 units), not bank cents.
    """
    assert msg.sender == self.issuer and recipient != empty(address)
    self._validate(ref, units)

    # Reserve before the token call; any later revert also rolls back replay protection.
    assert not self.minted[ref]
    self.minted[ref] = True
    assert staticcall TIP20(token).totalSupply() <= SUPPLY_CAP - units

    # Call success alone is insufficient: require delivery to the requested recipient.
    previous_balance: uint256 = staticcall TIP20(token).balanceOf(recipient)
    extcall TIP20(token).mintWithMemo(recipient, units, ref)
    assert staticcall TIP20(token).balanceOf(recipient) == previous_balance + units
    log Minted(ref=ref, account=recipient, units=units)


@external
@nonreentrant
def redeem(ref: bytes32, units: uint256):
    """
    @notice Burn the holder's tokens. The offchain payout worker waits for a finalized burn.
    @dev The wallet batches exact approval and redemption; a standing larger allowance is rejected.
    @param ref Redemption reference, consumed only for this caller on a successful transaction.
    @param units Base units to pull from the caller and then burn from the controller.
    """
    self._validate(ref, units)

    # A holder cannot reuse its reference; other holders and the mint namespace are independent.
    assert not self.redeemed[msg.sender][ref]
    self.redeemed[msg.sender][ref] = True
    assert staticcall TIP20(token).allowance(msg.sender, self) == units

    # Prove receipt before burning so preexisting controller funds cannot mask redirected credit.
    previous_balance: uint256 = staticcall TIP20(token).balanceOf(self)
    assert extcall TIP20(token).transferFrom(msg.sender, self, units)
    assert staticcall TIP20(token).balanceOf(self) == previous_balance + units
    extcall TIP20(token).burn(units)
    log Redeemed(ref=ref, account=msg.sender, units=units)
