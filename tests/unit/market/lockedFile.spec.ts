import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {finalizeEvent} from "nostr-tools/pure"
import {LOCKED_FOR_OTHER} from "src/domain/marketLabels"
import {FakeRelay, makeParty, sealAs, stubFetch, tick} from "../../utils/marketParty"

// The key to a locked file goes out only for the item and price the file was locked for, also when
// another order came to stand under the same order number.

const PNG = new Uint8Array(512).map((_, i) => i % 251)

const now = () => Math.floor(Date.now() / 1000)

const refused = {sent: false, words: LOCKED_FOR_OTHER}

const both = async (a: any, b: any) => {
  tick()
  await a.sync()
  await b.sync()
}

const publishOffer = async (seller: any, title: string, priceSats: number, identifier?: string) => {
  // An offer is named after the second it was made in.
  tick(1)

  const market: any = await import("src/domain/market")
  const {template, error} = market.makeMarketOffer({
    pubkey: seller.pk,
    title,
    summary: "",
    priceSats,
  })

  if (error) throw new Error(error)

  // A new version of the same offer has its identifier.
  if (identifier) {
    template.tags = template.tags.map((t: string[]) => (t[0] === "d" ? ["d", identifier] : t))
  }

  const signed = finalizeEvent(template, seller.sk)
  const read = market.readListing(signed)

  if (!read.ok) throw new Error(read.reason)

  await seller.relay.publish(signed)

  return read.listing
}

const start = async () => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay)
  const buyer = await makeParty(relay)

  return {relay, seller, buyer, big: await publishOffer(seller, "Big painting", 900)}
}

const lock = async (seller: any, buyer: any) => {
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.acceptOrder(t))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
  await both(buyer, seller)

  expect(seller.state()).toBe("COMMITTED")
}

const editSecret = (party: any, change: (secret: any) => void) => {
  const all = JSON.parse(party.storage.get("nenya-order-secrets"))

  change(all[party.thread().orderId])
  party.storage.set("nenya-order-secrets", JSON.stringify(all))
}

const reopen = async (party: any) => {
  tick()

  const again = await makeParty(party.relay, party)

  await again.sync()

  return again
}

// The first order's message is lost, and the buyer sends another order under the same number.
const swap = async ({seller, buyer}: any, listing: any, priceMsat: string) => {
  const {orderId} = seller.thread()
  const first = [...seller.messages.values()].find((m: any) => m.n === 1)!.id

  seller.relay.events = seller.relay.events.filter((e: any) => e.id !== first)
  seller.messages.clear()
  await sealAs(
    buyer,
    nenya.buildProposalAgainst(
      listing,
      buyer.mod.makeEnvironment(),
      new nenya.JsRumorEnvelope(buyer.pk, String(now()), [[seller.pk]], ""),
      orderId,
      new nenya.JsOrderTerms(priceMsat, null, String(now() + 86_400), null),
      null,
    ),
    seller.pk,
  )

  const again = await reopen(seller)

  expect(again.state()).toBe("PROPOSED")
  expect(again.thread().item).toBe(listing.coordinate)
  expect(again.thread().order.priceMsat).toBe(priceMsat)

  return again
}

const billOver = async (msat: string) => {
  const {billWriter} = await import("src/util/bolt11.js")
  const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()
  const preimage = crypto.getRandomValues(new Uint8Array(32))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", preimage))

  return {
    invoice: billWriter(doc).write(BigInt(msat), hash, now()),
    preimage: Buffer.from(preimage).toString("hex"),
  }
}

const finish = async (seller: any, buyer: any, msat: string) => {
  const {invoice, preimage} = await billOver(msat)

  expect((await seller.call((m: any, t: any) => m.sendBill(t, invoice))).sent).toBe(true)
  await both(buyer, seller)
  expect((await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))).sent).toBe(true)
  await both(buyer, seller)
  expect((await seller.call((m: any, t: any) => m.releaseKey(t))).sent).toBe(true)
  await both(buyer, seller)

  expect(buyer.state()).toBe("RELEASED")
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("a file locked for one order", () => {
  for (const what of ["item", "price"]) {
    it(`sends no bill and no key for an order with another ${what}`, async () => {
      const ctx = await start()
      const {seller, buyer, big} = ctx
      const listing = what === "item" ? await publishOffer(seller, "Sketch", 900) : big
      const price = what === "item" ? "900000" : "21000"

      await buyer.call((m: any) => m.proposeOrder(big))
      await lock(seller, buyer)

      const again = await swap(ctx, listing, price)

      expect(await again.call((m: any, t: any) => m.lockedForOther(t))).toBe(true)

      // The lock of the file counts at once in the new order.
      await again.call((m: any, t: any) => m.acceptOrder(t))
      await both(buyer, again)

      expect(again.state()).toBe("COMMITTED")
      expect(await again.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))).toEqual(
        refused,
      )

      const {invoice, preimage} = await billOver(price)
      const {orderId} = again.thread()
      const from = (a: any, b: any) => new nenya.JsRumorEnvelope(a.pk, String(now()), [[b.pk]], "")

      expect(await again.call((m: any, t: any) => m.sendBill(t, invoice))).toEqual(refused)

      // Billed from another app of the seller's, and paid.
      await sealAs(
        again,
        nenya.buildPaymentRequest(from(again, buyer), orderId, "provider", invoice),
        buyer.pk,
        {own: true},
      )
      await sealAs(
        buyer,
        nenya.buildReceipt(from(buyer, again), orderId, "provider", invoice, preimage),
        again.pk,
      )
      await both(buyer, again)

      expect(again.state()).toBe("PAID")
      expect(await again.call((m: any, t: any) => m.releaseKey(t))).toEqual(refused)
    })
  }

  it("sends no bill when an older version locked it and this order was accepted later", async () => {
    const ctx = await start()
    const {seller, buyer, big} = ctx

    await buyer.call((m: any) => m.proposeOrder(big))
    await lock(seller, buyer)
    editSecret(seller, secret => delete secret.lockedFor)

    const again = await swap(ctx, await publishOffer(seller, "Sketch", 21), "21000")

    // Said before the seller accepts it, not only afterwards.
    expect(await again.call((m: any, t: any) => m.lockedForOther(t))).toBe(true)

    await again.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, again)

    expect(again.state()).toBe("COMMITTED")
    expect(
      await again.call(async (m: any, t: any) => m.sendBill(t, (await billOver("21000")).invoice)),
    ).toEqual(refused)
  })

  it("never goes out for another order when no relay took it at first", async () => {
    const ctx = await start()
    const {relay, seller, buyer, big} = ctx

    await buyer.call((m: any) => m.proposeOrder(big))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)
    relay.refuse = (e: any) => e.kind === 1059
    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    relay.refuse = () => false

    const again = await swap(ctx, await publishOffer(seller, "Sketch", 21), "21000")

    expect(await again.call((m: any, t: any) => m.unsentStep(t))).toBe(null)

    await again.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, again)
    await both(buyer, again)

    expect(again.state()).toBe("ACCEPTED")
    expect(buyer.state()).toBe("ACCEPTED")
  })

  it("is billed and opened as before when an older version locked it", async () => {
    const {seller, buyer, big} = await start()

    await buyer.call((m: any) => m.proposeOrder(big))
    await lock(seller, buyer)
    editSecret(seller, secret => delete secret.lockedFor)
    await finish(await reopen(seller), buyer, "900000")
  })

  it("is opened for a buyer who paid, also when an older version locked it and the clock changed", async () => {
    const {seller, buyer, big} = await start()
    const {invoice, preimage} = await billOver("900000")

    await buyer.call((m: any) => m.proposeOrder(big))
    await lock(seller, buyer)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)
    editSecret(seller, secret => {
      delete secret.lockedFor
      secret.at = String(Number(secret.at) - 3600)
    })

    expect((await seller.call((m: any, t: any) => m.releaseKey(t))).sent).toBe(true)
  })

  it("is for the price of the bid the order came from, also when the offer is edited since", async () => {
    const {relay, seller, buyer, big} = await start()
    const market: any = await import("src/domain/market")
    const {template} = market.makeMarketBid({
      pubkey: buyer.pk,
      coordinate: big.coordinate,
      priceSats: 500,
    })
    const signed = finalizeEvent(template, buyer.sk)

    await relay.publish(signed)
    await buyer.call((m: any) => m.proposeOrderForBid(big, market.readBid(signed).bid))
    await lock(seller, buyer)
    tick()

    const edited = await publishOffer(
      seller,
      "Big painting, new price",
      1200,
      big.coordinate.split(":")[2],
    )

    expect(edited.coordinate).toBe(big.coordinate)

    const again = await reopen(seller)

    expect(await again.call((m: any, t: any) => m.lockedForOther(t))).toBe(false)
    await finish(again, buyer, "500000")
  })
})
