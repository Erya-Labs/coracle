import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {LOGOUT_WORDS, PAY_WORDS, UNSENT_WORDS} from "src/domain/marketLabels"
import {FakeRelay, makeListing, makeParty, sealAs, stubFetch, tick} from "../../utils/marketParty"

// Logging out names what only this device has, and a device that has nothing saved still knows from the
// user's own payment proof that an order was paid.

const quiet = {reviews: false}
const now = () => Math.floor(Date.now() / 1000)

const both = async (a: any, b: any) => {
  tick()
  await a.sync()
  await b.sync()
}

const makeBill = async () => {
  const {billWriter} = await import("src/util/bolt11.js")
  const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()
  const preimage = crypto.getRandomValues(new Uint8Array(32))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", preimage))

  return {
    invoice: billWriter(doc).write(21_000n, hash, now()),
    proof: Buffer.from(preimage).toString("hex"),
  }
}

const STEPS = ["order", "accept", "file", "bill", "proof", "key"] as const

// A trade up to and including one of its steps.
const tradeTo = async (last: (typeof STEPS)[number]) => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay, undefined, quiet)
  const buyer = await makeParty(relay, undefined, quiet)
  const listing = await makeListing(seller)
  const bill = await makeBill()
  const act = {
    order: () => buyer.call((m: any) => m.proposeOrder(listing)),
    accept: () => seller.call((m: any, t: any) => m.acceptOrder(t)),
    file: () => seller.call((m: any, t: any) => m.commitFile(t, new Uint8Array(64), "image/gif")),
    bill: () => seller.call((m: any, t: any) => m.sendBill(t, bill.invoice)),
    proof: () => buyer.call((m: any, t: any) => m.payAndProve(t, bill.proof)),
    key: () => seller.call((m: any, t: any) => m.releaseKey(t)),
  }

  for (const step of STEPS.slice(0, STEPS.indexOf(last) + 1)) {
    expect((await act[step]()).sent).toBe(true)
    await both(buyer, seller)
  }

  return {relay, seller, buyer, bill, orderId: seller.thread().orderId}
}

// What the page asks about when My Orders was never opened since the app started.
const askedAbout = async (storage: Map<string, string>) => {
  vi.resetModules()
  vi.stubGlobal("localStorage", {getItem: (k: string) => storage.get(k) ?? null})

  return (await import("src/domain/marketOrder")).lostOnLogout()
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("logging out", () => {
  it("names the order whose key the buyer doesn't have yet, until the key went out", async () => {
    const locked = await tradeTo("file")

    expect(await askedAbout(locked.seller.storage)).toEqual([
      {orderId: locked.orderId, title: "Lighthouse", reasons: [LOGOUT_WORDS.key]},
    ])

    const {seller} = await tradeTo("key")

    expect(seller.state()).toBe("RELEASED")
    expect(await askedAbout(seller.storage)).toEqual([])
  })

  it("names the paid order until it is finished", async () => {
    const {seller, buyer, orderId} = await tradeTo("proof")

    expect(await askedAbout(buyer.storage)).toEqual([
      {orderId, title: "Lighthouse", reasons: [LOGOUT_WORDS.paid]},
    ])

    await seller.call((m: any, t: any) => m.releaseKey(t))
    await both(seller, buyer)
    await buyer.call((m: any, t: any) => m.verifyDelivery(t))
    await buyer.sync()

    expect(buyer.state()).toBe("SETTLED")
    expect(await askedAbout(buyer.storage)).toEqual([])
  })

  it("names an order of an older version, whose record can't tell whether it is finished", async () => {
    const {seller, orderId} = await tradeTo("key")
    const all = JSON.parse(seller.storage.get("nenya-order-secrets")!)

    delete all[orderId].ended
    delete all[orderId].titles
    seller.storage.set("nenya-order-secrets", JSON.stringify(all))

    expect(await askedAbout(seller.storage)).toEqual([
      {orderId, title: "", reasons: [LOGOUT_WORDS.key]},
    ])
  })

  it("names steps that were not sent yet, of every account on the device", async () => {
    const {relay, seller, buyer, orderId, bill} = await tradeTo("bill")

    relay.refuse = () => true
    await buyer.call((m: any, t: any) => m.payAndProve(t, bill.proof))

    // Both accounts of the order in one browser.
    const mine = JSON.parse(buyer.storage.get("nenya-order-secrets")!)[orderId]
    const theirs = JSON.parse(seller.storage.get("nenya-order-secrets")!)[orderId]
    const all = {[orderId]: {...theirs, ...mine, unsent: {...theirs.unsent, ...mine.unsent}}}

    expect(await askedAbout(new Map([["nenya-order-secrets", JSON.stringify(all)]]))).toEqual([
      {
        orderId,
        title: "Lighthouse",
        reasons: [LOGOUT_WORDS.key, LOGOUT_WORDS.paid, UNSENT_WORDS.proof],
      },
    ])
  })

  it("names nothing for a user without orders, or with one that only waits for the seller", async () => {
    const {buyer} = await tradeTo("order")

    expect(await askedAbout(new Map())).toEqual([])
    expect(await askedAbout(buyer.storage)).toEqual([])
  })
})

describe("a new device of a buyer who paid", () => {
  // The relays lost the paid bill, and the seller's account sent another one.
  const withOtherBill = async (proof?: string) => {
    const ctx = await tradeTo("bill")
    const {relay, seller, buyer, bill, orderId} = ctx
    const other = await makeBill()
    const from = (a: any, b: any) => new nenya.JsRumorEnvelope(a.pk, String(now()), [[b.pk]], "")

    if (proof) {
      await sealAs(
        buyer,
        nenya.buildReceipt(from(buyer, seller), orderId, "provider", bill.invoice, proof),
        seller.pk,
        {own: true},
      )
    } else {
      await buyer.call((m: any, t: any) => m.payAndProve(t, bill.proof))
    }

    const kept = [...buyer.messages.values()]
    const billWrap = kept[kept.length - 1].id

    relay.events = relay.events.filter((e: any) => e.id !== billWrap)
    await sealAs(
      seller,
      nenya.buildPaymentRequest(from(seller, buyer), orderId, "provider", other.invoice),
      buyer.pk,
    )
    tick()

    const device = await makeParty(relay, {sk: buyer.sk, storage: new Map()}, quiet)
    let codeShown = false

    device.mod.orderThreads.subscribe(() => {
      // The screen draws once the messages of a load have run.
      queueMicrotask(() => {
        const thread = device.thread()

        codeShown ||= Boolean(thread?.requests.provider) && !device.mod.paidHere(thread)
      })
    })
    await device.sync()

    expect(device.state()).toBe("AWAITING_PAYMENT")
    expect(device.thread().requests.provider.invoice).toBe(other.invoice)

    return {...ctx, device, other, codeShown: () => codeShown}
  }

  it("shows no code for another bill, and says that the order was paid", async () => {
    const {device, other, codeShown} = await withOtherBill()

    expect(await device.call((m: any, t: any) => m.paidOtherBill(t))).toBe(true)
    expect(codeShown()).toBe(false)
    expect(await device.call((m: any, t: any) => m.payAndProve(t, other.proof))).toEqual({
      sent: false,
      words: PAY_WORDS.paidOther,
    })
  })

  it("still offers to pay when that proof doesn't fit the bill it names", async () => {
    const {device} = await withOtherBill("00".repeat(32))

    expect(await device.call((m: any, t: any) => m.paidHere(t))).toBe(false)
  })

  it("shows the order as paid when the proof is for the bill that counts", async () => {
    const {relay, buyer, seller} = await tradeTo("proof")
    const device = await makeParty(relay, {sk: buyer.sk, storage: new Map()}, quiet)

    await device.sync()

    expect(device.state()).toBe("PAID")
    expect(await device.call((m: any, t: any) => m.paidOtherBill(t))).toBe(false)
    expect(seller.state()).toBe("PAID")
  })
})
