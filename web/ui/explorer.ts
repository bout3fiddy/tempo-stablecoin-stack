// Shared with the static treasury script. A bytes32 reference is not necessarily a transaction:
// the view must select the kind from the field's meaning, never infer it from the length.
export const explorerBase = 'https://explore.testnet.tempo.xyz'
export const identifier = { address: /^0x[0-9a-fA-F]{40}$/, tx: /^0x[0-9a-fA-F]{64}$/ }
