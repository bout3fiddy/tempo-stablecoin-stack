import { ExplorerLink } from '../ui/ExplorerLink'

/** The address opens Tempo; holder details stay within the operator console. */
export function HolderLinks({ wallet, label = wallet }: { wallet: string; label?: string }) {
  return (
    <>
      <ExplorerLink value={wallet}>{label}</ExplorerLink>{' '}
      <a href={`#holder-${wallet.toLowerCase()}`} aria-label={`Holder history for ${wallet}`}>
        History
      </a>
    </>
  )
}
