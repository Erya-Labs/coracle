import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"

let login = {}

// The app's network is not needed here: each test hands in the relays it asks.
vi.mock("src/engine/core", () => ({network: {}, app: {get: () => login}}))

const DAY = 86_400
const START = Date.UTC(2026, 10, 5, 12) / 1000
const ME = "aa".repeat(32)

let count = 0

const message = (created_at: number) => ({id: String(++count), created_at}) as any

// What a relay answers: its newest messages in the range asked for, at most `cap` of them.
const answer = (events: any[], filter: any, cap = 500) =>
  events
    .filter(e => e.created_at >= (filter.since ?? 0) && e.created_at <= (filter.until ?? Infinity))
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, Math.min(cap, filter.limit))

// Looks at the relays and notes what they were asked for and what they gave.
const looker = async (answers: Record<string, (filter: any) => any>) => {
  vi.resetModules()

  const {readOrderMessages} = await import("src/engine/orderMessages")
  const got = new Set<string>()
  const asked: Record<string, any[]> = {}

  const ask = async (url: string, filter: any, onEvent: () => void) => {
    const events = await answers[url](filter)

    if (events?.length) onEvent()
    ;(asked[url] ??= []).push(filter)
    events?.forEach(e => got.add(e.id))

    return {events: events ?? [], ended: events !== null}
  }

  return {got, asked, look: () => readOrderMessages(Object.keys(answers), ME, {ask, wait: 1000})}
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: START * 1000})
})

afterEach(() => {
  vi.useRealTimers()
})

describe("asking the relays for one event", () => {
  const EVENT = {id: "ab"} as any
  const ASKED = {
    has: {events: [EVENT], ended: true},
    hasNot: {events: [], ended: true},
    silent: {events: [], ended: false},
  } as any

  const askFor = async (urls: string[]) => {
    vi.resetModules()

    const {askForEvent} = await import("src/engine/orderMessages")

    return askForEvent(urls, "ab", async (url, filter) => {
      expect(filter).toEqual({ids: ["ab"]})

      if (!ASKED[url]) throw new Error("no connection")

      return ASKED[url]
    })
  }

  it("is answered to the end only when every relay was", async () => {
    expect(await askFor(["hasNot", "has"])).toEqual({events: [EVENT], ended: true})
    expect(await askFor(["hasNot", "hasNot"])).toEqual({events: [], ended: true})
    expect((await askFor(["hasNot", "silent"])).ended).toBe(false)
    expect((await askFor(["hasNot", "broken"])).ended).toBe(false)
    expect((await askFor([])).ended).toBe(false)
  })
})

describe("reading the messages of orders from a relay", () => {
  it("finds one behind two thousand newer messages", async () => {
    const order = message(START - 2 * DAY)
    const events = [...Array.from({length: 2000}, (_, i) => message(START - i)), order]
    const {got, look} = await looker({a: f => answer(events, f)})

    await look()

    expect(got.size).toBe(events.length)
    expect(got.has(order.id)).toBe(true)
  })

  it("gets past a page whose messages all have the same date", async () => {
    const order = message(START - DAY)
    const flood = Array.from({length: 700}, () => message(START + DAY))
    const {got, look} = await looker({a: f => answer([...flood, order], f)})

    await look()

    expect(got.has(order.id)).toBe(true)
  })

  it("reads each relay by itself, and doesn't wait for one that never answers", async () => {
    const a = Array.from({length: 900}, (_, i) => message(START - i))
    const b = [...a.slice(0, 600), message(START - 2 * DAY)]
    const {got, look} = await looker({
      a: f => answer(a, f, 100),
      b: f => answer(b, f),
      c: () => null,
    })

    await look()

    expect(got.size).toBe(901)
  })

  it("stops at a relay that never ends, and goes on from there at the next look", async () => {
    const endless = (f: any) =>
      Array.from({length: 500}, (_, i) => message((f.until ?? START) - i - 1))
    const {asked, look} = await looker({a: endless})

    await look()

    const {length} = asked.a

    expect(length).toBe(20)

    await look()
    expect(asked.a).toHaveLength(2 * length)
    expect(asked.a[length].until).toBeLessThan(asked.a[length - 1].until)
  })

  it("stops at a relay that gives the same messages again and again", async () => {
    const same = Array.from({length: 500}, (_, i) => message(START - i))
    const {asked, look} = await looker({a: () => same})

    await look()

    expect(asked.a).toHaveLength(20)
  })

  it("finds a message that arrives later behind a flood, without reading everything again", async () => {
    const old = Array.from({length: 1200}, (_, i) => message(START - 10 * DAY - i))
    const events = [...old]
    const {got, asked, look} = await looker({a: f => answer(events, f)})

    await look()

    // Sent now, with a date from up to two days before, as each private message has.
    vi.setSystemTime((START + 600) * 1000)

    const proof = message(START - 2 * DAY + 700)

    events.push(proof, ...Array.from({length: 4000}, (_, i) => message(START + 600 - i)))

    const before = asked.a.length

    await look()

    expect(got.has(proof.id)).toBe(true)
    expect(asked.a.slice(before).every(f => f.since > START - 5 * DAY)).toBe(true)
  })

  it("waits longer for a relay that gives messages than for one that gives nothing", async () => {
    const slow = (ms: number) => new Promise(resolve => setTimeout(() => resolve([]), ms))
    const giving = await looker({a: f => (f.until ? slow(5000) : [message(START)])})
    const mute = await looker({a: () => slow(5000)})
    const time = async (look: () => Promise<void>) => {
      const start = performance.now()

      await look()

      return performance.now() - start
    }

    expect(await time(mute.look)).toBeLessThan(600)
    expect(await time(giving.look)).toBeGreaterThan(900)
  })

  it("reads all of it again after a change of account, when the app starts with no messages", async () => {
    const order = message(START - 30 * DAY)
    const {got, look} = await looker({a: f => answer([order], f)})

    await look()
    got.clear()
    await look()
    expect(got.size).toBe(0)

    login = {}
    await look()
    expect(got.has(order.id)).toBe(true)
  })

  it("takes no answer for the end", async () => {
    let silent = true
    const order = message(START - 30 * DAY)
    const {got, look} = await looker({a: f => (silent ? null : answer([order], f))})

    await look()
    silent = false
    await look()

    expect(got.has(order.id)).toBe(true)
  })
})
