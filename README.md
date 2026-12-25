# Rqlite Client

[![CI](https://github.com/qualithm/rqlite-client-js/actions/workflows/ci.yaml/badge.svg)](https://github.com/qualithm/rqlite-client-js/actions/workflows/ci.yaml)
[![codecov](https://codecov.io/gh/qualithm/rqlite-client-js/graph/badge.svg)](https://codecov.io/gh/qualithm/rqlite-client-js)
[![npm](https://img.shields.io/npm/v/@qualithm/rqlite-client)](https://www.npmjs.com/package/@qualithm/rqlite-client)

Native [rqlite](https://rqlite.io) client for JavaScript and TypeScript runtimes. Zero runtime
dependencies — uses native `fetch`.

## Features

- **Execute & Query** — parameterised writes and reads
- **Batch operations** — multiple statements in a single HTTP call
- **Transactions** — atomic multi-statement execution
- **Unified requests** — mixed read/write batches via `/db/request`
- **Consistency levels** — `none`, `weak`, `linearizable`, `strong`, `auto`
- **Freshness control** — bounded staleness for `none` and `auto` reads
- **Leader redirect** — automatic 301/307 redirect following
- **Cluster discovery** — automatic peer discovery via `/nodes`; reads fail over to the next peer,
  and a peer that is down is passed over
- **Multi-host seeds** — supply additional seed nodes for bootstrapping via `hosts`
- **Retry with backoff** — reads are retried on transient failures; writes only when nothing was
  applied (see [Failure Behaviour](#failure-behaviour))
- **Authentication** — HTTP basic auth, static or resolved on demand for rotating credentials
- **TLS & mTLS** — HTTPS via native fetch; custom `fetch` injection for client certificates
- **Cluster inspection** — node status, readiness, and cluster listing
- **Typed errors** — every failure is thrown as a `ConnectionError`, `QueryError`,
  `AuthenticationError` or `ConfigError`, with `isError()` guards
- **Zero dependencies** — uses native `fetch`
- **Cross-runtime** — Bun, Node.js 20+, Deno

## Installation

```bash
bun add @qualithm/rqlite-client
# or
npm install @qualithm/rqlite-client
```

## Quick Start

```ts
import { createRqliteClient } from "@qualithm/rqlite-client"

const client = createRqliteClient({ host: "localhost:4001" })

// Execute a write
await client.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)")
await client.execute("INSERT INTO users(name) VALUES(?)", ["Alice"])

// Query
const result = await client.query("SELECT * FROM users")
console.log(result.columns) // ["id", "name"]
console.log(result.values) // [[1, "Alice"]]
```

## Compatibility

| rqlite version | Client version | Status |
| -------------- | -------------- | ------ |
| 10.7.1         | 0.x            | Tested |

CI runs the integration test suite against the rqlite image pinned in `docker-compose.test.yaml`.
`bun run test:integration` starts its own containers on free local ports and removes only those
containers afterwards, so it needs Docker but no running rqlite. `bun run capture:fixtures` records
the unit tests' response fixtures from the same image.

The package is ESM-only. CommonJS code on Node.js loads it with `require()` from Node.js 20.19 or
22.12 onward, where `require(esm)` works without a flag; on older Node.js versions, use `import()`.

Use `serverVersion()` at runtime to check the connected server:

```ts
console.log(await client.serverVersion()) // "v10.7.1"
```

## Usage

### Configuration

```ts
import { createRqliteClient } from "@qualithm/rqlite-client"

const client = createRqliteClient({
  host: "localhost:4001",
  tls: false, // use HTTPS
  auth: {
    // basic authentication
    username: "admin",
    password: "secret"
  },
  timeoutMs: 10_000, // timeout of each attempt, not of the whole call
  maxResponseBytes: 64 * 1024 * 1024, // largest response body read
  consistencyLevel: "weak", // default for queries
  followRedirects: true, // follow leader redirects
  maxRetries: 3, // retries after a transient failure (see Failure Behaviour)
  maxRedirects: 5, // leader redirects one call may follow
  retryBaseDelayMs: 100, // backoff base delay
  retryBudgetMs: 10_000, // time a call may spend on retries
  hosts: ["localhost:4003", "localhost:4005"], // additional seed nodes
  clusterDiscovery: true, // discover peers via /nodes after first success
  discoveryRefreshMs: 60_000, // re-read /nodes this often
  peerFilter: (peers) => peers.filter(isLocal), // keep failover in this region
  peerHosts: [".rqlite.internal"], // discovered nodes must be under this domain
  redirectHosts: ["leader.example:4001"], // extra hosts a leader redirect may go to
  fetch: customFetch, // custom fetch for mTLS (see examples/mtls.ts)
  logger: { warn: (event, fields) => log.warn(fields, event) }, // receives client log events
  bigints: false, // decode integers beyond 2^53 as bigint
  timings: false, // report each statement's server time as `time`
  allowHexBlobStrings: false // send strings like x'cafe', which rqlite stores as bytes
})
```

`host` and each entry in `hosts` are `host:port` (`localhost:4001`, `10.0.0.5:4001`, `[::1]:4001`);
the port is required. `host` may carry a scheme only if it matches `tls` (`https://…` with
`tls: true`, `http://…` without), and the client strips it. The constructor checks the config and
throws a `ConfigError` naming the field for a malformed host, a `timeoutMs`, `maxResponseBytes` or
`discoveryRefreshMs` that isn't a positive number, a `maxRetries`, `maxRedirects`, `retryBudgetMs`
or `retryBaseDelayMs` that isn't a whole number of 0 or more, or a `redirectHosts` or `peerHosts`
entry that isn't a `host`, `host:port` or `.domain`.

A leader redirect carries the request's credentials and SQL, so the client follows one only to a
known node (same scheme, host and port): `host`, a `hosts` seed, any node a seed's `/nodes` reports
(including ones `peerFilter` leaves out of failover), or a match in `redirectHosts`. A redirect to
any other host fails with `ConnectionError("redirect to unknown host")` and that host is sent
nothing. With `clusterDiscovery` on, an unknown target first triggers one `/nodes` read (at most
once a second), so the first write through a follower still reaches a leader discovery hasn't seen
yet. With `clusterDiscovery: false` behind a Service, list the nodes' advertised addresses in
`hosts` or `redirectHosts`. A `redirectHosts` or `peerHosts` entry is `host:port` (that port), a
bare `host` (any port), or `.domain` (any host name under the domain, never an IP address).

With `clusterDiscovery` on, the client reads `/nodes` after its first successful request and again
every `discoveryRefreshMs`, so nodes that join or recover enter the rotation. It asks `host` or a
`hosts` seed, never a redirect target. After a failover with every seed down, it asks the peer that
answered, whose reply can only drop or reorder nodes already known. With `peerHosts` set it skips
any node outside it (one `peer_skipped_host` event). A failed read is retried with backoff, and a
request that had to fail over triggers a read at once. The peer list is `host`, then the reachable
nodes `/nodes` reports (filtered and ordered by `peerFilter`, if set), then the `hosts` seeds.
Behind a load balancer or Kubernetes Service, discovery sends failover to the node addresses rqlite
advertises, which may be in other regions: set `clusterDiscovery: false` to stay on the Service, or
pass a `peerFilter`.

A peer that times out or can't be reached is passed over for a cool-down (1 second, doubling with
each failure in a row up to 30 seconds), so one hung node costs one timeout, not one per request.
After it one request probes the peer, which takes its usual place again once it answers. When every
peer is cooling down, requests still try them all.

Seeds in `hosts` are tried on failover whether or not `clusterDiscovery` is on. With `tls: true`,
every peer must be `https`: a seed written as `http://…` throws a `ConfigError` when the client is
built, and a peer that `/nodes` advertises as `http://…` is skipped, so credentials and SQL never
leave over plaintext. Each discovery pass that skips peers sends one `peer_skipped_insecure_scheme`
event, with the skipped addresses in `peers`, to `logger`.

The client writes nothing to stdout or stderr. Pass a `logger` to see its events; without one they
are dropped.

#### Custom Fetch (mTLS)

Supply a custom `fetch` function to enable mTLS or other advanced transport options. The custom
function receives the same arguments as the global `fetch` and must return a `Promise<Response>`.

It must send each request at most once. The client never resends a write that may have reached a
server, but it can't see a `fetch` that does, and a write sent twice can be applied twice. Turn off
any retries your transport makes for a `POST`. Deno's `fetch` makes one when a pooled connection
drops, so on Deno pass an HTTP client that keeps no idle connections, as the example below does.
Without a custom `fetch`, the client already sends its writes that way.

```ts
// Node.js with undici
import { readFileSync } from "node:fs"

import { createRqliteClient } from "@qualithm/rqlite-client"
import { Agent, fetch as undiciFetch } from "undici"

const agent = new Agent({
  connect: {
    ca: readFileSync("certs/ca.pem"),
    cert: readFileSync("certs/client-cert.pem"),
    key: readFileSync("certs/client-key.pem")
  }
})

const client = createRqliteClient({
  host: "rqlite.example.com:4001",
  tls: true,
  fetch: (input, init) => undiciFetch(input, { ...init, dispatcher: agent })
})
```

See [`examples/mtls.ts`](examples/mtls.ts) for Bun and
[`examples/deno/mtls.ts`](examples/deno/mtls.ts) for Deno.

#### Rotating Credentials

When the rqlite password rotates, supply `authProvider` instead of `auth` so a new value is adopted
without reconstructing the client:

```ts
const client = createRqliteClient({
  host: "localhost:4001",
  authProvider: async () => ({
    username: "admin",
    password: await readFile("/var/run/secrets/rqlite/password", "utf8")
  })
})
```

The resolved credential is cached and reused across requests. When the server answers `401`, the
client discards it, calls the provider once more, and replays that request a single time — a second
rejection surfaces as an `AuthenticationError` rather than looping. One rotation costs one provider
invocation: concurrent refreshes share it, and a late `401` for the old credential reuses the new
one, and `403` is never retried, since it means the credential is valid but unauthorized. A provider
that throws or rejects fails the call with `AuthenticationError("credential provider failed")`,
carrying the provider's error as `cause`; the request isn't retried. `authProvider` takes precedence
over `auth` when both are set.

### Execute (Writes)

```ts
// Simple statement
const result = await client.execute("CREATE TABLE foo (id INTEGER PRIMARY KEY, name TEXT)")

// Parameterised statement
const insert = await client.execute("INSERT INTO foo(name) VALUES(?)", ["bar"])
console.log(insert.lastInsertId) // 1
console.log(insert.rowsAffected) // 1

// Batch execute: each statement is a string, [sql, ...params], [sql, { name: value }]
// or { sql, params }. With transaction: true a failure applies none of them.
const batch = await client.executeBatch(
  [
    ["INSERT INTO foo(name) VALUES(?)", "one"],
    ["INSERT INTO foo(name) VALUES(:name)", { name: "two" }],
    { sql: "INSERT INTO foo(name) VALUES(?)", params: ["three"] }
  ],
  { transaction: true }
)

// Queue mode — returns once rqlite accepts the write, which it applies later
const queued = await client.execute("INSERT INTO foo(name) VALUES(?)", ["queued"], { queue: true })
console.log(queued.sequenceNumber) // "1653314298877648934"

// Wait mode — block until the queue flushes this write; success doesn't mean the write succeeded
await client.execute("INSERT INTO foo(name) VALUES(?)", ["waited"], { queue: true, wait: true })
```

A queued write returns `{ queued: true, sequenceNumber }`, one for a whole batch, and no row counts
or IDs: rqlite hasn't run it yet, and only logs a statement that fails later. If a `wait` outlasts
the server's limit, just under the request timeout, the write is still queued: the call throws a
`QueryError` with `outcomeUnknown` set, so don't send it again blindly.

A queued write can't be a transaction: rqlite ignores `transaction` on one, and batches its
statements with other callers', applied together or one by one as the server's `-write-queue-tx`
flag says. The client refuses `queue` with `transaction: true`, sending nothing. Leave `queue` out
when the statements must all apply or none.

#### Partial Batches

Without `transaction: true`, rqlite runs every statement in a batch and applies each one that
succeeds. When any fails, the batch throws a `BatchError`, a `QueryError` with `failedIndex`, one
outcome per statement in `results`, and `transaction`. Retry only the statements that failed:
resending the whole batch applies the others twice. With `transaction: true` nothing is applied, and
`results` marks the other statements as rolled back or not run.

```ts
import { BatchError } from "@qualithm/rqlite-client"

try {
  await client.executeBatch(statements)
} catch (error) {
  if (!(error instanceof BatchError) || error.transaction) {
    throw error
  }
  const failed = statements.filter((_, i) => error.results[i]?.ok === false)
}
```

#### RETURNING

A write with a `RETURNING` clause comes back with its rows on `rows`, and `rowsAffected` counts them
(rqlite reports rows, not a count, for these). `executeBatch()` does the same per statement. In a
`requestBatch()` it comes back as a `type: "query"` result.

```ts
const claim = await client.execute("UPDATE job SET owner = ? WHERE owner IS NULL RETURNING id", [
  "worker-1"
])
if (claim.rowsAffected > 0) {
  console.log(claim.rows?.values) // [[42]]
}
```

#### Large Integers

By default every integer reads back as a `number`, which holds integers exactly only up to 2^53 − 1
(`Number.MAX_SAFE_INTEGER`). A larger value, such as a 64-bit rowid or a nanosecond timestamp, comes
back rounded with no error. Set `bigints: true` to read those values (in rows and in `lastInsertId`)
as exact `bigint`s; integers within the safe range stay `number`s. A `bigint` parameter is always
sent exactly.

```ts
const client = createRqliteClient({ host: "localhost:4001", bigints: true })

await client.execute("INSERT INTO event(id) VALUES(?)", [1653314298877648934n])
const result = await client.query("SELECT id FROM event")
// result.values → [[1653314298877648934n]]
```

#### Whole-Number Reals

JSON has one number type, so a whole `number` binds as INTEGER, even one computed as a float:
`SELECT ? / 2` with `3` returns `1`. Wrap it with `real()` to bind it as REAL.

```ts
import { real } from "@qualithm/rqlite-client"

await client.query("SELECT ? / 2", [real(3)]) // 1.5
```

#### BLOBs

Bind bytes as a `Uint8Array`. Every BLOB in a result, in query rows and in `RETURNING` rows, reads
back as a `Uint8Array`.

```ts
await client.execute("INSERT INTO file(hash) VALUES(?)", [new Uint8Array([0, 1, 2, 255])])
const result = await client.query("SELECT hash FROM file")
// result.values → [[Uint8Array [0, 1, 2, 255]]]
```

#### Values That Can't Be Bound

JSON has no NaN, infinity or `undefined`, and would carry each as NULL. A statement holding one, or
a function or symbol, throws a `QueryError` naming the parameter before any request is sent. Pass
`null` to bind NULL.

#### Strings

A string parameter must be well-formed UTF-16. One holding a lone surrogate, such as half of an
emoji cut by `slice()`, throws a `QueryError` before any request is sent, since the server would
store it as U+FFFD. Check a string with `isWellFormed()` or repair it with `toWellFormed()`.

rqlite turns a string parameter shaped like a hex BLOB literal (`x'cafe'`, with any whitespace
around it) into the bytes it spells, even for a TEXT column, and has no way to send it as text. The
client throws a `QueryError` naming the parameter instead, so check for that when you bind text a
user typed. Pass a `Uint8Array` to store bytes, or set `allowHexBlobStrings: true` on the client if
you rely on the conversion.

#### Dates

A bound value has no date type. SQLite's date functions produce and compare UTC text in
`YYYY-MM-DD HH:MM:SS` form, so format a time that way before binding it. A `Date` sent as
`toISOString()` (or through `JSON.stringify`) compares as text against `datetime('now')` and lands
on the wrong side of any instant on the same day.

```ts
const sqliteDatetime = (date: Date): string => date.toISOString().slice(0, 19).replace("T", " ")

await client.execute("INSERT INTO token(expires_at) VALUES(?)", [sqliteDatetime(expiry)])
await client.query("SELECT id FROM token WHERE expires_at > datetime('now')")
```

### Query (Reads)

```ts
// Simple query
const result = await client.query("SELECT * FROM foo")
console.log(result.columns) // ["id", "name"]
console.log(result.types) // ["integer", "text"]
console.log(result.values) // [[1, "bar"], [2, "baz"]]

// Parameterised query (see Strings above for the one kind of text a parameter can't carry)
const row = await client.query("SELECT * FROM foo WHERE id = ?", [1])

// With consistency level: "linearizable" sees every write acknowledged before the read
const current = await client.query("SELECT * FROM foo", undefined, { level: "linearizable" })

// Freshness bounds a stale read; it applies only at "none" and "auto", and the leader ignores it
const fresh = await client.query("SELECT * FROM foo", undefined, {
  level: "none",
  freshness: { freshness: "1s", freshnessStrict: true }
})

// Batch query
const results = await client.queryBatch([
  ["SELECT * FROM foo WHERE id = ?", 1],
  ["SELECT COUNT(*) FROM foo"]
])
```

#### Consistency Levels

| Level            | Read from                                        | Sees                                             | Cost                                |
| ---------------- | ------------------------------------------------ | ------------------------------------------------ | ----------------------------------- |
| `"none"`         | the node's own copy                              | possibly stale data, bounded by `freshness`      | least                               |
| `"weak"`         | the leader's copy (rqlite's default)             | the latest, except briefly after a leader change | a hop to the leader                 |
| `"linearizable"` | the leader, once a quorum confirms it leads      | every write acknowledged before the read         | a round trip between nodes          |
| `"strong"`       | the leader, through the Raft log                 | every write acknowledged before the read         | a log write on a quorum, every read |
| `"auto"`         | `"none"` on a read-only node, `"weak"` on others | as that level                                    | as that level                       |

To read your own writes, use `"linearizable"`. It gives what `"strong"` does without writing to the
Raft log on every read. Set a default for the client with `consistencyLevel`.

#### Converting to Row Objects

Query results use arrays by default (matching the rqlite wire format). Use `toRows()` to convert to
keyed objects when needed:

```ts
import { toRows } from "@qualithm/rqlite-client"

const result = await client.query("SELECT id, name FROM foo")
const rows = toRows<{ id: number; name: string }>(result) // [{ id: 1, name: "bar" }, ...]
```

Alias join columns that share a name (`SELECT a.id AS a_id, b.id AS b_id …`). SQLite reports bare
names, so an unaliased `SELECT *` over a join repeats them, and `toRows()` throws a
`DuplicateColumnError` naming them rather than silently keep only the last value. Pass
`{ onDuplicate: "suffix" }` to name the later ones `id_2`, `id_3`, … instead, or
`{ onDuplicate: "last" }` for the old behaviour.

#### Paginated Queries

Use `queryPaginated()` to iterate over large result sets in bounded-memory pages. It runs your SQL
as a subquery and yields pages via an async generator. The SQL may end in `;`, hold a `LIMIT` of its
own, which the pages stay within, or be a `UNION`.

```ts
import { toRowsPaginated } from "@qualithm/rqlite-client"

for await (const page of client.queryPaginated("SELECT * FROM large_table", [], {
  mode: "keyset",
  key: "id",
  pageSize: 100
})) {
  console.log(page.rows.values.length, page.hasMore, page.offset)

  // Or convert to keyed row objects:
  const { rows } = toRowsPaginated(page)
  // rows → [{ id: 1, name: "Alice" }, ...]
}
```

**Keyset mode** (`mode: "keyset"`) starts each page after the last key of the one before. With an
index on `key`, every page costs about `pageSize` rows however far in it is, and rows written or
removed meanwhile never shift the others. Use it for any large table.

- `key` is a column of the result, and sets the order: an `ORDER BY` in the SQL is ignored.
- It must be unique and never NULL. Page by a column that isn't unique with a tiebreaker:
  `key: ["created_at", "id"]`.
- Integer keys beyond 2^53 need `bigints: true` on the client.

**Offset mode** (the default, or `mode: "offset"`) uses `LIMIT ? OFFSET ?`, and can start anywhere:

```ts
for await (const page of client.queryPaginated("SELECT * FROM small_table ORDER BY id", [], {
  mode: "offset",
  pageSize: 50,
  offset: 200
})) {
  // starts from row 200
}
```

- Each page makes the server step over every row before it, so walking N rows scans about
  `N² / (2 × pageSize)`: five billion for a million rows in pages of 100.
- Each page is a separate read, so a row written or removed meanwhile can make a later page skip or
  repeat rows.
- Order by a unique key: without `ORDER BY`, SQLite guarantees no row order.

In both modes, alias columns that share a name, since SQLite renames the second `id` of a subquery
to `id:1`. A page that fails throws its typed error out of the loop. So does an option that is out
of range, such as a `pageSize` of 0, before anything is sent.

### Transactions

```ts
// All statements succeed or all fail
const transfer = await client.executeBatch(
  [
    ["UPDATE accounts SET balance = balance - ? WHERE id = ?", 100, 1],
    ["UPDATE accounts SET balance = balance + ? WHERE id = ?", 100, 2]
  ],
  { transaction: true }
)
```

### Unified Request (Mixed Read/Write)

```ts
const results = await client.requestBatch([
  ["INSERT INTO foo(name) VALUES(?)", "new"],
  ["SELECT * FROM foo"]
])

for (const r of results) {
  if (r.type === "execute") console.log(r.rowsAffected)
  if (r.type === "query") console.log(r.columns, r.values)
}
```

The type follows what rqlite answered, not the SQL: `"query"` for any statement that returned
columns, such as a `SELECT`, a `WITH`, a `PRAGMA` or a write with `RETURNING`, and `"execute"`
otherwise.

### Raw Requests

`get()` and `post()` reach an endpoint the typed methods don't cover. The path must start with a
single `/`, and the response type is yours to assert.

```ts
const vars = await client.get<Record<string, unknown>>("/debug/vars")

// A post is treated as a write: it isn't resent once it may have reached the server
await client.post("/db/load", body, undefined, undefined, { timeoutMs: 60_000 })

// A post that only reads is safe to retry like a read
await client.post("/db/query", [["SELECT 1"]], undefined, undefined, { idempotent: true })
```

### Cluster Operations

```ts
// Readiness of the configured host alone: no failover, no retry, no redirect
const { ready, url } = await client.ready()
if (ready) {
  console.log(url, "is ready")
}

// Whether the configured host is the leader, read from its Raft state the same way
const leads = await client.isLeader()

// Check readiness without requiring a leader (useful during elections)
await client.ready({ noleader: true })

// One attempt, bounded by timeoutMs; takes a signal too
await client.ready({ timeoutMs: 1_000 })

// List cluster nodes
// Voters only; pass { nonvoters: true } for read-only nodes too
for (const node of await client.nodes()) {
  console.log(node.id, node.leader ? "(leader)" : "", node.apiAddr ?? node.error)
}

// The answering node probes the others first and reports one that hangs as unreachable, with its
// error. It waits probeTimeoutMs for each, by default four fifths of the call's timeout.
await client.nodes({ probeTimeoutMs: 2_000 })

// Full node status
const status = await client.status()
```

### Failure Behaviour

After a transient failure the client retries with jittered exponential backoff, moving to the next
known peer each time:

| Failure                                                      | Reads (`query`, `nodes`, …) | Writes (`execute`, `requestBatch`, …) |
| ------------------------------------------------------------ | --------------------------- | ------------------------------------- |
| The connection was never made (refused, unresolvable host)   | retried                     | retried                               |
| HTTP 503 `leader not found`, as during an election           | retried                     | retried                               |
| A timeout, a dropped connection, a response cut off part way | retried                     | not retried                           |
| Any other HTTP 502, 503 or 504                               | retried                     | not retried                           |
| Any other HTTP error, or an error from rqlite or SQLite      | not retried                 | not retried                           |

A write is resent only when it provably wasn't applied: it never reached a server, or rqlite had no
leader to apply it. `maxRetries` (default 3) bounds the retries. Waiting for a leader doesn't count
against it, because an election outlasts a few quick retries. `retryBudgetMs` bounds both: it is the
time a call may spend on retries after its first failure, by default the call's `timeoutMs` and at
least 5 seconds. `maxRetries: 0` turns all retries off.

A leader redirect isn't a retry: it doesn't count against `maxRetries`, and a call may follow
`maxRedirects` of them (default 5) before it fails with `too many redirects`. `ready()` and
`isLeader()` ask the configured `host` once: they never retry, fail over or follow a redirect.

Both `ConnectionError` and `QueryError` carry `outcomeUnknown`. It is `true` when a write may have
been applied even though the call failed: it timed out or lost its connection, or the answer was an
HTTP 5xx, unreadable, or a failure of the whole request. Don't blindly resend that write: make it
idempotent (`INSERT OR IGNORE`, an upsert keyed on a unique value), or read back to check first.
When it is `false` nothing was applied, so the write is safe to send again. `requestBatch` always
counts as a write, whatever its statements.

```ts
try {
  await client.execute("INSERT INTO foo(name) VALUES(?)", ["bar"])
} catch (error) {
  if (!ConnectionError.isError(error)) {
    throw error
  }
  if (error.outcomeUnknown) {
    // check whether the row is there before trying again
  } else {
    // nothing was applied: safe to send again later
  }
}
```

#### Timeouts, Cancellation and `destroy()`

`timeoutMs` (default 10 seconds, or per call) bounds each attempt, not the whole call. Each redirect
hop is an attempt with its own timeout, and so is the replay after a refreshed credential. After the
first failure, every attempt is cut to what is left of `retryBudgetMs`. The longest a call can take
is therefore about:

```text
timeoutMs × (1 + redirects followed before the first failure) + retryBudgetMs
```

With the defaults and no redirect that is 20 seconds. To bound the whole call, pass a `signal` such
as `AbortSignal.timeout(5_000)`.

A caller's `signal` and `destroy()` stop the call at once, with no retry and no further backoff.
Each throws a `ConnectionError` whose `reason` says which:

| `reason`      | `message`             | When                                                      |
| ------------- | --------------------- | --------------------------------------------------------- |
| `"timeout"`   | `request timed out`   | an attempt ran past `timeoutMs`; a read may have retried  |
| `"aborted"`   | `request aborted`     | the caller's `signal` aborted; `cause` is `signal.reason` |
| `"destroyed"` | `client is destroyed` | `destroy()` was called, before or during the call         |

```ts
try {
  await client.query("SELECT 1", undefined, { signal: AbortSignal.timeout(2_000) })
} catch (error) {
  if (!ConnectionError.isError(error)) {
    throw error
  }
  switch (error.reason) {
    case "aborted": // your own deadline or cancel: not a server problem
    case "destroyed": // shutting down
      break
    case "timeout": // the server or network was slow
    case undefined: // any other connection failure, e.g. a refused connection or an HTTP status
      break
  }
}
```

A write stopped by any of the three after it was sent may still have been applied, and has
`outcomeUnknown` set.

### Error Handling

A call returns its value, or throws a typed error: `ConnectionError`, `AuthenticationError` or
`QueryError`, together `RqliteClientError`. Narrow one with the static `isError()` guards, which
match by tag as well as by class, so they keep working when two copies of the package are installed.
All of them extend `RqliteError`. The constructor throws a `ConfigError`.

```ts
import { AuthenticationError, ConnectionError, QueryError } from "@qualithm/rqlite-client"

try {
  await client.query("SELECT * FROM foo")
} catch (error) {
  if (ConnectionError.isError(error)) {
    console.log("network issue:", error.message, error.url)
  } else if (QueryError.isError(error)) {
    // statementIndex: the failing statement in a batch, when rqlite reported it per statement
    console.log("SQL error:", error.message, error.statementIndex)
  } else if (AuthenticationError.isError(error)) {
    console.log("auth failed:", error.message)
  } else {
    throw error
  }
}
```

#### Moving from 0.9

Up to 0.9 every method returned a `Result`. `if (result.ok)` blocks become plain code on the
returned value, `if (!result.ok)` blocks become `catch`, and `Result`, `ok`, `err`, `isOk` and
`isErr` are no longer exported. In tests, a mock's `on()` responder returns the value or throws the
error, and `setError()` takes the error itself.

### Testing with the Mock Client

`@qualithm/rqlite-client/testing` provides a mock client that records calls and returns results you
set or script, plus frozen `testFixtures`. Each call returns a fresh copy, so one test's mutation
never reaches another.

Type the code under test with `RqliteClientLike`, which both `RqliteClient` and the mock satisfy,
instead of casting a hand-built fake to `RqliteClient`. The mock has every public client method and
records each call with its options.

```ts
import { ConnectionError, type RqliteClientLike } from "@qualithm/rqlite-client"
import { createMockClient, testFixtures } from "@qualithm/rqlite-client/testing"

async function loadUser(db: RqliteClientLike, id: number) {
  return db.query("SELECT * FROM users WHERE id = ?", [id], { level: "linearizable" })
}

const mock = createMockClient()
mock.setQueryResult(testFixtures.queryResult)

const result = await loadUser(mock.client, 1)
// result.values → the fixture's rows
// mock.calls → [{ method: "query", sql: "SELECT …", params: [1], options: { level: "linearizable" } }]

// Script a sequence: n counts this method's calls from 1.
mock.on("query", (_call, n) => {
  if (n <= 2) {
    throw new ConnectionError("down")
  }
  return testFixtures.queryResult
})

// Or fail every method until clearError().
mock.setError(new ConnectionError("down"))
```

## API Reference

Full API documentation is generated with [TypeDoc](https://typedoc.org/):

```bash
bun run docs
# Output in docs/
```

## Examples

See the [`examples/`](examples/README.md) directory for runnable examples:

| Example                                                   | Description                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------- |
| [`basic-usage.ts`](examples/basic-usage.ts)               | Connect, execute, and query                                         |
| [`batch-processing.ts`](examples/batch-processing.ts)     | Batch insert, query, and mixed requests                             |
| [`transactions.ts`](examples/transactions.ts)             | Atomic multi-statement transactions                                 |
| [`authentication.ts`](examples/authentication.ts)         | Basic auth and TLS                                                  |
| [`mtls.ts`](examples/mtls.ts)                             | Custom fetch injection for mTLS                                     |
| [`cluster-failover.ts`](examples/cluster-failover.ts)     | Leader redirect, multi-host seeds, cluster discovery, health checks |
| [`error-handling.ts`](examples/error-handling.ts)         | Typed errors: narrowing, retry safety and exhaustive matching       |
| [`pagination.ts`](examples/pagination.ts)                 | Paginated queries and `toRows` result conversion                    |
| [`consistency-levels.ts`](examples/consistency-levels.ts) | Read consistency and freshness options                              |
| [`client-lifecycle.ts`](examples/client-lifecycle.ts)     | Abort signals, `destroy()`, and server version                      |

```bash
bun install
bun run examples/basic-usage.ts
```

## Development

### Prerequisites

- [Bun](https://bun.sh/) (recommended), Node.js 20+, or [Deno](https://deno.land/)

### Setup

```bash
bun install
```

### Building

```bash
bun run build
```

### Testing

```bash
bun run test              # unit tests
bun run test:integration  # against a real rqlite instance in Docker
bun run test:coverage     # unit tests with coverage report
```

### Linting & Formatting

```bash
bun run lint
bun run format
bun run typecheck
```

### Benchmarks

```bash
bun run bench
```

## License

Apache-2.0
