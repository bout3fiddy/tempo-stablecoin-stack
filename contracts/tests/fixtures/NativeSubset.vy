# pragma version 0.4.3
# pragma evm-version cancun

"""
@title Role-checked TIP-20 subset for local EVM tests only; never deploy to Tempo.
@dev Not a complete native token implementation. Amounts are raw token base units.
     The hold override deliberately models successful calls without delivery to the recipient.
"""

ISSUER_ROLE: public(constant(bytes32)) = keccak256("ISSUER_ROLE")
DEFAULT_ADMIN_ROLE: constant(bytes32) = empty(bytes32)

hasRole: public(HashMap[address, HashMap[bytes32, bool]])
totalSupply: public(uint256)
balanceOf: public(HashMap[address, uint256])
allowance: public(HashMap[address, HashMap[address, uint256]])
lastMemo: public(bytes32)

# Model a successful native call that credits a hold address instead of the requested account.
hold: public(address)


@deploy
def __init__(admin: address):
    """@notice Give the supplied test admin initial role management authority."""
    self.hasRole[admin][DEFAULT_ADMIN_ROLE] = True


@external
def grantRole(role: bytes32, account: address):
    """@notice Allow the fixture admin to grant any modeled role."""
    assert self.hasRole[msg.sender][DEFAULT_ADMIN_ROLE]
    self.hasRole[account][role] = True


@external
def revokeRole(role: bytes32, account: address):
    """@notice Allow the fixture admin to revoke any modeled role."""
    assert self.hasRole[msg.sender][DEFAULT_ADMIN_ROLE]
    self.hasRole[account][role] = False


@external
def setHold(hold_: address):
    """
    @notice Select the actual credit destination without changing the success return from transfers.
    @param hold_ Test destination for mint and transfer credits; zero disables redirection.
    """
    assert self.hasRole[msg.sender][DEFAULT_ADMIN_ROLE]
    self.hold = hold_


@internal
@view
def _credit_to(recipient: address) -> address:
    """@dev Apply the fixture-only override to both mint and transfer credits."""
    if self.hold != empty(address):
        return self.hold
    return recipient


@external
def approve(spender: address, amount: uint256) -> bool:
    """@notice Replace the caller's allowance in raw token units."""
    self.allowance[msg.sender][spender] = amount
    return True


@external
def transferFrom(owner: address, recipient: address, amount: uint256) -> bool:
    """@notice Spend allowance and balance, optionally redirecting credit for negative tests."""
    # Checked subtraction reverts on insufficient allowance or balance.
    self.allowance[owner][msg.sender] -= amount
    self.balanceOf[owner] -= amount
    self.balanceOf[self._credit_to(recipient)] += amount
    return True


@external
def mintWithMemo(recipient: address, amount: uint256, memo: bytes32):
    """
    @notice Increase supply and credit the modeled destination, which can differ from recipient.
    @dev lastMemo exposes the latest deposit reference for assertions; it is not an event history.
    """
    assert self.hasRole[msg.sender][ISSUER_ROLE]
    assert recipient != empty(address)
    self.balanceOf[self._credit_to(recipient)] += amount
    self.totalSupply += amount
    self.lastMemo = memo


@external
def burn(amount: uint256):
    """@notice Burn only the issuer caller's balance, not another holder's funds."""
    assert self.hasRole[msg.sender][ISSUER_ROLE]
    self.balanceOf[msg.sender] -= amount
    self.totalSupply -= amount
