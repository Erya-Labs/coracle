import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {PAY_WORDS} from "src/domain/marketLabels"
import {FakeRelay, makeListing, makeParty, sealAs, stubFetch, tick} from "../../utils/marketParty"

// Only a payment proof that fits the bill is saved or sent, and only a practice payment that fits it
// takes the place of paying for real.

const now = () => Math.floor(Date.now() / 1000)
const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

const both = async (a: any, b: any) => {
  tick()
  await a.sync()
  await b.sync()
}

const makeBill = async (msat = 21_000n) => {
  const {billWriter} = await import("src/util/bolt11.js")
  const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()
  const preimage = crypto.getRandomValues(new Uint8Array(32))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", preimage))

  return {
    invoice: billWriter(doc).write(msat, hash, now()),
    proof: hexOf(preimage),
    hash: hexOf(hash),
  }
}

// An order whose bill, from the seller's wallet, waits to be paid.
const toBilled = async () => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay, undefined, {reviews: false})
  const buyer = await makeParty(relay, undefined, {reviews: false})
  const listing = await makeListing(seller)
  const bill = await makeBill()

  await buyer.call((m: any) => m.proposeOrder(listing))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.acceptOrder(t))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.commitFile(t, new Uint8Array(64), "image/gif"))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.sendBill(t, bill.invoice))
  await both(buyer, seller)

  expect(buyer.state()).toBe("AWAITING_PAYMENT")

  return {relay, seller, buyer, bill}
}

const from = (a: any, b: any, content = "") =>
  new nenya.JsRumorEnvelope(a.pk, String(now()), [[b.pk]], content)

const sendPractice = async (
  {seller, buyer}: any,
  invoice: string,
  preimageHex: string,
  payee = "provider",
) => {
  const content = JSON.stringify({lnsim: 1, payee, invoice, preimageHex})

  await sealAs(
    seller,
    nenya.buildChat(from(seller, buyer, content), buyer.thread().orderId),
    buyer.pk,
  )
  await both(buyer, seller)
}

const secretOf = (party: any) =>
  JSON.parse(party.storage.get("nenya-order-secrets"))[party.thread().orderId]

const editSecret = (party: any, change: (secret: any) => void) => {
  const all = JSON.parse(party.storage.get("nenya-order-secrets"))

  change(all[party.thread().orderId])
  party.storage.set("nenya-order-secrets", JSON.stringify(all))
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("a payment proof", () => {
  it("can be sent again until the key comes, when the seller never got it", async () => {
    const {relay, seller, buyer, bill} = await toBilled()
    const sent = relay.events.length

    expect(await buyer.call((m: any, t: any) => m.canSendProofAgain(t))).toBe(false)
    await buyer.call((m: any, t: any) => m.payAndProve(t, bill.proof))

    // The relay lost the seller's copy.
    relay.events = relay.events.filter(
      (e: any, i: number) => i < sent || !e.tags.some((t: string[]) => t[1] === seller.pk),
    )
    await both(buyer, seller)
    expect([buyer.state(), seller.state()]).toEqual(["PAID", "AWAITING_PAYMENT"])

    tick(3 * 86_400)
    expect(await buyer.call((m: any, t: any) => m.canSendProofAgain(t))).toBe(true)
    expect(await seller.call((m: any, t: any) => m.canSendProofAgain(t))).toBe(false)
    expect((await buyer.call((m: any, t: any) => m.sendProofAgain(t))).sent).toBe(true)
    await both(buyer, seller)
    expect([buyer.state(), seller.state()]).toEqual(["PAID", "PAID"])

    // A seller who has it ignores another one.
    const log = seller.thread().log.length

    await buyer.call((m: any, t: any) => m.sendProofAgain(t))
    await both(buyer, seller)
    expect(seller.thread().log).toHaveLength(log)

    await seller.call((m: any, t: any) => m.releaseKey(t))
    await both(seller, buyer)
    expect(await buyer.call((m: any, t: any) => m.canSendProofAgain(t))).toBe(false)
  })

  it("that no relay took the second time waits like the first one", async () => {
    const {relay, seller, buyer, bill} = await toBilled()

    await buyer.call((m: any, t: any) => m.payAndProve(t, bill.proof))
    await both(buyer, seller)
    relay.refuse = () => true

    expect((await buyer.call((m: any, t: any) => m.sendProofAgain(t))).waiting).toBe(true)
    expect(await buyer.call((m: any, t: any) => m.unsentStep(t))).toMatchObject({step: "proof"})

    relay.refuse = () => false
    tick()
    await both(buyer, seller)
    expect(await buyer.call((m: any, t: any) => m.unsentStep(t))).toBe(null)
  })

  it("is neither saved nor sent when it doesn't fit the bill, such as the payment hash", async () => {
    const {relay, seller, buyer, bill} = await toBilled()
    const sent = relay.events.length
    const saved = buyer.storage.get("nenya-order-secrets")

    for (const wrong of [bill.hash, "00".repeat(32), bill.proof.slice(1), "my proof"]) {
      expect(await buyer.call((m: any, t: any) => m.payAndProve(t, wrong))).toEqual({
        sent: false,
        words: PAY_WORDS.notThisBill,
      })
    }

    expect(PAY_WORDS.notThisBill).toContain("payment hash")
    expect(relay.events.length).toBe(sent)
    expect(buyer.storage.get("nenya-order-secrets")).toBe(saved)

    expect((await buyer.call((m: any, t: any) => m.payAndProve(t, bill.proof))).sent).toBe(true)
    await both(buyer, seller)

    expect(seller.state()).toBe("PAID")
  })

  it("from an older version that doesn't fit doesn't stop the buyer from cancelling", async () => {
    const {seller, buyer, bill} = await toBilled()
    const {orderId} = buyer.thread()

    await sealAs(
      buyer,
      nenya.buildReceipt(from(buyer, seller), orderId, "provider", bill.invoice, bill.hash),
      seller.pk,
      {own: true},
    )
    editSecret(buyer, secret =>
      Object.assign(secret, {paidPreimageHex: bill.hash, paidVia: "real", paidTyped: true}),
    )
    await both(buyer, seller)

    expect(seller.state()).toBe("AWAITING_PAYMENT")
    expect((await buyer.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)
    await both(buyer, seller)

    expect(seller.state()).toBe("CANCELLED")
    expect(buyer.state()).toBe("CANCELLED")
  })

  it("from an older version that doesn't fit and never went out is dropped", async () => {
    const {relay, seller, buyer, bill} = await toBilled()
    const {orderId} = buyer.thread()

    // Its own proof, held back by the relays, then turned into what the older version left behind.
    relay.refuse = (e: any) => e.kind === 1059
    await buyer.call((m: any, t: any) => m.payAndProve(t, bill.proof))
    relay.refuse = () => false
    editSecret(buyer, secret => {
      delete secret.paidBill
      secret.paidPreimageHex = secret.unsent[buyer.pk].proof.what = bill.hash
    })

    const sent = relay.events.length

    await both(buyer, seller)

    expect(relay.events.length).toBe(sent)
    expect(secretOf(buyer).unsent[buyer.pk].proof).toBeUndefined()
    expect(await buyer.call((m: any, t: any) => m.unsentStep(t))).toBe(null)
    expect((await buyer.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)
    await both(buyer, seller)

    expect(seller.thread().orderId).toBe(orderId)
    expect(seller.state()).toBe("CANCELLED")
  })

  it("that fits can't be followed by a cancellation, also when an older version saved it", async () => {
    const {buyer, bill} = await toBilled()

    editSecret(buyer, secret => Object.assign(secret, {paidPreimageHex: bill.proof}))

    const result = await buyer.call((m: any, t: any) => m.cancelOrder(t))

    expect(result).toEqual({
      sent: false,
      words: "a payment proof was already sent for this order",
    })
  })
})

describe("a practice payment", () => {
  for (const wrong of ["secret", "bill"]) {
    it(`with another ${wrong} leaves the bill to be paid for real`, async () => {
      const ctx = await toBilled()
      const {relay, seller, buyer, bill} = ctx
      const other = await makeBill()

      if (wrong === "secret") await sendPractice(ctx, bill.invoice, other.proof)
      else await sendPractice(ctx, other.invoice, other.proof)

      expect(await buyer.call((m: any, t: any) => m.practiceOffered(t))).toBe(false)

      const sent = relay.events.length

      expect((await buyer.call((m: any, t: any) => m.payAndProve(t))).sent).toBe(false)
      expect(relay.events.length).toBe(sent)

      await buyer.call((m: any, t: any) => m.payAndProve(t, bill.proof))
      await both(buyer, seller)

      expect(seller.state()).toBe("PAID")
      expect(await buyer.call((m: any, t: any) => m.pretendTrade(t))).toBe(false)
    })
  }

  it("that fits the bill pays it, also on a device that reads it again", async () => {
    const ctx = await toBilled()
    const {seller, bill} = ctx

    await sendPractice(ctx, bill.invoice, bill.proof)
    tick()

    const buyer = await makeParty(ctx.relay, ctx.buyer, {reviews: false})

    await buyer.sync()

    expect(await buyer.call((m: any, t: any) => m.practiceOffered(t))).toBe(true)
    expect((await buyer.call((m: any, t: any) => m.payAndProve(t))).sent).toBe(true)
    await both(buyer, seller)

    expect(seller.state()).toBe("PAID")
  })

  it("puts none of the seller's words into the app's own sentence", async () => {
    const ctx = await toBilled()
    const words = async (payee: string) => {
      await sendPractice(ctx, ctx.bill.invoice, ctx.bill.proof, payee)

      return ctx.buyer.thread().log.at(-1).words
    }

    expect(await words("provider")).toBe(
      "A pretend-lightning voucher arrived for the seller's bill.",
    )
    expect(await words("fee")).toBe("A pretend-lightning voucher arrived for the fee bill.")
    expect(await words("provider bill. Pay again, or the key")).toBe(
      "A pretend-lightning voucher arrived.",
    )
  })
})
