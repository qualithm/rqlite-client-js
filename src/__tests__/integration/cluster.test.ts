/**
 * Integration tests for failover, queueing, discovery and stale reads against a 3-node rqlite
 * cluster.
 *
 * These tests require Docker. Run with:
 *   bun run test:integration
 *
 * The cases share one cluster and run in order: later ones stop and replace nodes.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError, QueryError, RqliteError } from "../../errors"
import { isErr, isOk, settle } from "../settle"
import { type ClusterNode, RqliteCluster } from "./harness"

const NODES: ClusterNode[] = ["rqlite-node-1", "rqlite-node-2", "rqlite-node-3"]

const cluster = new RqliteCluster()
let leader: ClusterNode
let followers: ClusterNode[]

/** A client pinned to one node, with no discovery, so a case controls where requests go. */
function clientFor(
  node: ClusterNode,
  options?: Partial<ConstructorParameters<typeof RqliteClient>[0]>
): RqliteClient {
  return new RqliteClient({ host: cluster.host(node), clusterDiscovery: false, ...options })
}

beforeAll(async () => {
  await cluster.start()
  leader = await cluster.leader(NODES)
  followers = NODES.filter((node) => node !== leader)

  const setup = await settle(
    clientFor(leader).execute("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)")
  )
  expect(isOk(setup)).toBe(true)
}, 120_000)

afterAll(() => {
  cluster.down()
})

describe("rqlite cluster", () => {
  it("forwards a write sent to a follower to the leader", async () => {
    const result = await settle(
      clientFor(followers[0]).execute("INSERT INTO items(name) VALUES(?)", ["forwarded"])
    )

    expect(isOk(result)).toBe(true)
    const read = await settle(
      clientFor(leader).query("SELECT COUNT(*) FROM items WHERE name = 'forwarded'", undefined, {
        level: "strong"
      })
    )
    expect(isOk(read)).toBe(true)
    if (read.ok) {
      expect(read.value.values[0][0]).toBe(1)
    }
  })

  it("applies a queued write once the flush it waited for is done", async () => {
    const result = await settle(
      clientFor(followers[0]).executeBatch([["INSERT INTO items(name) VALUES(?)", "queued"]], {
        queue: true,
        wait: true
      })
    )
    expect(isOk(result)).toBe(true)

    const read = await settle(
      clientFor(leader).query("SELECT COUNT(*) FROM items WHERE name = 'queued'", undefined, {
        level: "strong"
      })
    )
    expect(isOk(read)).toBe(true)
    if (read.ok) {
      expect(read.value.values[0][0]).toBe(1)
    }
  })

  it("returns a follower's stale read as a QueryError", async () => {
    const result = await settle(
      clientFor(followers[0]).queryBatch([["SELECT COUNT(*) FROM items"]], {
        level: "none",
        freshness: { freshness: "1ns", freshnessStrict: true }
      })
    )

    expect(isErr(result)).toBe(true)
    if (!result.ok) {
      expect(QueryError.isError(result.error)).toBe(true)
      expect(result.error.message).toContain("stale read")
    }
  })

  it("reports a follower as ready", async () => {
    const result = await settle(clientFor(followers[0]).ready())

    expect(isOk(result)).toBe(true)
    if (result.ok) {
      expect(result.value.ready).toBe(true)
    }
  })

  it("tells the leader from a follower", async () => {
    expect(await settle(clientFor(leader).isLeader())).toEqual({ ok: true, value: true })
    expect(await settle(clientFor(followers[0]).isLeader())).toEqual({ ok: true, value: false })
  })

  it("reports a stopped node as unreachable from ready(), whatever its peers say", async () => {
    const stopped = followers[1]
    cluster.stop(stopped)
    try {
      const result = await settle(clientFor(stopped, { hosts: [cluster.host(leader)] }).ready())

      expect(isErr(result)).toBe(true)
      if (!result.ok) {
        expect(ConnectionError.isError(result.error)).toBe(true)
      }
    } finally {
      await cluster.startNode(stopped)
    }
  }, 60_000)

  it("keeps serving reads when the leader stops, and writes once a new leader is elected", async () => {
    // The leader is the first peer, so once it stops every request has to fail over.
    const client = new RqliteClient({
      host: cluster.host(leader),
      hosts: [leader, ...followers].map((node) => cluster.host(node)),
      clusterDiscovery: false,
      retryBaseDelayMs: 50
    })
    const before = await settle(client.query("SELECT COUNT(*) FROM items"))
    expect(isOk(before)).toBe(true)

    const oldLeader = leader
    cluster.stop(oldLeader)
    try {
      const read = await settle(
        client.query("SELECT COUNT(*) FROM items", undefined, { level: "none" })
      )
      expect(isOk(read)).toBe(true)

      // During the election a write may fail, but only as a returned error.
      const during = await settle(client.execute("INSERT INTO items(name) VALUES(?)", ["during"]))
      if (!during.ok) {
        expect(RqliteError.isError(during.error)).toBe(true)
      }

      leader = await cluster.leader(followers)
      // The other follower may not have heard of the new leader yet, and answers 503 until then.
      const deadline = Date.now() + 30_000
      let after = await settle(client.execute("INSERT INTO items(name) VALUES(?)", ["after"]))
      while (!after.ok && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        after = await settle(client.execute("INSERT INTO items(name) VALUES(?)", ["after"]))
      }
      expect(isOk(after)).toBe(true)
    } finally {
      await cluster.startNode(oldLeader)
      followers = NODES.filter((node) => node !== leader)
    }
  }, 90_000)

  it("discovers a node that replaced a removed one", async () => {
    leader = await cluster.leader(NODES)
    followers = NODES.filter((node) => node !== leader)
    const seed = leader
    const client = new RqliteClient({
      host: cluster.host(seed),
      clusterDiscovery: true,
      discoveryRefreshMs: 200,
      retryBaseDelayMs: 50
    })
    const first = await settle(client.query("SELECT 1"))
    expect(isOk(first)).toBe(true)

    // Replace a follower with the spare node.
    const [kept, replaced] = followers
    cluster.stop(replaced)
    await cluster.remove(replaced, leader)
    await cluster.startNode("rqlite-node-4")

    // Let a refresh run after the spare has joined.
    await new Promise((resolve) => setTimeout(resolve, 500))
    const refreshed = await settle(client.query("SELECT 1"))
    expect(isOk(refreshed)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 500))

    // Only the spare is left up: a local read can reach no other node.
    cluster.stop(seed)
    cluster.stop(kept)
    const result = await settle(
      client.query("SELECT COUNT(*) FROM items", undefined, { level: "none" })
    )

    expect(isOk(result)).toBe(true)
  }, 120_000)
})
