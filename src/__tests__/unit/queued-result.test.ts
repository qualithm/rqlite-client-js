import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import { QueryError } from "../../errors"
import { createMockClient } from "../../testing"
import type { ExecuteOptions, ExecuteResult, FetchFunction, QueuedResult } from "../../types"

// qualithm/pm#5326: an accepted queued write is a success that carries its sequence number.

const SQL = "INSERT INTO foo(name) VALUES('queued')"
const QUEUED = { queued: true, sequenceNumber: "1653314298877648934" }

let client: RqliteClient
let body: string
let fetchMock: ReturnType<typeof vi.fn<FetchFunction>>

beforeEach(() => {
  body = '{"results":[],"sequence_number":1653314298877648934}'
  fetchMock = vi.fn<FetchFunction>(async () => Promise.resolve(new Response(body)))
  client = new RqliteClient({ host: "localhost:4001", clusterDiscovery: false, fetch: fetchMock })
})

describe("queued writes", () => {
  it.each([{ queue: true }, { queue: true, wait: true }] as const)(
    "return the exact sequence number with %o",
    async (options) => {
      expect(await client.execute(SQL, undefined, options)).toEqual({ ok: true, value: QUEUED })
      expect(await client.executeBatch([SQL, SQL], options)).toEqual({ ok: true, value: QUEUED })
    }
  )

  it("keep a sequence number within the safe integer range as a string", async () => {
    body = '{"results":[],"sequence_number":7}'

    expect(await client.execute(SQL, [], { queue: true })).toEqual({
      ok: true,
      value: { queued: true, sequenceNumber: "7" }
    })
  })

  it("return a QueryError for a top-level error", async () => {
    body = '{"results":[],"error":"queue closed"}'

    const result = await client.execute(SQL, [], { queue: true })

    expect(!result.ok && result.error).toBeInstanceOf(QueryError)
    expect(result).toMatchObject({ error: { message: "queue closed", outcomeUnknown: true } })
  })

  it.each(["{}", "null", "[]", '{"results":[],"sequence_number":"7"}'])(
    "return an error for a reply without a sequence number: %s",
    async (reply) => {
      body = reply

      expect(await client.execute(SQL, [], { queue: true })).toMatchObject({
        ok: false,
        error: { message: "missing sequence number in queued response" }
      })
    }
  )

  it.each([true, false])("refuse transaction, sending nothing (wait: %s)", async (wait) => {
    const options = { queue: true, transaction: true, wait } as const

    for (const result of [
      await client.execute(SQL, [], options),
      await client.executeBatch([SQL, SQL], options)
    ]) {
      expect(!result.ok && result.error).toBeInstanceOf(QueryError)
      expect(result).toMatchObject({
        error: { message: "a queued write cannot be a transaction", outcomeUnknown: false }
      })
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("are typed by the queue option", () => {
    const options: ExecuteOptions = {}
    const call = {
      queued: async () => client.execute(SQL, [], { queue: true }),
      applied: async () => client.execute(SQL, [], { transaction: true }),
      either: async () => client.execute(SQL, [], options),
      batch: async () => client.executeBatch([SQL], { queue: true })
    }
    type Value<K extends keyof typeof call> = Extract<
      Awaited<ReturnType<(typeof call)[K]>>,
      { ok: true }
    >["value"]

    expectTypeOf<Value<"queued">>().toEqualTypeOf<QueuedResult>()
    expectTypeOf<Value<"applied">>().toEqualTypeOf<ExecuteResult>()
    expectTypeOf<Value<"either">>().toEqualTypeOf<ExecuteResult | QueuedResult>()
    expectTypeOf<Value<"batch">>().toEqualTypeOf<QueuedResult>()
  })
})

describe("the mock client", () => {
  it("answers a queued write as queued, whatever setExecuteResult holds", async () => {
    const mock = createMockClient()
    mock.setExecuteResult({ lastInsertId: 3, rowsAffected: 2 })
    const queued = { ok: true, value: { queued: true, sequenceNumber: "1" } }

    expect(await mock.client.execute(SQL, [], { queue: true })).toEqual(queued)
    expect(await mock.client.executeBatch([SQL, SQL], { queue: true })).toEqual(queued)
    expect(await mock.client.executeBatch([SQL])).toEqual({
      ok: true,
      value: [{ lastInsertId: 3, rowsAffected: 2 }]
    })
  })
})
