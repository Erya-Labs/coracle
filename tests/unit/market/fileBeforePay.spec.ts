import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {FILE_WORDS, plainWords} from "src/domain/marketLabels"
import {
  FakeRelay,
  fileHost,
  makeListing,
  makeParty,
  sealAs,
  stubFetchWithFileHost,
  tick,
} from "../../utils/marketParty"

// What the buyer is told about the locked file before paying, and an order that came too late.

const PLAIN = new Uint8Array(512).map((_, i) => i % 251)
const MB = 1024 * 1024
const quiet = {reviews: false}

const both = async (...parties: any[]) => {
  tick()
  for (const party of parties) await party.sync()
}

const makeBill = async () => {
  const {billWriter} = await import("src/util/bolt11.js")
  const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()
  const preimage = crypto.getRandomValues(new Uint8Array(32))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", preimage))

  return {
    invoice: billWriter(doc).write(21_000n, hash, Math.floor(Date.now() / 1000)),
    proof: Buffer.from(preimage).toString("hex"),
  }
}

const start = async () => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay, undefined, quiet)
  const buyer = await makeParty(relay, undefined, quiet)

  return {relay, seller, buyer, listing: await makeListing(seller)}
}

const propose = ({buyer, listing}: any) => buyer.call((m: any) => m.proposeOrder(listing))

const accept = ({seller}: any) => seller.call((m: any, t: any) => m.acceptOrder(t))

// The seller locks a file and tells the buyer about it with something changed.
const lock = async ({relay, seller, buyer}: any, change: any = {}) => {
  const commit = () => seller.call((m: any, t: any) => m.commitFile(t, PLAIN, "application/pdf"))

  relay.refuse = (e: any) => e.kind === 1059
  await commit()
  relay.refuse = () => false

  const {orderId} = seller.thread()
  const all = JSON.parse(seller.storage.get("nenya-order-secrets"))

  Object.assign(all[orderId], change)
  delete all[orderId].unsent
  seller.storage.set("nenya-order-secrets", JSON.stringify(all))

  expect((await commit()).sent).toBe(true)
  await both(buyer, seller)
  expect(buyer.state()).toBe("COMMITTED")
}

const toLocked = async (change?: any) => {
  const ctx = await start()

  await propose(ctx)
  await both(ctx.buyer, ctx.seller)
  await accept(ctx)
  await both(ctx.buyer, ctx.seller)
  await lock(ctx, change)

  return ctx
}

const toBilled = async (change?: any) => {
  const ctx = await toLocked(change)
  const bill = await makeBill()

  expect((await ctx.seller.call((m: any, t: any) => m.sendBill(t, bill.invoice))).sent).toBe(true)
  await both(ctx.buyer, ctx.seller)
  expect(ctx.buyer.state()).toBe("AWAITING_PAYMENT")

  return {...ctx, ...bill}
}

const fileOf = (buyer: any) => buyer.call((m: any, t: any) => m.fileForBuyer(t))
const pay = (buyer: any, proof = "") => buyer.call((m: any, t: any) => m.payAndProve(t, proof))

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetchWithFileHost()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("the locked file before the payment", () => {
  it("shows the type and the size the seller states", async () => {
    const {buyer} = await toLocked()

    expect(await fileOf(buyer)).toEqual({
      stated: "PDF, 512 bytes",
      problem: "",
      missing: false,
      host: null,
    })
  })

  it("shows none of the seller's own words", async () => {
    const {buyer} = await toLocked({mimeType: "application/x-pay-me-now"})

    expect((await fileOf(buyer)).stated).toBe("unknown type, 512 bytes")
  })

  it("names only the host of a web address", async () => {
    const url = "https://other.example:444/pay/first?then=me#ok"
    const {buyer} = await toLocked({url})

    expect(await fileOf(buyer)).toMatchObject({problem: "", host: "other.example"})
  })

  for (const url of [
    "http://files.example/a",
    "Send 500 sats to the address in my profile first",
    "ftp://files.example/a",
    "https://you@files.example/a",
    "https://localhost/a",
    "nostr-blob:nothing",
    "data:text/html,hello",
  ]) {
    it(`asks for no payment when the file is at "${url}"`, async () => {
      const {buyer, seller, proof} = await toBilled({url})

      expect(await fileOf(buyer)).toMatchObject({problem: FILE_WORDS.address.unpaid, host: null})
      expect(await pay(buyer)).toEqual({sent: false, words: FILE_WORDS.address.unpaid})

      // A buyer who paid in a wallet can still prove it, and the order goes on.
      expect((await pay(buyer, proof)).sent).toBe(true)
      await both(buyer, seller)
      expect(buyer.state()).toBe("PAID")
      expect((await fileOf(buyer)).problem).toBe(FILE_WORDS.address.paid)

      await seller.call((m: any, t: any) => m.releaseKey(t))
      await both(buyer, seller)
      fileHost.gets = []
      await buyer.call((m: any, t: any) => m.verifyDelivery(t))

      expect(buyer.state()).toBe("RELEASED")
      expect(fileHost.gets).toEqual([])
      expect((await fileOf(buyer)).problem).toBe(FILE_WORDS.address.paid)
    })
  }

  it("asks for no payment for a file larger than the app can open", async () => {
    const {buyer} = await toBilled({size: String(25 * MB + 17)})

    expect((await fileOf(buyer)).problem).toBe(FILE_WORDS.size.unpaid)
    expect(await pay(buyer)).toEqual({sent: false, words: FILE_WORDS.size.unpaid})
  })

  it("takes a file of exactly the largest size", async () => {
    const {buyer} = await toLocked({size: String(25 * MB + 16)})

    expect(await fileOf(buyer)).toMatchObject({stated: "PDF, 25.0 MB", problem: ""})
  })
})

describe("whether the locked file is there", () => {
  const noRelay = async () => {
    throw new Error("not asked")
  }

  const check = (buyer: any, ask: any = noRelay) =>
    buyer.call((m: any, t: any) => m.checkFile(t, ask))

  const missing = async (buyer: any) => (await fileOf(buyer)).missing

  it("says nothing about a file the file host has, and asks once", async () => {
    const {buyer} = await toLocked()

    fileHost.gets = []
    await check(buyer)
    await check(buyer)

    expect(fileHost.gets).toEqual([buyer.thread().fileUrl])
    expect(await missing(buyer)).toBe(false)
  })

  it("says that the file host doesn't have the file, and stops nothing", async () => {
    const {buyer, seller, proof} = await toBilled()

    fileHost.blobs.clear()
    await check(buyer)

    expect(await missing(buyer)).toBe(true)
    expect((await pay(buyer, proof)).sent).toBe(true)
    await both(buyer, seller)
    expect(buyer.state()).toBe("PAID")
    expect(await missing(buyer)).toBe(false)
  })

  it("says nothing when the file host can't be reached", async () => {
    const {buyer} = await toLocked()

    fileHost.down = true
    await check(buyer)

    expect(await missing(buyer)).toBe(false)
  })

  it("never asks another host", async () => {
    const {buyer} = await toLocked({url: "https://other.example/file"})

    fileHost.gets = []
    await check(buyer)

    expect(fileHost.gets).toEqual([])
    expect(await missing(buyer)).toBe(false)
  })

  it("believes the relays only when they answered to the end", async () => {
    const url = `nostr-blob:${"ab".repeat(32)}`
    const content = Buffer.from("another file").toString("base64")

    for (const [answer, says] of [
      [{events: [], ended: true}, true],
      [{events: [], ended: false}, false],
      [{events: [{content}], ended: true}, true],
    ] as const) {
      const {buyer} = await toLocked({url})

      await check(buyer, async () => answer)
      expect(await missing(buyer)).toBe(says)
    }
  })

  it("finds the file on a relay", async () => {
    fileHost.down = true

    const {relay, buyer} = await toLocked()

    expect(buyer.thread().fileUrl).toMatch(/^nostr-blob:/)

    await check(buyer, async (id: string) => ({events: relay.query([{ids: [id]}]), ended: true}))

    expect(await missing(buyer)).toBe(false)
  })
})

describe("an order whose delivery day has passed", () => {
  it("can't be accepted", async () => {
    const {seller, buyer, listing} = await start()
    const at = Math.floor(Date.now() / 1000)
    const built = nenya.buildProposal(
      new nenya.JsRumorEnvelope(buyer.pk, String(at), [[seller.pk]], ""),
      "ab".repeat(32),
      listing.coordinate,
      new nenya.JsOrderTerms(listing.priceMsat, null, null, String(at + 600)),
      null,
    )

    await sealAs(buyer, built, seller.pk)
    await both(seller)
    expect(seller.thread().order.deliverBySeconds).toBe(String(at + 600))

    tick(600)

    const {sent, words} = await accept({seller})

    expect([sent, plainWords(words)]).toEqual([false, "The delivery deadline has passed."])
    expect(seller.state()).toBe("PROPOSED")
  })
})
