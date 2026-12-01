import {afterEach, describe, expect, it, vi} from "vitest"
import {requestReviews, requestReviewsApart, startReviewQueue} from "src/app/util/reviews"

// How the app asks relays for reviews and when it sends the anonymous queue (src/app/util/reviews),
// with the network and the queue itself replaced by stand-ins that note what was asked.

const seen = vi.hoisted(() => ({loads: [] as any[], runs: [] as number[]}))

const ME = "aa".repeat(32)
const X = "bb".repeat(32)
const Y = "cc".repeat(32)
const Z = "dd".repeat(32)
const DEFAULT = "wss://default.example"

// A person's own read relay, named after the person.
const own = (pk: string) => `wss://own-${pk.slice(0, 4)}.example`

vi.mock("src/engine", () => ({
  env: {DEFAULT_RELAYS: ["wss://default.example"]},
  myLoad: async (options: any) => {
    seen.loads.push(options)

    return []
  },
  userSettings: {get: () => ({enable_market: true})},
}))

vi.mock("src/engine/core", () => ({
  getWriteRelays: () => [],
  pubkey: {get: () => "aa".repeat(32)},
  publisher: {get: () => ({})},
  relayLists: {get: () => ({readUrls: () => ({get: () => []})})},
  resolveRelays: async (selections: any[]) =>
    selections.map(s => `wss://own-${s.route.pubkey.slice(0, 4)}.example`),
}))

vi.mock("src/domain", async () => ({
  ...(await vi.importActual<any>("src/domain/marketReview")),
  runReviewQueue: async () => {
    seen.runs.push(Date.now())

    return 0
  },
}))

const settle = () => new Promise(resolve => setTimeout(resolve, 100))

afterEach(() => {
  seen.loads = []
  seen.runs = []
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("asking for reviews", () => {
  it("asks for each person on My Orders alone, at the defaults and that person's own relays", async () => {
    requestReviewsApart([ME, X, Y, X])
    await settle()

    expect(seen.loads).toHaveLength(3)

    for (const load of seen.loads) {
      const people = load.filters.flatMap((f: any) => f["#p"])

      expect(people).toHaveLength(1)
      expect(load.relays).toEqual([DEFAULT, own(people[0])])
    }

    expect(seen.loads.map(l => l.filters[0]["#p"][0]).sort()).toEqual([ME, X, Y].sort())
  })

  it("still asks for the people on a public screen together", async () => {
    requestReviews([Z, "ee".repeat(32)])
    await settle()

    expect(seen.loads).toHaveLength(1)
    expect(seen.loads[0].filters[0]["#p"]).toEqual([Z, "ee".repeat(32)])
  })
})

describe("the anonymous queue's timer", () => {
  it("first runs after the random wait, never at a fixed ten minutes, then at random times", async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, "random").mockReturnValue(0.99)

    const opened = Date.now()
    const stop = startReviewQueue()

    await vi.advanceTimersByTimeAsync(40 * 60 * 1000)
    stop()

    const at = seen.runs.map(t => (t - opened) / 1000)

    // 1 minute plus 99% of 14 minutes, then 10 minutes plus 99% of 5 minutes after each run.
    expect(at).toEqual([891.6, 1788.6])
  })

  it("stops when the app closes", async () => {
    vi.useFakeTimers()

    const stop = startReviewQueue()

    stop()
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)

    expect(seen.runs).toHaveLength(0)
  })
})
