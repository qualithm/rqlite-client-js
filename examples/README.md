# Examples

Runnable examples demonstrating rqlite client usage.

## Prerequisites

Start a local rqlite node (default: `localhost:4001`):

```bash
docker run -p 4001:4001 rqlite/rqlite:10.6.6@sha256:e98baaf915dcbb0abb43f6ef0c1ba7c1dc35efb3d0e63ecd42f313f7fecb7f0d
```

`cluster-failover.ts` and `consistency-levels.ts` need your own 3-node cluster instead; their
headers name the addresses they expect.

## Environment Variables

| Variable          | Used by                 | Default          |
| ----------------- | ----------------------- | ---------------- |
| `RQLITE_HOST`     | `basic-usage.ts`        | `localhost:4001` |
| `RQLITE_FOLLOWER` | `consistency-levels.ts` | `localhost:4003` |

## Running Examples

From a fresh clone, install dependencies first; the examples import the package from source, so no
build is needed:

```bash
bun install
bun run examples/basic-usage.ts
```

## Example Files

| File                                           | Description                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------- |
| [basic-usage.ts](basic-usage.ts)               | Connect, execute writes, and query reads                            |
| [batch-processing.ts](batch-processing.ts)     | Batch insert, batch query, and mixed requests                       |
| [transactions.ts](transactions.ts)             | Atomic multi-statement transactions                                 |
| [authentication.ts](authentication.ts)         | Basic auth credentials and TLS                                      |
| [cluster-failover.ts](cluster-failover.ts)     | Multi-host seeds, cluster discovery, leader redirect, health checks |
| [error-handling.ts](error-handling.ts)         | Result-based error handling and type narrowing                      |
| [pagination.ts](pagination.ts)                 | Paginated queries and toRows result conversion                      |
| [consistency-levels.ts](consistency-levels.ts) | Read consistency and freshness options                              |
| [client-lifecycle.ts](client-lifecycle.ts)     | Abort signals, destroy, and server version                          |
| [mtls.ts](mtls.ts)                             | Custom fetch injection for mTLS                                     |
| [deno/mtls.ts](deno/mtls.ts)                   | mTLS fetch for Deno                                                 |
