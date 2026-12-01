import {afterEach, describe, expect, it, vi} from "vitest"
import {
  refreshReviewsApart,
  requestReviews,
  requestReviewsApart,
  reviewsForVisit,
  startReviewQueue,
} from "src/app/util/reviews"
import {reviewTransport} from "src/domain"
import {reviewPeopleOf} from "src/domain/marketOrder"

// How the app asks relays for reviews and when it sends the anonymous queue (src/app/util/reviews),
// with the network and the queue itself replaced by stand-ins that note what was asked.

const seen = vi.hoisted(() => ({
  loads: [] as any[],
  runs: [] as number[],
  // How many own read relays each person has.
  each: 1,
  // The user's write relays, and the relays that kept a named review.
  write: [] as string[],
  kept: [] as string[],
  published: [] as any[],
}))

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
  getWriteRelays: () => seen.write,
  pubkey: {get: () => "aa".repeat(32)},
  publisher: {
    get: () => ({
      publish: (request: any) => {
        seen.published.push(request)

        return {
          settled: async () => undefined,
          getUrlsWithStatus: () => seen.kept,
        }
      },
    }),
  },
  relayLists: {get: () => ({readUrls: () => ({get: () => []})})},
  // A person's own read relays: the first is named after the person, the others numbered.
  resolveRelays: async (selections: any[], {limit}: {limit?: number} = {}) => {
    const urls = selections.flatMap(s =>
      Array.from({length: seen.each}, (_, i) => {
        const own = `wss://own-${s.route.pubkey.slice(0, 4)}`

        return i === 0 ? `${own}.example` : `${own}-${i}.example`
      }),
    )

    return limit ? urls.slice(0, limit) : urls
  },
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
  seen.each = 1
  seen.write = []
  seen.kept = []
  seen.published = []
  vi.useRealTimers()
  vi.unstubAllGlobals()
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

  it("reaches at most 60 of My Orders' people's own relays in all", async () => {
    seen.each = 5

    const partners = Array.from({length: 40}, (_, i) => (0x1000 + i).toString(16).repeat(16))
    const people = [ME, ...partners]
    const ownOf = (pk: string) => {
      const base = `wss://own-${pk.slice(0, 4)}`

      return [`${base}.example`, ...[1, 2, 3, 4].map(i => `${base}-${i}.example`)]
    }

    refreshReviewsApart(people)
    await settle()

    expect(seen.loads).toHaveLength(41)

    const reached = new Set(seen.loads.flatMap(l => l.relays).filter(r => r !== DEFAULT))

    expect(reached.size).toBe(60)

    // Still one person per request, at the defaults and only that person's own relays.
    for (const load of seen.loads) {
      const [pk] = load.filters[0]["#p"]

      expect(load.filters[0]["#p"]).toHaveLength(1)
      expect(load.relays[0]).toBe(DEFAULT)
      expect(ownOf(pk)).toEqual(expect.arrayContaining(load.relays.slice(1)))
    }

    // The user's own relays come first.
    const mine = seen.loads.find(l => l.filters[0]["#p"][0] === ME)

    expect(mine.relays).toEqual([DEFAULT, ...ownOf(ME)])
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

describe("the people My Orders asks for again", () => {
  const order = (state: string, buyerKey: string, providerKey: string) => ({
    buyerKey,
    providerKey,
    order: {state},
  })

  it("are the user and the people in orders still open; everyone once on opening", () => {
    const threads = [
      order("AWAITING_PAYMENT", ME, X),
      order("SETTLED", ME, Y),
      order("RELEASED", Z, ME),
      order("RELEASED", ME, "ee".repeat(32)),
    ]

    expect(reviewPeopleOf(threads, ME)).toEqual([ME, X, Y, Z, "ee".repeat(32)])
    // A seller's order is closed once the key is out; a buyer's is still open.
    expect(reviewPeopleOf(threads, ME, {openOnly: true})).toEqual([ME, X, "ee".repeat(32)])
  })

  it("include the people in closed orders again each time the screen opens, each asked once", async () => {
    // People no other test asks for, as the module remembers who was asked.
    const me = "a1".repeat(32)
    const open = "b1".repeat(32)
    const closed = "c1".repeat(32)
    const threads = [order("AWAITING_PAYMENT", me, open), order("SETTLED", me, closed)]
    const asked = async () => {
      await settle()

      const people = seen.loads.map(l => l.filters[0]["#p"][0]).sort()

      seen.loads = []

      return people
    }

    // The screen opens; the score on a card asks for its person first.
    const firstVisit = reviewsForVisit()

    requestReviewsApart([closed])
    firstVisit(reviewPeopleOf(threads, me))
    expect(await asked()).toEqual([me, open, closed].sort())

    // The next poll asks for no one again, and the refresh a minute later leaves out the closed order.
    firstVisit(reviewPeopleOf(threads, me))
    expect(await asked()).toEqual([])
    refreshReviewsApart(reviewPeopleOf(threads, me, {openOnly: true}))
    expect(await asked()).toEqual([me, open].sort())

    // The screen opens again.
    const secondVisit = reviewsForVisit()

    requestReviewsApart([closed])
    secondVisit(reviewPeopleOf(threads, me))
    expect(await asked()).toEqual([me, open, closed].sort())
  })
})

describe("sending a review", () => {
  // A relay connection in memory that answers each review as `answer` says for its address.
  class FakeWebSocket {
    static answer: (url: string) => boolean = () => true
    onopen: any
    onmessage: any
    onerror: any
    onclose: any

    constructor(public url: string) {
      setTimeout(() => this.onopen?.(), 0)
    }

    send(data: string) {
      const [, event] = JSON.parse(data)

      setTimeout(() => {
        this.onmessage?.({
          data: JSON.stringify(["OK", event.id, FakeWebSocket.answer(this.url), ""]),
        })
      }, 0)
    }

    close() {}
  }

  it("counts one without the name as sent only when a default relay kept it", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket)

    const event = {id: "ab".repeat(32), kind: 31555}
    const send = () => reviewTransport().sendAnonymous(event, X, [own(X), DEFAULT])

    FakeWebSocket.answer = url => url === own(X)
    expect(await send()).toBe(false)

    FakeWebSocket.answer = url => url === DEFAULT
    expect(await send()).toBe(true)
  })

  it("counts one with the name as posted only when the user's or a default relay kept it", async () => {
    const event = {id: "cd".repeat(32), kind: 31555}

    seen.write = ["wss://mine.example"]

    seen.kept = [own(X)]
    expect(await reviewTransport().publishNamed(event, X)).toBe(false)
    expect(seen.published[0].relays).toEqual(["wss://mine.example", own(X), DEFAULT])

    seen.kept = [own(X), "wss://mine.example/"]
    expect(await reviewTransport().publishNamed(event, X)).toBe(true)

    seen.kept = [DEFAULT]
    expect(await reviewTransport().publishNamed(event, X)).toBe(true)
  })
})
