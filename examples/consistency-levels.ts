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
  console.log(`  Rows: ${String(none.values.length)}, time: ${String(none.time)}s`)

  // --- Weak: reads from leader (default for most deployments) ---
  console.log("\n--- Weak consistency (leader read) ---")
  const weak = await client.query("SELECT * FROM readings", undefined, { level: "weak" })
  console.log(`  Rows: ${String(weak.values.length)}, time: ${String(weak.time)}s`)

  // --- Linearizable: the leader confirms it still leads first. Use it to read your own writes ---
  console.log("\n--- Linearizable consistency (read your own writes) ---")
  const linearizable = await client.query("SELECT * FROM readings", undefined, {
    level: "linearizable"
  })
  console.log(`  Rows: ${String(linearizable.values.length)}, time: ${String(linearizable.time)}s`)

  // --- Strong: the same guarantee, but every read is written to the Raft log ---
  console.log("\n--- Strong consistency (read through the Raft log) ---")
  const strong = await client.query("SELECT * FROM readings", undefined, { level: "strong" })
  console.log(`  Rows: ${String(strong.values.length)}, time: ${String(strong.time)}s`)

  // --- Auto: none on a read-only node, weak on any other ---
  console.log("\n--- Auto consistency (the node chooses) ---")
  const auto = await client.query("SELECT * FROM readings", undefined, { level: "auto" })
  console.log(`  Rows: ${String(auto.values.length)}, time: ${String(auto.time)}s`)

  // --- Freshness: bounded staleness for none and auto reads ---
  // The leader ignores freshness, so read from a follower or read-only node. clusterDiscovery is
  // off so the read stays on that node.
  console.log("\n--- Freshness control (follower read) ---")
  const follower = createRqliteClient({
    host: process.env.RQLITE_FOLLOWER ?? "localhost:4003",
    clusterDiscovery: false
  })
  try {
    const fresh = await follower.query("SELECT * FROM readings", undefined, {
      level: "none",
      freshness: { freshness: "5s", freshnessStrict: true }
    })
    console.log(`  Fresh read rows: ${String(fresh.values.length)}`)
  } catch (error) {
    if (!QueryError.isError(error) || error.message !== "stale read") {
      throw error
    }
    console.log("  Follower is staler than 5s; retry, or read at weak from the leader")
  }
  follower.destroy()

  // --- Default consistency from client config ---
  console.log("\n--- Default consistency (from client config: weak) ---")
  const defaultRead = await client.query("SELECT * FROM readings")
  console.log(`  Rows: ${String(defaultRead.values.length)}`)

  console.log("\nDone.")
}

main().catch(console.error)
