/**
 * Test helpers for code that uses Rqlite Client, exported at
 * `@qualithm/rqlite-client/testing`.
 *
 * @example
 * ```ts
 * import { createMockClient, testFixtures } from "@qualithm/rqlite-client/testing"
 *
 * // Use mock client
 * const mock = createMockClient()
 * mock.setQueryResult({ columns: ["id", "name"], types: ["integer", "text"], values: [[1, "Alice"]], time: 0.001 })
 * const result = await mock.client.query("SELECT * FROM users")
 * expect(result.ok).toBe(true)
 *
 * // Use test fixtures
 * expect(testFixtures.executeResult.lastInsertId).toBe(1)
 * ```
 *
 * @packageDocumentation
 */

import type { RqliteClientError } from "../errors.js"
import { ok, type Result } from "../result.js"
import type { ClusterNode, ExecuteResult, QueryResult, ReadyResult, SqlParam } from "../types.js"

// ============================================================================
// Mock Client
// ============================================================================

/**
 * A recorded call to the mock client.
 */
export type MockClientCall = {
  /** The method that was called. */
  method: string
  /** The SQL statement, if applicable. */
  sql?: string
  /** The parameters passed, if applicable. */
  params?: SqlParam[]
}

/**
 * A mock rqlite client for testing.
 *
 * Provides a controllable stand-in for `RqliteClient` that records calls
 * and returns configurable results without making HTTP requests.
 */
export type MockRqliteClient = {
  /** The mock client instance with the same method signatures as `RqliteClient`. */
  client: {
    /** Record the call and return the execute result or error that was set. */
    execute: (sql: string, params?: SqlParam[]) => Promise<Result<ExecuteResult, RqliteClientError>>
    /** Record the call and return the query result or error that was set. */
    query: (sql: string, params?: SqlParam[]) => Promise<Result<QueryResult, RqliteClientError>>
    /** Record the call and return the status result or error that was set. */
    status: () => Promise<Result<Record<string, unknown>, RqliteClientError>>
    /** Record the call and return the ready result or error that was set. */
    ready: () => Promise<Result<ReadyResult, RqliteClientError>>
    /** Record the call and return the nodes result or error that was set. */
    nodes: () => Promise<Result<ClusterNode[], RqliteClientError>>
  }
  /** Recorded calls to the mock client. */
  calls: MockClientCall[]
  /** Clear recorded calls. */
  clear: () => void
  /** Set the result returned by `execute()`. */
  setExecuteResult: (result: ExecuteResult) => void
  /** Set the result returned by `query()`. */
  setQueryResult: (result: QueryResult) => void
  /** Set the result returned by `status()`. */
  setStatusResult: (result: Record<string, unknown>) => void
  /** Set the result returned by `ready()`. */
  setReadyResult: (result: ReadyResult) => void
  /** Set the result returned by `nodes()`. */
  setNodesResult: (result: ClusterNode[]) => void
  /** Set an error result to be returned by all methods. */
  setError: (error: Result<never, RqliteClientError>) => void
  /** Clear any error override so methods return their configured results. */
  clearError: () => void
}

/**
 * Create a mock rqlite client that records calls and returns configurable results.
 *
 * @example
 * ```ts
 * const mock = createMockClient()
 * mock.setQueryResult({
 *   columns: ["id", "name"],
 *   types: ["integer", "text"],
 *   values: [[1, "Alice"]],
 *   time: 0.001,
 * })
 * const result = await mock.client.query("SELECT * FROM users")
 * expect(result.ok).toBe(true)
 * expect(mock.calls).toHaveLength(1)
 * ```
 */
export function createMockClient(): MockRqliteClient {
  const calls: MockClientCall[] = []

  let executeResult: Result<ExecuteResult, RqliteClientError> = ok(testFixtures.executeResult)
  let queryResult: Result<QueryResult, RqliteClientError> = ok(testFixtures.queryResult)
  let statusResult: Result<Record<string, unknown>, RqliteClientError> = ok({ store: {} })
  let readyResult: Result<ReadyResult, RqliteClientError> = ok({ ready: true, isLeader: true })
  let nodesResult: Result<ClusterNode[], RqliteClientError> = ok([testFixtures.clusterNode])
  let errorOverride: Result<never, RqliteClientError> | undefined

  return {
    client: {
      // eslint-disable-next-line @typescript-eslint/require-await
      async execute(sql: string, params?: SqlParam[]) {
        calls.push({ method: "execute", sql, params })
        return errorOverride ?? fresh(executeResult)
      },
      // eslint-disable-next-line @typescript-eslint/require-await
      async query(sql: string, params?: SqlParam[]) {
        calls.push({ method: "query", sql, params })
        return errorOverride ?? fresh(queryResult)
      },
      // eslint-disable-next-line @typescript-eslint/require-await
      async status() {
        calls.push({ method: "status" })
        return errorOverride ?? fresh(statusResult)
      },
      // eslint-disable-next-line @typescript-eslint/require-await
      async ready() {
        calls.push({ method: "ready" })
        return errorOverride ?? fresh(readyResult)
      },
      // eslint-disable-next-line @typescript-eslint/require-await
      async nodes() {
        calls.push({ method: "nodes" })
        return errorOverride ?? fresh(nodesResult)
      }
    },
    calls,
    clear() {
      calls.length = 0
    },
    setExecuteResult(result: ExecuteResult) {
      executeResult = ok(structuredClone(result))
    },
    setQueryResult(result: QueryResult) {
      queryResult = ok(structuredClone(result))
    },
    setStatusResult(result: Record<string, unknown>) {
      statusResult = ok(structuredClone(result))
    },
    setReadyResult(result: ReadyResult) {
      readyResult = ok(structuredClone(result))
    },
    setNodesResult(result: ClusterNode[]) {
      nodesResult = ok(structuredClone(result))
    },
    setError(error: Result<never, RqliteClientError>) {
      errorOverride = error
    },
    clearError() {
      errorOverride = undefined
    }
  }
}

/** A fresh copy of a stored success, so a caller's mutation never reaches the next call. */
function fresh<T>(result: Result<T, RqliteClientError>): Result<T, RqliteClientError> {
  return result.ok ? ok(structuredClone(result.value)) : result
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
