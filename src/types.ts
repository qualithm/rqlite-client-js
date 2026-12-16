/**
 * Core type definitions for the rqlite client.
 */

import type { RqliteClientError } from "./errors.js"
import type { SqlReal } from "./real.js"
import type { Result } from "./result.js"

// =============================================================================
// Consistency & Freshness
// =============================================================================

/**
 * How current a read must be, from cheapest to dearest:
 *
 * - `"none"`: the node reads its own copy at once, which may be behind. Bound how far with
 *   {@link FreshnessOptions}.
 * - `"weak"`: the leader reads its own copy. rqlite's default. Right after a leader change, a read
 *   can briefly miss the newest writes.
 * - `"linearizable"`: the leader first confirms with a quorum that it still leads, so the read sees
 *   every write acknowledged before it. Use this to read your own writes: one round trip between
 *   nodes, and nothing added to the Raft log.
 * - `"strong"`: the read itself goes through the Raft log, so every read costs a log write on a
 *   quorum. The same guarantee as `"linearizable"` at a much higher cost.
 *
 * `"auto"` lets the node choose: `"none"` on a read-only (non-voting) node, `"weak"` on any other.
 */
export type ConsistencyLevel = "none" | "weak" | "linearizable" | "strong" | "auto"

/**
 * Bounds on how stale a read may be. They apply to a `none` read, and to an `auto` read that a
 * read-only node serves. A follower that fails them answers with rqlite's
 * `stale read` error; the leader ignores both and always serves the read.
 */
export type FreshnessOptions = {
  /**
   * The window (e.g. `"1s"`, `"500ms"`, `"5m"`): the node must have heard from the leader within
   * it. A node that hears heartbeats can still be behind on applying the log.
   */
  freshness: string
  /**
   * Also require the node to have received the leader's log entries within the window, and to
   * have applied them up to the leader's commit index.
   */
  freshnessStrict?: boolean
}

// =============================================================================
// Configuration
// =============================================================================

/** Authentication credentials for rqlite. */
export type RqliteAuth = {
  /** Username for basic authentication. */
  username: string
  /** Password for basic authentication. */
  password: string
}

/**
 * Resolves rqlite credentials on demand.
 *
 * Supply this instead of static `auth` when the credential rotates, so a new
 * value is adopted without reconstructing the client. The result is cached and
 * re-resolved only when the server rejects a request with HTTP 401. A provider that throws or
 * rejects fails the call with `AuthenticationError("credential provider failed")`, its error as the
 * `cause`, with no retry.
 */
export type RqliteAuthProvider = () => RqliteAuth | Promise<RqliteAuth>

/** Configuration for the rqlite client. */
export type RqliteConfig = {
  /** Host and port of the primary rqlite node (e.g. `"localhost:4001"`). */
  host: string
  /**
   * Additional seed hosts to use for cluster bootstrapping (e.g. `["localhost:4003", "localhost:4005"]`).
   *
   * Combined with `host` to form the initial peer pool. Used when the primary host is
   * unreachable — the client will try each seed in order before giving up. Seeds are
   * used for failover whether or not `clusterDiscovery` is on; discovery adds the peers
   * `/nodes` reports ahead of them and keeps the seeds.
   *
   * A peer that times out or can't be reached is passed over for a cool-down, one second at first
   * and doubling with each failure in a row up to 30 seconds, so later requests start on the next
   * peer instead of waiting on it again. Then one request probes it, and once it answers it takes its
   * usual place, `host` first. With every peer cooling down, they are all still tried.
   *
   * With `tls: true`, a seed with an explicit `http://` scheme throws a `ConfigError` at
   * construction, and a discovered peer advertising `http://` is skipped and reported to
   * `logger`.
   */
  hosts?: string[]
  /** Use HTTPS instead of HTTP. Defaults to `false`. */
  tls?: boolean
  /** Basic authentication credentials. */
  auth?: RqliteAuth
  /**
   * Callback resolving basic authentication credentials, for rotating secrets.
   *
   * Takes precedence over `auth` when both are set.
   */
  authProvider?: RqliteAuthProvider
  /**
   * Timeout of each attempt in milliseconds, unless the call gives its own. Defaults to `10000`. It
   * doesn't bound the whole call, which may retry or follow redirects: see `retryBudgetMs`, or pass
   * a `signal`.
   */
  timeoutMs?: number
  /**
   * Largest response body the client reads, in bytes. A larger body fails the request with
   * `ConnectionError("response too large")` before it is buffered in full. Defaults to 64 MiB.
   */
  maxResponseBytes?: number
  /** Default consistency level for reads. Unset, rqlite uses `weak`. */
  consistencyLevel?: ConsistencyLevel
  /** Default freshness options for stale reads, sent only when a read's level is `none` or `auto`. */
  freshness?: FreshnessOptions
  /**
   * Automatically follow leader redirects (HTTP 301/307). Defaults to `true`.
   *
   * A redirect carries the request's credentials and SQL, so the client follows one only to a
   * known node (same scheme, host and port): `host`, a `hosts` seed, a node a seed's `/nodes`
   * reported (before `peerFilter` runs), or a
   * host in `redirectHosts`. When the target is unknown and `clusterDiscovery` is on, the client
   * re-reads `/nodes` once and checks again; a target still unknown fails the request with
   * `ConnectionError("redirect to unknown host")` and is sent nothing.
   */
  followRedirects?: boolean
  /**
   * Extra hosts a leader redirect may go to, beyond `host`, `hosts` and discovered nodes. Each
   * entry is a `host:port`, a bare host (any port), or a domain suffix starting with `.` (for
   * example `".rqlite.svc.cluster.local"`: any host name under it on any port, never an IP
   * address). Use it when the leader's advertised address is reachable but not in `/nodes` from
   * the configured host, or with `clusterDiscovery: false` behind a Service.
   */
  redirectHosts?: string[]
  /**
   * Hosts a discovered `api_addr` must match to join the peer list or become a redirect target,
   * in the same form as `redirectHosts`. Unset, every discovered node with an allowed scheme
   * counts. A node that doesn't match is skipped and reported to `logger` as
   * `peer_skipped_host`.
   */
  peerHosts?: string[]
  /**
   * Maximum number of retries after a transient failure. Defaults to `3`; `0` turns every retry
   * off.
   *
   * A read is retried after a failed connection, a timeout, a cut-off response and an HTTP 502, 503
   * or 504. A write is retried only when it provably wasn't applied: the connection was never made,
   * or rqlite answered 503 "leader not found". Retries that wait for a leader don't count here;
   * `retryBudgetMs` bounds them.
   */
  maxRetries?: number
  /** Most leader redirects one call follows. They don't count as retries. Defaults to `5`. */
  maxRedirects?: number
  /**
   * Base delay in milliseconds for exponential backoff between retries, which grows to at most a
   * second. Defaults to `100`.
   */
  retryBaseDelayMs?: number
  /**
   * How long a call may spend on retries, in milliseconds, counted from its first failure. No retry
   * starts after it, and a retry's timeout is cut to what is left of it, so a call takes at most
   * about `timeoutMs + retryBudgetMs`, plus a `timeoutMs` for each redirect it followed first.
   * Defaults to the call's `timeoutMs`, and at least `5000`.
   */
  retryBudgetMs?: number
  /**
   * Enable cluster discovery via the `/nodes` endpoint. Defaults to `true`.
   *
   * When on, after a successful request the client refreshes its peer
   * list by calling `/nodes` in the background, and again every `discoveryRefreshMs`. It asks
   * `host` or a `hosts` seed, never a leader-redirect target; after a failover with every seed
   * down, the answering peer's reply can only drop or reorder nodes already known. On
   * later network failures the client rotates through all known peers rather than retrying a
   * single host.
   *
   * Behind a load balancer or Kubernetes Service, discovery sends failover to the node addresses
   * rqlite advertises, which may be in other regions. Set it to `false` to keep every request on
   * the Service, or use `peerFilter` to keep failover local. Seeds in `hosts` are still tried on
   * failover, so leave `hosts` empty to talk only to `host`.
   */
  clusterDiscovery?: boolean
  /**
   * How often, in milliseconds, a client with `clusterDiscovery` re-reads `/nodes` to pick up
   * nodes that joined or came back. A failed read is retried sooner, and a request that had to
   * fail over triggers one at once. Defaults to `60_000`.
   */
  discoveryRefreshMs?: number
  /**
   * Filter and order the peers `/nodes` reports before they join the failover rotation, for
   * example to keep failover within a region. It receives the reachable nodes' base URLs and
   * returns the ones to use, in order. The primary `host` stays first and the `hosts` seeds stay
   * last whatever it returns. An entry that isn't an absolute URL, or is `http` on a `tls` client,
   * is dropped and reported to `logger` as `peer_filter_rejected`; a filter that throws leaves the
   * discovered peers unfiltered (`peer_filter_failed`).
   */
  peerFilter?: (peers: string[]) => string[]
  /**
   * Custom `fetch` implementation to use for HTTP requests.
   *
   * Supply a pre-configured fetch function to enable mTLS or other advanced
   * transport options. When omitted, the global `fetch` is used.
   *
   * @example
   * ```ts
   * // Node.js with undici
   * import { Agent, fetch as undiciFetch } from "undici"
   * const agent = new Agent({ connect: { ca, cert, key } })
   * const client = createRqliteClient({
   *   host: "localhost:4001",
   *   tls: true,
   *   fetch: (input, init) => undiciFetch(input, { ...init, dispatcher: agent }),
   * })
   * ```
   */
  fetch?: FetchFunction
  /**
   * Logger for events the client reports without failing a request, such as a
   * discovered peer skipped because a `tls: true` client refuses its `http://` scheme.
   * When omitted, nothing is logged.
   */
  logger?: RqliteLogger
  /**
   * Decode integers outside `Number`'s safe range (beyond ±2^53 − 1) as `bigint`, so 64-bit
   * values such as large rowids and nanosecond timestamps read back exactly. Off by default: then
   * every integer decodes as a `number`, and one beyond the safe range comes back rounded. Applies
   * to every JSON response the client reads, `status()` included.
   */
  bigints?: boolean
  /**
   * Ask rqlite for each statement's execution time, reported as `time` on every result. When
   * off (the default), `time` is `undefined`.
   */
  timings?: boolean
  /**
   * Send string parameters shaped like a hex BLOB literal, such as `x'cafe'`, which rqlite stores as
   * the bytes they spell. Off by default: a statement with one fails with a `QueryError`, so text a
   * user typed is never stored as something else. Bind a `Uint8Array` for a BLOB.
   */
  allowHexBlobStrings?: boolean
}

/**
 * Receives the client's log events. Each event is a `snake_case` name plus
 * `snake_case` fields, never a sentence.
 *
 * | Event | Fields | When |
 * | --- | --- | --- |
 * | `peer_skipped_insecure_scheme` | `peers: string[]` | `/nodes` advertised peers whose scheme a `tls: true` client refuses |
 *
 * @example
 * ```ts
 * const client = createRqliteClient({
 *   host: "rqlite:4001",
 *   tls: true,
 *   logger: { warn: (event, fields) => pino.warn(fields, event) },
 * })
 * ```
 */
export type RqliteLogger = {
  /** Report an event the caller should see but that did not fail a request. */
  warn: (event: string, fields: Record<string, unknown>) => void
}

/**
 * A function that can stand in for the global `fetch`. Narrower than
 * `typeof fetch`, which under Bun's types also demands static members such as
 * `preconnect` that a wrapper function does not have.
 */
export type FetchFunction = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

// =============================================================================
// SQL Values
// =============================================================================

/**
 * A value that can be bound to a parameterised SQL statement.
 *
 * A whole `number` binds as INTEGER, even one computed as a float, so `SELECT ? / 2` with `3`
 * returns 1. Wrap it with `real()` to bind it as REAL.
 *
 * A `Uint8Array` (or a Node.js `Buffer`) binds as a BLOB, and every BLOB in a result reads back as a
 * `Uint8Array`, whatever the column's declared type.
 *
 * rqlite stores a string shaped like `x'<hex>'` (an even number of digits, with any whitespace
 * around it) as the bytes it spells, even in a TEXT column, and offers no way to send it as text. The
 * client refuses such a string unless `allowHexBlobStrings` is set.
 *
 * There is no date type. SQLite's date functions (`datetime('now')` and the rest) produce and
 * compare UTC text in `YYYY-MM-DD HH:MM:SS` form, so bind a time in that form, never
 * `Date.toISOString()`: an ISO value compares as text against that form and lands on the wrong
 * side of any instant on the same day.
 */
export type SqlValue = string | number | bigint | boolean | null | Uint8Array

/** A value a statement can bind: any {@link SqlValue}, or a number wrapped with `real()`. */
export type SqlParam = SqlValue | SqlReal

/** A parameterised SQL statement, as an object. The client sends it as `[sql, ...params]`. */
export type SqlStatement = {
  /** The SQL string with `?` placeholders. */
  sql: string
  /** Positional parameter values. */
  params?: SqlParam[]
}

/**
 * One statement in a batch:
 * - a bare SQL string
 * - `[sql, ...params]` with positional `?` parameters
 * - `[sql, { name: value }]` with named `:name` parameters
 * - a {@link SqlStatement} object
 */
export type Statement =
  | string
  | [sql: string, ...params: SqlParam[]]
  | [sql: string, named: Record<string, SqlParam>]
  | SqlStatement

// =============================================================================
// Execute Options
// =============================================================================

/** Options every call takes. */
export type CallOptions = {
  /** Timeout of each attempt in milliseconds (overrides the client's `timeoutMs`). */
  timeoutMs?: number
  /** Abort signal to cancel the request. */
  signal?: AbortSignal
}

/** Options for the raw `get` and `post` methods. */
export type RawCallOptions = {
  /** Timeout of each attempt in milliseconds (overrides the client's `timeoutMs`). */
  timeoutMs?: number
  /**
   * Whether the request is safe to send again after it may have reached the server. Defaults to
   * `true` for `get` and `false` for `post`, which is then retried only when it provably wasn't
   * applied.
   */
  idempotent?: boolean
}

/** Options for a call that reads. */
export type ReadOptions = {
  /** Read consistency level (overrides client default). */
  level?: ConsistencyLevel
  /**
   * Freshness options for stale reads, sent only at `none` or `auto` consistency. `null` clears the
   * client's default for this call.
   */
  freshness?: FreshnessOptions | null
}

/** Options for execute (write) operations. */
export type ExecuteOptions = CallOptions & {
  /**
   * Wrap all statements in a transaction, so a failure applies none of them. Without it, rqlite
   * applies every statement that succeeds, and a failure returns a `BatchError` listing each
   * statement's outcome. Can't be combined with `queue`: rqlite ignores it on a queued write, so the
   * client refuses the pair with a `QueryError`.
   */
  transaction?: boolean
  /**
   * Queue the write and return a {@link QueuedResult} once rqlite has accepted it, before it is
   * applied. A statement that then fails is only logged by the server.
   *
   * rqlite batches the statements of many queued writes together. Whether a batch is applied as one
   * transaction depends on the server's `-write-queue-tx` flag alone, and never sets your statements
   * apart from other callers'.
   */
  queue?: boolean
  /**
   * With `queue`, block until the queue has flushed this write, without confirming that it
   * succeeded: a failed statement still returns success. Requires `queue`. The server gives up
   * shortly before the request timeout, which returns a `QueryError` with `outcomeUnknown` set.
   */
  wait?: boolean
}

/** Options for a write that is queued, which returns a {@link QueuedResult}. */
export type QueuedExecuteOptions = ExecuteOptions & { queue: true }

/** Options for a write that is applied before the call returns. */
export type AppliedExecuteOptions = ExecuteOptions & { queue?: false }

// =============================================================================
// Query Options
// =============================================================================

/** Options for query (read) operations. */
export type QueryOptions = CallOptions & ReadOptions

// =============================================================================
// Request Options
// =============================================================================

/** Options for unified request (mixed read/write) operations. */
export type RequestBatchOptions = CallOptions &
  ReadOptions & {
    /**
     * Wrap all statements in a transaction, so a failure applies none of them. Without it, rqlite
     * applies every statement that succeeds, and a failure returns a `BatchError` listing each
     * statement's outcome.
     */
    transaction?: boolean
  }

// =============================================================================
// Request Results
// =============================================================================

/** A query result tagged with `type: "query"` for use in mixed request responses. */
export type TaggedQueryResult = {
  /** Discriminant — always `"query"`, for any statement that returned columns. */
  type: "query"
} & QueryResult

/** An execute result tagged with `type: "execute"` for use in mixed request responses. */
export type TaggedExecuteResult = {
  /** Discriminant — always `"execute"`, for a statement that returned no columns. */
  type: "execute"
} & ExecuteResult

/** A single result from the unified request endpoint — either a query or execute result. */
export type RequestResult = TaggedQueryResult | TaggedExecuteResult

// =============================================================================
// Query Results
// =============================================================================

/**
 * Result of a query (SELECT) operation.
 *
 * Contains column metadata and rows of values.
 */
export type QueryResult = {
  /** Column names in the result set. */
  columns: string[]
  /** Column types as reported by SQLite. */
  types: string[]
  /** Row data as arrays of values (one per row). */
  values: SqlValue[][]
  /** Server-reported execution time in seconds; `undefined` unless the client sets `timings`. */
  time?: number
}

/**
 * Result of an execute (INSERT/UPDATE/DELETE) operation.
 */
export type ExecuteResult = {
  /**
   * Last inserted row ID, if applicable. A `bigint` only when the client sets `bigints` and the ID
   * is beyond `Number`'s safe range.
   */
  lastInsertId: number | bigint
  /**
   * Number of rows affected by the operation. For a statement with `RETURNING`, which rqlite
   * answers with rows instead of a count, it's the number of rows returned.
   */
  rowsAffected: number
  /** Server-reported execution time in seconds; `undefined` unless the client sets `timings`. */
  time?: number
  /** The rows a `RETURNING` clause produced; `undefined` for a statement without one. */
  rows?: ReturnedRows
}

/** Result of a queued write: rqlite accepted it and will apply it, or fail it, later. */
export type QueuedResult = {
  /** Discriminant: an {@link ExecuteResult} has no `queued`. */
  queued: true
  /** The sequence number rqlite gave the write, a 64-bit integer as a string so it stays exact. */
  sequenceNumber: string
}

/** Rows a write returned through `RETURNING`. */
export type ReturnedRows = {
  /** Column names. */
  columns: string[]
  /** Column types as reported by SQLite. */
  types: string[]
  /** Row data as arrays of values (one per row). */
  values: SqlValue[][]
}

// =============================================================================
// Pagination
// =============================================================================

/** Options for pages that start after the last key of the page before. */
export type KeysetPaginationOptions = {
  /** Page by key: every page costs about the same, however far in. */
  mode: "keyset"
  /**
   * The result column to order and page by, or several, most significant first. Together they must be
   * unique and never NULL: put a unique tiebreaker last, as in `["created_at", "id"]`.
   */
  key: string | string[]
  /** Number of rows per page: a whole number of 1 or more. */
  pageSize: number
}

/** Options for pages counted from the start of the result. */
export type OffsetPaginationOptions = {
  /** Page by offset (the default): each page rescans every row before it. */
  mode?: "offset"
  /** Number of rows per page: a whole number of 1 or more. */
  pageSize: number
  /** Starting row offset: a whole number of 0 or more (defaults to `0`). */
  offset?: number
}

/** Options for paginated queries. */
export type PaginationOptions = KeysetPaginationOptions | OffsetPaginationOptions

/** A single page of query results. */
export type PageResult<T> = {
  /** The rows for this page. */
  rows: T
  /** The offset of this page (0-based): in keyset mode, how many rows came before it. */
  offset: number
  /** Whether more pages are available after this one. */
  hasMore: boolean
  /** The page size used for this query. */
  pageSize: number
}

// =============================================================================
// Cluster Status
// =============================================================================

/** A node in the rqlite cluster as returned by the `/nodes` endpoint. */
export type ClusterNode = {
  /** Raft node ID; absent when the server omits it. */
  id?: string
  /** HTTP API address (e.g. `"http://localhost:4001"`); absent for a node that can't be reached. */
  apiAddr?: string
  /** Raft communication address (e.g. `"localhost:4002"`). */
  addr: string
  /** Whether this node votes in Raft elections. A server that omits it lists voters only. */
  voter: boolean
  /** Whether this node is the current leader. */
  leader: boolean
  /** Whether this node is reachable. */
  reachable: boolean
  /** The node's rqlite version, when it reported one. */
  version?: string
  /** Why the node couldn't be reached. */
  error?: string
  /** Round-trip time to this node in seconds, if available. */
  time?: number
  /** Round-trip time as rqlite formats it (e.g. `"1.2ms"`), if available. */
  timeS?: string
}

/** Readiness check result from the `/readyz` endpoint. */
export type ReadyResult = {
  /** Whether the node is ready to accept requests. */
  ready: boolean
  /** The base URL of the node that answered: always the configured `host`. */
  url: string
}

// =============================================================================
// Client Shape
// =============================================================================

/** Options for {@link RqliteClientLike.ready}. */
export type ReadyOptions = CallOptions & {
  /** Report ready even when the node has no leader. */
  noleader?: boolean
}

/** Options for {@link RqliteClientLike.nodes}. */
export type NodesOptions = CallOptions & {
  /** Include non-voting (read-only) nodes. */
  nonvoters?: boolean
  /**
   * How long the answering node waits for each other node before it reports it unreachable, in
   * whole milliseconds. Defaults to four fifths of the call's timeout; keep it under that timeout.
   */
  probeTimeoutMs?: number
}

/** `execute`: a queued write returns a {@link QueuedResult}, any other an {@link ExecuteResult}. */
export type ExecuteMethod = {
  (
    sql: string,
    params: SqlParam[] | undefined,
    options: QueuedExecuteOptions
  ): Promise<Result<QueuedResult, RqliteClientError>>
  (
    sql: string,
    params?: SqlParam[],
    options?: AppliedExecuteOptions
  ): Promise<Result<ExecuteResult, RqliteClientError>>
  (
    sql: string,
    params?: SqlParam[],
    options?: ExecuteOptions
  ): Promise<Result<ExecuteResult | QueuedResult, RqliteClientError>>
}

/** `executeBatch`: one {@link QueuedResult} for a queued batch, else a result per statement. */
export type ExecuteBatchMethod = {
  (
    statements: Statement[],
    options: QueuedExecuteOptions
  ): Promise<Result<QueuedResult, RqliteClientError>>
  (
    statements: Statement[],
    options?: AppliedExecuteOptions
  ): Promise<Result<ExecuteResult[], RqliteClientError>>
  (
    statements: Statement[],
    options?: ExecuteOptions
  ): Promise<Result<ExecuteResult[] | QueuedResult, RqliteClientError>>
}

/**
 * Every public member of `RqliteClient`. Type a dependency with it to accept the real client or
 * the mock from `@qualithm/rqlite-client/testing`.
 */
export type RqliteClientLike = {
  /** Whether the client has been destroyed. */
  readonly destroyed: boolean
  /** Abort in-flight requests and fail later ones. */
  destroy: () => void
  /** Send a GET to a node path and parse the JSON response. */
  get: <T>(
    path: string,
    params?: Record<string, string>,
    signal?: AbortSignal,
    options?: RawCallOptions
  ) => Promise<Result<T, RqliteClientError>>
  /** Send a POST to a node path and parse the JSON response. Not retried once sent, by default. */
  post: <T>(
    path: string,
    body: unknown,
    params?: Record<string, string>,
    signal?: AbortSignal,
    options?: RawCallOptions
  ) => Promise<Result<T, RqliteClientError>>
  /** Execute one write statement. */
  execute: ExecuteMethod
  /** Execute a batch of write statements. */
  executeBatch: ExecuteBatchMethod
  /** Run one read statement. */
  query: (
    sql: string,
    params?: SqlParam[],
    options?: QueryOptions
  ) => Promise<Result<QueryResult, RqliteClientError>>
  /** Run a batch of read statements. */
  queryBatch: (
    statements: Statement[],
    options?: QueryOptions
  ) => Promise<Result<QueryResult[], RqliteClientError>>
  /** Page through a read by key or by offset; throws the error of a failed page. */
  queryPaginated: (
    sql: string,
    params?: SqlParam[],
    options?: PaginationOptions & QueryOptions
  ) => AsyncGenerator<PageResult<QueryResult>, void, undefined>
  /** Run a mixed batch of reads and writes. */
  requestBatch: (
    statements: Statement[],
    options?: RequestBatchOptions
  ) => Promise<Result<RequestResult[], RqliteClientError>>
  /** Read the node's `/status`. */
  status: () => Promise<Result<Record<string, unknown>, RqliteClientError>>
  /** Read the node's rqlite version. */
  serverVersion: () => Promise<Result<string | undefined, RqliteClientError>>
  /** Check the configured node's `/readyz`, without failover. */
  ready: (options?: ReadyOptions) => Promise<Result<ReadyResult, RqliteClientError>>
  /** Check whether the configured node is the leader, without failover. */
  isLeader: (options?: CallOptions) => Promise<Result<boolean, RqliteClientError>>
  /** List the cluster's nodes. */
  nodes: (options?: NodesOptions) => Promise<Result<ClusterNode[], RqliteClientError>>
}
