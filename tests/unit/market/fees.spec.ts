import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {finalizeEvent, generateSecretKey} from "nostr-tools/pure"
import {decrypt, getConversationKey} from "nostr-tools/nip44"
import {FEE_WORDS} from "src/domain/marketLabels"
import {FakeRelay, makeParty, sealAs, stubFetch, tick} from "../../utils/marketParty"

// The app can't show or pay a fee yet, so it takes part in no order that has one. 1 basis point,
// 0.01 %, is the smallest fee there is.

const PNG = new Uint8Array(512).map((_, i) => i % 251)

const PRICE = "900000"

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

const now = () => String(Math.floor(Date.now() / 1000))

const both = async (a: any, b: any) => {
  tick()
  await a.sync()
  await b.sync()
  await a.sync()
}

const signed = (built: any, sk: Uint8Array): any => {
  if (!built.ok) throw new Error(`${built.reason} ${built.detail}`)

  const {kind, content, tags, createdAtSeconds} = built.event

  return finalizeEvent(
    {kind, content, tags: tags.map((t: string[]) => [...t]), created_at: Number(createdAtSeconds)},
    sk,
  )
}

// An offer or a request, with a fee when bps is given, as another client could publish it.
const publishListing = async (party: any, side: "offer" | "request", bps?: number, to?: string) => {
  const market: any = await import("src/domain/market")
  const build = side === "offer" ? nenya.buildListingOffer : nenya.buildListingRequest
  const authored = new nenya.JsAuthoredListing(
    party.pk,
    now(),
    "one",
    "Portrait",
    PRICE,
    "",
    null,
    null,
    null,
    null,
    [],
    [],
    null,
    "Portrait",
    1,
    [],
    bps,
    to,
  )
  const event = signed(build(authored), party.sk)

  await party.relay.publish(event)

  const read = market.readListing(event)

  if (!read.ok) throw new Error(read.reason)

  return read.listing
}

const publishBid = async (party: any, listing: any, bps?: number, to?: string) => {
  const market: any = await import("src/domain/market")
  const authored = new nenya.JsAuthoredBid(
    party.pk,
    now(),
    listing.coordinate,
    PRICE,
    "",
    null,
    null,
    bps,
    to,
  )
  const event = signed(nenya.buildBid(authored), party.sk)

  await party.relay.publish(event)

  const read = market.readBid(event)

  if (!read.ok) throw new Error(read.reason)

  return read.bid
}

const bill = async (msat: string, preimage = crypto.getRandomValues(new Uint8Array(32))) => {
  const {billWriter} = await import("src/util/bolt11.js")
  const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", preimage))

  return {
    invoice: billWriter(doc).write(BigInt(msat), hash, Number(now())),
    preimage: hex(preimage),
  }
}

const from = (party: any, to: string) => new nenya.JsRumorEnvelope(party.pk, now(), [[to]], "")

const start = async () => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay)
  const buyer = await makeParty(relay)
  // The seller's second key, which takes the fee.
  const taker = await makeParty(relay)

  return {relay, seller, buyer, taker}
}

// An order with a fee on an offer without one, as another client could send it.
const proposeWithFee = async ({buyer, seller, taker}: any, listing: any, bps = 1) => {
  const deadline = String(Number(now()) + 2 * 86_400)
  const built = nenya.buildProposalAgainst(
    listing,
    buyer.mod.makeEnvironment(),
    from(buyer, seller.pk),
    hex(generateSecretKey()),
    new nenya.JsOrderTerms(PRICE, bps, deadline, null),
    taker.pk,
  )

  await sealAs(buyer, built, seller.pk, {own: true})
  await both(buyer, seller)
}

// An order with a fee, from before this app refused them, up to the two bills. The bill for the fee comes
// second, or first, or later from sendFee.
const oldOrder = async (ctx: any, {sameHash = false, feeBill = "second"} = {}) => {
  const {seller, buyer, taker} = ctx
  const listing = await publishListing(seller, "offer", 1, taker.pk)

  await proposeWithFee(ctx, listing)

  const agreed = nenya.buildAgreementAgainst(
    listing,
    seller.mod.makeEnvironment(),
    from(seller, buyer.pk),
    seller.thread().proposal,
  )

  await sealAs(seller, agreed, buyer.pk, {own: true})
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
  await both(buyer, seller)

  const order = buyer.thread().order
  const price = await bill(order.priceMsat)
  const fee = await bill(
    order.feeMsat,
    sameHash ? new Uint8Array(Buffer.from(price.preimage, "hex")) : undefined,
  )
  const asked = nenya.buildPaymentRequest(
    from(seller, buyer.pk),
    buyer.thread().orderId,
    "provider",
    price.invoice,
  )

  const sendFee = async () => {
    await sealAs(
      taker,
      nenya.buildFeeRequestFromProposal(
        from(taker, buyer.pk),
        buyer.thread().proposal,
        fee.invoice,
      ),
      buyer.pk,
    )
    await both(buyer, seller)
  }

  if (feeBill === "first") await sendFee()
  await sealAs(seller, asked, buyer.pk, {own: true})
  await both(buyer, seller)
  if (feeBill === "second") await sendFee()

  const waiting = sameHash || feeBill === "later"

  // Before any payment the buyer's order waits for both bills.
  expect(buyer.state()).toBe(waiting ? "COMMITTED" : "AWAITING_PAYMENT")
  expect(seller.state()).toBe("COMMITTED")

  return {price, fee, sendFee}
}

// The same person on the same device, opened again.
const reopen = async (party: any) => {
  const again = await makeParty(party.relay, party)

  await again.sync()

  return again
}

// The same person on a device that never saw the order.
const newDevice = (party: any) => reopen({...party, storage: new Map(), messages: new Map()})

const dropFeeBill = ({relay, buyer, taker}: any) => {
  relay.events = relay.events.filter((e: any) => {
    if (e.kind !== 1059 || e.tags[0][1] !== buyer.pk) return true

    const seal = JSON.parse(decrypt(e.content, getConversationKey(buyer.sk, e.pubkey)))

    return seal.pubkey !== taker.pk
  })
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("an order with a fee", () => {
  it("is not sent from an offer that adds one", async () => {
    const {relay, seller, buyer, taker} = await start()

    for (const bps of [1, 500, 10_000]) {
      const listing = await publishListing(seller, "offer", bps, taker.pk)
      const count = relay.events.length

      expect(await buyer.call((m: any) => m.proposeOrder(listing))).toEqual({
        sent: false,
        words: FEE_WORDS.offer,
      })
      expect(relay.events.length).toBe(count)
    }
  })

  it("is not sent from a bid that adds one, on a request or on an offer", async () => {
    const {relay, seller, buyer, taker} = await start()
    const request = await publishListing(buyer, "request")
    const offer = await publishListing(seller, "offer")

    for (const [listing, bidder] of [
      [request, seller],
      [offer, buyer],
    ]) {
      const bid = await publishBid(bidder, listing, 1, taker.pk)
      const count = relay.events.length

      expect(await buyer.call((m: any) => m.proposeOrderForBid(listing, bid))).toEqual({
        sent: false,
        words: FEE_WORDS.bid,
      })
      expect(relay.events.length).toBe(count)
    }
  })

  it("is judged by its own terms: a bid without a fee on an offer with one is ordered", async () => {
    const {seller, buyer, taker} = await start()
    const offer = await publishListing(seller, "offer", 1, taker.pk)
    const bid = await publishBid(buyer, offer)

    expect((await buyer.call((m: any) => m.proposeOrderForBid(offer, bid))).sent).toBe(true)
    await both(buyer, seller)
    expect((await seller.call((m: any, t: any) => m.acceptOrder(t))).sent).toBe(true)
  })

  it("is not accepted when it arrives at the seller of an offer without one", async () => {
    const ctx = await start()
    const {relay, seller} = ctx

    await proposeWithFee(ctx, await publishListing(seller, "offer"))

    expect(seller.state()).toBe("PROPOSED")
    expect(await seller.call((m: any, t: any) => m.orderHasFee(t))).toBe(true)

    const count = relay.events.length

    expect(await seller.call((m: any, t: any) => m.acceptOrder(t))).toEqual({
      sent: false,
      words: FEE_WORDS.order,
    })
    expect(relay.events.length).toBe(count)
  })

  it("is refused also when the fee rounds to nothing", async () => {
    const ctx = await start()
    const {buyer, seller} = ctx
    const market: any = await import("src/domain/market")
    const listing = await publishListing(seller, "offer")
    const deadline = String(Number(now()) + 86_400)

    expect(market.msatToSats(listing.priceMsat)).toBe(900)

    // 1 basis point of 1 sat is a tenth of a millisatoshi.
    await sealAs(
      buyer,
      nenya.buildProposalAgainst(
        listing,
        buyer.mod.makeEnvironment(),
        from(buyer, seller.pk),
        hex(generateSecretKey()),
        new nenya.JsOrderTerms("1000", 1, deadline, null),
        ctx.taker.pk,
      ),
      seller.pk,
    )
    await both(buyer, seller)

    expect(seller.thread().order.feeMsat).toBe("0")
    expect((await seller.call((m: any, t: any) => m.acceptOrder(t))).words).toBe(FEE_WORDS.order)
  })
})

describe("an order with a fee from before this app refused them", () => {
  it("gets no new bill, and no payment but one already made", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await oldOrder(ctx)

    const count = relay.events.length
    const again = await bill(PRICE)

    for (const invoice of ["", again.invoice]) {
      expect(await seller.call((m: any, t: any) => m.sendBill(t, invoice))).toEqual({
        sent: false,
        words: FEE_WORDS.order,
      })
    }

    expect(await buyer.call((m: any, t: any) => m.payAndProve(t))).toEqual({
      sent: false,
      words: FEE_WORDS.order,
    })
    expect(relay.events.length).toBe(count)
  })

  it("is paid, delivered and closed once the seller's bill is proven, with the fee left open", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {price} = await oldOrder(ctx)

    expect((await buyer.call((m: any, t: any) => m.payAndProve(t, price.preimage))).sent).toBe(true)
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")
    expect(buyer.thread().order.feeOpen).toBe(true)

    expect((await seller.call((m: any, t: any) => m.releaseKey(t))).sent).toBe(true)
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.verifyDelivery(t))

    expect(buyer.state()).toBe("SETTLED")
  })

  it("asks the seller for the key once the payment is proven, and not again when it is sent", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {price} = await oldOrder(ctx)
    const seen = (party: any) =>
      party.call((m: any, t: any) => ({
        due: m.keyDue(t),
        closed: m.isClosedOrder(t, "maker"),
        review: m.reviewStatus(t).show,
      }))

    // The app tells the buyer not to pay, so the seller is not asked to review a buyer who did not.
    expect(await seen(seller)).toEqual({due: false, closed: false, review: "hidden"})

    await buyer.call((m: any, t: any) => m.payAndProve(t, price.preimage))
    await both(buyer, seller)

    // The fee's bill never comes to the seller. The proven payment is enough.
    expect(seller.state()).toBe("PAID")
    expect(await seen(seller)).toMatchObject({due: true, closed: false, review: "reason"})

    await seller.call((m: any, t: any) => m.releaseKey(t))
    await both(buyer, seller)

    expect(buyer.state()).toBe("RELEASED")
    expect(seller.state()).toBe("RELEASED")
    expect(await seen(seller)).toMatchObject({due: false, closed: true})
    expect(await seen(await reopen(seller))).toMatchObject({due: false, closed: true})
  })

  it("reads the same on both sides after a reload and on a new device, also without the fee's bill", async () => {
    for (const lost of [false, true]) {
      const ctx = await start()
      const {seller, buyer} = ctx
      const {price} = await oldOrder(ctx)
      const states = async (party: any) => [
        party.state(),
        (await reopen(party)).state(),
        (await newDevice(party)).state(),
      ]

      if (lost) dropFeeBill(ctx)

      // Unpaid, a device without the fee's bill still waits for it.
      expect(await states(seller)).toEqual(["COMMITTED", "COMMITTED", "COMMITTED"])
      expect(await states(buyer)).toEqual([
        "AWAITING_PAYMENT",
        "AWAITING_PAYMENT",
        lost ? "COMMITTED" : "AWAITING_PAYMENT",
      ])

      await buyer.call((m: any, t: any) => m.payAndProve(t, price.preimage))
      await both(buyer, seller)

      for (const party of [seller, buyer]) {
        expect(await states(party)).toEqual(["PAID", "PAID", "PAID"])
      }

      await seller.call((m: any, t: any) => m.releaseKey(t))
      await both(buyer, seller)

      for (const party of [seller, buyer]) {
        expect(await states(party)).toEqual(["RELEASED", "RELEASED", "RELEASED"])
      }

      const fresh = await newDevice(buyer)

      await fresh.call((m: any, t: any) => m.verifyDelivery(t))
      expect(fresh.state()).toBe("SETTLED")

      // Both bills have expired since, and the devices kept what counted.
      tick(86_400)
      expect((await reopen(seller)).state()).toBe("RELEASED")
      expect((await reopen(buyer)).state()).toBe("RELEASED")
    }
  })

  it("stays paid on both sides when a cancellation comes after the proven payment", async () => {
    for (const by of ["buyer", "seller"]) {
      const ctx = await start()
      const {relay, seller, buyer} = ctx
      const {price} = await oldOrder(ctx)
      // A device of the buyer that has not read the proof yet when it cancels.
      const other = await newDevice(buyer)

      await buyer.call((m: any, t: any) => m.payAndProve(t, price.preimage))
      await both(buyer, seller)

      const count = relay.events.length

      if (by === "buyer") {
        expect((await other.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)
      } else {
        await sealAs(
          seller,
          nenya.buildStatusUpdate(from(seller, buyer.pk), seller.thread().orderId, "cancelled"),
          buyer.pk,
          {own: true},
        )
      }

      const cancelled = relay.events.slice(count).filter(e => e.tags[0][1] === seller.pk)

      expect(cancelled.length).toBe(1)
      await both(buyer, seller)

      // A seller's device where the last version of this app let the cancellation count and kept it.
      const kept = new Map(seller.messages)
      const n = Math.max(...[...kept.values()].map((m: any) => m.n)) + 1

      expect(kept.has(cancelled[0].id)).toBe(false)
      kept.set(cancelled[0].id, {
        id: cancelled[0].id,
        wrap: cancelled[0],
        seen: Number(now()),
        n,
      })

      const sellers = [
        seller,
        await reopen(seller),
        await newDevice(seller),
        await reopen({...seller, messages: kept}),
      ]

      for (const party of sellers) {
        expect(party.state()).toBe("PAID")
        expect(await party.call((m: any, t: any) => m.keyDue(t))).toBe(true)
      }

      await other.sync()

      for (const party of [buyer, await reopen(buyer), await newDevice(buyer)]) {
        expect(party.state()).toBe("PAID")
      }

      expect((await sellers[3].call((m: any, t: any) => m.releaseKey(t))).sent).toBe(true)
      await both(buyer, seller)

      expect([buyer.state(), seller.state()]).toEqual(["RELEASED", "RELEASED"])
    }
  })

  it("takes the fee's bill after the payment, which changes nothing", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {price, sendFee} = await oldOrder(ctx, {feeBill: "later"})

    await buyer.call((m: any, t: any) => m.payAndProve(t, price.preimage))
    await both(buyer, seller)
    expect(buyer.state()).toBe("PAID")

    await sendFee()

    expect(Object.keys(buyer.thread().requests)).toEqual(["provider", "fee"])
    expect(buyer.thread().order.feeOpen).toBe(true)

    for (const party of [buyer, seller, await reopen(buyer), await newDevice(buyer)]) {
      expect(party.state()).toBe("PAID")
    }
  })

  it("comes back paid when an older version had left it waiting for the fee", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {price} = await oldOrder(ctx)

    await buyer.call((m: any, t: any) => m.payAndProve(t, price.preimage))
    await both(buyer, seller)

    // What an older version left on the device: its event store and first-seen times, but no place
    // for the messages that counted.
    buyer.messages.clear()

    expect((await reopen(buyer)).state()).toBe("PAID")
  })

  it("refuses a fee bill that one proof would pay together with the seller's, whichever came first", async () => {
    for (const feeBill of ["first", "second"]) {
      const ctx = await start()
      const {seller, buyer} = ctx
      const {price} = await oldOrder(ctx, {sameHash: true, feeBill})

      for (const party of [buyer, await reopen(buyer), await newDevice(buyer)]) {
        expect(party.state()).toBe("COMMITTED")
        expect(Object.keys(party.thread().requests)).toEqual(["provider"])
        expect(party.thread().requests.provider.invoice).toBe(price.invoice)
        expect(party.thread().sightings.some((s: any) => s.point === "FEE_PAYMENT_REQUEST")).toBe(
          false,
        )
        expect(party.thread().log.at(-1)).toMatchObject({
          ok: false,
          code: 303,
          reason: "INVOICE_STORED_FOR_OTHER_PAYEE",
        })
      }

      // A buyer who had paid the seller is paid up once the proof is out.
      await buyer.call((m: any, t: any) => m.payAndProve(t, price.preimage))
      await both(buyer, seller)

      for (const party of [buyer, seller, await reopen(buyer), await newDevice(buyer)]) {
        expect(party.state()).toBe("PAID")
      }
    }
  })

  it("records the fee's proof next to the payment, before it or after it", async () => {
    for (const first of ["provider", "fee"]) {
      const ctx = await start()
      const {seller, buyer, taker} = ctx
      const {price, fee} = await oldOrder(ctx)
      const id = buyer.thread().orderId
      const proofs: Record<string, any> = {
        provider: () =>
          nenya.buildReceipt(from(buyer, seller.pk), id, "provider", price.invoice, price.preimage),
        fee: () =>
          nenya.buildReceipt(
            from(buyer, taker.pk),
            id,
            "fee",
            fee.invoice,
            fee.preimage,
            taker.pk,
            undefined,
            new nenya.JsOrderTerms(PRICE, 1, null, null),
          ),
      }

      for (const payee of [first, first === "fee" ? "provider" : "fee"]) {
        await sealAs(buyer, proofs[payee](), payee === "fee" ? taker.pk : seller.pk, {own: true})
        await both(buyer, seller)

        expect(buyer.state()).toBe(
          buyer.thread().settlements.provider ? "PAID" : "AWAITING_PAYMENT",
        )
      }

      expect(buyer.thread().order.feeReceiptVerified).toBe(true)
      expect(buyer.thread().order.feeOpen).toBe(false)
    }
  })
})
