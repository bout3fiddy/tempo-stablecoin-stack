# pragma version 0.4.3
# pragma evm-version cancun

"""
@title Test-only holder for atomic approval and redemption on a local EVM.
@dev Not a production wallet or Tempo batch implementation. Calls are intentionally unrestricted.
"""


interface Token:
    def approve(spender: address, units: uint256) -> bool: nonpayable


interface Controller:
    def redeem(ref: bytes32, units: uint256): nonpayable


@external
def batch(token: address, controller: address, ref: bytes32, units: uint256):
    """
    @notice Model two wallet calls in a single transaction: approve, then redeem.
    @dev Both callees see this fixture as the holder, not the test account calling batch.
    """
    # A redemption failure must roll back the approval as well.
    assert extcall Token(token).approve(controller, units)
    extcall Controller(controller).redeem(ref, units)
