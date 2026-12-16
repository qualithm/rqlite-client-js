import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import {
  AuthenticationError,
  ConnectionError,
  QueryError,
  type RqliteClientError
} from "../../errors"
import type { Result } from "../../result"
import { settle } from "../settle"

// qualithm/pm#5319: errors carry the HTTP status, the cause and SQLite's result codes.

function respond(make: () => Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => Promise.resolve(make()))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function createClient(extra: { timeoutMs?: number; maxRedirects?: number } = {}): RqliteClient {
  return new RqliteClient({
    host: "localhost:4001",
    clusterDiscovery: false,
    redirectHosts: ["localhost:4003"],
    maxRetries: 0,
    ...extra
  })
}

const UNIQUE = {
  error_v2: {
    message: "UNIQUE constraint failed: users.email",
    sqlite: { code: 19, extended_code: 2067 }
  }
}

describe("error detail", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([400, 500, 503])(
    "exposes HTTP %i as a numeric status, body kept out of message",
    async (status) => {
      respond(() => new Response("secret body text", { status }))

      const result = await settle(createClient().query("SELECT 1"))

      expect(!result.ok && result.error).toBeInstanceOf(ConnectionError)
      const error = result.ok ? undefined : (result.error as ConnectionError)
      expect(error?.status).toBe(status)
      expect(error?.message).not.toContain("secret body text")
      expect(error?.body).toBe("secret body text")
    }
  )

  it("keeps the parse error as the cause of a malformed body", async () => {
    respond(() => new Response("{not json"))

    const result = await settle(createClient().query("SELECT 1"))

    expect(!result.ok && result.error.message).toBe("failed to parse response as JSON")
    expect(!result.ok && result.error.cause).toBeInstanceOf(SyntaxError)
  })

  it("reports a body read cut off by the timeout as a timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"results":['))
            init?.signal?.addEventListener("abort", () => {
              controller.error(new DOMException("signal is aborted", "AbortError"))
            })
          }
        })
        return Promise.resolve(new Response(body))
      })
    )

    const result = await settle(createClient({ timeoutMs: 20 }).query("SELECT 1"))

    expect(!result.ok && result.error.message).toBe("request timed out")
    expect(!result.ok && ConnectionError.isError(result.error) && result.error.reason).toBe(
      "timeout"
    )
  })

  it("names the last Location and the count when redirects run out", async () => {
    const fetchMock = respond(
      () =>
        new Response(null, { status: 307, headers: { Location: "http://localhost:4003/db/query" } })
    )

    const result = await settle(createClient({ maxRedirects: 2 }).query("SELECT 1"))

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(!result.ok && result.error.message).toBe(
      "too many redirects: 3, last to http://localhost:4003/db/query"
    )
  })

  it.each([
    ["execute", async (c: RqliteClient) => c.execute("INSERT INTO users(email) VALUES('a')")],
    ["query", async (c: RqliteClient) => c.query("SELECT 1")],
    [
      "requestBatch",
      async (c: RqliteClient) => c.requestBatch([["INSERT INTO users(email) VALUES('a')"]])
    ]
  ])("reads SQLite codes from error_v2 in %s", async (_name, call) => {
    respond(() => new Response(JSON.stringify({ results: [UNIQUE] })))

    const result: Result<unknown, RqliteClientError> = await settle<unknown>(call(createClient()))

    expect(result.ok).toBe(false)
    const error = result.ok ? undefined : (result.error as QueryError)
    expect(error).toBeInstanceOf(QueryError)
    expect(error?.message).toBe("UNIQUE constraint failed: users.email")
    expect(error?.code).toBe(19)
    expect(error?.extendedCode).toBe(2067)
    expect(error?.isConstraintViolation()).toBe(true)
    expect(error?.statementIndex).toBe(0)
  })

  it("prefers error_v2 over error when both are present", async () => {
    respond(
      () =>
        new Response(
          JSON.stringify({ results: [{ error: "old text", error_v2: { message: "new text" } }] })
        )
    )

    const result = await settle(createClient().query("SELECT 1"))

    expect(!result.ok && result.error.message).toBe("new text")
  })

  it("treats error_v2 without a message as a failure", async () => {
    respond(
      () => new Response(JSON.stringify({ results: [{ error_v2: { sqlite: { code: 1 } } }] }))
    )

    const result = await settle(createClient().query("SELECT 1"))

    expect(!result.ok && result.error.message).toBe("statement failed")
    expect(!result.ok && (result.error as QueryError).isConstraintViolation()).toBe(false)
  })

  it("treats an error_v2 that isn't an object as a failure", async () => {
    respond(
      () => new Response(JSON.stringify({ results: [{ error_v2: "UNIQUE constraint failed" }] }))
    )

    const result = await settle(createClient().execute("INSERT INTO users(email) VALUES('a')"))

    expect(!result.ok && result.error).toBeInstanceOf(QueryError)
    expect(!result.ok && result.error.message).toBe("UNIQUE constraint failed")
  })

  it("reports an error response whose body read is cut off by the timeout as a timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              controller.error(new DOMException("signal is aborted", "AbortError"))
            })
          }
        })
        return Promise.resolve(new Response(body, { status: 503 }))
      })
    )

    const result = await settle(createClient({ timeoutMs: 20 }).query("SELECT 1"))

    expect(!result.ok && result.error.message).toBe("request timed out")
    expect(!result.ok && ConnectionError.isError(result.error) && result.error.reason).toBe(
      "timeout"
    )
  })

  it("reads a constraint from the extended code alone", () => {
    expect(new QueryError("x", { extendedCode: 1555 }).isConstraintViolation()).toBe(true)
    expect(new QueryError("x", { extendedCode: 2 }).isConstraintViolation()).toBe(false)
    expect(new QueryError("x").isConstraintViolation()).toBe(false)
  })

  it("narrows the public error union exhaustively by tag", () => {
    function label(error: RqliteClientError): string {
      switch (error.tag) {
        case "ConnectionError":
          return `connection ${String(error.status)}`
        case "QueryError":
          return `query ${String(error.code)}`
        case "AuthenticationError":
          return "auth"
        default: {
          const unhandled: never = error
          return unhandled
        }
      }
    }

    function missingCase(error: RqliteClientError): string {
      // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- the missing case is the point
      switch (error.tag) {
        case "ConnectionError":
        case "QueryError":
          return "handled"
        default: {
          // @ts-expect-error AuthenticationError is left unhandled
          const unhandled: never = error
          return unhandled
        }
      }
    }

    expect(label(new AuthenticationError("unauthorized"))).toBe("auth")
    expect(label(new QueryError("x", { code: 19 }))).toBe("query 19")
    expect(missingCase(new QueryError("x"))).toBe("handled")
  })
})
