import type { FetchFunction } from "./types.js"

/** The part of Deno's API this module uses. */
type DenoHttp = {
  createHttpClient?: (options: { poolMaxIdlePerHost: number }) => { close: () => void }
}

/** Sends writes so that the runtime never resends one by itself. */
export type WriteFetch = {
  fetch: FetchFunction
  /** Release what `fetch` holds open. A later `fetch` holds nothing. */
  close: () => void
}

/**
 * Deno's `fetch` resends any request, a POST included, when a pooled connection closes after the
 * server read it but before it answered, so a write could be applied twice. A connection that is
 * never reused isn't resent on. Bun and Node.js don't resend, and use their own `fetch`.
 * @returns a stand-in for the global `fetch` to send writes with
 */
export function createWriteFetch(): WriteFetch {
  const deno = (globalThis as { Deno?: DenoHttp }).Deno
  const createHttpClient = deno?.createHttpClient
  if (createHttpClient === undefined) {
    return { fetch: globalThis.fetch, close: () => undefined }
  }
  let client: { close: () => void } | undefined
  let closed = false
  return {
    // The HTTP client opens with the first write, so a client that only reads holds none.
    fetch: async (input, init) => {
      if (!closed) {
        client ??= createHttpClient({ poolMaxIdlePerHost: 0 })
      }
      const unpooled: RequestInit & { client?: unknown } = { ...init, client }
      return globalThis.fetch(input, unpooled)
    },
    close: () => {
      closed = true
      client?.close()
      client = undefined
    }
  }
}
