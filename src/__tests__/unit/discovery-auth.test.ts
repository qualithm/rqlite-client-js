import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { settle } from "../settle"

// qualithm/pm#4924: discovery resolves credentials through the auth provider and re-authenticates
// on a 401, like any other request.

const basic = (user: string): string => `Basic ${btoa(`${user}:pw`)}`

const NODES = JSON.stringify({
  "1": { id: "1", api_addr: "http://localhost:4001", addr: "a", leader: true, reachable: true },
  "2": { id: "2", api_addr: "http://localhost:4003", addr: "b", leader: false, reachable: true }
})
const ROWS = '{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}'

type Call = { path: string; auth: string | null }

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function peersOf(client: RqliteClient): string[] {
  return (client as unknown as { peers: string[] }).peers
}

describe("discovery authentication", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("waits for a sibling's credential refresh and sends the fresh credential to /nodes", async () => {
    const calls: Call[] = []
    const releaseFirst = deferred<undefined>()
    const fresh = deferred<{ username: string; password: string }>()
    let firstQuery = true
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname
        const auth = new Headers(init?.headers).get("Authorization")
        calls.push({ path, auth })
        if (path === "/nodes") {
          return new Response(NODES, { status: auth === basic("new") ? 200 : 401 })
        }
        if (firstQuery) {
          // The first query was sent before the rotation and is still in flight.
          firstQuery = false
          await releaseFirst.promise
          return new Response(ROWS)
        }
        return new Response(ROWS, { status: auth === basic("new") ? 200 : 401 })
      })
    )
    const provider = vi
      .fn<() => Promise<{ username: string; password: string }>>()
      .mockResolvedValueOnce({ username: "old", password: "pw" })
      .mockImplementationOnce(async () => fresh.promise)
    const client = new RqliteClient({
      host: "localhost:4001",
      authProvider: provider,
      clusterDiscovery: true
    })

    const first = settle(client.query("SELECT 1"))
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    // The sibling's 401 starts a refresh that hasn't resolved yet.
    const sibling = settle(client.query("SELECT 1"))
    await vi.waitFor(() => {
      expect(provider).toHaveBeenCalledTimes(2)
    })
    // The first query succeeds mid-refresh and fires discovery.
    releaseFirst.resolve(undefined)
    expect((await first).ok).toBe(true)
    fresh.resolve({ username: "new", password: "pw" })
    expect((await sibling).ok).toBe(true)

    await vi.waitFor(() => {
      expect(peersOf(client)).toEqual(["http://localhost:4001", "http://localhost:4003"])
    })
    expect(calls.filter((call) => call.path === "/nodes")).toEqual([
      { path: "/nodes", auth: basic("new") }
    ])
  })

  it("re-authenticates once when /nodes answers 401, then discovers peers", async () => {
    const calls: Call[] = []
    let nodesCalls = 0
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname
        const auth = new Headers(init?.headers).get("Authorization")
        calls.push({ path, auth })
        if (path === "/nodes") {
          nodesCalls++
          return Promise.resolve(new Response(NODES, { status: nodesCalls === 1 ? 401 : 200 }))
        }
        return Promise.resolve(new Response(ROWS))
      })
    )
    const provider = vi
      .fn<() => { username: string; password: string }>()
      .mockReturnValueOnce({ username: "old", password: "pw" })
      .mockReturnValue({ username: "new", password: "pw" })
    const client = new RqliteClient({
      host: "localhost:4001",
      authProvider: provider,
      clusterDiscovery: true
    })

    expect((await settle(client.query("SELECT 1"))).ok).toBe(true)

    await vi.waitFor(() => {
      expect(peersOf(client)).toEqual(["http://localhost:4001", "http://localhost:4003"])
    })
    expect(calls.filter((call) => call.path === "/nodes")).toEqual([
      { path: "/nodes", auth: basic("old") },
      { path: "/nodes", auth: basic("new") }
    ])
    expect(provider).toHaveBeenCalledTimes(2)
  })

  it("gives up after a second 401 from /nodes and keeps the seed peers", async () => {
    const calls: Call[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname
        calls.push({ path, auth: new Headers(init?.headers).get("Authorization") })
        return Promise.resolve(
          new Response(path === "/nodes" ? "" : ROWS, {
            status: path === "/nodes" ? 401 : 200
          })
        )
      })
    )
    const client = new RqliteClient({
      host: "localhost:4001",
      authProvider: () => ({ username: "u", password: "pw" }),
      clusterDiscovery: true
    })

    expect((await settle(client.query("SELECT 1"))).ok).toBe(true)

    await vi.waitFor(() => {
      expect(calls.filter((call) => call.path === "/nodes")).toHaveLength(2)
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls.filter((call) => call.path === "/nodes")).toHaveLength(2)
    expect(peersOf(client)).toEqual(["http://localhost:4001"])
  })
})
