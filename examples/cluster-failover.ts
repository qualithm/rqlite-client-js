/**
 * Cluster failover example.
 *
 * Demonstrates leader redirect handling, node health checks, cluster inspection,
 * and cluster discovery with multiple seed hosts.
 *
 * Requires your own 3-node rqlite cluster, with nodes at `localhost:4001`, `localhost:4003`
 * and `localhost:4005`.
 *
 * @example
 * ```bash
 * bun run examples/cluster-failover.ts
 * ```
 */

/* eslint-disable no-console */

import { ConnectionError, createRqliteClient } from "@qualithm/rqlite-client"

async function main(): Promise<void> {
  console.log("=== Cluster Failover ===\n")

  // Connect with a seed host list. If localhost:4001 is unreachable, the client
  // will try localhost:4003 and localhost:4005 before giving up. Later requests pass over a node
  // that timed out or refused for a cool-down (1 second, doubling up to 30), then one request
  // probes it, and it is preferred again once it answers.
  // After the first successful request, /nodes is queried in the background and
  // the peer list is updated with the authoritative cluster membership.
  const client = createRqliteClient({
    host: "localhost:4001",
    hosts: ["localhost:4003", "localhost:4005"],
    followRedirects: true, // default
    clusterDiscovery: true, // default
    maxRetries: 5,
    retryBaseDelayMs: 200
  })

  // Check if the configured host is ready. This asks localhost:4001 alone: it never fails over,
  // so a node that is down is an error, not another node's answer.
  console.log("--- Node readiness ---")
  try {
    const { ready, url } = await client.ready({ timeoutMs: 1000 })
    console.log(`  ${url} ready: ${String(ready)}`)
  } catch (error) {
    if (!ConnectionError.isError(error)) {
      throw error
    }
    console.log(`  Health check failed: ${error.message}`)
  }

  // Check if the configured host is the leader
  const leader = await client.isLeader({ timeoutMs: 1000 })
  console.log(`  Is leader: ${String(leader)}`)

  // Check readiness without requiring a leader (useful during elections)
  console.log("\n--- Readiness without leader ---")
  const noLeader = await client.ready({ noleader: true })
  console.log(`  Ready (no leader required): ${String(noLeader.ready)}`)

  // List all nodes in the cluster
  console.log("\n--- Cluster nodes ---")
  const nodes = await client.nodes()
  for (const node of nodes) {
    const role = node.leader ? "leader" : "follower"
    const reachability = node.reachable ? "reachable" : "unreachable"
    console.log(
      `  ${node.id ?? node.addr} (${role}, ${reachability}) — ${node.apiAddr ?? node.error ?? "no address"}`
    )
  }

  // Include non-voter nodes
  console.log("\n--- All nodes (including non-voters) ---")
  const allNodes = await client.nodes({ nonvoters: true })
  console.log(`  Total nodes: ${String(allNodes.length)}`)

  // Get detailed node status
  console.log("\n--- Node status ---")
  const status = await client.status()
  const store = status.store as Record<string, unknown> | undefined
  if (store !== undefined) {
    console.log(`  Raft state: ${String(store.raft)}`)
  }

  // Disable cluster discovery when a load balancer handles node selection, and list no seeds
  // in hosts: the client then only ever talks to the configured host. Seeds in hosts would
  // still be tried on failover.
  console.log("\n--- Behind a load balancer (discovery disabled) ---")
  const lbClient = createRqliteClient({
    host: "my-rqlite-lb:4001",
    clusterDiscovery: false,
    timeoutMs: 5000
  })
  const lbReady = await lbClient.ready()
  console.log(`  Load balancer ready: ${String(lbReady.ready)}`)

  // Demonstrate retry behavior on connection failure
  console.log("\n--- Retry on failure ---")
  const unreachable = createRqliteClient({
    host: "localhost:9999",
    hosts: ["localhost:9998", "localhost:9997"],
    maxRetries: 2,
    retryBaseDelayMs: 100,
    timeoutMs: 1000
  })
  try {
    await unreachable.query("SELECT 1")
  } catch (error) {
    if (!ConnectionError.isError(error)) {
      throw error
    }
    console.log(`  Failed after retries across all peers: ${error.message}`)
  }

  console.log("\nDone.")
}

main().catch(console.error)
