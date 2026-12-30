/** App-only cancellation barrier for disposable storage; never visits project storage. */
type CacheCategory = 'proxy' | 'analysis' | 'speech' | 'disposable'
type Drain = () => Promise<void>
const owners = new Map<Drain, CacheCategory>()
let clearing = 0

export function derivedDataIsClearing(): boolean { return clearing > 0 }

export function registerDerivedDataOwner(
  cancelAndDrain: Drain,
  category: CacheCategory = 'disposable',
): () => void {
  owners.set(cancelAndDrain, category)
  return () => { owners.delete(cancelAndDrain) }
}

export async function withDerivedDataOwnersDrained(
  clear: () => Promise<void>,
  category: CacheCategory = 'disposable',
): Promise<void> {
  clearing++
  try {
    const drains = [...owners].filter(([, owner]) => category === 'disposable' || category === owner)
    await Promise.all(drains.map(([drain]) => drain()))
    await clear()
  } finally { clearing-- }
}
