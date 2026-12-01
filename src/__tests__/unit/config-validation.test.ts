import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConfigError } from "../../errors"
import type { RqliteConfig } from "../../types"

// qualithm/pm#4899: a bad config fails at construction, naming the field, not on every request.

function build(config: Partial<RqliteConfig>): RqliteClient {
  return new RqliteClient({ host: "localhost:4001", clusterDiscovery: false, ...config })
}

describe("config validation", () => {
  it.each([
    ["host", { host: "localhost" }],
    ["host", { host: "" }],
    ["host", { host: "localhost:0" }],
    ["host", { host: "localhost:65536" }],
    ["host", { host: "http://h:4001/path" }],
    ["host", { host: "user@h:4001" }],
    ["hosts[1]", { hosts: ["localhost:4003", "seed"] }],
    ["hosts[0]", { hosts: [42 as unknown as string] }],
    ["timeoutMs", { timeoutMs: 0 }],
    ["timeoutMs", { timeoutMs: -1 }],
    ["timeoutMs", { timeoutMs: Number.NaN }],
    ["timeoutMs", { timeoutMs: Number.POSITIVE_INFINITY }],
    ["maxResponseBytes", { maxResponseBytes: 0 }],
    ["maxRetries", { maxRetries: -1 }],
    ["maxRetries", { maxRetries: 1.5 }],
    ["maxRedirects", { maxRedirects: -2 }],
    ["retryBaseDelayMs", { retryBaseDelayMs: 0.5 }],
    ["retryBaseDelayMs", { retryBaseDelayMs: -100 }]
  ] as [string, Partial<RqliteConfig>][])("rejects a bad %s", (field, config) => {
    expect(() => build(config)).toThrow(ConfigError)
    expect(() => build(config)).toThrow(field)
  })

  it("rejects a long run of slashes quickly", () => {
    const started = performance.now()
    expect(() => build({ host: `h:4001${"/".repeat(100_000)}x` })).toThrow(ConfigError)
    expect(() => build({ host: `h:4001${"/".repeat(100_000)}` })).not.toThrow()
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it("rejects a host whose scheme disagrees with tls", () => {
    expect(() => build({ host: "http://h:4001", tls: true })).toThrow(/host .* says http/)
    expect(() => build({ host: "https://h:4001" })).toThrow(/host .* says https/)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    [{ host: "https://h:4001", tls: true }, "https://h:4001/status"],
    [{ host: "http://h:4001/" }, "http://h:4001/status"]
  ] as [Partial<RqliteConfig>, string][])(
    "accepts a host whose scheme matches tls, and strips it %#",
    async (config, url) => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({}),
        text: vi.fn().mockResolvedValue("{}"),
        headers: new Headers()
      })
      vi.stubGlobal("fetch", fetchMock)

      await build(config).status()

      expect(fetchMock.mock.calls[0][0]).toBe(url)
    }
  )

  it.each([
    { host: "localhost:4001" },
    { host: "rqlite.example.com:4001", tls: true },
    { host: "[::1]:4001" },
    { host: "10.0.0.1:4001", hosts: ["10.0.0.2:4001", "http://10.0.0.3:4001"] },
    { timeoutMs: 1, maxRetries: 0, maxRedirects: 0, retryBaseDelayMs: 0, maxResponseBytes: 1 }
  ] as Partial<RqliteConfig>[])("accepts a valid config %#", (config) => {
    expect(() => build(config)).not.toThrow()
  })
})
