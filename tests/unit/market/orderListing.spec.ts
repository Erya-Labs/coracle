import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {finalizeEvent} from "nostr-tools/pure"
import {changedBeforeAccept} from "src/domain/marketLabels"
import {FakeRelay, makeParty, messageStore, stubFetch, tick} from "../../utils/marketParty"

// An order goes by the listing as it was when the user ordered or accepted, whatever its author makes of it later.

const quiet = {reviews: false}

const both = async (...parties: any[]) => {
  tick()
  for (const party of parties) await party.sync()
}

// Published again with the same name, an offer is a new version of itself.
const publishOffer = async (seller: any, change: any = {}) => {
  tick()

  const market: any = await import("src/domain/market")
  const {template} = market.makeMarketOffer({
    pubkey: seller.pk,
    title: "Lighthouse",
    summary: "A print on heavy paper",
    priceSats: 21,
    ...change,
  })

  template.tags = template.tags.map((t: string[]) => (t[0] === "d" ? ["d", "one"] : t))

  const signed = finalizeEvent(template, seller.sk)

  await seller.relay.publish(signed)

  return market.readListing(signed).listing
}

const start = async () => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay, undefined, quiet)
  const buyer = await makeParty(relay, undefined, quiet)

  return {relay, seller, buyer, listing: await publishOffer(seller)}
}

const reopen = async (party: any, change: any = {}) => {
  const again = await makeParty(party.relay, {...party, ...change}, quiet)

  await both(again)

  return again
}

const propose = ({buyer, listing}: any) => buyer.call((m: any) => m.proposeOrder(listing))

const accept = ({seller}: any, shown?: any) =>
  seller.call((m: any, t: any) => m.acceptOrder(t, shown))

const keptOf = (party: any) => party.call((m: any, t: any) => m.keptListing(t))

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("the listing an order came from", () => {
  const changed = (party: any, kept: any, listing: any) =>
    party.call((m: any) => m.listingChanged(kept, listing))

  it("stays as it was when the buyer ordered, also after the app was opened again", async () => {
    const ctx = await start()

    await propose(ctx)
    await both(ctx.buyer)

    const newest = await publishOffer(ctx.seller, {title: "Postcard", summary: "Small"})
    const before = {
      title: "Lighthouse",
      summary: "A print on heavy paper",
      content: "",
      priceMsat: "21000",
    }

    for (const buyer of [ctx.buyer, await reopen(ctx.buyer)]) {
      const kept = await keptOf(buyer)

      expect(kept).toMatchObject(before)
      expect(await changed(buyer, kept, newest)).toBe(true)
      expect(await changed(buyer, kept, ctx.listing)).toBe(false)
    }

    // Not in the small store the order's keys are in.
    expect(ctx.buyer.storage.get("nenya-order-secrets")).not.toContain("heavy paper")
  })

  it("is the newest one for the seller until the order is accepted", async () => {
    const ctx = await start()

    await propose(ctx)
    await both(ctx.buyer, ctx.seller)
    expect(await keptOf(ctx.seller)).toBe(null)

    // An acceptance the login refused leaves the title on the device.
    const {orderId} = ctx.seller.thread()

    ctx.seller.storage.set(
      "nenya-order-secrets",
      JSON.stringify({[orderId]: {titles: ["Lighthouse"]}}),
    )
    expect(await keptOf(ctx.seller)).toBe(null)

    const newest = await publishOffer(ctx.seller, {priceSats: 21, summary: "Signed"})

    await accept(ctx, newest)
    await both(ctx.buyer, ctx.seller)
    expect(await keptOf(ctx.seller)).toMatchObject({title: "Lighthouse", summary: "Signed"})
    expect(await changed(ctx.seller, await keptOf(ctx.seller), newest)).toBe(false)

    const later = await publishOffer(ctx.seller, {summary: "Not signed"})

    expect(await changed(ctx.seller, await keptOf(ctx.seller), later)).toBe(true)
    expect(await keptOf(ctx.buyer)).toMatchObject({summary: "A print on heavy paper"})
  })

  for (const change of [
    {title: "Postcard"},
    {summary: "Forty prints, with all rights"},
    {content: "Free changes for ever"},
    {priceSats: 20},
  ]) {
    it(`is not accepted when its ${Object.keys(change)[0]} is not what the seller saw`, async () => {
      const ctx = await start()

      await propose(ctx)
      await both(ctx.buyer, ctx.seller)

      const newest = await publishOffer(ctx.seller, change)

      expect(await accept(ctx, ctx.listing)).toEqual({
        sent: false,
        words: changedBeforeAccept(newest.coordinate),
      })
      // The order keeps its own price.
      if (!("priceSats" in change)) expect((await accept(ctx, newest)).sent).toBe(true)
    })
  }

  it("is not known on another device of the buyer", async () => {
    const ctx = await start()

    await propose(ctx)
    await both(ctx.buyer)

    const other = await reopen(ctx.buyer, {
      storage: new Map(),
      messages: new Map(),
      listings: new Map(),
    })

    expect(other.state()).toBe("PROPOSED")
    expect(await keptOf(other)).toBe(null)
  })

  it("has only its title for an order from an older version of the app", async () => {
    const ctx = await start()

    await propose(ctx)
    await both(ctx.buyer)

    const buyer = await reopen(ctx.buyer, {listings: new Map()})
    const kept = await keptOf(buyer)

    expect(kept).toEqual({title: "Lighthouse"})
    expect(await changed(buyer, kept, await publishOffer(ctx.seller, {summary: "Small"}))).toBe(
      false,
    )
    expect(await changed(buyer, kept, await publishOffer(ctx.seller, {title: "Postcard"}))).toBe(
      true,
    )
  })

  it("stays the first one when the same order goes out again", async () => {
    const ctx = await start()

    ctx.relay.refuse = (e: any) => e.kind === 1059
    await propose(ctx)
    ctx.relay.refuse = () => false

    const {orderId} = (await ctx.buyer.call((m: any) => m.unsentOrders()))[0]

    await ctx.buyer.call((m: any) => m.sendWaiting(orderId, "order"))
    await both(ctx.buyer)

    expect(await keptOf(ctx.buyer)).toMatchObject({title: "Lighthouse"})
    expect(ctx.buyer.listings.size).toBe(1)
  })

  it("doesn't stop an order when the device can't save it", async () => {
    const ctx = await start()
    const buyer = await makeParty(ctx.relay, undefined, quiet)

    buyer.enter()

    const store = messageStore(new Map())
    const broken = async () => {
      throw new Error("disk full")
    }

    await buyer.mod.connectOrderChannel(
      buyer.relay.publish,
      async (f: any[]) => buyer.relay.query(f),
      buyer.signer,
      {...quiet, messages: store, listings: {getAll: broken, append: broken}},
    )

    expect((await propose({...ctx, buyer})).sent).toBe(true)
  })

  it("did not change when the seller marks it sold", async () => {
    const ctx = await start()

    await propose(ctx)
    await both(ctx.buyer)

    const market: any = await import("src/domain/market")
    const {template} = market.makeListingRemoval(ctx.listing)
    const sold = market.readListing(finalizeEvent(template, ctx.seller.sk)).listing

    expect(sold.status).not.toBe("ACTIVE")
    expect(await changed(ctx.buyer, await keptOf(ctx.buyer), sold)).toBe(false)
  })
})
