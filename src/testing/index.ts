/**
 * Test helpers for code that uses Rqlite Client, exported at
 * `@qualithm/rqlite-client/testing`.
 *
 * @example
 * ```ts
 * import { createMockClient, testFixtures } from "@qualithm/rqlite-client/testing"
 *
 * // Use the mock client wherever an RqliteClientLike is expected
 * const mock = createMockClient()
 * mock.setQueryResult({ columns: ["id", "name"], types: ["integer", "text"], values: [[1, "Alice"]], time: 0.001 })
 * const result = await mock.client.query("SELECT * FROM users")
 * expect(result.values).toEqual([[1, "Alice"]])
 *
 * // Use test fixtures
 * expect(testFixtures.executeResult.lastInsertId).toBe(1)
 * ```
 *
 * @packageDocumentation
 */

import type { RqliteClientError } from "../errors.js"
import type {
  ClusterNode,
  ExecuteBatchMethod,
  ExecuteMethod,
  ExecuteOptions,
  ExecuteResult,
  QueryResult,
  QueuedResult,
  RawCallOptions,
  ReadyResult,
  RequestResult,
  RqliteClientLike,
  SqlParam,
  Statement
} from "../types.js"

// ============================================================================
// Mock Client
// ============================================================================

/** What each mock method resolves to. `queryPaginated` pages the one result it gets. */
export type MockResults = {
  get: unknown
  post: unknown
  execute: ExecuteResult | QueuedResult
  executeBatch: ExecuteResult[] | QueuedResult
  query: QueryResult
  queryBatch: QueryResult[]
  queryPaginated: QueryResult
  requestBatch: RequestResult[]
  status: Record<string, unknown>
  serverVersion: string | undefined
  ready: ReadyResult
  isLeader: boolean
  nodes: ClusterNode[]
}

/** A mock method that can be recorded and scripted. */
export type MockMethod = keyof MockResults

/**
 * A recorded call to the mock client.
 */
export type MockClientCall = {
  /** The method that was called. */
  method: MockMethod | "destroy"
  /** The SQL statement, for `execute`, `query` and `queryPaginated`. */
  sql?: string
  /** The parameters passed, for `execute`, `query` and `queryPaginated`. */
  params?: SqlParam[]
  /** The statements passed, for the batch methods. */
  statements?: Statement[]
  /** The node path, for `get` and `post`. */
  path?: string
  /** The body, for `post`. */
  body?: unknown
  /** The abort signal passed to `get` or `post`, if any. */
  signal?: AbortSignal
  /** The options passed, or the query parameters for `get` and `post`, if any. */
  options?: unknown
  /** The call options passed to `get` or `post`, if any. */
  callOptions?: RawCallOptions
}

/**
 * Produces a method's result from the call and its 1-based number among that method's calls, so a
 * test can script a sequence such as "fail twice, then succeed". Throw to make the call fail.
 */
export type MockResponder<M extends MockMethod> = (
  call: MockClientCall,
  n: number
) => MockResults[M] | Promise<MockResults[M]>

/**
 * A mock rqlite client for testing.
 *
 * Provides a stand-in for `RqliteClient` that records calls and returns configurable results
 * without making HTTP requests.
 */
export type MockRqliteClient = {
  /** The mock client: every public `RqliteClient` member, checked against `RqliteClientLike`. */
  client: RqliteClientLike
  /** Recorded calls to the mock client, with their options. */
  calls: MockClientCall[]
  /** Clear recorded calls and per-method call counts. */
  clear: () => void
  /** Script a method: the responder decides each call's result. Replaces any earlier one. */
  on: <M extends MockMethod>(method: M, responder: MockResponder<M>) => void
  /** Set the result returned by `execute()`, except for a queued write. */
  setExecuteResult: (result: ExecuteResult) => void
  /** Set the result returned by `query()`. */
  setQueryResult: (result: QueryResult) => void
  /** Set the result returned by `status()`. */
  setStatusResult: (result: Record<string, unknown>) => void
  /** Set the result returned by `ready()`. */
  setReadyResult: (result: ReadyResult) => void
  /** Set the result returned by `nodes()`. */
  setNodesResult: (result: ClusterNode[]) => void
  /** Set an error for every method to throw, ahead of any responder. */
  setError: (error: RqliteClientError) => void
  /** Clear any error override so methods return their configured results. */
  clearError: () => void
}

/**
 * Create a mock rqlite client that records calls and returns configurable results.
 *
 * @example
 * ```ts
 * const mock = createMockClient()
 * mock.on("query", (_call, n) => {
 *   if (n <= 2) {
 *     throw new ConnectionError("network error")
 *   }
 *   return testFixtures.queryResult
 * })
 * await mock.client.query("SELECT 1", undefined, { level: "strong" })
 * expect(mock.calls[0]?.options).toEqual({ level: "strong" })
 * ```
 */
export function createMockClient(): MockRqliteClient {
  const calls: MockClientCall[] = []
  const counts = new Map<MockMethod, number>()
  const responders = new Map<MockMethod, MockResponder<MockMethod>>()
  let destroyed = false
  let errorOverride: RqliteClientError | undefined

  const results: { [M in MockMethod]: MockResponder<M> } = {
    get: () => ({}),
    post: () => ({}),
    execute: applied(testFixtures.executeResult),
    // As in the real client, the batch and paginated reads fall back to what `execute` and `query`
    // are set or scripted to return.
    executeBatch: async (call, n) => {
      const result = await single("execute", call, n)
      return "queued" in result ? result : perStatement(call, result)
    },
    query: () => testFixtures.queryResult,
    queryBatch: async (call, n) => perStatement(call, await single("query", call, n)),
    queryPaginated: async (call, n) => single("query", call, n),
    requestBatch: (call) =>
      (call.statements ?? []).map(
        (): RequestResult => ({ type: "execute", ...testFixtures.executeResult })
      ),
    status: () => ({ store: {} }),
    serverVersion: () => undefined,
    ready: () => ({ ready: true, url: "http://localhost:4001" }),
    isLeader: () => true,
    nodes: () => [testFixtures.clusterNode]
  }

  /** The result `execute` or `query` would give, from its responder or its set result. */
  async function single<M extends "execute" | "query">(
    method: M,
    call: MockClientCall,
    n: number
  ): Promise<MockResults[M]> {
    const responder = (responders.get(method) ?? results[method]) as MockResponder<M>
    return responder(call, n)
  }

  async function respond<M extends MockMethod>(
    method: M,
    call: Omit<MockClientCall, "method">
  ): Promise<MockResults[M]> {
    const recorded = record(method, call)
    calls.push(recorded)
    const n = (counts.get(method) ?? 0) + 1
    counts.set(method, n)
    if (errorOverride !== undefined) {
      throw errorOverride
    }
    const responder = (responders.get(method) ?? results[method]) as MockResponder<M>
    // A fresh copy, so a caller's mutation never reaches the next call.
    return structuredClone(await responder(recorded, n))
  }

  /** Set a fixed success for a method, kept as a private copy. */
  function fixed(method: MockMethod, value: unknown): void {
    const copy = structuredClone(value)
    responders.delete(method)
    ;(results as Record<MockMethod, MockResponder<MockMethod>>)[method] = () => copy
  }

  const client = {
    get destroyed(): boolean {
      return destroyed
    },
    destroy(): void {
      destroyed = true
      calls.push({ method: "destroy" })
    },
    async get<T>(
      path: string,
      params?: Record<string, string>,
      signal?: AbortSignal,
      callOptions?: RawCallOptions
    ) {
      return respond("get", { path, options: params, signal, callOptions }) as Promise<T>
    },
    async post<T>(
      path: string,
      body: unknown,
      params?: Record<string, string>,
      signal?: AbortSignal,
      callOptions?: RawCallOptions
    ) {
      return respond("post", { path, body, options: params, signal, callOptions }) as Promise<T>
    },
    execute: (async (sql: string, params?: SqlParam[], options?: ExecuteOptions) =>
      respond("execute", { sql, params, options })) as ExecuteMethod,
    executeBatch: (async (statements: Statement[], options?: ExecuteOptions) =>
      respond("executeBatch", { statements, options })) as ExecuteBatchMethod,
    async query(sql, params, options) {
      return respond("query", { sql, params, options })
    },
    async queryBatch(statements, options) {
      return respond("queryBatch", { statements, options })
    },
    async *queryPaginated(sql, params, options) {
      const result = await respond("queryPaginated", { sql, params, options })
      const pageSize = options?.pageSize ?? 100
      const { columns, types, values, time } = result
      let offset = options?.mode === "keyset" ? 0 : (options?.offset ?? 0)
      for (;;) {
        const page = values.slice(offset, offset + pageSize)
        const hasMore = offset + pageSize < values.length
        yield { rows: { columns, types, values: page, time }, offset, hasMore, pageSize }
        if (!hasMore) {
          return
        }
        offset += pageSize
      }
    },
    async requestBatch(statements, options) {
      return respond("requestBatch", { statements, options })
    },
    async status() {
      return respond("status", {})
    },
    async serverVersion() {
      return respond("serverVersion", {})
    },
    async ready(options) {
      return respond("ready", { options })
    },
    async isLeader(options) {
      return respond("isLeader", { options })
    },
    async nodes(options) {
      return respond("nodes", { options })
    }
  } satisfies RqliteClientLike

  return {
    client,
    calls,
    clear() {
      calls.length = 0
      counts.clear()
    },
    on(method, responder) {
      responders.set(method, responder)
    },
    setExecuteResult(result: ExecuteResult) {
      responders.delete("execute")
      results.execute = applied(structuredClone(result))
    },
    setQueryResult(result: QueryResult) {
      fixed("query", result)
    },
    setStatusResult(result: Record<string, unknown>) {
      fixed("status", result)
    },
    setReadyResult(result: ReadyResult) {
      fixed("ready", result)
    },
    setNodesResult(result: ClusterNode[]) {
      fixed("nodes", result)
    },
    setError(error: RqliteClientError) {
      errorOverride = error
    },
    clearError() {
      errorOverride = undefined
    }
  }
}

/**
 * Record a call with copies of its arrays and options, so a caller's later change never rewrites
 * history. Arguments that weren't passed are left out.
 */
function record(
  method: MockClientCall["method"],
  call: Omit<MockClientCall, "method">
): MockClientCall {
  const recorded: MockClientCall = { method }
  for (const [key, value] of Object.entries(call)) {
    if (value === undefined) {
      continue
    }
    ;(recorded as Record<string, unknown>)[key] = Array.isArray(value)
      ? [...(value as unknown[])]
      : isPlainObject(value)
        ? { ...value }
        : value
  }
  return recorded
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false
  }
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Answer a queued write as queued, and any other with `result`. */
function applied(result: ExecuteResult): MockResponder<"execute"> {
  return (call) =>
    (call.options as ExecuteOptions | undefined)?.queue === true
      ? { queued: true, sequenceNumber: "1" }
      : result
}

/** One copy of a single statement's result per statement in a batch call. */
function perStatement<T>(call: MockClientCall, result: T): T[] {
  return (call.statements ?? []).map(() => result)
}

/** Freeze a value and everything it holds. */
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const item of Object.values(value)) {
      deepFreeze(item)
    }
  }
  return value
}

// ============================================================================
// Test Fixtures
// ============================================================================

/** The shape of {@link testFixtures}. */
export type TestFixtures = {
  /** A typical execute result for a single INSERT. */
  readonly executeResult: ExecuteResult
  /** A typical query result with columns and rows. */
  readonly queryResult: QueryResult
  /** An empty query result (no rows matched). */
  readonly emptyQueryResult: QueryResult
  /** A typical cluster node entry. */
  readonly clusterNode: ClusterNode
}

/**
 * Common test fixtures for rqlite responses. Frozen: copy one before changing it.
 */
export const testFixtures: TestFixtures = deepFreeze({
  /** A typical execute result for a single INSERT. */
  executeResult: {
    lastInsertId: 1,
    rowsAffected: 1,
    time: 0.001
  } satisfies ExecuteResult,

  /** A typical query result with columns and rows. */
  queryResult: {
    columns: ["id", "name", "email"],
    types: ["integer", "text", "text"],
    values: [
      [1, "Alice", "alice@example.com"],
      [2, "Bob", "bob@example.com"]
    ],
    time: 0.002
  } satisfies QueryResult,

  /** An empty query result (no rows matched). */
  emptyQueryResult: {
    columns: ["id", "name"],
    types: ["integer", "text"],
    values: [],
    time: 0.001
  } satisfies QueryResult,

  /** A typical cluster node entry. */
  clusterNode: {
    id: "node-1",
    apiAddr: "http://localhost:4001",
    addr: "localhost:4002",
    voter: true,
    leader: true,
    reachable: true
  } satisfies ClusterNode
})
