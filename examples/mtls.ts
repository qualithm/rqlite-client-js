/**
 * mTLS (mutual TLS) example.
 *
 * Demonstrates injecting a custom fetch function to enable client certificate
 * authentication for Node.js, Bun, and Deno runtimes.
 *
 * Requires a running rqlite node configured with mTLS.
 *
 * @example
 * ```bash
 * bun run examples/mtls.ts
 * ```
 */

/* eslint-disable no-console */

import { readFileSync } from "node:fs"

import { createRqliteClient, type FetchFunction } from "@qualithm/rqlite-client"

// Load client certificate and key from disk.
function loadCredentials(): { ca: string; cert: string; key: string } {
  return {
    ca: readFileSync("certs/ca.pem", "utf-8"),
    cert: readFileSync("certs/client-cert.pem", "utf-8"),
    key: readFileSync("certs/client-key.pem", "utf-8")
  }
}

async function main(): Promise<void> {
  console.log("=== mTLS (Custom Fetch) ===\n")

  const { ca, cert, key } = loadCredentials()

  // -------------------------------------------------------------------------
  // Node.js — use undici Agent to attach client certificates.
  //
  //   import { Agent, fetch as undiciFetch } from "undici"
  //   const agent = new Agent({ connect: { ca, cert, key } })
  //   const customFetch: typeof fetch = (input, init) =>
  //     undiciFetch(input, { ...init, dispatcher: agent })
  //
  // -------------------------------------------------------------------------
  // Deno — see deno/mtls.ts, which builds the fetch with Deno.createHttpClient.
  // -------------------------------------------------------------------------

  // Bun — pass tls options directly in the fetch init.
  const customFetch: FetchFunction = async (input, init) =>
    fetch(input, { ...init, tls: { ca, cert, key } })

  console.log("--- Creating client with custom fetch ---")
  const client = createRqliteClient({
    host: "localhost:4001",
    tls: true,
    fetch: customFetch
  })

  const result = await client.ready()
  if (result.ok) {
    console.log(`  Node ready: ${String(result.value.ready)}`)
  } else {
    console.log(`  Connection failed: ${result.error.message}`)
  }

  console.log("\nDone.")
}

main().catch(console.error)
