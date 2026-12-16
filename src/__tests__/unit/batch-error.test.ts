import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { BatchError, QueryError } from "../../errors"
import { err, ok } from "../../result"
import { settle } from "../settle"

// qualithm/pm#5324: without a transaction rqlite applies the statements around a failed one, so
// the error reports every statement's outcome.

/** rqlite's answer to a three-statement batch whose middle statement failed. */
const MIXED = {
  results: [
    { last_insert_id: 1, rows_affected: 1 },
    { error: "UNIQUE constraint failed: t.id" },
    { last_insert_id: 3, rows_affected: 1 }
  ]
}

function respond(body: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => Promise.resolve(new Response(JSON.stringify(body))))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function createClient(): RqliteClient {
  return new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })
}

function batchError(result: { ok: boolean; error?: unknown }): BatchError {
  expect(result.ok).toBe(false)
  expect(result.error).toBeInstanceOf(BatchError)
  return result.error as BatchError
}

describe("batch errors", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("reports each statement's outcome from executeBatch", async () => {
    respond(MIXED)

    const error = batchError(
      await settle(createClient().executeBatch(["INSERT 1", "INSERT 2", "INSERT 3"]))
    )

    expect(error.failedIndex).toBe(1)
    expect(error.statementIndex).toBe(1)
    expect(error.transaction).toBe(false)
    expect(error.message).toBe("UNIQUE constraint failed: t.id")
    expect(error.results).toEqual([
      ok({ lastInsertId: 1, rowsAffected: 1, time: undefined }),
      err(expect.any(QueryError)),
      ok({ lastInsertId: 3, rowsAffected: 1, time: undefined })
    ])
  })

  it("reports each statement's outcome from requestBatch", async () => {
    respond({
      results: [
        { columns: ["x"], types: ["integer"], values: [[1]] },
        { error: "no such table: missing" },
        { last_insert_id: 3, rows_affected: 1 }
      ]
    })

    const error = batchError(
      await settle(
        createClient().requestBatch(["SELECT 1 AS x", "SELECT * FROM missing", "INSERT 3"])
      )
    )

    expect(error.failedIndex).toBe(1)
    expect(error.results.map((outcome) => outcome.ok)).toEqual([true, false, true])
    expect(error.results[0]).toEqual(
      ok({ type: "query", columns: ["x"], types: ["integer"], values: [[1]], time: undefined })
    )
  })

  it("reports each statement's outcome from queryBatch", async () => {
    respond({
      results: [
        { error: "no such table: a" },
        { columns: ["x"], types: ["integer"], values: [[2]] }
      ]
    })

    const error = batchError(
      await settle(createClient().queryBatch(["SELECT * FROM a", "SELECT 2 AS x"]))
    )

    expect(error.failedIndex).toBe(0)
    expect(error.results.map((outcome) => outcome.ok)).toEqual([false, true])
  })

  it("reports a failed transaction, which rqlite stops at the failing statement", async () => {
    // rqlite rolls back and answers only up to the statement that failed.
    respond({
      results: [{ last_insert_id: 1, rows_affected: 1 }, { error: "UNIQUE constraint failed" }]
    })

    const error = batchError(
      await settle(
        createClient().executeBatch(["INSERT 1", "INSERT 2", "INSERT 3"], { transaction: true })
      )
    )

    expect(error.transaction).toBe(true)
    expect(error.failedIndex).toBe(1)
    expect(error.message).toBe("UNIQUE constraint failed")
    expect(error.results.map((outcome) => (outcome.ok ? "ok" : outcome.error.message))).toEqual([
      "rolled back with the failed transaction",
      "UNIQUE constraint failed",
      "not run: the transaction failed earlier"
    ])
  })

  it("reports a failed transaction from requestBatch the same way", async () => {
    respond({ results: [{ error: "no such table: missing" }] })

    const error = batchError(
      await settle(
        createClient().requestBatch(["INSERT INTO missing VALUES(1)", "SELECT 1"], {
          transaction: true
        })
      )
    )

    expect(error.failedIndex).toBe(0)
    expect(error.results).toHaveLength(2)
    expect(error.results.every((outcome) => !outcome.ok)).toBe(true)
  })

  it("still rejects a short response that doesn't end in an error", async () => {
    respond({ results: [{ last_insert_id: 1, rows_affected: 1 }] })

    const result = await settle(
      createClient().executeBatch(["INSERT 1", "INSERT 2"], {
        transaction: true
      })
    )

    expect(!result.ok && result.error.message).toBe(
      "execute response has 1 results for 2 statements"
    )
  })

  it("is still a QueryError to existing callers", async () => {
    respond(MIXED)

    const result = await settle(createClient().executeBatch(["INSERT 1", "INSERT 2", "INSERT 3"]))

    expect(!result.ok && QueryError.isError(result.error)).toBe(true)
    expect(!result.ok && result.error.tag).toBe("QueryError")
    expect(!result.ok && result.error).toBeInstanceOf(QueryError)
  })

  it("keeps SQLite codes from the failing statement", async () => {
    respond({
      results: [
        {
          error_v2: {
            message: "UNIQUE constraint failed",
            sqlite: { code: 19, extended_code: 2067 }
          }
        }
      ]
    })

    const result = await settle(createClient().execute("INSERT INTO t VALUES(1)"))

    const error = batchError(result)
    expect(error.isConstraintViolation()).toBe(true)
    expect(error.extendedCode).toBe(2067)
  })
})
