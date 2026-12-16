import { describe, expect, expectTypeOf, it } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError } from "../../errors"
import { ok } from "../../result"
import { createMockClient, testFixtures } from "../../testing"
import type { RqliteClientLike } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5323: the mock stands in for RqliteClient, records options and can script results.

describe("RqliteClientLike", () => {
  it("matches RqliteClient's public members exactly, on both sides", () => {
    // Fails to compile when RqliteClient or RqliteClientLike gains a public member the other lacks.
    expectTypeOf<keyof RqliteClient>().toEqualTypeOf<keyof RqliteClientLike>()
    expectTypeOf<RqliteClient>().toExtend<RqliteClientLike>()
    expectTypeOf(createMockClient().client).toEqualTypeOf<RqliteClientLike>()
  })

  it("accepts the real client and the mock where an RqliteClientLike is expected", async () => {
    async function countUsers(client: RqliteClientLike): Promise<number> {
      const result = await settle(client.query("SELECT COUNT(*) FROM users"))
      return result.ok ? result.value.values.length : -1
    }

    expect(await countUsers(createMockClient().client)).toBe(2)
    const real: RqliteClientLike = new RqliteClient({ host: "localhost:4001" })
    real.destroy()
    expect(real.destroyed).toBe(true)
  })
})

describe("mock client", () => {
  it("records each method with its arguments and options", async () => {
    const mock = createMockClient()
    const { client } = mock
    const { signal } = new AbortController()

    await settle(client.query("SELECT 1", [1], { level: "strong", signal }))
    await settle(
      client.execute("INSERT INTO t VALUES(1)", undefined, { transaction: true, queue: true })
    )
    await settle(client.executeBatch(["INSERT INTO t VALUES(1)"], { transaction: true }))
    await settle(client.queryBatch([["SELECT ?", 1]], { freshness: { freshness: "1s" } }))
    await settle(client.requestBatch(["SELECT 1"], { level: "weak" }))
    await settle(client.serverVersion())
    await settle(client.ready({ noleader: true }))
    await settle(client.nodes({ nonvoters: true }))
    await settle(client.get("/status", { pretty: "" }))
    await settle(client.post("/db/load", "dump"))
    client.destroy()

    expect(mock.calls).toEqual([
      { method: "query", sql: "SELECT 1", params: [1], options: { level: "strong", signal } },
      {
        method: "execute",
        sql: "INSERT INTO t VALUES(1)",
        params: undefined,
        options: { transaction: true, queue: true }
      },
      {
        method: "executeBatch",
        statements: ["INSERT INTO t VALUES(1)"],
        options: { transaction: true }
      },
      {
        method: "queryBatch",
        statements: [["SELECT ?", 1]],
        options: { freshness: { freshness: "1s" } }
      },
      { method: "requestBatch", statements: ["SELECT 1"], options: { level: "weak" } },
      { method: "serverVersion" },
      { method: "ready", options: { noleader: true } },
      { method: "nodes", options: { nonvoters: true } },
      { method: "get", path: "/status", options: { pretty: "" } },
      { method: "post", path: "/db/load", body: "dump", options: undefined },
      { method: "destroy" }
    ])
    expect(client.destroyed).toBe(true)
  })

  it("returns one default result per statement in the batch methods", async () => {
    const { client } = createMockClient()

    const executes = await settle(client.executeBatch(["A", "B"]))
    const queries = await settle(client.queryBatch(["SELECT 1", "SELECT 2", "SELECT 3"]))
    const requests = await settle(client.requestBatch(["A"]))

    expect(executes.ok && executes.value).toHaveLength(2)
    expect(queries.ok && queries.value).toHaveLength(3)
    expect(requests.ok && requests.value).toEqual([
      { type: "execute", ...testFixtures.executeResult }
    ])
  })

  it("scripts a sequence: fail twice, then succeed", async () => {
    const mock = createMockClient()
    mock.on("query", (_call, n) => {
      if (n <= 2) {
        throw new ConnectionError("network error")
      }
      return testFixtures.emptyQueryResult
    })

    const results = [
      await settle(mock.client.query("SELECT 1")),
      await settle(mock.client.query("SELECT 1")),
      await settle(mock.client.query("SELECT 1"))
    ]

    expect(results.map((result) => result.ok)).toEqual([false, false, true])
    expect(results[2]).toEqual(ok(testFixtures.emptyQueryResult))
  })

  it("restarts a responder's count after clear()", async () => {
    const mock = createMockClient()
    const seen: number[] = []
    mock.on("status", (_call, n) => {
      seen.push(n)
      return { n }
    })

    await settle(mock.client.status())
    await settle(mock.client.status())
    mock.clear()
    await settle(mock.client.status())

    expect(seen).toEqual([1, 2, 1])
    expect(mock.calls).toHaveLength(1)
  })

  it("keeps setError ahead of a responder", async () => {
    const mock = createMockClient()
    const failure = new ConnectionError("down")
    mock.on("nodes", () => [])
    mock.setError(failure)

    await expect(mock.client.nodes()).rejects.toBe(failure)
    mock.clearError()
    expect(await settle(mock.client.nodes())).toEqual(ok([]))
  })

  it("pages queryPaginated over the scripted result, and throws its error", async () => {
    const mock = createMockClient()
    const pages = []
    for await (const page of mock.client.queryPaginated("SELECT * FROM users", [], {
      pageSize: 1
    })) {
      pages.push([page.offset, page.hasMore, page.rows.values.length])
    }
    expect(pages).toEqual([
      [0, true, 1],
      [1, false, 1]
    ])

    mock.on("queryPaginated", () => {
      throw new ConnectionError("down")
    })
    const failing = mock.client.queryPaginated("SELECT 1", [], { pageSize: 10 })
    await expect(failing.next()).rejects.toBeInstanceOf(ConnectionError)
  })

  it("lets a setter replace an earlier responder", async () => {
    const mock = createMockClient()
    mock.on("execute", () => {
      throw new ConnectionError("down")
    })
    mock.setExecuteResult({ lastInsertId: 5, rowsAffected: 1 })

    expect(await settle(mock.client.execute("INSERT"))).toEqual(
      ok({ lastInsertId: 5, rowsAffected: 1 })
    )
  })

  it("feeds the batch and paginated reads from what execute and query are set to return", async () => {
    const mock = createMockClient()
    mock.setQueryResult({ columns: ["x"], types: ["integer"], values: [[1], [2], [3]] })
    mock.setExecuteResult({ lastInsertId: 9, rowsAffected: 1 })

    const pages = []
    for await (const page of mock.client.queryPaginated("SELECT x", [], { pageSize: 2 })) {
      pages.push(page.rows.values)
    }
    const queries = await settle(mock.client.queryBatch(["SELECT x", "SELECT x"]))
    const executes = await settle(mock.client.executeBatch(["A", "B"]))

    expect(pages).toEqual([[[1], [2]], [[3]]])
    expect(queries.ok && queries.value.map((q) => q.values)).toEqual([
      [[1], [2], [3]],
      [[1], [2], [3]]
    ])
    expect(executes.ok && executes.value.map((e) => e.lastInsertId)).toEqual([9, 9])
  })

  it("records get and post signals, and copies recorded arguments", async () => {
    const mock = createMockClient()
    const { signal } = new AbortController()
    const params: number[] = [1]
    const options = { level: "strong" as const }

    await settle(mock.client.get("/status", undefined, signal))
    await settle(mock.client.query("SELECT ?", params, options))
    params.push(2)
    ;(options as { level: string }).level = "weak"

    expect(mock.calls[0]).toStrictEqual({ method: "get", path: "/status", signal })
    expect(mock.calls[1]).toStrictEqual({
      method: "query",
      sql: "SELECT ?",
      params: [1],
      options: { level: "strong" }
    })
  })

  it("leaves arguments that weren't passed out of the record", async () => {
    const mock = createMockClient()

    await settle(mock.client.ready())
    await settle(mock.client.execute("INSERT"))

    expect(mock.calls).toStrictEqual([{ method: "ready" }, { method: "execute", sql: "INSERT" }])
  })
})
