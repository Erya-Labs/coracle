import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {KEY_WORDS} from "src/domain/marketLabels"
import {FakeRelay, makeListing, makeParty, sealAs, stubFetch, tick} from "../../utils/marketParty"

// The file the seller picked is the one that goes out, and no bill or key goes out from a device that
// doesn't have the key of the file the order promises.

const PNG = new Uint8Array(512).map((_, i) => i % 251)
const OTHER = new Uint8Array(700).map((_, i) => i % 13)

const now = () => Math.floor(Date.now() / 1000)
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
    invoice: billWriter(doc).write(21_000n, hash, now()),
    proof: Buffer.from(preimage).toString("hex"),
  }
}

const toAccepted = async () => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay, undefined, quiet)
  const buyer = await makeParty(relay, undefined, quiet)
  const listing = await makeListing(seller)

  await buyer.call((m: any) => m.proposeOrder(listing))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.acceptOrder(t))
  await both(buyer, seller)

  return {relay, seller, buyer}
}

const lock = (party: any, plain: Uint8Array, name?: string) =>
  party.call((m: any, t: any) => m.commitFile(t, plain, "image/gif", name))

const secretOf = (party: any) =>
  JSON.parse(party.storage.get("nenya-order-secrets"))[party.thread().orderId]

const editSecret = (party: any, change: (secret: any) => void) => {
  const all = JSON.parse(party.storage.get("nenya-order-secrets"))

  change(all[party.thread().orderId])
  party.storage.set("nenya-order-secrets", JSON.stringify(all))
}

// The order is paid with a bill from another app of the seller's.
const payElsewhere = async (seller: any, buyer: any) => {
  const {orderId} = buyer.thread()
  const {invoice, proof} = await makeBill()
  const envelope = new nenya.JsRumorEnvelope(seller.pk, String(now()), [[buyer.pk]], "")

  await sealAs(
    seller,
    nenya.buildPaymentRequest(envelope, orderId, "provider", invoice),
    buyer.pk,
    {own: true},
  )
  await both(seller, buyer)
  expect((await buyer.call((m: any, t: any) => m.payAndProve(t, proof))).sent).toBe(true)
  await both(buyer, seller)
}

// The buyer opens the file, and it is the one the seller picked.
const opens = async (buyer: any, plain: Uint8Array) => {
  await buyer.call((m: any, t: any) => m.verifyDelivery(t))

  expect(buyer.state()).toBe("SETTLED")
  expect(Array.from(buyer.thread().delivered)).toEqual(Array.from(plain))
}

const billAndKey = async (seller: any, buyer: any) => {
  expect((await seller.call((m: any, t: any) => m.sendBill(t))).sent).toBe(true)
  await both(seller, buyer)
  expect((await buyer.call((m: any, t: any) => m.payAndProve(t))).sent).toBe(true)
  await both(buyer, seller)
  expect((await seller.call((m: any, t: any) => m.releaseKey(t))).sent).toBe(true)
  await both(seller, buyer)
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("a bill and a key", () => {
  it("go out only from the device that locked the file", async () => {
    const {relay, seller, buyer} = await toAccepted()

    await lock(seller, PNG)
    await both(buyer, seller)

    const other = await makeParty(relay, {sk: seller.sk, storage: new Map()}, quiet)

    await other.sync()
    expect(other.state()).toBe("COMMITTED")

    const sent = relay.events.length
    const refused = {sent: false, words: KEY_WORDS.noBill}
    const {invoice} = await makeBill()

    expect(await other.call((m: any, t: any) => m.sendBill(t, invoice))).toEqual(refused)
    expect(await other.call((m: any, t: any) => m.sendBill(t))).toEqual(refused)
    expect(await other.call((m: any, t: any) => m.noBillReason(t))).toBe(KEY_WORDS.noBill)
    expect(await lock(other, PNG)).toEqual(refused)
    expect(relay.events.length).toBe(sent)

    await billAndKey(seller, buyer)
    await opens(buyer, PNG)
  })

  it("don't go out with the key of another file", async () => {
    const {relay, seller, buyer} = await toAccepted()

    await lock(seller, PNG)
    await both(buyer, seller)
    // What an older version left behind that locked two files in two windows.
    editSecret(seller, secret => {
      secret.keyHex = "11".repeat(32)
      secret.x = "22".repeat(32)
    })

    expect((await seller.call((m: any, t: any) => m.sendBill(t))).words).toBe(KEY_WORDS.noBill)

    await payElsewhere(seller, buyer)
    expect(seller.state()).toBe("PAID")

    const sent = relay.events.length

    expect(await seller.call((m: any, t: any) => m.releaseKey(t))).toEqual({
      sent: false,
      words: KEY_WORDS.noKey,
    })
    expect(relay.events.length).toBe(sent)
    expect(await seller.call((m: any, t: any) => m.canSendKeyAgain(t))).toBe(false)
  })

  it("stop before the bill when two devices promised two files, and a buyer who paid gets the key", async () => {
    const {relay, seller, buyer} = await toAccepted()
    const other = await makeParty(relay, {sk: seller.sk, storage: new Map()}, quiet)

    await other.sync()
    await lock(seller, PNG)
    await lock(other, OTHER)
    await both(seller, other, buyer)

    const sent = relay.events.length

    for (const device of [seller, other]) {
      expect(await device.call((m: any, t: any) => m.sendBill(t))).toEqual({
        sent: false,
        words: KEY_WORDS.twoFiles,
      })
    }

    expect(relay.events.length).toBe(sent)

    await payElsewhere(seller, buyer)

    const {xHex} = seller.thread().commitment
    const right = secretOf(seller).x === xHex ? seller : other

    await right.sync()
    expect(buyer.thread().commitment.xHex).toBe(xHex)
    expect((await right.call((m: any, t: any) => m.releaseKey(t))).sent).toBe(true)
    await buyer.sync()
    await opens(buyer, right === seller ? PNG : OTHER)
  })
})

describe("two windows that lock a file at the same time", () => {
  for (const locks of [true, false]) {
    it(`promise one file and keep its key, ${locks ? "with" : "without"} a lock of the browser`, async () => {
      const {relay, seller, buyer} = await toAccepted()
      const second = await makeParty(relay, seller, quiet)
      const held = new Set<string>()

      vi.stubGlobal("navigator", {
        locks: locks && {
          request: async (name: string, _: any, work: any) => {
            if (held.has(name)) return work(null)

            held.add(name)

            return work({name}).finally(() => held.delete(name))
          },
        },
      })
      await second.sync()

      const results = await Promise.all([lock(seller, PNG, "a.gif"), lock(second, OTHER, "b.gif")])
      const winner = results[0].sent ? 0 : 1

      expect(results.filter(r => r.sent)).toHaveLength(1)
      expect(results[1 - winner].words).toContain(
        locks ? "still being locked" : `already locked for this order: ${["a", "b"][winner]}.gif`,
      )

      await both(seller, second, buyer)
      expect(secretOf(seller).x).toBe(buyer.thread().commitment.xHex)
      await billAndKey(seller, buyer)
      await opens(buyer, [PNG, OTHER][winner])
    })
  }

  it("keep the key when one of them still shows the order from before", async () => {
    const {relay, seller, buyer} = await toAccepted()
    const late = await makeParty(relay, seller, quiet)

    await late.sync()
    await lock(seller, PNG, "a.gif")
    await both(buyer, seller)

    const {keyHex} = secretOf(seller)

    expect(late.state()).toBe("ACCEPTED")
    expect((await lock(late, OTHER, "b.gif")).words).toContain("a.gif")
    expect(secretOf(seller).keyHex).toBe(keyHex)
    expect((await lock(late, PNG, "a.gif")).sent).toBe(true)
    await both(seller, buyer)
    expect(buyer.thread().promised).toHaveLength(1)
    await billAndKey(seller, buyer)
    await opens(buyer, PNG)
  })
})

describe("the file the seller picked", () => {
  // The seller sees in the login app that it is the wrong file, and says no.
  const decline = async (seller: any, plain: Uint8Array, name: string) => {
    const {sign} = seller.signer

    seller.signer.sign = async () => {
      throw new Error("declined")
    }
    expect((await lock(seller, plain, name)).sent).toBe(false)
    seller.signer.sign = sign
  }

  it("goes out in place of one that was never sealed for the buyer", async () => {
    const {seller, buyer} = await toAccepted()

    await decline(seller, PNG, "wrong.gif")
    expect(await seller.call((m: any, t: any) => m.lockedFile(t))).toBe(
      "wrong.gif (GIF image, 512 bytes)",
    )
    // The card says so, and doesn't show it as the locked file of the order.
    expect(await seller.call((m: any, t: any) => m.fileNotSent(t))).toBe(true)

    expect((await lock(seller, OTHER, "right.gif")).sent).toBe(true)
    expect(await seller.call((m: any, t: any) => m.fileNotSent(t))).toBe(false)
    expect(await seller.call((m: any, t: any) => m.lockedFile(t))).toBe(
      "right.gif (GIF image, 700 bytes)",
    )
    await both(seller, buyer)
    await billAndKey(seller, buyer)
    await opens(buyer, OTHER)
  })

  it("is uploaded once when it is the same one again", async () => {
    const {seller, buyer} = await toAccepted()

    await decline(seller, PNG, "same.gif")

    const {x} = secretOf(seller)

    expect((await lock(seller, PNG, "same.gif")).sent).toBe(true)
    await both(seller, buyer)
    expect(buyer.thread().commitment.xHex).toBe(x)
  })

  it("is refused once another was sealed for the buyer, which is named", async () => {
    const {relay, seller} = await toAccepted()

    relay.refuse = (e: any) => e.kind === 1059
    expect((await lock(seller, PNG, "first.gif")).waiting).toBe(true)

    const before = seller.storage.get("nenya-order-secrets")
    const {sent, words} = await lock(seller, OTHER, "second.gif")

    expect(sent).toBe(false)
    expect(words).toContain("first.gif (GIF image, 512 bytes)")
    expect(seller.storage.get("nenya-order-secrets")).toBe(before)
  })

  it("is refused when an older version locked another, which can't tell whether it was sealed", async () => {
    const {seller} = await toAccepted()

    await decline(seller, PNG, "wrong.gif")
    editSecret(seller, secret => {
      delete secret.unsealed
      delete secret.name
    })

    const {sent, words} = await lock(seller, OTHER, "right.gif")

    expect(sent).toBe(false)
    expect(words).toContain("GIF image (512 bytes)")
  })
})
