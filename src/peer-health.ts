/**
 * Which peers recently failed, so a request doesn't start on one that is down.
 */

/** How long a peer is passed over after one failure; it doubles with each failure in a row. */
const COOL_DOWN_BASE_MS = 1_000
/** The longest a peer is passed over before a request probes it again. */
const COOL_DOWN_MAX_MS = 30_000

type Failing = {
  /** Failures in a row. */
  failures: number
  /** When a request may probe the peer again, in epoch milliseconds. */
  retryAt: number
}

/** Tracks each peer's recent failures by its base URL. */
export class PeerHealth {
  private readonly failing = new Map<string, Failing>()

  /**
   * Order peers for one request: those with no recent failure first, as given, then the failing
   * ones, soonest due first, as a last resort. A failing peer whose cool-down has passed takes its
   * usual place for this one request, which probes it: others pass it over until the probe
   * succeeds or another cool-down passes.
   * @param peers the peers' base URLs, most preferred first
   * @returns every peer, in the order to try them
   */
  order(peers: readonly string[]): string[] {
    if (this.failing.size === 0) {
      return [...peers]
    }
    const now = Date.now()
    const usable: string[] = []
    const coolingDown: { peer: string; retryAt: number }[] = []
    for (const peer of peers) {
      const entry = this.failing.get(peer)
      if (entry !== undefined && entry.retryAt > now) {
        coolingDown.push({ peer, retryAt: entry.retryAt })
        continue
      }
      // Only the first peer is sure to be tried, so only it counts as a probe.
      if (entry !== undefined && usable.length === 0) {
        entry.retryAt = now + coolDownMs(entry.failures)
      }
      usable.push(peer)
    }
    coolingDown.sort((a, b) => a.retryAt - b.retryAt)
    return [...usable, ...coolingDown.map(({ peer }) => peer)]
  }

  /**
   * Record a peer that timed out or couldn't be reached.
   * @param peer the peer's base URL
   */
  failed(peer: string): void {
    const failures = (this.failing.get(peer)?.failures ?? 0) + 1
    this.failing.set(peer, { failures, retryAt: Date.now() + coolDownMs(failures) })
  }

  /**
   * Record a peer that answered, whatever it said.
   * @param peer the peer's base URL
   */
  answered(peer: string): void {
    this.failing.delete(peer)
  }

  /**
   * Forget every peer not in a new peer list.
   * @param peers the peers' base URLs
   */
  keep(peers: readonly string[]): void {
    for (const peer of this.failing.keys()) {
      if (!peers.includes(peer)) {
        this.failing.delete(peer)
      }
    }
  }
}

/** The cool-down after `failures` failures in a row. */
function coolDownMs(failures: number): number {
  return Math.min(COOL_DOWN_BASE_MS * 2 ** (failures - 1), COOL_DOWN_MAX_MS)
}
