/// <reference lib="deno.window" />

/**
 * mTLS on Deno: a fetch that presents a client certificate, for the client's `fetch` option.
 *
 * Checked with `deno check`, so a wrong `Deno.createHttpClient` option fails CI.
 */

/**
 * Build a fetch that verifies the server against `ca` and presents `cert` and `key`.
 * @param ca the PEM CA certificate
 * @param cert the PEM client certificate chain
 * @param key the PEM client private key
 * @returns a fetch to pass as the client's `fetch` option
 */
export function mtlsFetch(ca: string, cert: string, key: string): typeof fetch {
  // Deno's fetch resends a request when a pooled connection drops, which could apply a write twice.
  const client = Deno.createHttpClient({ caCerts: [ca], cert, key, poolMaxIdlePerHost: 0 })
  return (input, init) => fetch(input, { ...init, client })
}
