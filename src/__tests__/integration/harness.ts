/**
 * Integration test harness for rqlite.
 *
 * Starts the rqlite containers in a compose project of their own, on host ports Docker picks, so a
 * run never collides with another rqlite on this machine or tears down a container started by hand:
 * `rqlite` with auth off, and `rqlite-auth` with the users in `auth.json`.
 *
 * Requires Docker to be running.
 */

import { execFileSync } from "node:child_process"
import { createServer } from "node:net"
import { resolve } from "node:path"

const COMPOSE_FILE = resolve(import.meta.dirname, "../../../docker-compose.test.yaml")
const PROJECT = `rqlite-client-it-${String(process.pid)}-${String(Date.now())}`
const HEALTH_CHECK_INTERVAL = 500
const HEALTH_CHECK_TIMEOUT = 30_000

let host: string | undefined
let authHost: string | undefined

/** The user `auth.json` grants every permission on `rqlite-auth`. */
export const AUTH_USER = { username: "admin", password: "integration-test-only" }

function compose(...args: string[]): string {
  return execFileSync("docker", ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, ...args], {
    encoding: "utf8",
    stdio: "pipe"
  })
}

function publishedPort(service: string): string {
  return compose("port", service, "4001").trim().split("\n")[0]
}

/**
 * Starts this run's rqlite containers and finds the host ports Docker published them on.
 *
 * @throws {Error} when a container doesn't start or its port can't be read
 */
export function startRqlite(): void {
  try {
    compose("up", "-d", "--wait")
    host = publishedPort("rqlite")
    authHost = publishedPort("rqlite-auth")
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`failed to start rqlite container: ${message}`, {
      cause: error
    })
  }
}

/** Stops and removes this run's rqlite containers and their volumes, and nothing else. */
export function stopRqlite(): void {
  compose("down", "-v")
}

/**
 * Waits for rqlite to become ready by polling the /readyz endpoint.
 *
 * @throws {Error} when it isn't ready in time
 */
export async function waitForReady(): Promise<void> {
  const deadline = Date.now() + HEALTH_CHECK_TIMEOUT

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://${getRqliteHost()}/readyz`)
      if (response.status === 200) {
        return
      }
    } catch {
      // Not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_CHECK_INTERVAL))
  }

  throw new Error(`rqlite did not become ready within ${String(HEALTH_CHECK_TIMEOUT)}ms`)
}

/**
 * The rqlite host address for test clients.
 *
 * @returns `host:port` of this run's container
 * @throws {Error} before `startRqlite` has run
 */
export function getRqliteHost(): string {
  if (host === undefined) {
    throw new Error("rqlite has not been started")
  }
  return host
}

/**
 * The auth-enabled rqlite host address for test clients.
 *
 * @returns `host:port` of this run's `rqlite-auth` container
 * @throws {Error} before `startRqlite` has run
 */
export function getRqliteAuthHost(): string {
  if (authHost === undefined) {
    throw new Error("rqlite has not been started")
  }
  return authHost
}

/** A node of the `cluster` profile in `docker-compose.test.yaml`. */
export type ClusterNode = "rqlite-node-1" | "rqlite-node-2" | "rqlite-node-3" | "rqlite-node-4"

const CLUSTER_NODES: ClusterNode[] = [
  "rqlite-node-1",
  "rqlite-node-2",
  "rqlite-node-3",
  "rqlite-node-4"
]

/** A free local TCP port, found by binding port 0 and releasing it. */
async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => {
        if (address !== null && typeof address === "object") {
          resolvePort(address.port)
        } else {
          reject(new Error("no port bound"))
        }
      })
    })
  })
}

/**
 * A 3-node rqlite cluster, plus a spare fourth node, in a compose project of its own.
 *
 * Each node advertises the host port it is published on, so `/nodes`, redirects and discovery hand
 * the client addresses it can reach.
 */
export class RqliteCluster {
  private readonly project = `rqlite-client-cluster-${String(process.pid)}-${String(Date.now())}`
  private readonly ports = new Map<ClusterNode, number>()

  private compose(...args: string[]): string {
    const env: Record<string, string | undefined> = { ...process.env }
    for (const [node, port] of this.ports) {
      env[`RQLITE_NODE_${node.slice(-1)}_PORT`] = String(port)
    }
    return execFileSync(
      "docker",
      ["compose", "-p", this.project, "-f", COMPOSE_FILE, "--profile", "cluster", ...args],
      { encoding: "utf8", stdio: "pipe", env }
    )
  }

  /**
   * Starts nodes 1 to 3 and waits for them to elect a leader.
   *
   * @throws {Error} when the cluster doesn't come up
   */
  async start(): Promise<void> {
    for (const node of CLUSTER_NODES.slice(0, 3)) {
      this.ports.set(node, await freePort())
    }
    this.compose("up", "-d", "--wait", "rqlite-node-1", "rqlite-node-2", "rqlite-node-3")
  }

  /** Stops and removes every node and volume of this cluster, and nothing else. */
  down(): void {
    this.compose("down", "-v")
  }

  /**
   * The address a client reaches a node at.
   *
   * @param node the node
   * @returns `127.0.0.1:port`
   */
  host(node: ClusterNode): string {
    const port = this.ports.get(node)
    if (port === undefined) {
      throw new Error("cluster has not been started")
    }
    return `127.0.0.1:${String(port)}`
  }

  /**
   * Stops a node's container, keeping its data.
   *
   * @param node the node
   */
  stop(node: ClusterNode): void {
    this.compose("stop", node)
  }

  /**
   * Starts a node (again, or for the first time) and waits for it to be ready.
   *
   * @param node the node
   */
  async startNode(node: ClusterNode): Promise<void> {
    // A node first started here gets its port now, so no port sits reserved but unbound all run.
    if (!this.ports.has(node)) {
      this.ports.set(node, await freePort())
    }
    this.compose("up", "-d", "--wait", node)
  }

  /**
   * Finds the node that reports itself as leader, polling until one does.
   *
   * @param among the nodes to ask
   * @returns the leader
   * @throws {Error} when none reports leadership in time
   */
  async leader(among: ClusterNode[]): Promise<ClusterNode> {
    const deadline = Date.now() + HEALTH_CHECK_TIMEOUT
    while (Date.now() < deadline) {
      for (const node of among) {
        try {
          const response = await fetch(`http://${this.host(node)}/status`)
          const status = (await response.json()) as { store?: { raft?: { state?: string } } }
          if (status.store?.raft?.state === "Leader") {
            return node
          }
        } catch {
          // Node down or not answering yet
        }
      }
      await new Promise((resolve) => setTimeout(resolve, HEALTH_CHECK_INTERVAL))
    }
    throw new Error(`no leader among ${among.join(", ")}`)
  }

  /**
   * Removes a node from the cluster's configuration, through the current leader.
   *
   * @param node the node to remove
   * @param via the leader to ask
   * @throws {Error} when the leader refuses
   */
  async remove(node: ClusterNode, via: ClusterNode): Promise<void> {
    const response = await fetch(`http://${this.host(via)}/remove`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: node.slice(-1) })
    })
    if (!response.ok) {
      throw new Error(`remove ${node} failed: ${String(response.status)}`)
    }
  }
}
