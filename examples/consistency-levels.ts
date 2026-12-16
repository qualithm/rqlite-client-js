/**
 * Consistency levels example.
 *
 * Demonstrates read consistency control: the `none`, `weak`, `linearizable`, `strong` and `auto`
 * levels, plus freshness options for stale reads.
 *
 * Requires a running rqlite cluster with a leader at `localhost:4001` and a follower at
 * `RQLITE_FOLLOWER` (default `localhost:4003`), which serves the freshness read.
 *
 * @example
 * ```bash
 * bun run examples/consistency-levels.ts
 * ```
 */

/* eslint-disable no-console */

import { createRqliteClient, QueryError } from "@qualithm/rqlite-client"

async function main(): Promise<void> {
  console.log("=== Consistency Levels ===\n")

  // Default consistency can be set at client level
  const client = createRqliteClient({
    host: "localhost:4001",
    consistencyLevel: "weak",
    timings: true
  })

  await client.execute(
    "CREATE TABLE IF NOT EXISTS readings (id INTEGER PRIMARY KEY, value REAL, ts TEXT)"
  )
  await client.execute("INSERT INTO readings(value, ts) VALUES(?, ?)", [
    42.5,
    "2026-03-13T10:00:00"
  ])

  // --- None: reads from local node, fastest but potentially stale ---
  console.log("--- None consistency (local read) ---")
  const none = await client.query("SELECT * FROM readings", undefined, { level: "none" })
  if (none.ok) {
    console.log(`  Rows: ${String(none.value.values.length)}, time: ${String(none.value.time)}s`)
  }

  // --- Weak: reads from leader (default for most deployments) ---
  console.log("\n--- Weak consistency (leader read) ---")
  const weak = await client.query("SELECT * FROM readings", undefined, { level: "weak" })
  if (weak.ok) {
    console.log(`  Rows: ${String(weak.value.values.length)}, time: ${String(weak.value.time)}s`)
  }

  // --- Linearizable: the leader confirms it still leads first. Use it to read your own writes ---
  console.log("\n--- Linearizable consistency (read your own writes) ---")
  const linearizable = await client.query("SELECT * FROM readings", undefined, {
    level: "linearizable"
  })
  if (linearizable.ok) {
    console.log(
      `  Rows: ${String(linearizable.value.values.length)}, time: ${String(linearizable.value.time)}s`
    )
  }

  // --- Strong: the same guarantee, but every read is written to the Raft log ---
  console.log("\n--- Strong consistency (read through the Raft log) ---")
  const strong = await client.query("SELECT * FROM readings", undefined, { level: "strong" })
  if (strong.ok) {
    console.log(
      `  Rows: ${String(strong.value.values.length)}, time: ${String(strong.value.time)}s`
    )
  }

  // --- Auto: none on a read-only node, weak on any other ---
  console.log("\n--- Auto consistency (the node chooses) ---")
  const auto = await client.query("SELECT * FROM readings", undefined, { level: "auto" })
  if (auto.ok) {
    console.log(`  Rows: ${String(auto.value.values.length)}, time: ${String(auto.value.time)}s`)
  }

  // --- Freshness: bounded staleness for none and auto reads ---
  // The leader ignores freshness, so read from a follower or read-only node. clusterDiscovery is
  // off so the read stays on that node.
  console.log("\n--- Freshness control (follower read) ---")
  const follower = createRqliteClient({
    host: process.env.RQLITE_FOLLOWER ?? "localhost:4003",
    clusterDiscovery: false
  })
  const fresh = await follower.query("SELECT * FROM readings", undefined, {
    level: "none",
    freshness: { freshness: "5s", freshnessStrict: true }
  })
  if (fresh.ok) {
    console.log(`  Fresh read rows: ${String(fresh.value.values.length)}`)
  } else if (QueryError.isError(fresh.error) && fresh.error.message === "stale read") {
    console.log("  Follower is staler than 5s; retry, or read at weak from the leader")
  } else {
    console.log(`  Read failed: ${fresh.error.message}`)
  }
  follower.destroy()

  // --- Default consistency from client config ---
  console.log("\n--- Default consistency (from client config: weak) ---")
  const defaultRead = await client.query("SELECT * FROM readings")
  if (defaultRead.ok) {
    console.log(`  Rows: ${String(defaultRead.value.values.length)}`)
  }

  console.log("\nDone.")
}

main().catch(console.error)
