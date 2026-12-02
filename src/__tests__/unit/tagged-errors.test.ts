import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import {
  AuthenticationError,
  ConfigError,
  ConnectionError,
  QueryError,
  type RqliteClientError,
  RqliteError,
  type RqliteErrorTag
} from "../../errors"
import type { Result } from "../../result"
import type { Statement } from "../../types"

// qualithm/pm#4886: errors are matched by tag too, so a second copy of the package still narrows.

/** An error from another copy of the package: the same shape, but not an instance of ours. */
function foreign(tag: string): Error & { tag: string } {
  return Object.assign(new Error("from another copy"), { tag })
}

describe("isError by tag", () => {
  const classes = [
    ["ConnectionError", ConnectionError],
    ["QueryError", QueryError],
    ["AuthenticationError", AuthenticationError],
    ["ConfigError", ConfigError]
  ] as const

  for (const [tag, cls] of classes) {
    it(`${tag}.isError matches a tagged object that isn't an instance`, () => {
      const value = foreign(tag)
      expect(value instanceof cls).toBe(false)
      expect(cls.isError(value)).toBe(true)
    })

    it(`${tag}.isError rejects another class's tag`, () => {
      expect(cls.isError(foreign(tag === "QueryError" ? "ConnectionError" : "QueryError"))).toBe(
        false
      )
    })

    it(`RqliteError.isError accepts the ${tag} tag`, () => {
      expect(RqliteError.isError(foreign(tag))).toBe(true)
    })
  }

  it("RqliteError.isError accepts its own tag", () => {
    expect(RqliteError.isError(foreign("RqliteError"))).toBe(true)
  })

  it("rejects unknown tags and untagged values", () => {
    expect(RqliteError.isError(foreign("OtherError"))).toBe(false)
    expect(RqliteError.isError({})).toBe(false)
    expect(ConnectionError.isError(null)).toBe(false)
    expect(QueryError.isError("QueryError")).toBe(false)
  })
})

describe("RqliteClientError", () => {
  it("narrows on switch (error.tag)", () => {
    const describe = (error: RqliteClientError): string => {
      switch (error.tag) {
        case "ConnectionError":
          expectTypeOf(error).toEqualTypeOf<ConnectionError>()
          return `connection ${error.url ?? ""}`
        case "QueryError":
          expectTypeOf(error).toEqualTypeOf<QueryError>()
          return `query ${String(error.statementIndex)}`
        case "AuthenticationError":
          expectTypeOf(error).toEqualTypeOf<AuthenticationError>()
          return "auth"
      }
    }
    expect(describe(new ConnectionError("x", { url: "u" }))).toBe("connection u")
    expect(describe(new QueryError("x", { statementIndex: 2 }))).toBe("query 2")
    expect(describe(new AuthenticationError("x"))).toBe("auth")
  })

  it("is what public methods return", () => {
    type ErrorOf<M extends (...args: never[]) => Promise<Result<unknown, unknown>>> =
      Awaited<ReturnType<M>> extends Result<unknown, infer E> ? E : never
    expectTypeOf<ErrorOf<RqliteClient["query"]>>().toEqualTypeOf<RqliteClientError>()
    expectTypeOf<ErrorOf<RqliteClient["executeBatch"]>>().toEqualTypeOf<RqliteClientError>()
    expectTypeOf<ErrorOf<RqliteClient["status"]>>().toEqualTypeOf<RqliteClientError>()
    expectTypeOf<RqliteError["tag"]>().toEqualTypeOf<RqliteErrorTag>()
  })
})

describe("statementIndex", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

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

  const client = (): RqliteClient =>
    new RqliteClient({ host: "localhost:4001", clusterDiscovery: false })

  const failingSecond = { results: [{ rows_affected: 1 }, { error: "no such table: t" }] }
  const statements: Statement[] = [["INSERT INTO a VALUES(1)"], ["SELECT * FROM t"]]

  const calls: [string, (c: RqliteClient) => Promise<Result<unknown, RqliteClientError>>][] = [
    ["executeBatch", async (c) => c.executeBatch(statements)],
    ["queryBatch", async (c) => c.queryBatch(statements)],
    ["requestBatch", async (c) => c.requestBatch(statements)]
  ]

  for (const [name, call] of calls) {
    it(`names the failing statement in ${name}`, async () => {
      respond(failingSecond)

      const result = await call(client())

      expect(result.ok).toBe(false)
      if (!result.ok && result.error.tag === "QueryError") {
        expect(result.error.statementIndex).toBe(1)
        expect(result.error.message).toBe("no such table: t")
      } else {
        expect.unreachable()
      }
    })
  }

  it("is undefined for an error that isn't per statement", () => {
    expect(new QueryError("x").statementIndex).toBeUndefined()
  })
})
