import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {generateSecretKey} from "nostr-tools/pure"
import {
  BILL_RAN_OUT,
  LOCKED_FOR_OTHER,
  NOT_TAKEN,
  PAY_WORDS,
  TOO_LATE,
  UNSENT_WORDS,
} from "src/domain/marketLabels"
import {expiryOf, validExamples} from "src/util/bolt11.js"
import {
  FakeRelay,
  makeListing,
  makeParty,
  sealAs,
  stubFetch,
  tick,
  withKeyOf,
} from "../../utils/marketParty"

// A step of the user's counts only once a relay took the copy for the other person. Every party here has
// an event store, which holds what the app published also when no relay took it.

const PNG = new Uint8Array(512).map((_, i) => i % 251)

const now = () => Math.floor(Date.now() / 1000)

const person = (relay: FakeRelay, options = {reviews: false}) =>
  makeParty(
    relay,
    {sk: generateSecretKey(), storage: new Map(), messages: new Map(), events: new Map()},
    options,
  )

const start = async (options?: {reviews: boolean}) => {
  const relay = new FakeRelay()
  const seller = await person(relay, options)
  const buyer = await person(relay, options)

  return {relay, seller, buyer, listing: await makeListing(seller)} as any
}

const both = async (a: any, b: any) => {
  tick()
  await a.sync()
  await b.sync()
}

const settled = async (a: any, b: any) => {
  await both(a, b)
  await both(a, b)
}

const reopen = async (party: any, options = {reviews: false}) => {
  const again = await makeParty(party.relay, party, options)

  tick()
  await again.sync()

  return again
}

const realBill = async (msat = 21000n) => {
  const {billWriter} = await import("src/util/bolt11.js")
  const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()
  const preimage = crypto.getRandomValues(new Uint8Array(32))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", preimage))

  return {
    invoice: billWriter(doc).write(msat, hash, now()),
    preimage: Buffer.from(preimage).toString("hex"),
  }
}

// The messages one person got from the relay, each by the id of its wrap.
const gotBy = (relay: FakeRelay, party: any) =>
  relay.query([{kinds: [1059], "#p": [party.pk]}]).map(e => e.id)

const secretsOf = (party: any) => JSON.parse(party.storage.get("nenya-order-secrets") || "{}")

const waitingOf = (party: any) => Object.values(secretsOf(party) as any)[0] as any

const unsent = (party: any) => party.call((m: any, t: any) => m.unsentStep(t)?.step ?? null)

const propose = (ctx: any) => ctx.buyer.call((m: any) => m.proposeOrder(ctx.listing))
const accept = (ctx: any) => ctx.seller.call((m: any, t: any) => m.acceptOrder(t))
const commit = (ctx: any) => ctx.seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
const bill = (ctx: any) => ctx.seller.call((m: any, t: any) => m.sendBill(t, ctx.invoice))
const pay = (ctx: any) => ctx.buyer.call((m: any, t: any) => m.payAndProve(t, ctx.preimage))
const release = (ctx: any) => ctx.seller.call((m: any, t: any) => m.releaseKey(t))
const cancel = (ctx: any) => ctx.buyer.call((m: any, t: any) => m.cancelOrder(t))

// Every step of a trade, with the state it starts from and the one it leads to.
const STEPS: [string, "seller" | "buyer", (ctx: any) => Promise<any>, string, string][] = [
  ["accept", "seller", accept, "PROPOSED", "ACCEPTED"],
  ["file", "seller", commit, "ACCEPTED", "COMMITTED"],
  ["bill", "seller", bill, "COMMITTED", "AWAITING_PAYMENT"],
  ["proof", "buyer", pay, "AWAITING_PAYMENT", "PAID"],
  ["key", "seller", release, "PAID", "RELEASED"],
]

// Runs a trade up to the state a step starts from.
const upTo = async (ctx: any, state: string) => {
  Object.assign(ctx, await realBill())
  expect((await propose(ctx)).sent).toBe(true)
  await both(ctx.buyer, ctx.seller)

  for (const [, , press, from] of STEPS) {
    if (from === state) break

    expect((await press(ctx)).sent).toBe(true)
    await both(ctx.seller, ctx.buyer)
  }

  expect(ctx.seller.state()).toBe(state)
  expect(ctx.buyer.state()).toBe(state)
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("a step no relay took", () => {
  const cases = [
    ...STEPS,
    ["cancel", "buyer", cancel, "AWAITING_PAYMENT", "CANCELLED"] as (typeof STEPS)[number],
  ]

  for (const [step, who, press, from, to] of cases) {
    it(`doesn't count, and goes out again as the same message after a reload: ${step}`, async () => {
      const ctx = await start()
      const other = who === "seller" ? "buyer" : "seller"

      await upTo(ctx, from)

      const before = gotBy(ctx.relay, ctx[other]).length

      ctx.relay.refuse = (e: any) => e.kind === 1059
      expect(await press(ctx)).toMatchObject({sent: false, words: NOT_TAKEN, waiting: true})
      await settled(ctx.seller, ctx.buyer)

      // Still refused in an app opened again.
      ctx[who] = await reopen(ctx[who])
      await settled(ctx.seller, ctx.buyer)

      expect(ctx[who].state()).toBe(from)
      expect(ctx[other].state()).toBe(from)
      expect(await unsent(ctx[who])).toBe(step)
      expect(await unsent(ctx[other])).toBe(null)

      const [copy, own] = waitingOf(ctx[who]).unsent[ctx[who].pk][step].wraps

      ctx.relay.refuse = () => false
      ctx[who] = await reopen(ctx[who])
      await settled(ctx.seller, ctx.buyer)

      expect(ctx[who].state()).toBe(to)
      expect(ctx[other].state()).toBe(to)
      expect(await unsent(ctx[who])).toBe(null)
      expect(gotBy(ctx.relay, ctx[other]).slice(before)).toEqual([copy.id])
      expect(gotBy(ctx.relay, ctx[who])).toContain(own.id)

      // And nothing more goes out later.
      const count = ctx.relay.events.length

      await settled(ctx.seller, ctx.buyer)
      expect(ctx.relay.events.length).toBe(count)
    })
  }

  it("goes out again by itself in the same window, after a pause", async () => {
    const ctx = await start()

    await upTo(ctx, "PAID")
    ctx.relay.refuse = () => true
    await release(ctx)
    ctx.relay.refuse = () => false

    await ctx.seller.sync()
    await ctx.buyer.sync()
    expect(ctx.buyer.state()).toBe("PAID")

    await settled(ctx.seller, ctx.buyer)
    expect(ctx.buyer.state()).toBe("RELEASED")
    expect(ctx.seller.state()).toBe("RELEASED")
  })

  it("goes out again when the user asks, before the pause is over", async () => {
    const ctx = await start()

    await upTo(ctx, "PAID")
    ctx.relay.refuse = () => true
    await release(ctx)
    ctx.relay.refuse = () => false

    const {orderId} = ctx.seller.thread()

    expect((await ctx.seller.call((m: any) => m.sendWaiting(orderId, "key"))).sent).toBe(true)
    await ctx.buyer.sync()
    expect(ctx.buyer.state()).toBe("RELEASED")
  })

  it("is shown as an order of its own while its first message waits", async () => {
    const ctx = await start()
    const {relay, buyer, seller} = ctx

    relay.refuse = () => true
    expect(await propose(ctx)).toEqual({sent: false, words: NOT_TAKEN, waiting: true})
    await settled(buyer, seller)

    ctx.buyer = await reopen(buyer)

    const orders = await ctx.buyer.call((m: any) => m.unsentOrders())

    expect(orders).toEqual([
      {orderId: expect.any(String), title: "Lighthouse", to: seller.pk, sending: false},
    ])
    expect(ctx.buyer.thread()).toBeUndefined()

    relay.refuse = () => false
    ctx.buyer = await reopen(buyer)
    await settled(ctx.buyer, seller)

    expect(ctx.buyer.state()).toBe("PROPOSED")
    expect(seller.state()).toBe("PROPOSED")
    expect(seller.thread().orderId).toBe(orders[0].orderId)
    expect(await ctx.buyer.call((m: any) => m.unsentOrders())).toEqual([])
  })

  it("is one order, however often it is pressed, and none once its time is over", async () => {
    const ctx = await start()
    const {relay, buyer, seller} = ctx

    relay.refuse = () => true
    await propose(ctx)
    tick()
    await propose(ctx)

    expect(await buyer.call((m: any) => m.unsentOrders())).toHaveLength(1)

    // The seller had two days to accept it.
    tick(3 * 86_400)
    relay.refuse = () => false
    await settled(buyer, seller)

    expect(await buyer.call((m: any) => m.unsentOrders())).toEqual([])
    expect(seller.thread()).toBeUndefined()
    expect((await propose(ctx)).sent).toBe(true)
    await both(buyer, seller)
    expect(seller.state()).toBe("PROPOSED")
  })

  it("is a pretend payment that follows its bill later", async () => {
    const ctx = await start()

    await upTo(ctx, "COMMITTED")
    ctx.invoice = ""
    ctx.preimage = ""

    // The relay takes the bill's two copies and nothing after them.
    let published = 0

    ctx.relay.refuse = () => ++published > 2
    expect(await bill(ctx)).toEqual({sent: false, words: NOT_TAKEN, waiting: true})
    await settled(ctx.seller, ctx.buyer)

    expect(ctx.buyer.state()).toBe("AWAITING_PAYMENT")
    expect((await pay(ctx)).sent).toBe(false)
    expect(await unsent(ctx.seller)).toBe("practice")

    ctx.relay.refuse = () => false
    ctx.seller = await reopen(ctx.seller)
    await settled(ctx.seller, ctx.buyer)

    expect(await unsent(ctx.seller)).toBe(null)
    expect((await pay(ctx)).sent).toBe(true)
    await settled(ctx.seller, ctx.buyer)
    expect(ctx.seller.state()).toBe("PAID")
  })

  it("is a pretend bill, whose pretend payment never goes out before it", async () => {
    const ctx = await start()

    await upTo(ctx, "COMMITTED")
    ctx.invoice = ""
    ctx.relay.refuse = () => true
    await bill(ctx)
    await settled(ctx.seller, ctx.buyer)

    const {bill: first, practice} = waitingOf(ctx.seller).unsent[ctx.seller.pk]
    const before = gotBy(ctx.relay, ctx.buyer).length

    // Pressed again, it is the same bill.
    await bill(ctx)
    ctx.relay.refuse = (e: any) => e.id === first.wraps[0].id
    await settled(ctx.seller, ctx.buyer)
    expect(gotBy(ctx.relay, ctx.buyer)).toHaveLength(before)

    ctx.relay.refuse = () => false
    ctx.seller = await reopen(ctx.seller)
    await settled(ctx.seller, ctx.buyer)

    expect(gotBy(ctx.relay, ctx.buyer).slice(before)).toEqual([
      first.wraps[0].id,
      practice.wraps[0].id,
    ])
    expect(ctx.buyer.thread().requests.provider.invoice).toBe(first.what)
    expect(ctx.buyer.thread().vouchers.provider.invoice).toBe(first.what)
  })

  it("belongs to one account, also when both use the same browser", async () => {
    const relay = new FakeRelay()
    const storage = new Map<string, string>()
    const one = () => ({sk: generateSecretKey(), storage, messages: new Map(), events: new Map()})
    const seller = await makeParty(relay, one(), {reviews: false})
    const buyer = await makeParty(relay, one(), {reviews: false})
    const ctx = {relay, seller, buyer, listing: await makeListing(seller)} as any

    await upTo(ctx, "AWAITING_PAYMENT")
    relay.refuse = () => true
    await pay(ctx)

    expect(await unsent(buyer)).toBe("proof")
    expect(await unsent(seller)).toBe(null)
  })
})

describe("a step a relay took", () => {
  it("counts for both when the answer was lost and the other person built on it", async () => {
    const ctx = await start({reviews: true})
    const {relay, seller, buyer} = ctx

    Object.assign(ctx, await realBill())

    // The order: the seller's acceptance shows that it arrived.
    relay.lose = (e: any) => e.tags.some((t: string[]) => t[1] === seller.pk)
    expect((await propose(ctx)).sent).toBe(false)
    await both(buyer, seller)
    expect(buyer.thread()).toBeUndefined()
    expect((await accept(ctx)).sent).toBe(true)
    await both(seller, buyer)
    expect(buyer.state()).toBe("ACCEPTED")

    relay.lose = () => false
    await settled(buyer, seller)
    await commit(ctx)
    await settled(buyer, seller)

    // The bill: the buyer's payment proof shows that it arrived.
    relay.lose = (e: any) => e.tags.some((t: string[]) => t[1] === buyer.pk)
    expect((await bill(ctx)).sent).toBe(false)
    await both(seller, buyer)
    expect(seller.state()).toBe("COMMITTED")
    expect(buyer.state()).toBe("AWAITING_PAYMENT")
    expect((await pay(ctx)).sent).toBe(true)
    await both(buyer, seller)
    expect(seller.state()).toBe("PAID")

    // The payment proof: the key shows that it arrived.
    relay.lose = () => false
    expect((await release(ctx)).sent).toBe(true)
    await both(seller, buyer)
    expect(buyer.state()).toBe("RELEASED")
    expect(seller.state()).toBe("RELEASED")

    // Nothing was left over, and no message waited for another one.
    for (const party of [seller, buyer]) {
      expect(party.thread().log.filter((l: any) => !l.ok)).toEqual([])
    }
  })

  it("is a payment proof whose answer was lost, when the key comes back", async () => {
    const ctx = await start()

    await upTo(ctx, "AWAITING_PAYMENT")
    ctx.relay.lose = (e: any) => e.tags.some((t: string[]) => t[1] === ctx.seller.pk)
    expect((await pay(ctx)).sent).toBe(false)
    await ctx.seller.sync()
    expect(ctx.seller.state()).toBe("PAID")
    expect((await release(ctx)).sent).toBe(true)

    // The relay keeps losing its answers: the key alone shows that the proof arrived.
    ctx.buyer = await reopen(ctx.buyer)
    expect(ctx.buyer.state()).toBe("RELEASED")
    expect(ctx.buyer.thread().log.filter((l: any) => !l.ok)).toEqual([])
    expect(await unsent(ctx.buyer)).toBe(null)
  })

  it("is an acceptance whose answer was lost, when the buyer confirms it", async () => {
    const ctx = await start({reviews: true})
    const {relay, seller, buyer} = ctx

    await propose(ctx)
    await both(buyer, seller)
    relay.lose = (e: any) => e.tags.some((t: string[]) => t[1] === buyer.pk)
    expect((await accept(ctx)).sent).toBe(false)
    await both(seller, buyer)
    expect(buyer.state()).toBe("ACCEPTED")
    await seller.sync()
    expect(seller.state()).toBe("ACCEPTED")
    expect(seller.thread().review.buyerStatement).toBeTruthy()
  })

  it("is judged as of the time it was made, also when its answer shows up after the deadline", async () => {
    const ctx = await start({reviews: true})
    const {relay, seller, buyer} = ctx

    await propose(ctx)
    await both(buyer, seller)
    relay.lose = (e: any) => e.tags.some((t: string[]) => t[1] === buyer.pk)
    await accept(ctx)
    await buyer.sync()
    expect(buyer.state()).toBe("ACCEPTED")

    tick(3 * 86_400)
    await seller.sync()
    expect(seller.state()).toBe("ACCEPTED")
  })

  it("counts when the browser closed before the user's own copy went out", async () => {
    const ctx = await start()
    const {relay} = ctx

    await upTo(ctx, "PAID")

    // The own copy is never published: the app stops there.
    const publish = relay.publish

    relay.publish = async (e: any) =>
      e.tags.some((t: string[]) => t[1] === ctx.seller.pk) ? new Promise(() => {}) : publish(e)

    const stopped = await makeParty(relay, ctx.seller, {reviews: false})

    tick()
    await stopped.sync()
    void stopped.call((m: any, t: any) => m.releaseKey(t))
    await vi.waitFor(() => expect(waitingOf(stopped).unsent[stopped.pk].key.taken).toBe(true))

    const [, own] = waitingOf(stopped).unsent[stopped.pk].key.wraps

    ctx.seller.events.delete(own.id)
    relay.publish = publish
    ctx.seller = await reopen(ctx.seller)
    await settled(ctx.seller, ctx.buyer)

    expect(ctx.seller.state()).toBe("RELEASED")
    expect(ctx.buyer.state()).toBe("RELEASED")
    expect(gotBy(relay, ctx.seller)).toContain(own.id)
  })

  it("goes out once for two tabs", async () => {
    const ctx = await start()
    const {relay, buyer} = ctx

    await upTo(ctx, "PAID")

    const before = gotBy(relay, buyer).length

    relay.refuse = () => true
    await release(ctx)

    const tab = await reopen(ctx.seller)

    expect((await tab.call((m: any, t: any) => m.releaseKey(t))).sent).toBe(false)
    relay.refuse = () => false
    tick()
    ctx.seller.enter()
    await Promise.all([ctx.seller.sync(), tab.sync()])
    await settled(ctx.seller, tab)
    await buyer.sync()

    expect(gotBy(relay, buyer)).toHaveLength(before + 1)
    expect(buyer.state()).toBe("RELEASED")
    expect(tab.state()).toBe("RELEASED")
    expect(await unsent(tab)).toBe(null)
  })
})

describe("a step that makes no sense any more", () => {
  for (const [step, , press, from] of STEPS.slice(0, 3)) {
    it(`never goes out once the buyer cancelled: ${step}`, async () => {
      const ctx = await start()
      const {relay, seller, buyer} = ctx

      await upTo(ctx, from)

      const before = gotBy(relay, buyer).length

      relay.refuse = (e: any) => e.tags.some((t: string[]) => t[1] === buyer.pk)
      await press(ctx)
      await cancel(ctx)
      relay.refuse = () => false
      await settled(seller, buyer)

      expect(seller.state()).toBe("CANCELLED")
      expect(await unsent(seller)).toBe(null)
      expect(gotBy(relay, buyer).slice(before)).toHaveLength(1)
    })
  }

  it("is the cancellation of an order the buyer paid from another device", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "AWAITING_PAYMENT")
    relay.refuse = () => true
    await cancel(ctx)
    expect(await buyer.call((m: any, t: any) => m.cancelledHere(t))).toBe(true)
    relay.refuse = () => false

    const other = await makeParty(relay, {sk: buyer.sk, storage: new Map()}, {reviews: false})

    await other.sync()
    expect((await other.call((m: any, t: any) => m.payAndProve(t, ctx.preimage))).sent).toBe(true)
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")
    expect(seller.state()).toBe("PAID")
    expect(await buyer.call((m: any, t: any) => m.cancelledHere(t))).toBe(false)
    expect(await unsent(buyer)).toBe(null)
  })

  // Tried in vain, or sealed in a browser that then closed.
  for (const closed of [false, true]) {
    it(`is a bill that expired ${closed ? "while the browser was closed" : "while it waited"}, after which the seller can send another`, async () => {
      const ctx = await start()
      const {relay, buyer} = ctx

      await upTo(ctx, "COMMITTED")

      if (closed) {
        const {publish} = relay

        relay.publish = () => new Promise(() => {})
        void bill(ctx)
        await vi.waitFor(() =>
          expect(waitingOf(ctx.seller).unsent[ctx.seller.pk].bill).toBeTruthy(),
        )
        relay.publish = publish
      } else {
        relay.refuse = () => true
        await bill(ctx)
        relay.refuse = () => false
      }

      tick(2 * 86_400)
      ctx.seller = await reopen(ctx.seller)
      await settled(ctx.seller, buyer)

      // It never went out.
      expect(ctx.seller.state()).toBe("COMMITTED")
      expect(buyer.state()).toBe("COMMITTED")

      Object.assign(ctx, await realBill())
      expect((await bill(ctx)).sent).toBe(true)
      await settled(ctx.seller, buyer)
      expect(buyer.thread().requests.provider.invoice).toBe(ctx.invoice)
      expect(ctx.seller.state()).toBe("AWAITING_PAYMENT")
    })
  }
})

describe("a step whose time ran out while the app thought it was not sent", () => {
  // Opened again, and the first look ends before anything came from the relays.
  const reopenSlowly = async (party: any, options = {reviews: false}) => {
    const again = await makeParty(party.relay, party, options)

    await again.call((m: any) => m.processWraps([]))
    tick(3)

    return again
  }

  // The relay took the bill, its answer was lost, and the seller is back two days later.
  const billedInVain = async () => {
    const ctx = await start()
    const {relay, buyer} = ctx

    await upTo(ctx, "COMMITTED")
    relay.lose = (e: any) => e.kind === 1059
    expect((await bill(ctx)).waiting).toBe(true)
    relay.lose = () => false
    await buyer.sync()
    expect(buyer.state()).toBe("AWAITING_PAYMENT")
    tick(2 * 86_400)
    ctx.seller = await reopenSlowly(ctx.seller)
    await ctx.seller.sync()

    return ctx
  }

  it("is a bill the buyer paid in time, which counts when the payment proof comes", async () => {
    const ctx = await billedInVain()
    const {relay, seller, buyer} = ctx
    const {orderId} = seller.thread()
    const before = gotBy(relay, buyer).length
    const kept = waitingOf(seller).unsent[seller.pk].bill

    // The card offers another bill and says that this one may be paid.
    expect(seller.state()).toBe("COMMITTED")
    expect(await unsent(seller)).toBe(null)
    expect(await seller.call((m: any, t: any) => m.billRanOut(t))).toBe(true)

    // It goes out no more, whatever is pressed.
    expect(await seller.call((m: any) => m.sendWaiting(orderId, "bill"))).toEqual({
      sent: false,
      words: TOO_LATE,
    })
    expect(await bill(ctx)).toEqual({sent: false, words: BILL_RAN_OUT})
    expect(gotBy(relay, buyer)).toHaveLength(before)
    expect(waitingOf(seller).unsent[seller.pk].bill).toEqual(kept)

    expect((await pay(ctx)).sent).toBe(true)
    await settled(buyer, seller)
    expect(seller.state()).toBe("PAID")
    expect(seller.thread().log.filter((l: any) => !l.ok)).toEqual([])

    ctx.seller = await reopen(seller)
    expect(ctx.seller.state()).toBe("PAID")
    expect((await release(ctx)).sent).toBe(true)
    await settled(ctx.seller, buyer)
    expect(buyer.state()).toBe("RELEASED")
  })

  it("is a bill that gives way to the one the buyer paid, sent from another device", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "COMMITTED")
    relay.refuse = () => true
    await bill(ctx)
    relay.refuse = () => false

    const other = await makeParty(
      relay,
      {sk: seller.sk, storage: withKeyOf(seller)},
      {reviews: false},
    )

    await other.sync()
    Object.assign(ctx, await realBill())
    tick()
    expect((await other.call((m: any, t: any) => m.sendBill(t, ctx.invoice))).sent).toBe(true)
    await buyer.sync()
    expect((await pay(ctx)).sent).toBe(true)
    await both(buyer, seller)

    expect(seller.thread().requests.provider.invoice).toBe(ctx.invoice)
    expect(seller.state()).toBe("PAID")
  })

  it("is a pretend bill, after which the seller can send another", async () => {
    const ctx = await start()

    await upTo(ctx, "COMMITTED")
    Object.assign(ctx, {invoice: "", preimage: ""})
    ctx.relay.refuse = () => true
    await bill(ctx)
    ctx.relay.refuse = () => false
    tick(2 * 86_400)
    ctx.seller = await reopen(ctx.seller)

    // Its pretend payment waits with it.
    expect(await unsent(ctx.seller)).toBe(null)
    expect(await ctx.seller.call((m: any, t: any) => m.billRanOut(t))).toBe(false)

    expect((await bill(ctx)).sent).toBe(true)
    await settled(ctx.seller, ctx.buyer)
    expect((await pay(ctx)).sent).toBe(true)
    await settled(ctx.buyer, ctx.seller)
    expect(ctx.seller.state()).toBe("PAID")
  })

  it("is an order the seller accepted in time", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    relay.lose = (e: any) => e.kind === 1059
    expect((await propose(ctx)).waiting).toBe(true)
    relay.lose = () => false
    await seller.sync()
    expect((await accept(ctx)).sent).toBe(true)
    tick(3 * 86_400)
    ctx.buyer = await reopenSlowly(buyer)
    expect(ctx.buyer.thread()).toBeUndefined()
    await settled(ctx.buyer, seller)

    expect(ctx.buyer.thread().orderId).toBe(seller.thread().orderId)
    expect((await cancel(ctx)).sent).toBe(true)
    await both(ctx.buyer, seller)
    expect(seller.state()).toBe("CANCELLED")
  })

  it("is an acceptance the buyer confirmed in time", async () => {
    const ctx = await start({reviews: true})
    const {relay, seller, buyer} = ctx

    await propose(ctx)
    await both(buyer, seller)
    relay.lose = (e: any) => e.kind === 1059
    expect((await accept(ctx)).waiting).toBe(true)
    relay.lose = () => false

    const before = gotBy(relay, seller)

    await buyer.sync()
    expect(buyer.state()).toBe("ACCEPTED")

    // The order is there with the first look, the confirmation only later.
    const late = relay.events.filter(
      e => gotBy(relay, seller).includes(e.id) && !before.includes(e.id),
    )

    expect(late).toHaveLength(1)
    relay.events = relay.events.filter(e => !late.includes(e))
    tick(3 * 86_400)
    ctx.seller = await reopen(seller, {reviews: true})
    expect(ctx.seller.state()).toBe("PROPOSED")
    relay.events.push(...late)
    await settled(ctx.seller, buyer)

    expect(ctx.seller.state()).toBe("ACCEPTED")
    expect(ctx.seller.thread().log.filter((l: any) => !l.ok)).toEqual([])
  })

  it("is none that went out just in time, however late the relay answers", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx
    const {publish} = relay

    await upTo(ctx, "COMMITTED")
    tick(expiryOf(ctx.invoice) - now() - 5)
    relay.publish = async (e: any) => {
      const answer = await publish(e)

      if (e.tags.some((t: string[]) => t[1] === buyer.pk)) await buyer.sync()

      seller.enter()
      tick(8)

      return answer
    }
    expect((await bill(ctx)).sent).toBe(true)
    relay.publish = publish
    await settled(seller, buyer)

    expect(buyer.state()).toBe("AWAITING_PAYMENT")
    expect(seller.state()).toBe("AWAITING_PAYMENT")
  })

  it("is judged by the time the bill itself names", async () => {
    const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()
    const named = (words: string) =>
      expiryOf(validExamples(doc).find(e => e.heading.includes(words))!.invoice)

    expect(named("a donation")).toBe(1496314658 + 3600)
    expect(named("$3 for a cup of coffee")).toBe(1496314658 + 60)
    expect(named("within one week")).toBe(1572468703 + 604_800)
  })
})

describe("another step of the same kind while one waits", () => {
  it("is no second bill", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "COMMITTED")

    const before = gotBy(relay, buyer).length
    const first = ctx.invoice

    relay.refuse = () => true
    await bill(ctx)

    for (const invoice of [(await realBill()).invoice, ""]) {
      const {sent, words} = await seller.call((m: any, t: any) => m.sendBill(t, invoice))

      expect(sent).toBe(false)
      expect(words).toContain("already sent")
    }

    relay.refuse = () => false
    await settled(seller, buyer)
    expect(gotBy(relay, buyer)).toHaveLength(before + 1)
    expect(buyer.thread().requests.provider.invoice).toBe(first)
  })

  it("is no real bill after a pretend one", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "COMMITTED")
    relay.refuse = () => true
    expect((await seller.call((m: any, t: any) => m.sendBill(t))).waiting).toBe(true)

    const {sent, words} = await bill(ctx)

    expect(sent).toBe(false)
    expect(words).toContain("still waiting")

    relay.refuse = () => false
    await settled(seller, buyer)
    expect(buyer.thread().requests.provider.invoice).not.toBe(ctx.invoice)
  })

  it("is no second file", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "ACCEPTED")

    const before = gotBy(relay, buyer).length

    relay.refuse = (e: any) => e.kind === 1059
    await commit(ctx)

    const {file} = waitingOf(seller).unsent[seller.pk]

    relay.refuse = () => false

    const other = new Uint8Array(99).fill(7)
    const second = await seller.call((m: any, t: any) => m.commitFile(t, other, "image/png"))

    expect(second.sent).toBe(false)
    expect(second.words).toContain("Another file is already locked")
    tick()
    await settled(seller, buyer)
    expect(gotBy(relay, buyer).slice(before)).toEqual([file.wraps[0].id])
    expect(buyer.thread().commitment.xHex).toBe(seller.thread().commitment.xHex)
  })
})

describe("a payment proof that waits", () => {
  it("leaves nothing to pay and nothing to cancel, and is the same one when pressed again", async () => {
    const ctx = await start()
    const {relay, seller} = ctx

    await upTo(ctx, "AWAITING_PAYMENT")

    const before = gotBy(relay, seller).length

    relay.refuse = () => true
    await pay(ctx)
    ctx.buyer = await reopen(ctx.buyer)

    const {proof} = waitingOf(ctx.buyer).unsent[ctx.buyer.pk]

    expect(await ctx.buyer.call((m: any, t: any) => m.paidHere(t))).toBe(true)
    expect((await cancel(ctx)).sent).toBe(false)
    expect((await pay(ctx)).sent).toBe(false)
    relay.refuse = () => false
    expect((await pay(ctx)).sent).toBe(true)
    await settled(ctx.buyer, seller)

    expect(gotBy(relay, seller).slice(before)).toEqual([proof.wraps[0].id])
    expect(seller.state()).toBe("PAID")
  })

  it("goes out also when the seller cancels meanwhile", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "AWAITING_PAYMENT")
    relay.refuse = () => true
    await pay(ctx)
    relay.refuse = (e: any) => e.id === waitingOf(buyer).unsent[buyer.pk].proof.wraps[0].id
    await sealAs(
      seller,
      nenya.buildStatusUpdate(
        new nenya.JsRumorEnvelope(seller.pk, String(now()), [[buyer.pk]], ""),
        seller.thread().orderId,
        "cancelled",
      ),
      buyer.pk,
    )
    await settled(buyer, seller)
    expect(buyer.state()).toBe("CANCELLED")
    expect(await unsent(buyer)).toBe("proof")

    relay.refuse = () => false
    await settled(buyer, seller)
    expect(seller.state()).toBe("PAID")
    expect(buyer.thread().settlements.provider).toBeTruthy()
    expect(await unsent(buyer)).toBe(null)
  })

  it("gives way to the right one when it was mistyped", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "AWAITING_PAYMENT")
    relay.refuse = () => true
    await buyer.call((m: any, t: any) => m.payAndProve(t, "ab".repeat(32)))
    await pay(ctx)
    relay.refuse = () => false
    await settled(buyer, seller)

    expect(seller.state()).toBe("PAID")
    expect(seller.thread().log.filter((l: any) => !l.ok)).toEqual([])
  })
})

describe("a cancellation that waits", () => {
  const toWaiting = async () => {
    const ctx = await start()

    await upTo(ctx, "AWAITING_PAYMENT")
    ctx.relay.refuse = () => true
    await cancel(ctx)
    ctx.buyer = await reopen(ctx.buyer)

    return ctx
  }

  it("leaves nothing to pay", async () => {
    const ctx = await toWaiting()

    expect(ctx.buyer.state()).toBe("AWAITING_PAYMENT")
    expect(await ctx.buyer.call((m: any, t: any) => m.cancelledHere(t))).toBe(true)
    expect(await ctx.buyer.call((m: any, t: any) => m.payAndProve(t))).toEqual({
      sent: false,
      words: PAY_WORDS.cancelled,
    })
    expect(await ctx.buyer.call((m: any, t: any) => m.payAndProve(t, "ab".repeat(32)))).toEqual({
      sent: false,
      words: PAY_WORDS.notThisBill,
    })
    expect(await unsent(ctx.buyer)).toBe("cancel")
  })

  it("gives way to the proof of a buyer who paid", async () => {
    const ctx = await toWaiting()
    const {relay, seller} = ctx

    expect((await pay(ctx)).waiting).toBe(true)
    expect(await unsent(ctx.buyer)).toBe("proof")
    relay.refuse = () => false
    await settled(ctx.buyer, seller)

    expect(seller.state()).toBe("PAID")
    expect(ctx.buyer.state()).toBe("PAID")
  })

  it("may have reached the seller, where the order then stays cancelled, as the card says", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "AWAITING_PAYMENT")
    relay.lose = (e: any) => e.kind === 1059
    expect((await cancel(ctx)).waiting).toBe(true)
    relay.lose = () => false
    await seller.sync()
    expect(await unsent(buyer)).toBe("cancel")
    expect(UNSENT_WORDS.cancel).toContain("may not have reached the seller")
    expect(PAY_WORDS.paidFirst).toContain("the order stays cancelled there")

    expect((await pay(ctx)).sent).toBe(true)
    await settled(buyer, seller)
    expect(buyer.state()).toBe("PAID")
    expect(seller.state()).toBe("CANCELLED")
  })
})

describe("sending the key again", () => {
  const again = (party: any) => party.call((m: any, t: any) => m.canSendKeyAgain(t))

  it("reaches a buyer whose relay lost it, as the same message", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "PAID")
    expect(await again(seller)).toBe(false)

    const before = gotBy(relay, buyer)

    await release(ctx)
    await seller.sync()
    relay.events = relay.events.filter(
      e => before.includes(e.id) || !gotBy(relay, buyer).includes(e.id),
    )
    ctx.seller = await reopen(seller)
    await buyer.sync()
    expect(buyer.state()).toBe("PAID")
    expect(await again(ctx.seller)).toBe(true)
    expect(await again(buyer)).toBe(false)

    expect((await release(ctx)).sent).toBe(true)
    await settled(ctx.seller, buyer)
    expect(buyer.state()).toBe("RELEASED")
    expect(await unsent(ctx.seller)).toBe(null)

    // A buyer who has it already notices nothing.
    const lines = buyer.thread().log.length

    expect((await release(ctx)).sent).toBe(true)
    await settled(ctx.seller, buyer)
    expect(buyer.thread().log).toHaveLength(lines)
    expect(buyer.state()).toBe("RELEASED")
    expect(ctx.seller.state()).toBe("RELEASED")
  })

  it("waits like the first time when no relay takes it", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await upTo(ctx, "PAID")
    await release(ctx)
    await both(seller, buyer)
    relay.refuse = () => true
    expect((await release(ctx)).waiting).toBe(true)
    await settled(seller, buyer)
    expect(await unsent(seller)).toBe("key")

    relay.refuse = () => false
    await settled(seller, buyer)
    expect(await unsent(seller)).toBe(null)
  })

  it("is for the order the file was locked for, and needs the key on this device", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx

    await upTo(ctx, "PAID")
    await release(ctx)
    await both(seller, buyer)

    const all = secretsOf(seller)
    const saved = all[seller.thread().orderId]
    const save = (patch: any) =>
      seller.storage.set(
        "nenya-order-secrets",
        JSON.stringify({...all, [seller.thread().orderId]: {...saved, ...patch}}),
      )

    save({lockedFor: {...saved.lockedFor, priceMsat: "1"}})
    expect(await again(seller)).toBe(false)
    expect(await release(ctx)).toEqual({sent: false, words: LOCKED_FOR_OTHER})

    save({keyHex: undefined})
    expect(await again(seller)).toBe(false)
  })
})

describe("what an older version left", () => {
  it("is a confirmation no relay took, which still goes out", async () => {
    const ctx = await start({reviews: true})
    const {relay, seller, buyer} = ctx

    await propose(ctx)
    await both(buyer, seller)
    await accept(ctx)
    relay.refuse = () => true
    await both(seller, buyer)

    // The place the older version kept it in.
    const all = secretsOf(buyer)
    const saved = all[buyer.thread().orderId]

    saved.buyerReview.unsent = saved.unsent[buyer.pk].confirm.wraps
    delete saved.unsent
    buyer.storage.set("nenya-order-secrets", JSON.stringify(all))
    relay.refuse = () => false
    ctx.buyer = await reopen(buyer, {reviews: true})
    await settled(ctx.buyer, seller)

    expect(seller.thread().review.buyerStatement).toBeTruthy()
    expect(waitingOf(ctx.buyer).buyerReview.unsent).toBeNull()
    expect(waitingOf(ctx.buyer).unsent[buyer.pk].confirm).toBeUndefined()
  })
})
