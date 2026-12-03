/**
 * Native rqlite client for JavaScript and TypeScript runtimes.
 *
 * @packageDocumentation
 */

// Result
export type { DuplicateColumns, Err, Ok, Result, ToRowsOptions } from "./result.js"
export { err, isErr, isOk, ok, toRows, toRowsPaginated } from "./result.js"

// Errors
export type { ConnectionStopReason, RqliteClientError, RqliteErrorTag } from "./errors.js"
export {
  AuthenticationError,
  BatchError,
  ConfigError,
  ConnectionError,
  DuplicateColumnError,
  QueryError,
  RqliteError
} from "./errors.js"

// Parameters
export { real, SqlReal } from "./real.js"

// Client
export { createRqliteClient, RqliteClient } from "./client.js"

// Types
export type {
  CallOptions,
  ClusterNode,
  ConsistencyLevel,
  ExecuteOptions,
  ExecuteResult,
  FetchFunction,
  FreshnessOptions,
  NodesOptions,
  PageResult,
  PaginationOptions,
  QueryOptions,
  QueryResult,
  ReadOptions,
  ReadyOptions,
  ReadyResult,
  RequestBatchOptions,
  RequestResult,
  ReturnedRows,
  RqliteAuth,
  RqliteAuthProvider,
  RqliteClientLike,
  RqliteConfig,
  RqliteLogger,
  SqlParam,
  SqlStatement,
  SqlValue,
  Statement,
  TaggedExecuteResult,
  TaggedQueryResult
} from "./types.js"

/** A shape the docs cannot include, because it is not exported. */
type ScratchHidden = { value: number }

/**
 * Reads a value through a type left unexported.
 *
 * @param input - the hidden shape
 * @returns its value
 */
export function scratchRead(input: ScratchHidden): number {
  return input.value
}
