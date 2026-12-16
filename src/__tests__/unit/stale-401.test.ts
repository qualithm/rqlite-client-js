import { afterEach, describe, expect, it, vi } from "vitest"

import { RqliteClient } from "../../client"
import type { RqliteClientError } from "../../errors"
import type { Result } from "../../result"
import type { RqliteAuth } from "../../types"
import { settle } from "../settle"

// qualithm/pm#5352: a 401 for a credential a sibling already replaced reuses the new one.

const basic = (password: string): string => `Basic ${btoa(`u:${password}`)}`

type Call = (client: RqliteClient) => Promise<Result<unknown, RqliteClientError>>

const CALLS: [name: string, call: Call][] = [
  ["query()", async (client) => settle(client.query("SELECT 1"))],
  ["ready()", async (client) => settle(client.ready())]
]

type Sent = {
  url: string
  auth: string | null
  answer: (response: Response) => void
  fail: () => void
}

/** A fetch whose calls the test answers one by one. */
function manualFetch(): Sent[] {
  const sent: Sent[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          sent.push({
            url,
            auth: new Headers(init?.headers).get("Authorization"),
            answer: resolve,
            fail: () => {
              reject(new TypeError("fetch failed"))
            }
          })
        })
    )
  )
  return sent
}

function success(): Response {
  return new Response('{"results":[{"columns":["x"],"types":["integer"],"values":[[1]]}]}')
}

/** A provider whose password is "1", then "2", and so on. */
function rotating(): ReturnType<typeof vi.fn<() => RqliteAuth>> {
  let n = 0
  return vi.fn(() => ({ username: "u", password: String(++n) }))
}

async function sentCount(sent: Sent[], count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(sent).toHaveLength(count)
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(CALLS)("stale 401 on %s", (_name, call) => {
  function createClient(authProvider: () => RqliteAuth): RqliteClient {
    return new RqliteClient({
      host: "localhost:4001",
      hosts: ["localhost:4003"],
      clusterDiscovery: false,
      retryBaseDelayMs: 0,
      authProvider
    })
  }

  it("refreshes once when the second 401 arrives after the first refresh has settled", async () => {
    const sent = manualFetch()
    const provider = rotating()
    const client = createClient(provider)

    const first = call(client)
    await sentCount(sent, 1)
    const second = call(client)
    await sentCount(sent, 2)
    expect(sent.map(({ auth }) => auth)).toEqual([basic("1"), basic("1")])

    sent[0].answer(new Response("", { status: 401 }))
    await sentCount(sent, 3)
    sent[2].answer(success())
    expect((await first).ok).toBe(true)

    sent[1].answer(new Response("", { status: 401 }))
    await sentCount(sent, 4)
    sent[3].answer(success())
    expect((await second).ok).toBe(true)

    expect(sent.slice(2).map(({ auth }) => auth)).toEqual([basic("2"), basic("2")])
    expect(provider).toHaveBeenCalledTimes(2)
  })

  it("sends a sibling's refreshed credential when it fails over, without asking the provider", async () => {
    const sent = manualFetch()
    const provider = rotating()
    const client = createClient(provider)

    const failing = settle(client.query("SELECT 1"))
    await sentCount(sent, 1)
    const sibling = call(client)
    await sentCount(sent, 2)
    sent[1].answer(new Response("", { status: 401 }))
    await sentCount(sent, 3)
    sent[2].answer(success())
    await sibling

    sent[0].fail()
    await sentCount(sent, 4)
    expect(sent[3].url).toContain("localhost:4003")
    expect(sent[3].auth).toBe(basic("2"))
    sent[3].answer(success())

    expect((await failing).ok).toBe(true)
    expect(provider).toHaveBeenCalledTimes(2)
  })
})
