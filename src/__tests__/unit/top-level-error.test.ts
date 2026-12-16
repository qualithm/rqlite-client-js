import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { ConnectionError, QueryError } from "../../errors"
import type { Result } from "../../result"
import type { Statement } from "../../types"
import { settle } from "../settle"

// rqlite answers most failures of a whole request with HTTP 200, an empty `results` and a
// top-level `error` (qualithm/pm#4774).
const LEADERSHIP_LOST = { results: [], error: "leadership lost while committing log" }

function respond(data: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue(data),
      text: vi.fn().mockResolvedValue(JSON.stringify(data)),
      headers: new Headers()
    })
  )
}

function createClient(): RqliteClient {
  return new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })
}

function errorOf(result: Result<unknown, Error>): Error {
  expect(result.ok).toBe(false)
  if (result.ok) {
    throw new Error("expected an error result")
  }
  return result.error
}

const TWO: Statement[] = [["INSERT INTO foo VALUES(1)"], ["SELECT * FROM foo"]]

describe("a top-level error in a 200 response", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const calls: [string, (client: RqliteClient) => Promise<Result<unknown, Error>>, boolean][] = [
    ["executeBatch", async (c) => settle(c.executeBatch(TWO)), true],
    ["queryBatch", async (c) => settle(c.queryBatch(TWO)), false],
    ["requestBatch", async (c) => settle(c.requestBatch(TWO)), true],
    ["execute", async (c) => settle(c.execute("INSERT INTO foo VALUES(1)")), true],
    ["query", async (c) => settle(c.query("SELECT * FROM foo")), false]
  ]

  for (const [name, call, writes] of calls) {
    it(`fails ${name} with the server's message`, async () => {
      respond(LEADERSHIP_LOST)

      const error = errorOf(await call(createClient()))

      expect(QueryError.isError(error)).toBe(true)
      expect(error.message).toBe("leadership lost while committing log")
    })

    it(`marks ${name}'s error outcome-unknown only when it may carry writes`, async () => {
      respond(LEADERSHIP_LOST)

      const error = errorOf(await call(createClient())) as QueryError

      expect(error.outcomeUnknown).toBe(writes)
    })
  }

  it("wins over a missing results field", async () => {
    respond({ error: "stale read" })

    const error = errorOf(await settle(createClient().queryBatch(TWO)))

    expect(QueryError.isError(error)).toBe(true)
    expect(error.message).toBe("stale read")
  })
})

describe("a results count different from the statements sent", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const one = { last_insert_id: 1, rows_affected: 1 }
  const calls: [string, (client: RqliteClient) => Promise<Result<unknown, Error>>][] = [
    ["executeBatch", async (c) => settle(c.executeBatch(TWO))],
    ["queryBatch", async (c) => settle(c.queryBatch(TWO))],
    ["requestBatch", async (c) => settle(c.requestBatch(TWO))]
  ]

  for (const [name, call] of calls) {
    it(`fails ${name}`, async () => {
      respond({ results: [one] })

      const error = errorOf(await call(createClient()))

      expect(ConnectionError.isError(error)).toBe(true)
      expect(error.message).toMatch(/response has 1 results for 2 statements$/)
    })
  }

  it("is allowed for a queued write, which rqlite answers with no results", async () => {
    respond({ results: [], sequence_number: 7 })

    const result = await settle(createClient().executeBatch(TWO, { queue: true }))

    expect(result).toEqual({ ok: true, value: { queued: true, sequenceNumber: "7" } })
  })
})

describe("QueryError", () => {
  it("defaults outcomeUnknown to false", () => {
    expect(new QueryError("x").outcomeUnknown).toBe(false)
  })
})
