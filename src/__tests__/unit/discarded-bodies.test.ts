import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import type { RqliteConfig } from "../../types"

// qualithm/pm#4900: a response the client drops unread has its body cancelled, so Node's fetch can
// return the connection to its pool.

type Tracked = { response: Response; cancelled: () => boolean }

/** A response whose body records whether it was cancelled. */
function tracked(status: number, headers: Record<string, string> = {}, text = ""): Tracked {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
    cancel() {
      cancelled = true
    }
  })
  return { response: new Response(body, { status, headers }), cancelled: () => cancelled }
}

function ok(): Response {
  return new Response('{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}', {
    status: 200
  })
}

function client(config: Partial<RqliteConfig> = {}): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    redirectHosts: ["localhost:4003"],
    ...config
  })
}

describe("dropped response bodies", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("cancels a redirect's body before following it", async () => {
    const redirect = tracked(307, { Location: "http://localhost:4003/db/query" })
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(redirect.response).mockResolvedValueOnce(ok())
    )

    const result = await client().query("SELECT 1")

    expect(result.ok).toBe(true)
    expect(redirect.cancelled()).toBe(true)
  })

  it("cancels a disallowed redirect's body", async () => {
    const redirect = tracked(307, { Location: "ftp://elsewhere/db/query" })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(redirect.response))

    const result = await client().query("SELECT 1")

    expect(result.ok).toBe(false)
    expect(redirect.cancelled()).toBe(true)
  })

  it("cancels a 401's body before replaying with a refreshed credential", async () => {
    const unauthorized = tracked(401)
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(unauthorized.response).mockResolvedValueOnce(ok())
    )
    let n = 0
    const authProvider = (): { username: string; password: string } => ({
      username: "u",
      password: String(++n)
    })

    const result = await client({ authProvider }).query("SELECT 1")

    expect(result.ok).toBe(true)
    expect(unauthorized.cancelled()).toBe(true)
  })

  it.each([401, 403])("cancels a final %i's body", async (status) => {
    const denied = tracked(status)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(denied.response))

    const result = await client().query("SELECT 1")

    expect(result.ok).toBe(false)
    expect(denied.cancelled()).toBe(true)
  })

  it("cancels ready()'s redirect and 401 bodies", async () => {
    const redirect = tracked(307, { Location: "http://localhost:4003/readyz" })
    const unauthorized = tracked(401)
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(redirect.response).mockResolvedValueOnce(unauthorized.response)
    )

    const result = await client().ready()

    expect(result.ok).toBe(false)
    expect(redirect.cancelled()).toBe(true)
    expect(unauthorized.cancelled()).toBe(true)
  })

  it("cancels a failed discovery response's body", async () => {
    const failedNodes = tracked(503)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(failedNodes.response)
    vi.stubGlobal("fetch", fetchMock)

    await client({ clusterDiscovery: true }).query("SELECT 1")
    await vi.waitFor(() => {
      expect(failedNodes.cancelled()).toBe(true)
    })
    expect(String(fetchMock.mock.calls[1][0])).toContain("/nodes")
  })
})
