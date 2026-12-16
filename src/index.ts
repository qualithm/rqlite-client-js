/**
 * Native rqlite client for JavaScript and TypeScript runtimes.
 *
 * @packageDocumentation
 */

// Rows
export type { DuplicateColumns, ToRowsOptions } from "./result.js"
export { toRows, toRowsPaginated } from "./result.js"

// Errors
export type {
  ConnectionStopReason,
  RqliteClientError,
  RqliteErrorTag,
  StatementOutcome
} from "./errors.js"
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
  AppliedExecuteOptions,
  CallOptions,
  ClusterNode,
  ConsistencyLevel,
  ExecuteBatchMethod,
  ExecuteMethod,
  ExecuteOptions,
  ExecuteResult,
  FetchFunction,
  FreshnessOptions,
  KeysetPaginationOptions,
  NodesOptions,
  OffsetPaginationOptions,
  PageResult,
  PaginationOptions,
  QueryOptions,
  QueryResult,
  QueuedExecuteOptions,
  QueuedResult,
  RawCallOptions,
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
