/**
 * Client lifecycle example.
 *
 * Demonstrates `destroy()` for cleanup, `AbortSignal` for request cancellation,
 * and `serverVersion()` for runtime version checks.
 *
 * Requires a running rqlite node (see examples/README.md).
 *
 * @example
 * ```bash
 * bun run examples/client-lifecycle.ts
 * ```
 */

/* eslint-disable no-console */

import { ConnectionError, createRqliteClient } from "@qualithm/rqlite-client"

async function main(): Promise<void> {
  console.log("=== Client Lifecycle ===\n")

  const client = createRqliteClient({ host: "localhost:4001", timings: true })

  // --- Server version ---
  console.log("--- Server version ---")
  const version = await client.serverVersion()
  console.log(`  rqlite version: ${version ?? "unknown"}`)

  // --- AbortSignal: cancel a request ---
  console.log("\n--- Abort signal ---")
  const controller = new AbortController()

  // Abort after 50ms to demonstrate cancellation
  setTimeout(() => {
    controller.abort()
  }, 50)

  try {
    await client.query("SELECT 1", undefined, { signal: controller.signal })
    console.log("  Query completed before abort")
  } catch (error) {
    if (!ConnectionError.isError(error) || error.reason !== "aborted") {
      throw error
    }
    console.log(`  Request canceled: ${error.message}`)
  }

  // --- Timeout: per-request timeout override ---
  console.log("\n--- Per-request timeout ---")
  const quick = await client.query("SELECT 1", undefined, { timeoutMs: 5000 })
  console.log(`  Query completed within timeout (time: ${String(quick.time)}s)`)

  // --- destroy(): clean up the client ---
  console.log("\n--- Client destroy ---")
  console.log(`  Destroyed before: ${String(client.destroyed)}`)
  client.destroy()
  console.log(`  Destroyed after: ${String(client.destroyed)}`)

  // All subsequent requests fail immediately
  try {
    await client.query("SELECT 1")
  } catch (error) {
    if (!ConnectionError.isError(error)) {
      throw error
    }
    console.log(`  Post-destroy request failed: ${error.message}`)
  }

  console.log("\nDone.")
}

main().catch(console.error)
