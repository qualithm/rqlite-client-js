import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"

// qualithm/pm#7623: Deno's fetch resends a request when a pooled connection drops, so writes go over
// connections that aren't pooled. scripts/validate-runtime.ts proves it on the real runtime.

type HttpClient = { close: ReturnType<typeof vi.fn> }

/** Stub Deno's API and the global fetch, recording the HTTP clients made and each call's one. */
function onDeno(): { made: HttpClient[]; options: unknown[]; used: unknown[] } {
  const made: HttpClient[] = []
  const options: unknown[] = []
  const used: unknown[] = []
  vi.stubGlobal("Deno", {
    createHttpClient: (option: unknown): HttpClient => {
      const client = { close: vi.fn() }
      made.push(client)
      options.push(option)
      return client
    }
  })
  stubFetch(used)
  return { made, options, used }
}

function stubFetch(used: unknown[]): void {
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit & { client?: unknown }) => {
    used.push(init?.client)
    return Promise.resolve(Response.json({ results: [{ rows_affected: 1 }] }))
  })
}

function createClient(fetch?: typeof globalThis.fetch): RqliteClient {
  return new RqliteClient({ host: "localhost:4001", clusterDiscovery: false, fetch })
}

const INSERT = "INSERT INTO t VALUES(1)"

describe("writes on Deno", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("go over one HTTP client that keeps no idle connection", async () => {
    const { made, options, used } = onDeno()
    const client = createClient()
    await client.execute(INSERT)
    await client.execute(INSERT)
    await client.post("/db/load", {})
    expect(options).toEqual([{ poolMaxIdlePerHost: 0 }])
    expect(used).toEqual([made[0], made[0], made[0]])
  })

  it("leave reads on the runtime's own pool, and open nothing for them", async () => {
    const { made, used } = onDeno()
    const client = createClient()
    await client.query("SELECT 1")
    await client.post("/db/query", ["SELECT 1"], undefined, undefined, { idempotent: true })
    client.destroy()
    expect(used).toEqual([undefined, undefined])
    expect(made).toEqual([])
  })

  it("close their HTTP client in destroy(), once", async () => {
    const { made } = onDeno()
    const client = createClient()
    await client.execute(INSERT)
    expect(made[0].close).not.toHaveBeenCalled()
    client.destroy()
    client.destroy()
    expect(made).toHaveLength(1)
    expect(made[0].close).toHaveBeenCalledTimes(1)
  })

  it("open no HTTP client once destroyed", async () => {
    const { made } = onDeno()
    let release = (): void => undefined
    const client = new RqliteClient({
      host: "localhost:4001",
      clusterDiscovery: false,
      authProvider: async () =>
        new Promise((resolve) => {
          release = (): void => {
            resolve({ username: "u", password: "p" })
          }
        })
    })
    const write = client.execute(INSERT).catch((error: unknown) => error)
    client.destroy()
    release()
    await write
    expect(made).toEqual([])
  })

  it("use an injected fetch as it is", async () => {
    const { made, used } = onDeno()
    await createClient(globalThis.fetch).execute(INSERT)
    expect(used).toEqual([undefined])
    expect(made).toEqual([])
  })
})

describe("writes on other runtimes", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    ["with no Deno global", undefined],
    ["on a Deno with no createHttpClient", {}]
  ])("use the global fetch %s", async (_name, deno) => {
    vi.stubGlobal("Deno", deno)
    const used: unknown[] = []
    stubFetch(used)
    const client = createClient()
    await client.execute(INSERT)
    client.destroy()
    expect(used).toEqual([undefined])
  })
})
