import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import type { RqliteConfig } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5354: `/nodes` is told to give up on a hung member before the client gives up on it.

const ROWS = '{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}'
const NODES = JSON.stringify({
  "1": { id: "1", api_addr: "http://a:4001", addr: "a:4002", leader: true, reachable: true },
  "2": { id: "2", addr: "b:4002", leader: false, reachable: false, error: "i/o timeout" }
})

/**
 * A cluster with one hung member: `/nodes` answers once the `timeout` it was sent has passed, as
 * rqlite does, or after rqlite's default of 30 seconds.
 */
function clusterWithHungMember(): URL[] {
  const nodesCalls: URL[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input)
      if (url.pathname !== "/nodes") {
        return Promise.resolve(new Response(ROWS))
      }
      nodesCalls.push(url)
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(
          () => {
            resolve(new Response(NODES))
          },
          Number.parseInt(url.searchParams.get("timeout") ?? "30000", 10)
        )
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          reject(new DOMException("signal is aborted", "AbortError"))
        })
      })
    })
  )
  return nodesCalls
}

function createClient(config: Partial<RqliteConfig> = {}): RqliteClient {
  return new RqliteClient({
    host: "a:4001",
    hosts: ["c:4001"],
    clusterDiscovery: false,
    maxRetries: 0,
    timeoutMs: 100,
    ...config
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("/nodes probe timeout", () => {
  it("reports a hung member as unreachable instead of timing out", async () => {
    const calls = clusterWithHungMember()

    const result = await settle(createClient().nodes())

    expect(result).toMatchObject({
      ok: true,
      value: [{ reachable: true }, { reachable: false, error: "i/o timeout" }]
    })
    expect(calls[0].searchParams.get("timeout")).toBe("80ms")
    expect(calls[0].searchParams.get("retries")).toBe("0")
  })

  it("derives the probe timeout from the call's own timeout", async () => {
    const calls = clusterWithHungMember()

    expect((await settle(createClient().nodes({ timeoutMs: 50 }))).ok).toBe(true)
    expect(calls[0].searchParams.get("timeout")).toBe("40ms")
  })

  it("sends probeTimeoutMs when given", async () => {
    const calls = clusterWithHungMember()

    expect((await settle(createClient().nodes({ probeTimeoutMs: 20 }))).ok).toBe(true)
    expect(calls[0].searchParams.get("timeout")).toBe("20ms")
  })

  it("lets discovery adopt the peers while a member hangs", async () => {
    const calls = clusterWithHungMember()
    const client = createClient({ clusterDiscovery: true })

    await settle(client.query("SELECT 1"))
    const { discoveryRun } = client as unknown as { discoveryRun: Promise<boolean> }

    expect(await discoveryRun).toBe(true)
    expect(calls[0].searchParams.get("timeout")).toBe("80ms")
    expect(calls[0].searchParams.get("retries")).toBe("0")
  })
})
