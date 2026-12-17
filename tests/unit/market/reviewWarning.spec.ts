import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {finalizeEvent, generateSecretKey} from "nostr-tools/pure"
import {FakeRelay, makeListing, makeParty, sealAs, stubFetch, tick} from "../../utils/marketParty"

// Anyone can send the user messages that never open. They must not hide that a trade can't be reviewed,
// nor keep the app from confirming the order.

const now = () => Math.floor(Date.now() / 1000)

const junk = (relay: FakeRelay, to: string) =>
  relay.publish(
    finalizeEvent(
      {kind: 1059, created_at: now(), tags: [["p", to]], content: "AAAA"},
      generateSecretKey(),
    ),
  )

const both = async (a: any, b: any) => {
  tick()
  await a.sync()
  await b.sync()
}

const toOrdered = async () => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay)
  const buyer = await makeParty(relay)

  await buyer.call(async (m: any) => m.proposeOrder(await makeListing(seller)))
  await both(buyer, seller)

  return {relay, seller, buyer}
}

const toLocked = async ({seller, buyer}: any) => {
  await seller.call((m: any, t: any) => m.acceptOrder(t))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.commitFile(t, new Uint8Array(64), "image/gif"))
}

// A bill as a seller's app sends it that wants no review.
const billWithoutPermission = async ({seller, buyer}: any) => {
  const {billWriter} = await import("src/util/bolt11.js")
  const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()
  const hash = crypto.getRandomValues(new Uint8Array(32))

  await sealAs(
    seller,
    nenya.buildPaymentRequest(
      new nenya.JsRumorEnvelope(seller.pk, String(now()), [[buyer.pk]], ""),
      seller.thread().orderId,
      "provider",
      billWriter(doc).write(21_000n, hash, now()),
    ),
    buyer.pk,
  )
}

const statusOf = (party: any) => party.call((m: any, t: any) => m.reviewStatus(t))

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("messages that never open", () => {
  it("don't hide that the bill came without review permission", async () => {
    const ctx = await toOrdered()
    const {relay, seller} = ctx

    // Sealed while the buyer's app is closed: the buyer reads all of it, and the junk, at once.
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    tick()
    await seller.sync()
    await seller.call((m: any, t: any) => m.commitFile(t, new Uint8Array(64), "image/gif"))
    await billWithoutPermission(ctx)
    await junk(relay, ctx.buyer.pk)
    tick()

    const buyer = await makeParty(relay, ctx.buyer)

    await buyer.sync()

    expect(buyer.state()).toBe("AWAITING_PAYMENT")
    expect(await statusOf(buyer)).toMatchObject({show: "reason", reason: "billNoPermission"})
  })

  it("don't keep the app from confirming the order when they came after the first load", async () => {
    const ctx = await toOrdered()
    const {relay, seller, buyer} = ctx
    const sync = buyer.sync

    buyer.sync = async () => {
      await junk(relay, buyer.pk)
      await sync()
    }
    await toLocked(ctx)
    await both(buyer, seller)

    expect(seller.thread().review.buyerStatement).toBeTruthy()
  })
})
