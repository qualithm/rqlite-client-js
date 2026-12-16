import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { settle } from "../settle"

// qualithm/pm#4905: every request releases its timeout timer and the abort listeners it links to
// the client's and the caller's signals, on every path through request().

/** Whether the client's signal linking made the call, not the test runner or fetch stand-in. */
function fromClient(): boolean {
  return (new Error().stack ?? "").includes("linkSignals")
}

const linked = new Set<unknown>()
let added = 0
let removed = 0

function ok(): Response {
  return new Response('{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}')
}

async function refused(): Promise<never> {
  return Promise.reject(Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" }))
}

describe("request lifecycle", () => {
  beforeEach(() => {
    added = 0
    removed = 0
    linked.clear()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    // Kept unbound on purpose: the spy calls it with each signal as `this`.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const realAdd = AbortSignal.prototype.addEventListener
    vi.spyOn(AbortSignal.prototype, "addEventListener").mockImplementation(function (
      this: AbortSignal,
      ...args: Parameters<AbortSignal["addEventListener"]>
    ) {
      if (args[0] === "abort" && fromClient()) {
        added++
        linked.add(args[1])
      }
      realAdd.call(this, ...args)
    })
    // Kept unbound on purpose: the spy calls it with each signal as `this`.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const realRemove = AbortSignal.prototype.removeEventListener
    vi.spyOn(AbortSignal.prototype, "removeEventListener").mockImplementation(function (
      this: AbortSignal,
      ...args: Parameters<AbortSignal["removeEventListener"]>
    ) {
      if (args[0] === "abort" && linked.has(args[1])) {
        removed++
        linked.delete(args[1])
      }
      realRemove.call(this, ...args)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("releases every listener and timer across success, redirect, re-auth, retry and abort", async () => {
    const fetchMock = vi
      .fn()
      // success
      .mockResolvedValueOnce(ok())
      // redirect, then success
      .mockResolvedValueOnce(
        new Response(null, { status: 307, headers: { Location: "http://localhost:4003/db/query" } })
      )
      .mockResolvedValueOnce(ok())
      // 401, re-auth, then success
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(ok())
      // network error, retry on the seed, then success
      .mockImplementationOnce(refused)
      .mockResolvedValueOnce(ok())
      // the caller aborts mid-request
      .mockImplementationOnce(
        async (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            if (init.signal) {
              init.signal.onabort = () => {
                reject(new DOMException("aborted", "AbortError"))
              }
            }
          })
      )
    vi.stubGlobal("fetch", fetchMock)

    let password = 0
    const client = new RqliteClient({
      host: "localhost:4001",
      hosts: ["localhost:4003"],
      clusterDiscovery: false,
      retryBaseDelayMs: 0,
      authProvider: () => ({ username: "u", password: String(++password) })
    })

    expect((await settle(client.query("SELECT 1"))).ok).toBe(true)
    expect((await settle(client.query("SELECT 1"))).ok).toBe(true)
    expect((await settle(client.query("SELECT 1"))).ok).toBe(true)
    expect((await settle(client.query("SELECT 1"))).ok).toBe(true)
    const caller = new AbortController()
    const aborted = settle(client.query("SELECT 1", undefined, { signal: caller.signal }))
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(8)
    })
    caller.abort()
    expect((await aborted).ok).toBe(false)

    expect(added).toBeGreaterThan(0)
    expect(removed).toBe(added)
    expect(linked.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
