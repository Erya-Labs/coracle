import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {get} from "svelte/store"
import {finalizeEvent, generateSecretKey, getPublicKey} from "nostr-tools/pure"
import {schnorr} from "@noble/curves/secp256k1"
import {Nip01Signer} from "@welshman/signer"
import {PAY_WORDS} from "src/domain/marketLabels"
import {REVIEW_WORDS} from "src/domain/reviewLabels"
import {
  FakeRelay,
  makeListing,
  makeParty,
  stubFetch,
  tick,
  withKeyOf,
} from "../../utils/marketParty"

// Reviews over the order channel (NENYA-1 §19.2): the seller's acceptance offers review values,
// the buyer confirms once, a real bill carries the seller's permission, and each side can then
// review the other. Every check is the vendored library's.

const PNG = new Uint8Array(512).map((_, i) => i % 251)

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

const env = new nenya.JsEnvironment(
  () => String(Math.floor(Date.now() / 1000)),
  n => hex(crypto.getRandomValues(new Uint8Array(n))),
  (pk, msg, sig) => (schnorr.verify(sig, msg, pk) ? "VALID" : "INVALID"),
  null,
)

// A party with its own copy of the review module, whose reviews go to the fake relay. Named
// reviews and anonymous ones are kept apart, so a test can see which way each went.
const makeReviewer = async (relay: FakeRelay, keep?: any, options?: {reviews?: boolean}) => {
  const party = await makeParty(relay, keep, options)
  const reviews: any = await import("src/domain/marketReview")
  const sent = {named: [] as any[], anonymous: [] as any[]}

  reviews.connectReviewTransport({
    publishNamed: async (event: any) => {
      sent.named.push(event)
      await relay.publish(event)

      return true
    },
    sendAnonymous: async (event: any) => {
      sent.anonymous.push(event)
      await relay.publish(event)

      return true
    },
  })

  return {...party, reviews, sent}
}

const start = async () => {
  const relay = new FakeRelay()
  const seller = await makeReviewer(relay)
  const buyer = await makeReviewer(relay)
  const listing = await makeListing(seller)

  return {relay, seller, buyer, listing}
}

const both = async (a: any, b: any) => {
  tick()
  await a.sync()
  await b.sync()
}

const billFor = async (msat: bigint, hash: Uint8Array) => {
  const {billWriter} = await import("src/util/bolt11.js")
  const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()

  return billWriter(doc).write(msat, hash, Math.floor(Date.now() / 1000))
}

const realBill = async () => {
  const preimage = crypto.getRandomValues(new Uint8Array(32))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", preimage))

  return {invoice: await billFor(21000n, hash), preimage: hex(preimage)}
}

const secretsOf = (party: any) => JSON.parse(party.storage.get("nenya-order-secrets") || "{}")

const unsentConfirmation = (party: any) =>
  secretsOf(party)[party.thread().orderId].unsent?.[party.pk]?.confirm

// A party's order module, read with that party's own storage.
const use = (party: any) => {
  party.enter()

  return party.mod
}

// The buyer's confirmations on the relay: sealed to the seller, so counted by the wraps the
// seller can open and the library reads as a confirmation.
const confirmationsSent = async (ctx: any) => {
  const {seller, relay} = ctx
  let count = 0

  for (const wrap of relay.query([{kinds: [1059], "#p": [seller.pk]}])) {
    const opened = await new Promise<any>(resolve =>
      nenya.openAsync(
        JSON.stringify(wrap),
        seller.mod.makeAsyncSigner(seller.signer),
        resolve,
        seller.mod.makeEnvironment(),
      ),
    )

    if (opened.ok && opened.rumor.messageType === "REVIEW_STATEMENT") count++
  }

  return count
}

// The buyer's own copies of its confirmations on the relay, which only the buyer can open.
const ownConfirmations = async (party: any) => {
  let count = 0

  for (const wrap of party.relay.query([{kinds: [1059], "#p": [party.pk]}])) {
    const opened = await new Promise<any>(resolve =>
      nenya.openAsync(
        JSON.stringify(wrap),
        party.mod.makeAsyncSigner(party.signer),
        resolve,
        party.mod.makeEnvironment(),
      ),
    )

    if (opened.ok && opened.rumor.messageType === "REVIEW_STATEMENT") count++
  }

  return count
}

const toAccepted = async ({seller, buyer, listing}: any) => {
  await buyer.call((m: any) => m.proposeOrder(listing))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.acceptOrder(t))
  await both(buyer, seller)
  // The seller reads the buyer's confirmation.
  await seller.sync()
}

const toCommitted = async (ctx: any) => {
  const {seller, buyer} = ctx

  await toAccepted(ctx)
  await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
  await both(buyer, seller)
}

// A real trade, paid with a real proof, up to the buyer's settled order.
const realTrade = async (ctx: any) => {
  const {seller, buyer} = ctx
  const {invoice, preimage} = await realBill()

  await toCommitted(ctx)
  await seller.call((m: any, t: any) => m.sendBill(t, invoice))
  await both(buyer, seller)
  await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.releaseKey(t))
  await both(buyer, seller)
  await buyer.call((m: any, t: any) => m.verifyDelivery(t))

  expect(buyer.state()).toBe("SETTLED")

  return {invoice, preimage}
}

// A pretend payment sent by the seller over the order chat, as a seller's app could send it.
const sendVoucher = async (ctx: any, invoice: string, preimageHex: string) => {
  const {seller, buyer, relay} = ctx
  const voucher = JSON.stringify({lnsim: 1, payee: "provider", invoice, preimageHex})
  const chat = new nenya.JsRumorEnvelope(
    seller.pk,
    String(Math.floor(Date.now() / 1000)),
    [[buyer.pk]],
    voucher,
  )

  await seller.call(async (m: any, t: any) => {
    const built = nenya.buildChat(chat, t.orderId)
    const sealed = await new Promise<any>(resolve =>
      nenya.sealAsync(
        built.event!,
        buyer.pk,
        m.makeAsyncSigner(seller.signer),
        resolve,
        m.makeEnvironment(),
      ),
    )

    await relay.publish(JSON.parse(sealed.toRecipient.json))
  })
}

// A message the seller's app seals to the buyer, built by the library from the seller's envelope.
const sendAsSeller = async (ctx: any, build: (envelope: any, orderId: string) => any) => {
  const {seller, buyer, relay} = ctx
  const envelope = new nenya.JsRumorEnvelope(
    seller.pk,
    String(Math.floor(Date.now() / 1000)),
    [[buyer.pk]],
    "",
  )

  await seller.call(async (m: any, t: any) => {
    const sealed = await new Promise<any>(resolve =>
      nenya.sealAsync(
        build(envelope, t.orderId).event!,
        buyer.pk,
        m.makeAsyncSigner(seller.signer),
        resolve,
        m.makeEnvironment(),
      ),
    )

    await relay.publish(JSON.parse(sealed.toRecipient.json))
  })
}

// The buyer's payment proof for the seller's bill, carrying the first pretend payment's proof, as
// an older build of the app sent it for a bill with the seller's review permission. It goes to the
// seller and to the buyer's own copy.
const payWithPretendAsOlderApp = async (ctx: any) => {
  const {seller, buyer, relay} = ctx
  const envelope = new nenya.JsRumorEnvelope(
    buyer.pk,
    String(Math.floor(Date.now() / 1000)),
    [[seller.pk]],
    "",
  )

  await buyer.call(async (m: any, t: any) => {
    const built = nenya.buildReceipt(
      envelope,
      t.orderId,
      "provider",
      t.requests.provider.invoice,
      t.vouchers.provider.preimageHex,
    )
    const sealed = await new Promise<any>(resolve =>
      nenya.sealAsync(
        built.event!,
        seller.pk,
        m.makeAsyncSigner(buyer.signer),
        resolve,
        m.makeEnvironment(),
      ),
    )

    await relay.publish(JSON.parse(sealed.toRecipient.json))
    await relay.publish(JSON.parse(sealed.toSelf.json))
  })
}

// An event the library built, signed with this secret key, as JSON.
const signedJson = (event: any, sk: Uint8Array) =>
  JSON.stringify(
    finalizeEvent(
      {
        kind: event.kind,
        created_at: Number(event.createdAtSeconds),
        tags: event.tags.map((t: string[]) => [...t]),
        content: event.content,
      },
      sk,
    ),
  )

const queueOf = (party: any) => JSON.parse(party.storage.get("nenya-review-queue") || "[]")

const later = () => Math.floor(Date.now() / 1000) + 49 * 3600

// The first anonymous send waits until release() is called, as a slow relay would.
const holdFirstSend = (party: any) => {
  const hold = {held: false, release: () => {}}

  party.reviews.connectReviewTransport({
    publishNamed: async (event: any) => {
      party.sent.named.push(event)
      await party.relay.publish(event)

      return true
    },
    sendAnonymous: async (event: any) => {
      party.sent.anonymous.push(event)

      if (!hold.held) {
        hold.held = true
        await new Promise<void>(resolve => (hold.release = resolve))
      }

      await party.relay.publish(event)

      return true
    },
  })

  return hold
}

// One order of a party, by its id; thread() is the first.
const threadOf = (party: any, orderId: string) => get(party.mod.orderThreads as any).get(orderId)

const otherThread = (party: any, orderId: string) =>
  [...(get(party.mod.orderThreads as any) as Map<string, any>).values()].find(
    t => t.orderId !== orderId,
  )

const summaryOf = (party: any, subject: string) =>
  party.reviews.reviewSummary(subject, party.relay.query([party.reviews.reviewsOfFilter(subject)]))

const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 500 && !check(); i++) await new Promise(r => setTimeout(r, 2))

  expect(check()).toBe(true)
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("the seller's acceptance", () => {
  it("carries the seller's review key, its backup and a salt, which the library reads", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx

    await toAccepted(ctx)

    const tags = seller.thread().acceptance.event.tags.map((t: string[]) => [...t])
    const key = tags.find((t: string[]) => t[0] === "review_key")
    const salt = tags.find((t: string[]) => t[0] === "review_salt")

    expect(key).toHaveLength(3)
    expect(key[1]).toMatch(/^[0-9a-f]{64}$/)
    expect(key[2].length).toBeGreaterThan(0)
    expect(salt[1]).toMatch(/^[0-9a-f]{64}$/)

    // The buyer reads the same values off its copy, and the order is still an accepted one.
    expect(buyer.state()).toBe("ACCEPTED")
    expect(buyer.thread().review.acceptance).toMatchObject({
      kind: "carried",
      reviewKey: key[1],
      salt: salt[1],
    })

    // The backup opens only with the seller's own login, to the secret of that key.
    const secret = await seller.signer.nip44.decrypt(seller.pk, key[2])

    expect(getPublicKey(Buffer.from(secret, "hex"))).toBe(key[1])
    expect(secretsOf(seller)[seller.thread().orderId].sellerReview.secret).toBe(secret)
  })
})

describe("secrets per side", () => {
  it("keeps the buyer's and the seller's review values apart in one browser", async () => {
    const relay = new FakeRelay()
    const shared = new Map<string, string>()
    const seller = await makeReviewer(relay, {sk: generateSecretKey(), storage: shared})
    const buyer = await makeReviewer(relay, {sk: generateSecretKey(), storage: shared})
    const listing = await makeListing(seller)
    const ctx = {relay, seller, buyer, listing}

    await toAccepted(ctx)

    const saved = JSON.parse(shared.get("nenya-order-secrets")!)[buyer.thread().orderId]

    expect(saved.sellerReview.key).toBe(seller.thread().review.acceptance.reviewKey)
    expect(saved.buyerReview.key).toBe(seller.thread().review.buyerStatement.buyerReviewKey)
    expect(saved.buyerReview.key).not.toBe(saved.sellerReview.key)
    expect(saved.buyerReview.salt).not.toBe(saved.sellerReview.salt)
    expect(saved.buyerReview.sentAt).toBeTruthy()

    // Each side's key still opens with its own secret.
    for (const side of [saved.buyerReview, saved.sellerReview]) {
      expect(getPublicKey(Buffer.from(side.secret, "hex"))).toBe(side.key)
    }
  })
})

describe("the buyer's confirmation", () => {
  it("goes out once, however often the orders are loaded again", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await toAccepted(ctx)

    expect(await confirmationsSent(ctx)).toBe(1)
    expect(seller.thread().review.buyerStatement).toBeTruthy()

    for (let i = 0; i < 3; i++) await both(buyer, seller)

    expect(await confirmationsSent(ctx)).toBe(1)

    // The app opened again with the same data, and on a new device with none: the buyer's own
    // copy of its confirmation is found in the replay, so nothing more goes out.
    const again = await makeReviewer(relay, {sk: buyer.sk, storage: buyer.storage})

    await again.sync()

    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()

    expect(await confirmationsSent(ctx)).toBe(1)
    expect(fresh.thread().review.ownConfirmations).toHaveLength(1)
  })

  it("is decided after the whole load, so a replayed acceptance sends nothing new", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await toAccepted(ctx)

    // A new device: proposal, acceptance and the buyer's own confirmation arrive in one load,
    // in the order the relay holds them.
    relay.events.reverse()

    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()

    expect(fresh.state()).toBe("ACCEPTED")
    expect(await confirmationsSent(ctx)).toBe(1)
    expect(seller.thread().review.buyerStatement).toBeTruthy()
  })

  it("is never sent for an order the buyer cancelled", async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    // The buyer cancels before its app has read the acceptance.
    await buyer.call((m: any, t: any) => m.cancelOrder(t))
    await both(buyer, seller)
    await both(buyer, seller)

    expect(await confirmationsSent(ctx)).toBe(0)
    expect(use(buyer).reviewStatus(buyer.thread()).show).toBe("hidden")
  })

  it("is not sent when the acceptance offered no review values", async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx
    const encrypt = seller.signer.nip44.encrypt.bind(seller.signer.nip44)

    // A login that declines to make the backup of a review key: the order is accepted all the
    // same, without review values.
    seller.signer.nip44.encrypt = async (peer: string, text: string) => {
      if (/^[0-9a-f]{64}$/.test(text)) throw new Error("declined")

      return encrypt(peer, text)
    }

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)

    const sent = await seller.call((m: any, t: any) => m.acceptOrder(t))

    expect(sent).toMatchObject({sent: true, reviewsOff: true})

    await both(buyer, seller)
    await both(buyer, seller)

    expect(buyer.state()).toBe("ACCEPTED")
    expect(buyer.thread().review.acceptance.kind).toBe("absent")
    expect(await confirmationsSent(ctx)).toBe(0)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({reason: "sellerNoSetup"})
    expect(use(seller).reviewStatus(seller.thread())).toMatchObject({reason: "ownSetupOff"})
  })

  it("tells the buyer what is happening before the login app asks", async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx
    const seen: string[] = []
    const sign = buyer.signer.sign.bind(buyer.signer)

    buyer.signer.sign = async (e: any) => {
      if (e.kind === 20404) seen.push(use(buyer).reviewStatus(buyer.thread()).show)

      return sign(e)
    }

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)

    expect(seen).toEqual(["confirming"])
    expect(use(buyer).reviewStatus(buyer.thread()).show).toBe("hidden")
  })

  it("offers Try again when the login app did not approve", async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx
    const sign = buyer.signer.sign.bind(buyer.signer)

    buyer.signer.sign = async (e: any) => {
      if (e.kind === 20404) throw new Error("declined")

      return sign(e)
    }

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)
    await both(buyer, seller)

    expect(await confirmationsSent(ctx)).toBe(0)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({
      show: "reason",
      reason: "confirmFailed",
      retry: true,
    })

    buyer.signer.sign = sign
    await buyer.call((m: any, t: any) => m.retryConfirmation(t))
    await seller.sync()

    expect(await confirmationsSent(ctx)).toBe(1)
    expect(seller.thread().review.buyerStatement).toBeTruthy()
  })
})

describe("the seller's bill", () => {
  it("carries the seller's permission when the buyer confirmed, and the buyer finds it valid", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {invoice} = await realBill()

    await toCommitted(ctx)

    expect(use(seller).sellerBillReview(seller.thread())).toBe("ready")

    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)

    const bill = buyer.thread().review.billRumor
    const row = bill.event.tags.find((t: string[]) => t[0] === "review_statement")

    expect(row).toBeTruthy()
    expect(JSON.parse(row[1]).pubkey).toBe(seller.pk)
    expect(buyer.state()).toBe("AWAITING_PAYMENT")
    expect(buyer.thread().review.billCheck).toMatchObject({kind: "valid", valid: true})
    expect(use(buyer).billChecked(buyer.thread())).toBe(true)
  })

  it("never carries it on a pretend bill", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)

    const bill = buyer.thread().review.billRumor

    expect(bill.event.tags.some((t: string[]) => t[0] === "review_statement")).toBe(false)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({reason: "pretend"})
    expect(use(seller).reviewStatus(seller.thread())).toMatchObject({reason: "pretend"})
  })

  it("goes out without it, never held, when the buyer has not confirmed", async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx
    const {invoice} = await realBill()

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    // The seller works on before the buyer's app has run again.
    await seller.sync()
    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    await seller.sync()

    expect(use(seller).sellerBillReview(seller.thread())).toBe("waiting")
    expect(use(seller).reviewStatus(seller.thread())).toMatchObject({reason: "buyerWaiting"})

    expect((await seller.call((m: any, t: any) => m.sendBill(t, invoice))).sent).toBe(true)
    await both(buyer, seller)

    // The buyer sent its confirmation meanwhile, but the bill has no permission: before paying,
    // the buyer is told this trade can't be reviewed, without blaming the seller's app, which
    // did set up reviews.
    expect(buyer.state()).toBe("AWAITING_PAYMENT")
    expect(use(buyer).billChecked(buyer.thread())).toBe(true)
    expect(buyer.thread().review.billCheck).toMatchObject({kind: "absent", valid: false})
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({
      show: "reason",
      reason: "billNoPermission",
    })
  })

  it("asks again when the seller's login did not sign the permission", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {invoice} = await realBill()
    const sign = seller.signer.sign.bind(seller.signer)

    await toCommitted(ctx)

    seller.signer.sign = async (e: any) => {
      if (e.kind === 20404) throw new Error("declined")

      return sign(e)
    }

    const first = await seller.call((m: any, t: any) => m.sendBill(t, invoice))

    expect(first).toMatchObject({sent: false, permissionFailed: true})

    const anyway = await seller.call((m: any, t: any) =>
      m.sendBill(t, invoice, {withoutReviews: true}),
    )

    expect(anyway.sent).toBe(true)
    await both(buyer, seller)

    expect(buyer.thread().review.billCheck.valid).toBe(false)
  })
})

describe("pretend trades", () => {
  it("can't be reviewed by the buyer once the pretend payment is in, nor by the seller", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t))
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")
    expect(use(buyer).pretendTrade(buyer.thread())).toBe(true)
    expect(secretsOf(buyer)[buyer.thread().orderId].paidVia).toBe("pretend")
    expect(use(buyer).reviewStatus(buyer.thread()).reason).toBe("pretend")
    expect(use(seller).reviewStatus(seller.thread()).reason).toBe("pretend")

    const posted = await buyer.call((m: any, t: any) =>
      m.postReview(t, {stars: 5, content: "", named: true}),
    )

    expect(posted.sent).toBe(false)
  })

  it("ignores a pretend payment that arrives after the buyer sent a real proof", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {invoice, preimage} = await realBill()

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)

    // A seller's app sends a pretend payment for the same bill after the real proof.
    const voucher = JSON.stringify({
      lnsim: 1,
      payee: "provider",
      invoice,
      preimageHex: "ab".repeat(32),
    })
    const chat = new nenya.JsRumorEnvelope(
      seller.pk,
      String(Math.floor(Date.now() / 1000)),
      [[buyer.pk]],
      voucher,
    )

    await seller.call(async (m: any, t: any) => {
      const built = nenya.buildChat(chat, t.orderId)
      const sealed = await new Promise<any>(resolve =>
        nenya.sealAsync(
          built.event!,
          buyer.pk,
          m.makeAsyncSigner(seller.signer),
          resolve,
          m.makeEnvironment(),
        ),
      )

      await ctx.relay.publish(JSON.parse(sealed.toRecipient.json))
    })
    await buyer.sync()

    expect(buyer.thread().vouchers.provider).toBeTruthy()
    expect(use(buyer).pretendTrade(buyer.thread())).toBe(false)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "review", ended: false})
  })
})

describe("a real trade", () => {
  it("lets each side review the other, named or not, and counts only the named ones", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await realTrade(ctx)

    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "review", ended: true})
    expect(use(seller).reviewStatus(seller.thread())).toMatchObject({show: "review", ended: true})

    const named = await buyer.call((m: any, t: any) =>
      m.postReview(t, {stars: 5, content: "Lovely work", named: true, title: "Lighthouse"}),
    )

    expect(named).toMatchObject({sent: true, queued: false})
    expect(buyer.sent.named).toHaveLength(1)

    const anonymous = await seller.call((m: any, t: any) =>
      m.postReview(t, {stars: 2, content: "Slow to pay", named: false}),
    )

    expect(anonymous).toMatchObject({sent: true, queued: true})
    expect(seller.sent.anonymous).toHaveLength(0)

    const ofSeller = buyer.reviews.reviewSummary(
      seller.pk,
      relay.query([buyer.reviews.reviewsOfFilter(seller.pk)]),
    )

    expect(ofSeller.named.total).toMatchObject({count: 1, points: 1, good: 1})
    expect(ofSeller.reviews[0]).toMatchObject({author: buyer.pk, role: "seller", stars: 5})

    // The anonymous review goes out after its delay, from the queue.
    seller.enter()
    expect(await seller.reviews.runReviewQueue(Math.floor(Date.now() / 1000) + 49 * 3600)).toBe(1)

    const ofBuyer = seller.reviews.reviewSummary(
      buyer.pk,
      relay.query([seller.reviews.reviewsOfFilter(buyer.pk)]),
    )

    expect(ofBuyer.named.total.count).toBe(0)
    expect(ofBuyer.anonymous.total).toMatchObject({count: 1, points: -1, bad: 1})
    expect(ofBuyer.reviews[0]).toMatchObject({named: false, role: "buyer", stars: 2})
    expect(ofBuyer.reviews[0].author).toBe(seller.thread().review.acceptance.reviewKey)
  })

  it("refuses text that names the order, the listing or its title", async () => {
    const ctx = await start()
    const {buyer} = ctx

    await realTrade(ctx)

    for (const content of [
      `About ${buyer.thread().orderId}`,
      `Bought ${buyer.thread().item}`,
      "My Lighthouse arrived",
    ]) {
      const posted = await buyer.call((m: any, t: any) =>
        m.postReview(t, {stars: 4, content, named: true, title: "Lighthouse"}),
      )

      expect(posted.sent).toBe(false)
      expect(posted.words).toContain("CONTENT_CARRIES_FORBIDDEN_VALUE")
    }

    // Without the name, the reviewer's own account is refused too.
    const own = await buyer.call((m: any, t: any) =>
      m.postReview(t, {stars: 4, content: `from ${buyer.pk}`, named: false}),
    )

    expect(own.words).toContain("CONTENT_CARRIES_FORBIDDEN_VALUE")
    expect(buyer.sent.named).toHaveLength(0)
  })

  it("changes a named review to one without the name by taking the named one down first", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await realTrade(ctx)
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 5, content: "", named: true}))
    tick()
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))

    expect(buyer.sent.named).toHaveLength(2)
    expect(nenya.decodeReview(JSON.stringify(buyer.sent.named[1]), env).kind).toBe("withdrawn")

    buyer.enter()
    await buyer.reviews.runReviewQueue(Math.floor(Date.now() / 1000) + 49 * 3600)

    const ofSeller = buyer.reviews.reviewSummary(
      seller.pk,
      relay.query([buyer.reviews.reviewsOfFilter(seller.pk)]),
    )

    expect(ofSeller.named.total.count).toBe(0)
    expect(ofSeller.anonymous.total).toMatchObject({count: 1, good: 1})
  })

  it("removes a review", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await realTrade(ctx)
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 1, content: "", named: true}))
    tick()
    await buyer.call((m: any, t: any) => m.removeReview(t))

    const ofSeller = buyer.reviews.reviewSummary(
      seller.pk,
      relay.query([buyer.reviews.reviewsOfFilter(seller.pk)]),
    )

    expect(ofSeller.reviews).toHaveLength(0)
    buyer.enter()
    expect(buyer.reviews.myReview(buyer.pk, buyer.thread().orderId).state).toBe("removed")
  })

  it("takes the seller's review down when the seller then sends a pretend bill", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await toCommitted(ctx)

    // The seller reviews a buyer who has not paid, then sends a pretend bill.
    expect(use(seller).reviewStatus(seller.thread())).toMatchObject({show: "review", ended: false})
    await seller.call((m: any, t: any) => m.postReview(t, {stars: 2, content: "", named: true}))
    tick()
    await seller.call((m: any, t: any) => m.sendBill(t))

    const ofBuyer = seller.reviews.reviewSummary(
      buyer.pk,
      relay.query([seller.reviews.reviewsOfFilter(buyer.pk)]),
    )

    expect(ofBuyer.reviews).toHaveLength(0)
    expect(use(seller).reviewStatus(seller.thread()).reason).toBe("pretend")
  })

  it("gets everything back on a new device from the replayed messages", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx
    const {preimage} = await realTrade(ctx)

    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()

    expect(fresh.thread().review.ownPreimage).toBe(preimage)
    expect(fresh.thread().review.billCheck.valid).toBe(true)
    expect(use(fresh).reviewStatus(fresh.thread())).toMatchObject({show: "review"})

    // Without the name, the review key's secret comes back from the backup on the buyer's own
    // confirmation, through the buyer's own login.
    const posted = await fresh.call((m: any, t: any) =>
      m.postReview(t, {stars: 4, content: "", named: false}),
    )

    expect(posted).toMatchObject({sent: true, queued: true})

    const saved = secretsOf(fresh)[fresh.thread().orderId].buyerReview

    expect(saved.key).toBe(secretsOf(buyer)[buyer.thread().orderId].buyerReview.key)
    expect(saved.secret).toBe(secretsOf(buyer)[buyer.thread().orderId].buyerReview.secret)

    const freshSeller = await makeReviewer(relay, {sk: seller.sk, storage: new Map()})

    await freshSeller.sync()

    expect(freshSeller.thread().review.buyerStatement).toBeTruthy()
    expect(use(freshSeller).reviewStatus(freshSeller.thread())).toMatchObject({show: "review"})
  })

  it("keeps the listing's title out of the text when the screen hasn't loaded it", async () => {
    const ctx = await start()
    const {buyer} = ctx

    await realTrade(ctx)

    const posted = await buyer.call((m: any, t: any) =>
      m.postReview(t, {stars: 4, content: "My Lighthouse arrived", named: true}),
    )

    expect(posted.sent).toBe(false)
    expect(posted.words).toContain("CONTENT_CARRIES_FORBIDDEN_VALUE")
    expect(buyer.sent.named).toHaveLength(0)
  })

  it("lets the seller review a buyer who cancelled after confirming", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx

    await toAccepted(ctx)
    await buyer.call((m: any, t: any) => m.cancelOrder(t))
    await both(buyer, seller)

    expect(seller.state()).toBe("CANCELLED")
    expect(use(seller).reviewStatus(seller.thread())).toMatchObject({show: "review", ended: true})
    expect(use(buyer).reviewStatus(buyer.thread()).show).toBe("hidden")

    const posted = await seller.call((m: any, t: any) =>
      m.postReview(t, {stars: 1, content: "", named: true}),
    )

    expect(posted.sent).toBe(true)
  })
})

describe("the small link before the trade ends", () => {
  it("asks about the other person only while they hold the trade up", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {invoice, preimage} = await realBill()
    const seen = () => ({
      seller: use(seller).reviewStatus(seller.thread()),
      buyer: use(buyer).reviewStatus(buyer.thread()),
    })

    await toCommitted(ctx)

    // No bill yet: the seller's link is the plain one.
    expect(seen().seller).toMatchObject({show: "review", ended: false, stalled: false})

    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)

    // The bill waits to be paid: "Buyer not paying?".
    expect(seen().seller).toMatchObject({show: "review", ended: false, stalled: true})

    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)

    // Paid: the buyer waits for the key ("Seller not responding?"), the buyer holds up nothing.
    expect(seen().buyer).toMatchObject({show: "review", ended: false, stalled: true})
    expect(seen().seller).toMatchObject({show: "review", ended: false, stalled: false})

    await seller.call((m: any, t: any) => m.releaseKey(t))
    await both(buyer, seller)

    // The key is out: the seller's trade ended, the buyer's link is the plain one.
    expect(seen().seller).toMatchObject({ended: true})
    expect(seen().buyer).toMatchObject({show: "review", ended: false, stalled: false})

    await buyer.call((m: any, t: any) => m.verifyDelivery(t))

    expect(seen().buyer).toMatchObject({ended: true})
  })
})

describe("found in review", () => {
  it("keeps a real payment reviewable when the seller later sends the real proof as a pretend payment", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {invoice, preimage} = await realBill()

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)

    // The seller's wallet made the bill, so the seller knows the real proof.
    await sendVoucher(ctx, invoice, preimage)
    await buyer.sync()

    expect(buyer.thread().allVouchers).toHaveLength(1)
    expect(use(buyer).pretendTrade(buyer.thread())).toBe(false)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "review"})

    const posted = await buyer.call((m: any, t: any) =>
      m.postReview(t, {stars: 5, content: "", named: true}),
    )

    expect(posted.sent).toBe(true)
  })

  it("stays a pretend trade on a new device when a later pretend payment names another bill", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx
    const {invoice, preimage} = await realBill()
    const other = await realBill()

    // A bill with the seller's permission, paid with a pretend payment the seller sent for it.
    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await sendVoucher(ctx, invoice, preimage)
    await buyer.sync()
    await payWithPretendAsOlderApp(ctx)
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")
    expect(buyer.thread().review.billCheck.valid).toBe(true)
    expect(use(buyer).pretendTrade(buyer.thread())).toBe(true)

    // A second pretend payment, for a bill that is not this order's.
    await sendVoucher(ctx, other.invoice, other.preimage)

    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()

    expect(fresh.thread().allVouchers).toHaveLength(2)
    expect(use(fresh).pretendTrade(fresh.thread())).toBe(true)
    expect(use(fresh).reviewStatus(fresh.thread()).reason).toBe("pretend")

    const posted = await fresh.call((m: any, t: any) =>
      m.postReview(t, {stars: 5, content: "", named: true}),
    )

    expect(posted.sent).toBe(false)
    expect(fresh.sent.named).toHaveLength(0)
  })

  it("leaves a later order's named review up when Remove is tapped on an earlier order", async () => {
    const ctx = await start()
    const {seller, buyer, relay, listing} = ctx

    await toAccepted(ctx)

    const first = seller.thread().orderId

    await seller.call((m: any, t: any) => m.postReview(t, {stars: 2, content: "", named: true}))

    // A second order between the same two people.
    tick()
    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    seller.enter()
    await seller.mod.acceptOrder(otherThread(seller, first))
    await both(buyer, seller)
    await seller.sync()

    const second = otherThread(seller, first).orderId

    // The seller reviews the buyer again from another device, after the second order. A user has
    // one named review of a person, so this one replaces the first.
    const elsewhere = await makeReviewer(relay, {sk: seller.sk, storage: new Map()})

    await elsewhere.sync()
    tick()
    elsewhere.enter()
    expect(
      (
        await elsewhere.mod.postReview(threadOf(elsewhere, second), {
          stars: 5,
          content: "",
          named: true,
        })
      ).sent,
    ).toBe(true)

    expect(summaryOf(seller, buyer.pk).named.total).toMatchObject({count: 1, good: 1})

    // The first order's card no longer claims the review as its own.
    seller.enter()

    const one = threadOf(seller, first)
    const keys = seller.mod.reviewKeysOf(one)
    const view = () =>
      seller.reviews.orderReviewView({
        me: seller.pk,
        record: seller.reviews.myReview(seller.pk, first),
        queued: null,
        ofThem: summaryOf(seller, buyer.pk),
        ofMe: null,
        ...keys,
      })

    expect(seller.reviews.myReview(seller.pk, first).state).toBe("posted")
    expect(view().mine).toBeNull()

    // Remove on the first order takes nothing down.
    const removed = await seller.mod.removeReview(one)

    expect(removed.sent).toBe(true)
    expect(seller.sent.named).toHaveLength(1)
    expect(summaryOf(seller, buyer.pk).named.total).toMatchObject({count: 1, good: 1})
    seller.enter()
    expect(seller.reviews.myReview(seller.pk, first).state).toBe("replaced")
  })

  it("marks this device's earlier named review of the same person as replaced", async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx

    await toAccepted(ctx)

    const first = seller.thread().orderId

    await seller.call((m: any, t: any) => m.postReview(t, {stars: 2, content: "", named: true}))
    tick()
    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    seller.enter()
    await seller.mod.acceptOrder(otherThread(seller, first))
    await both(buyer, seller)
    await seller.sync()
    seller.enter()
    await seller.mod.postReview(otherThread(seller, first), {stars: 5, content: "", named: true})

    seller.enter()
    expect(seller.reviews.myReview(seller.pk, first).state).toBe("replaced")

    await seller.mod.removeReview(threadOf(seller, first))

    expect(seller.sent.named).toHaveLength(2)
    expect(summaryOf(seller, buyer.pk).named.total).toMatchObject({count: 1, good: 1})
  })

  it("keeps a named review public and counted after switching from no name to the name and back", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const later = () => Math.floor(Date.now() / 1000) + 49 * 3600
    const record = () => {
      buyer.enter()

      return buyer.reviews.myReview(buyer.pk, buyer.thread().orderId)
    }

    await realTrade(ctx)

    // Without the name, out after its wait.
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))
    buyer.enter()
    expect(await buyer.reviews.runReviewQueue(later())).toBe(1)

    // With the name: the copy without it is taken down later, which leaves the named one alone.
    tick()
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 5, content: "", named: true}))
    buyer.enter()
    expect(await buyer.reviews.runReviewQueue(later())).toBe(1)

    expect(record()).toMatchObject({named: true, state: "posted"})
    expect(summaryOf(buyer, seller.pk).named.total.count).toBe(1)
    expect(summaryOf(buyer, seller.pk).anonymous.total.count).toBe(0)

    // Back to no name: the named review is withdrawn, and the new version without the name is
    // dated after the earlier take-down, so it counts.
    tick()
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 3, content: "", named: false}))
    buyer.enter()
    expect(await buyer.reviews.runReviewQueue(later())).toBe(1)

    const [post, withdrawal, again] = buyer.sent.anonymous

    expect(nenya.decodeReview(JSON.stringify(withdrawal), env).kind).toBe("withdrawn")
    expect(again.created_at).toBeGreaterThan(withdrawal.created_at)
    expect(post.pubkey).toBe(again.pubkey)
    expect(summaryOf(buyer, seller.pk).named.total.count).toBe(0)
    expect(summaryOf(buyer, seller.pk).anonymous.total).toMatchObject({count: 1, okay: 1})
    expect(record()).toMatchObject({named: false, state: "posted"})
  })

  it("never sends the confirmation when the buyer cancels while the login app is asking", async () => {
    const ctx = await start()
    const {seller, buyer, listing, relay} = ctx
    const sign = buyer.signer.sign.bind(buyer.signer)
    let asking = false
    let answer = () => {}

    buyer.signer.sign = async (e: any) => {
      if (e.kind === 20404) {
        asking = true
        await new Promise<void>(resolve => (answer = resolve))
      }

      return sign(e)
    }

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    tick()
    buyer.enter()

    const loading = buyer.mod.processWraps(relay.query([{kinds: [1059], "#p": [buyer.pk]}]))

    await waitFor(() => asking)
    expect((await buyer.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)
    answer()
    await loading
    await seller.sync()

    expect(await confirmationsSent(ctx)).toBe(0)
    expect(secretsOf(buyer)[buyer.thread().orderId].buyerReview?.sentAt).toBeFalsy()
    expect(seller.thread().review.buyerStatement).toBeNull()
  })

  it("sends a confirmation that no relay kept again, as the same message", async () => {
    const ctx = await start()
    const {seller, buyer, listing, relay} = ctx

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    tick()
    relay.refuse = () => true
    await buyer.sync()
    relay.refuse = () => false

    expect(await confirmationsSent(ctx)).toBe(0)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({
      show: "reason",
      reason: "confirmUnsent",
      retry: true,
    })

    const kept = unsentConfirmation(buyer).wraps.map((w: any) => w.id)

    // Loading again right away does not send a second confirmation.
    await buyer.sync()
    await seller.sync()
    expect(await confirmationsSent(ctx)).toBe(0)

    expect((await buyer.call((m: any, t: any) => m.retryConfirmation(t))).sent).toBe(true)
    await seller.sync()

    expect(await confirmationsSent(ctx)).toBe(1)
    expect(kept.every((id: string) => relay.events.some(e => e.id === id))).toBe(true)
    expect(seller.thread().review.buyerStatement).toBeTruthy()
    expect(unsentConfirmation(buyer)).toBeUndefined()
    expect(use(buyer).reviewStatus(buyer.thread()).show).toBe("hidden")
  })

  it("sends one confirmation on a new device when two loads overlap", async () => {
    const ctx = await start()
    const {buyer, relay} = ctx

    await toAccepted(ctx)
    expect(await confirmationsSent(ctx)).toBe(1)

    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})
    const wraps = relay.query([{kinds: [1059], "#p": [buyer.pk]}])
    let own: any = null

    for (const wrap of wraps) {
      const opened = await new Promise<any>(resolve =>
        nenya.openAsync(
          JSON.stringify(wrap),
          fresh.mod.makeAsyncSigner(fresh.signer),
          resolve,
          fresh.mod.makeEnvironment(),
        ),
      )

      if (opened.ok && opened.rumor.messageType === "REVIEW_STATEMENT") own = wrap
    }

    expect(own).toBeTruthy()

    // A slow login app: the buyer's own copy of its confirmation is still being opened by one
    // load while another load handles the acceptance.
    const decrypt = fresh.signer.nip44.decrypt.bind(fresh.signer.nip44)
    let answer = () => {}
    let asked = false

    fresh.signer.nip44.decrypt = async (peer: string, text: string) => {
      if (peer === own.pubkey) {
        asked = true
        await new Promise<void>(resolve => (answer = resolve))
      }

      return decrypt(peer, text)
    }

    fresh.enter()

    const slow = fresh.mod.processWraps([own])

    await waitFor(() => asked)
    await fresh.mod.processWraps(wraps.filter((w: any) => w.id !== own.id))

    expect(await confirmationsSent(ctx)).toBe(1)

    answer()
    await slow

    expect(await confirmationsSent(ctx)).toBe(1)
    expect(fresh.thread().review.ownConfirmations).toHaveLength(1)
  })
})

describe("an older buyer app", () => {
  it("is told apart once the buyer paid without confirming", async () => {
    const relay = new FakeRelay()
    const seller = await makeReviewer(relay)
    const buyer = await makeReviewer(relay, undefined, {reviews: false})
    const listing = await makeListing(seller)
    const ctx = {relay, seller, buyer, listing}
    const {invoice, preimage} = await realBill()

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    await both(buyer, seller)

    expect(await confirmationsSent(ctx)).toBe(0)
    expect(use(seller).reviewStatus(seller.thread()).reason).toBe("buyerWaiting")

    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)

    expect(seller.state()).toBe("PAID")
    expect(use(seller).reviewStatus(seller.thread())).toMatchObject({
      show: "reason",
      reason: "buyerUnsupported",
    })
  })
})

describe("found in the second review", () => {
  it("never takes a review someone else posted with the buyer's review key for the buyer's own", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await realTrade(ctx)

    // The seller signs a bill statement over the buyer's review key for an account of its own,
    // with a bill it made up, and that account posts a named review of the seller with it.
    const {myKey} = use(buyer).reviewKeysOf(buyer.thread())
    const puppetSk = generateSecretKey()
    const puppet = getPublicKey(puppetSk)
    const salt = hex(crypto.getRandomValues(new Uint8Array(32)))
    const made = await realBill()
    const billStatement = nenya.buildBillStatement(seller.pk, made.invoice, myKey, salt, puppet)
    const statement = nenya.checkStatement(signedJson(billStatement.event, seller.sk), env)
    const review = nenya.buildReview(
      statement.statement!,
      "NAMED",
      5,
      "",
      String(Math.floor(Date.now() / 1000)),
      null,
      made.preimage,
      puppet,
      salt,
      [],
    )

    await relay.publish(JSON.parse(signedJson(review.event, puppetSk)))
    expect(summaryOf(buyer, seller.pk).named.total.count).toBe(1)

    // The buyer's card offers the review, and posting one takes nothing down.
    buyer.enter()

    const view = buyer.reviews.orderReviewView({
      me: buyer.pk,
      record: buyer.reviews.myReview(buyer.pk, buyer.thread().orderId),
      queued: null,
      ofThem: summaryOf(buyer, seller.pk),
      ofMe: null,
      ...buyer.mod.reviewKeysOf(buyer.thread()),
    })

    expect(view.mine).toBeNull()
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "review"})

    const posted = await buyer.call((m: any, t: any) =>
      m.postReview(t, {stars: 4, content: "", named: false}),
    )

    expect(posted).toMatchObject({sent: true, queued: true})
    expect(buyer.sent.named).toHaveLength(0)
  })

  it("never withdraws a review someone else posted with the seller's review key", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await toCommitted(ctx)

    // A buyer signs an order statement over the seller's review key for an account of its own,
    // and that account posts a named review of the buyer with it.
    const {myKey} = use(seller).reviewKeysOf(seller.thread())
    const puppetSk = generateSecretKey()
    const puppet = getPublicKey(puppetSk)
    const salt = hex(crypto.getRandomValues(new Uint8Array(32)))
    const orderStatement = nenya.buildOrderStatement(buyer.pk, myKey, salt, puppet)
    const statement = nenya.checkStatement(signedJson(orderStatement.event, buyer.sk), env)
    const review = nenya.buildReview(
      statement.statement!,
      "NAMED",
      5,
      "",
      String(Math.floor(Date.now() / 1000)),
      null,
      null,
      puppet,
      salt,
      [],
    )

    await relay.publish(JSON.parse(signedJson(review.event, puppetSk)))
    expect(summaryOf(seller, buyer.pk).named.total.count).toBe(1)

    // A pretend bill takes down only the seller's own review: here there is none.
    await seller.call((m: any, t: any) => m.sendBill(t))

    expect(seller.sent.named).toHaveLength(0)
    expect(summaryOf(seller, buyer.pk).named.total.count).toBe(1)
  })

  it("keeps a finished trade finished on a new device when the seller cancels late", async () => {
    const ctx = await start()
    const {buyer, relay} = ctx

    await realTrade(ctx)
    tick()
    await sendAsSeller(ctx, (envelope, orderId) =>
      nenya.buildStatusUpdate(envelope, orderId, "cancelled"),
    )
    await buyer.sync()

    expect(buyer.state()).toBe("SETTLED")

    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()

    expect(fresh.state()).toBe("RELEASED")
    expect(use(fresh).reviewStatus(fresh.thread())).toMatchObject({show: "review"})
  })

  it("keeps every title the listing had out of the text, not only the newest", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await realTrade(ctx)

    // The seller renames the listing after the trade; relays keep only the newest version.
    const [kind] = buyer.thread().item.split(":")
    const old = relay.events.find(e => e.pubkey === seller.pk && e.kind === Number(kind))
    const renamed = finalizeEvent(
      {
        kind: old.kind,
        created_at: old.created_at + 60,
        content: old.content,
        tags: old.tags.map((t: string[]) =>
          t[0] === "title"
            ? ["title", "Sold out"]
            : t[0] === "alt"
              ? ["alt", "Nenya marketplace listing: Sold out"]
              : t,
        ),
      },
      seller.sk,
    )

    expect(nenya.decodeListing(JSON.stringify(renamed)).listing!.title).toBe("Sold out")
    relay.events = relay.events.filter(e => e !== old)
    await relay.publish(renamed)

    const posted = await buyer.call((m: any, t: any) =>
      m.postReview(t, {stars: 4, content: "My Lighthouse arrived", named: true}),
    )

    expect(posted.sent).toBe(false)
    expect(posted.words).toContain("CONTENT_CARRIES_FORBIDDEN_VALUE")
    expect(buyer.sent.named).toHaveLength(0)
  })

  it("posts nothing when no title of the listing is known", async () => {
    const ctx = await start()
    const {buyer, relay} = ctx

    await realTrade(ctx)

    const [kind] = buyer.thread().item.split(":")

    relay.events = relay.events.filter(e => e.kind !== Number(kind))

    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()

    const posted = await fresh.call((m: any, t: any) =>
      m.postReview(t, {stars: 4, content: "Fine", named: true}),
    )

    expect(posted).toMatchObject({sent: false, words: REVIEW_WORDS.noTitle})
    expect(fresh.sent.named).toHaveLength(0)
  })

  it("never sends a waiting review that was removed while another one was going out", async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx

    await toAccepted(ctx)

    const first = seller.thread().orderId

    tick()
    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    seller.enter()
    await seller.mod.acceptOrder(otherThread(seller, first))
    await both(buyer, seller)
    await seller.sync()

    const second = otherThread(seller, first).orderId

    seller.enter()
    await seller.mod.postReview(threadOf(seller, first), {stars: 2, content: "", named: false})
    seller.enter()
    await seller.mod.postReview(threadOf(seller, second), {stars: 1, content: "", named: false})
    expect(queueOf(seller)).toHaveLength(2)

    const hold = holdFirstSend(seller)

    seller.enter()

    const run = seller.reviews.runReviewQueue(later())

    await waitFor(() => hold.held)
    seller.enter()
    expect(await seller.mod.removeReview(threadOf(seller, second))).toMatchObject({
      sent: true,
      queued: false,
    })
    hold.release()
    expect(await run).toBe(1)

    expect(seller.sent.anonymous).toHaveLength(1)
    seller.enter()
    expect(seller.reviews.myReview(seller.pk, second).state).toBe("removed")
    expect(summaryOf(seller, buyer.pk).anonymous.total).toMatchObject({count: 1, bad: 1})
  })

  it("counts a review posted again from a new device after a take-down the same day", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx
    const day = later()

    await realTrade(ctx)
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))
    buyer.enter()
    expect(await buyer.reviews.runReviewQueue(day)).toBe(1)
    await buyer.call((m: any, t: any) => m.removeReview(t))
    buyer.enter()
    expect(await buyer.reviews.runReviewQueue(day + 60)).toBe(1)
    expect(summaryOf(buyer, seller.pk).anonymous.total.count).toBe(0)

    // Another device, which never saw the take-down, posts the review again on the same day.
    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()
    await fresh.call((m: any, t: any) => m.postReview(t, {stars: 3, content: "", named: false}))
    fresh.enter()
    expect(await fresh.reviews.runReviewQueue(day + 120)).toBe(1)

    const [, withdrawal] = buyer.sent.anonymous
    const [again] = fresh.sent.anonymous

    expect(again.created_at).toBeGreaterThan(withdrawal.created_at)
    expect(summaryOf(buyer, seller.pk).anonymous.total).toMatchObject({count: 1, okay: 1})
  })

  it("takes down a review another device sent when Remove is tapped where it still waits", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await realTrade(ctx)
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))

    // Another device posts the same trade's review without the name, and it goes out.
    const other = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await other.sync()
    await other.call((m: any, t: any) => m.postReview(t, {stars: 2, content: "", named: false}))
    other.enter()
    expect(await other.reviews.runReviewQueue(later())).toBe(1)
    expect(summaryOf(buyer, seller.pk).anonymous.total.count).toBe(1)

    // Remove on the first device, where the review never went out.
    expect(await buyer.call((m: any, t: any) => m.removeReview(t))).toMatchObject({
      sent: true,
      queued: true,
    })

    const [waiting] = queueOf(buyer)

    expect(waiting).toMatchObject({action: "withdraw"})
    buyer.enter()
    expect(await buyer.reviews.runReviewQueue(waiting.at + 1)).toBe(1)
    expect(summaryOf(buyer, seller.pk).anonymous.total.count).toBe(0)
  })

  it("sends no confirmation while the buyer's cancellation waits for a relay", async () => {
    const ctx = await start()
    const {seller, buyer, listing, relay} = ctx

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    relay.refuse = () => true
    expect((await buyer.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(false)
    relay.refuse = () => false
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)
    await seller.sync()

    expect(await confirmationsSent(ctx)).toBe(0)

    // It went out with that load, so it counts on both sides with the next.
    await both(buyer, seller)

    expect(buyer.state()).toBe("CANCELLED")
    expect(seller.state()).toBe("CANCELLED")
    expect(await confirmationsSent(ctx)).toBe(0)
  })

  it("never sends a confirmation no relay kept once the buyer cancelled", async () => {
    const ctx = await start()
    const {seller, buyer, listing, relay} = ctx

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    tick()
    relay.refuse = () => true
    await buyer.sync()
    relay.refuse = () => false

    expect(await confirmationsSent(ctx)).toBe(0)
    expect(unsentConfirmation(buyer)).toBeTruthy()
    expect((await buyer.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)
    expect((await buyer.call((m: any, t: any) => m.retryConfirmation(t))).sent).toBe(false)

    // The app opened again.
    const again = await makeReviewer(relay, {sk: buyer.sk, storage: buyer.storage})

    await again.sync()
    tick()
    await seller.sync()

    expect(await confirmationsSent(ctx)).toBe(0)
    expect(seller.state()).toBe("CANCELLED")
    expect(use(seller).reviewStatus(seller.thread()).show).toBe("hidden")
  })

  it("never sends a confirmation no relay kept once the order was cancelled on another device", async () => {
    const ctx = await start()
    const {seller, buyer, listing, relay} = ctx

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    tick()
    relay.refuse = () => true
    await buyer.sync()
    relay.refuse = () => false

    const other = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await other.sync()
    expect((await other.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)
    tick()
    await buyer.sync()

    expect(buyer.state()).toBe("CANCELLED")

    // The first device opened again, with the copies no relay kept.
    const again = await makeReviewer(relay, {sk: buyer.sk, storage: buyer.storage})

    await again.sync()

    expect(await confirmationsSent(ctx)).toBe(0)
    expect(unsentConfirmation(again)).toBeUndefined()
  })

  it("drops the seller's waiting review when a pretend bill went out but its pretend payment did not", async () => {
    const ctx = await start()
    const {seller, relay} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.postReview(t, {stars: 1, content: "", named: false}))
    expect(queueOf(seller)).toHaveLength(1)

    // The bill's two copies are kept, the pretend payment's are not.
    let published = 0

    relay.refuse = () => ++published > 2

    const billed = await seller.call((m: any, t: any) => m.sendBill(t))

    relay.refuse = () => false
    expect(billed.sent).toBe(false)
    expect(use(seller).reviewStatus(seller.thread()).reason).toBe("pretend")
    expect(queueOf(seller)).toHaveLength(0)
    seller.enter()
    expect(await seller.reviews.runReviewQueue(later())).toBe(0)
    expect(seller.sent.anonymous).toHaveLength(0)
  })

  it("drops a waiting review once a pretend bill sent from another device turns up", async () => {
    const ctx = await start()
    const {seller, relay} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.postReview(t, {stars: 1, content: "", named: false}))

    const other = await makeReviewer(relay, {sk: seller.sk, storage: withKeyOf(seller)})

    await other.sync()
    expect((await other.call((m: any, t: any) => m.sendBill(t))).sent).toBe(true)
    tick()
    await seller.sync()

    expect(queueOf(seller)).toHaveLength(0)
    seller.enter()
    expect(seller.reviews.myReview(seller.pk, seller.thread().orderId).state).toBe("removed")
  })

  it("takes a review down when Remove was tapped while it was going out", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx

    await realTrade(ctx)
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 2, content: "", named: false}))

    const hold = holdFirstSend(buyer)

    buyer.enter()

    const run = buyer.reviews.runReviewQueue(later())

    await waitFor(() => hold.held)
    expect(await buyer.call((m: any, t: any) => m.removeReview(t))).toMatchObject({sent: true})
    hold.release()
    await run

    const [waiting] = queueOf(buyer)

    expect(waiting).toMatchObject({action: "withdraw"})
    buyer.enter()
    expect(buyer.reviews.myReview(buyer.pk, buyer.thread().orderId).state).toBe("removing")
    expect(await buyer.reviews.runReviewQueue(waiting.at + 1)).toBe(1)
    expect(summaryOf(buyer, seller.pk).anonymous.total.count).toBe(0)
  })

  it("takes the copy without the name down when the name was chosen while it was going out", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx

    await realTrade(ctx)
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 2, content: "", named: false}))

    const hold = holdFirstSend(buyer)

    buyer.enter()

    const run = buyer.reviews.runReviewQueue(later())

    await waitFor(() => hold.held)
    tick()
    expect(
      (await buyer.call((m: any, t: any) => m.postReview(t, {stars: 5, content: "", named: true})))
        .sent,
    ).toBe(true)
    hold.release()
    await run

    // The card shows the named review as posted, not as being taken down.
    buyer.enter()

    const view = () =>
      buyer.reviews.orderReviewView({
        me: buyer.pk,
        record: buyer.reviews.myReview(buyer.pk, buyer.thread().orderId),
        queued: buyer.mod.queuedReviewOf(buyer.thread()),
        ofThem: summaryOf(buyer, seller.pk),
        ofMe: null,
        ...buyer.mod.reviewKeysOf(buyer.thread()),
      })

    const [waiting] = queueOf(buyer)

    expect(waiting).toMatchObject({action: "withdraw"})
    expect(view().mine).toMatchObject({named: true, stars: 5, state: "posted"})

    buyer.enter()
    expect(await buyer.reviews.runReviewQueue(waiting.at + 1)).toBe(1)
    expect(summaryOf(buyer, seller.pk).anonymous.total.count).toBe(0)
    expect(summaryOf(buyer, seller.pk).named.total).toMatchObject({count: 1, good: 1})
  })

  it("shows a named review changed or removed on another device as the relays hold it", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await realTrade(ctx)
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 5, content: "", named: true}))

    const other = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})
    const view = () => {
      buyer.enter()

      const events = relay.query([buyer.reviews.reviewsOfFilter(seller.pk)])

      return buyer.reviews.orderReviewView({
        me: buyer.pk,
        record: buyer.reviews.myReview(buyer.pk, buyer.thread().orderId),
        queued: null,
        ofThem: summaryOf(buyer, seller.pk),
        ofMe: null,
        ...buyer.mod.reviewKeysOf(buyer.thread()),
        withdrawnAt: buyer.reviews.namedWithdrawnAt(seller.pk, events, buyer.pk),
      })
    }

    await other.sync()
    tick()
    await other.call((m: any, t: any) => m.postReview(t, {stars: 2, content: "", named: true}))

    expect(view().mine).toMatchObject({named: true, stars: 2, state: "posted"})

    tick()
    expect((await other.call((m: any, t: any) => m.removeReview(t))).sent).toBe(true)
    expect(summaryOf(buyer, seller.pk).reviews).toHaveLength(0)
    expect(view().mine).toBeNull()
  })

  it("still offers Try again after switching to another account and back", async () => {
    const ctx = await start()
    const {seller, buyer, listing, relay} = ctx
    const sign = buyer.signer.sign.bind(buyer.signer)
    let asked = 0

    buyer.signer.sign = async (e: any) => {
      if (e.kind === 20404) {
        asked++
        throw new Error("declined")
      }

      return sign(e)
    }

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)

    expect(asked).toBe(1)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({reason: "confirmFailed"})

    const load = async (filters: any[]) => relay.query(filters)
    const someone = new Nip01Signer(hex(generateSecretKey()))

    await buyer.call((m: any) => m.connectOrderChannel(relay.publish, load, someone))
    await buyer.call((m: any) => m.connectOrderChannel(relay.publish, load, buyer.signer))
    await buyer.sync()

    expect(asked).toBe(1)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({
      show: "reason",
      reason: "confirmFailed",
      retry: true,
    })
  })

  it("waits one more load on a new device before confirming, in case its own copy comes late", async () => {
    const ctx = await start()
    const {buyer, relay} = ctx

    await toAccepted(ctx)
    expect(await confirmationsSent(ctx)).toBe(1)

    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})
    const wraps = relay.query([{kinds: [1059], "#p": [buyer.pk]}])
    const own: any[] = []

    for (const wrap of wraps) {
      const opened = await new Promise<any>(resolve =>
        nenya.openAsync(
          JSON.stringify(wrap),
          fresh.mod.makeAsyncSigner(fresh.signer),
          resolve,
          fresh.mod.makeEnvironment(),
        ),
      )

      if (opened.ok && opened.rumor.messageType === "REVIEW_STATEMENT") own.push(wrap)
    }

    expect(own).toHaveLength(1)

    // The first load misses the buyer's own copy of its confirmation; the next one has it.
    fresh.enter()
    await fresh.mod.processWraps(wraps.filter((w: any) => w !== own[0]))
    expect(await confirmationsSent(ctx)).toBe(1)

    tick()
    await fresh.sync()

    expect(await confirmationsSent(ctx)).toBe(1)
    expect(fresh.thread().review.ownConfirmations).toHaveLength(1)
  })

  it("keeps a bill with review permission reviewable when its real proof came as a pretend payment first", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {invoice, preimage} = await realBill()

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    expect(buyer.thread().review.billCheck.valid).toBe(true)

    // The seller's wallet made the bill, so the seller can send its real proof as a pretend
    // payment before the buyer pays.
    await sendVoucher(ctx, invoice, preimage)
    await buyer.sync()
    expect(buyer.thread().vouchers.provider).toBeTruthy()

    // Before paying, the card doesn't call it a pretend trade: it can still be paid for real.
    expect(use(buyer).pretendTrade(buyer.thread())).toBe(false)
    expect(use(buyer).reviewStatus(buyer.thread()).reason).not.toBe("pretend")

    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")
    expect(secretsOf(buyer)[buyer.thread().orderId].paidVia).toBe("real")
    expect(use(buyer).pretendTrade(buyer.thread())).toBe(false)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "review"})
  })

  it("lets the buyer review once the bill's permission shows the seller got a confirmation no relay kept a copy of", async () => {
    const ctx = await start()
    const {seller, buyer, listing, relay} = ctx
    const {invoice, preimage} = await realBill()

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    tick()

    // The copy to the seller is kept, the buyer's own copy is not.
    relay.refuse = (e: any) => e.tags.some((t: string[]) => t[0] === "p" && t[1] === buyer.pk)
    await buyer.sync()
    relay.refuse = () => false
    await seller.sync()

    expect(seller.thread().review.buyerStatement).toBeTruthy()
    expect(unsentConfirmation(buyer)).toBeTruthy()

    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.releaseKey(t))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.verifyDelivery(t))

    expect(buyer.state()).toBe("SETTLED")
    expect(buyer.thread().review.billCheck.valid).toBe(true)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "review", ended: true})
  })
})

describe("found in the third review", () => {
  it("sends no payment proof once the buyer's cancellation went out", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)
    expect((await buyer.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)

    // Tapped before the next poll showed the order as cancelled.
    expect(await buyer.call((m: any, t: any) => m.payAndProve(t))).toMatchObject({
      sent: false,
      words: PAY_WORDS.cancelled,
    })

    await both(buyer, seller)

    expect(buyer.state()).toBe("CANCELLED")
    expect(seller.state()).toBe("CANCELLED")
  })

  // The one split the replay order leaves, and only the buyer can cause it (NENYA-1 §4.6 rules out
  // ordering by the time on a message): the seller's device applied the cancellation first and
  // refuses the later proof; devices that read both at once count the payment.
  it("counts the payment on new devices when the buyer cancels on one device and pays on another", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)

    // Another device of the buyer, which saw the bill but not the cancellation.
    const other = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await other.sync()
    expect(other.state()).toBe("AWAITING_PAYMENT")

    expect((await buyer.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)
    tick()
    await seller.sync()
    expect(seller.state()).toBe("CANCELLED")

    tick()
    expect((await other.call((m: any, t: any) => m.payAndProve(t))).sent).toBe(true)
    tick()
    await buyer.sync()
    await other.sync()
    await seller.sync()

    const freshSeller = await makeReviewer(relay, {sk: seller.sk, storage: new Map()})
    const freshBuyer = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await freshSeller.sync()
    await freshBuyer.sync()

    expect([
      seller.state(),
      buyer.state(),
      other.state(),
      freshSeller.state(),
      freshBuyer.state(),
    ]).toEqual(["CANCELLED", "PAID", "PAID", "PAID", "PAID"])
  })

  it("keeps a finished trade finished on a new device when the buyer cancels after paying", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)

    const other = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await other.sync()
    expect((await buyer.call((m: any, t: any) => m.payAndProve(t))).sent).toBe(true)
    tick()
    expect((await other.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)
    tick()
    await seller.sync()

    const fresh = await makeReviewer(relay, {sk: seller.sk, storage: new Map()})

    await fresh.sync()

    expect(seller.state()).toBe("PAID")
    expect(fresh.state()).toBe("PAID")
  })

  it("sends the buyer's own copy of a confirmation again on a later open, so a new device can review", async () => {
    const ctx = await start()
    const {seller, buyer, listing, relay} = ctx
    const {invoice, preimage} = await realBill()

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    tick()

    // The copy to the seller is kept, the buyer's own copy is not.
    relay.refuse = (e: any) => e.tags.some((t: string[]) => t[0] === "p" && t[1] === buyer.pk)
    await buyer.sync()

    const [, own] = unsentConfirmation(buyer).wraps

    relay.refuse = (e: any) => e.id === own.id
    await seller.sync()

    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.releaseKey(t))
    await both(buyer, seller)

    expect(buyer.thread().review.billCheck.valid).toBe(true)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "review"})
    expect(await ownConfirmations(buyer)).toBe(0)

    // The app opened again: the buyer's own copy goes out.
    relay.refuse = () => false

    const again = await makeReviewer(relay, {sk: buyer.sk, storage: buyer.storage})

    await again.sync()
    expect(await ownConfirmations(buyer)).toBe(1)
    expect(unsentConfirmation(again)).toBeUndefined()

    // A new device finds it, sends no second confirmation, and can review the seller.
    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()
    tick()
    await fresh.sync()

    expect(await confirmationsSent(ctx)).toBe(1)
    expect(fresh.thread().review.billCheck.valid).toBe(true)
    expect(use(fresh).reviewStatus(fresh.thread())).toMatchObject({show: "review"})
  })

  it("sends a waiting review once when two tabs of the same account run the queue together", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await realTrade(ctx)
    await buyer.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))

    const hold = holdFirstSend(buyer)

    buyer.enter()

    const run = buyer.reviews.runReviewQueue(later())

    await waitFor(() => hold.held)

    // Another tab, with this browser's storage, sends the same item meanwhile.
    const tab = await makeReviewer(relay, {sk: buyer.sk, storage: buyer.storage})

    tab.enter()
    expect(await tab.reviews.runReviewQueue(later())).toBe(1)

    hold.release()
    buyer.enter()
    expect(await run).toBe(1)

    buyer.enter()
    expect(queueOf(buyer)).toHaveLength(0)
    expect(buyer.reviews.myReview(buyer.pk, buyer.thread().orderId).state).toBe("posted")
    expect(summaryOf(buyer, seller.pk).anonymous.total.count).toBe(1)
  })

  it("offers no pretend payment for a bill that carries the seller's review permission", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {invoice, preimage} = await realBill()

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await sendVoucher(ctx, invoice, preimage)
    await buyer.sync()

    expect(buyer.thread().review.billCheck.valid).toBe(true)
    expect(buyer.thread().vouchers.provider).toBeTruthy()
    expect(await buyer.call((m: any, t: any) => m.payAndProve(t, ""))).toMatchObject({
      sent: false,
      words: PAY_WORDS.realBill,
    })
    expect(secretsOf(buyer)[buyer.thread().orderId]?.paidVia).toBeUndefined()

    await both(buyer, seller)
    expect(buyer.state()).toBe("AWAITING_PAYMENT")

    // The proof the buyer's wallet shows still pays it, and the trade can be reviewed.
    expect((await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))).sent).toBe(true)
    await both(buyer, seller)
    expect(buyer.state()).toBe("PAID")
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "review"})
  })

  it("sends at most one waiting review each run, and tries one no relay took after the others", async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx

    await toAccepted(ctx)

    const first = seller.thread().orderId

    tick()
    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    seller.enter()
    await seller.mod.acceptOrder(otherThread(seller, first))
    await both(buyer, seller)
    await seller.sync()

    const second = otherThread(seller, first).orderId

    seller.enter()
    await seller.mod.postReview(threadOf(seller, first), {stars: 2, content: "", named: false})
    seller.enter()
    await seller.mod.postReview(threadOf(seller, second), {stars: 4, content: "", named: false})
    expect(queueOf(seller)).toHaveLength(2)

    // No relay takes the first one tried.
    let calls = 0

    seller.reviews.connectReviewTransport({
      sendAnonymous: async (event: any) => {
        if (++calls === 1) return false

        seller.sent.anonymous.push(event)
        await seller.relay.publish(event)

        return true
      },
    })

    seller.enter()
    expect(await seller.reviews.runReviewQueue(later())).toBe(0)
    expect(calls).toBe(1)

    const tried = queueOf(seller).find((q: any) => q.triedAt)

    expect(tried).toBeTruthy()

    // The next run tries the other one, and only that one.
    expect(await seller.reviews.runReviewQueue(later())).toBe(1)
    expect(calls).toBe(2)
    expect(queueOf(seller).map((q: any) => q.id)).toEqual([tried.id])

    expect(await seller.reviews.runReviewQueue(later())).toBe(1)
    expect(queueOf(seller)).toHaveLength(0)
    expect(summaryOf(seller, buyer.pk).anonymous.total.count).toBe(2)
  })
})

describe("found in the fourth review", () => {
  it("keeps a paid order whose key went out released when another device's earlier cancel comes late", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)

    // Another device of the buyer, which saw the bill.
    const other = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await other.sync()

    // The buyer cancels, but its messages reach the relay only at the end.
    const late: any[] = []

    relay.refuse = (e: any) => (late.push(e), true)
    await buyer.call((m: any, t: any) => m.cancelOrder(t))
    relay.refuse = () => false

    // Five seconds later the other device pays, and the seller sends the key on that proof.
    tick(5)
    expect((await other.call((m: any, t: any) => m.payAndProve(t))).sent).toBe(true)
    tick()
    await seller.sync()
    expect(seller.state()).toBe("PAID")
    expect((await seller.call((m: any, t: any) => m.releaseKey(t))).sent).toBe(true)
    tick()
    await other.sync()
    expect(other.state()).toBe("RELEASED")

    for (const event of late) await relay.publish(event)
    tick()
    await seller.sync()
    await other.sync()
    await buyer.sync()

    const freshSeller = await makeReviewer(relay, {sk: seller.sk, storage: new Map()})
    const freshBuyer = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await freshSeller.sync()
    await freshBuyer.sync()

    expect([
      seller.state(),
      buyer.state(),
      other.state(),
      freshSeller.state(),
      freshBuyer.state(),
    ]).toEqual(["RELEASED", "RELEASED", "RELEASED", "RELEASED", "RELEASED"])
  })

  it("counts the payment when the seller reads a cancellation and a later proof at once, whatever a stranger sends", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)

    const other = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await other.sync()

    // The buyer cancels; five seconds later the other device pays. The seller reads both at once
    // and counts the payment: the time on the messages is not used.
    const late: any[] = []

    relay.refuse = (e: any) => (late.push(e), true)
    await buyer.call((m: any, t: any) => m.cancelOrder(t))
    relay.refuse = () => false
    tick(5)
    expect((await other.call((m: any, t: any) => m.payAndProve(t))).sent).toBe(true)
    tick()
    await other.sync()

    for (const event of late) await relay.publish(event)
    tick()
    await seller.sync()
    expect(seller.state()).toBe("PAID")

    // A stranger who knows the order sends the buyer a key message of its own. The library builds
    // one only for the seller, so a hostile app's is made by hand, copied from one it built.
    const {wrapEvent} = await import("nostr-tools/nip59")
    const t = other.thread()
    const built = nenya.buildReleaseAfterPayment(
      new nenya.JsRumorEnvelope(seller.pk, String(Math.floor(Date.now() / 1000)), [[buyer.pk]], ""),
      t.commitmentRumor,
      t.settlements.provider,
      hex(crypto.getRandomValues(new Uint8Array(32))),
      hex(crypto.getRandomValues(new Uint8Array(12))),
    ).event!
    const copy = {
      kind: built.kind,
      created_at: Number(built.createdAtSeconds),
      tags: built.tags.map((tag: string[]) => [...tag]),
      content: built.content,
    }

    await relay.publish(wrapEvent(copy, generateSecretKey(), buyer.pk))

    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()
    expect(fresh.state()).toBe("PAID")
  })

  it("counts a key message read in an earlier load when the proof and the cancellation come later", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)

    const other = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await other.sync()

    // The buyer's cancellation, and the other device's own copy of its proof, reach the relay
    // only later; the seller's copy of the proof is there at once.
    const late: any[] = []
    const toBuyer = (e: any) => e.tags.some((t: string[]) => t[0] === "p" && t[1] === buyer.pk)

    relay.refuse = (e: any) => (late.push(e), true)
    await buyer.call((m: any, t: any) => m.cancelOrder(t))
    relay.refuse = (e: any) => toBuyer(e) && (late.push(e), true)
    tick(5)
    await other.call((m: any, t: any) => m.payAndProve(t))
    relay.refuse = () => false
    tick()
    await seller.sync()
    expect((await seller.call((m: any, t: any) => m.releaseKey(t))).sent).toBe(true)
    tick()

    // The buyer's device reads the key message first, and it waits for a payment.
    await buyer.sync()
    expect(buyer.state()).toBe("AWAITING_PAYMENT")

    for (const event of late) await relay.publish(event)
    tick()
    await buyer.sync()
    expect(buyer.state()).toBe("RELEASED")
  })
})

describe("a payment proof the seller sent itself", () => {
  it("leaves the buyer free to prove the payment and review the seller", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx
    const {invoice, preimage} = await realBill()
    const status = (party: any) => party.call((m: any, t: any) => m.reviewStatus(t))

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)

    // The buyer pays in their wallet. Before they paste the proof, the seller sends the same one.
    await sendAsSeller(ctx, (envelope, orderId) =>
      nenya.buildReceipt(envelope, orderId, "provider", invoice, preimage),
    )
    await both(buyer, seller)

    expect(buyer.state()).toBe("AWAITING_PAYMENT")
    expect(buyer.thread().settlements.provider).toBeUndefined()
    expect(buyer.thread().review.ownPreimage).toBe(null)

    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")
    expect(seller.state()).toBe("PAID")
    expect(await status(buyer)).toMatchObject({show: "review", role: "buyer"})

    // A new device, which reads the seller's proof and the buyer's together, agrees.
    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()

    expect(fresh.state()).toBe("PAID")
    expect(await status(fresh)).toMatchObject({show: "review", role: "buyer"})

    const sent = await buyer.call((m: any, t: any) =>
      m.postReview(t, {stars: 1, content: "Kept the key.", named: true, title: "Lighthouse"}),
    )

    expect(sent.sent).toBe(true)
    expect(summaryOf(buyer, seller.pk).reviews.length).toBe(1)
  })
})

describe("decided by the user", () => {
  // A seller who cancels after the buyer paid, before the proof reached it, can still be reviewed
  // by that buyer: the review carries the proof of payment (NENYA-1 §19.8).
  it("lets a buyer who paid review a seller who cancelled before the proof arrived", async () => {
    const ctx = await start()
    const {seller, buyer, relay} = ctx
    const {invoice, preimage} = await realBill()

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)

    // The buyer pays in the wallet; the seller cancels before the proof goes out.
    tick()
    await sendAsSeller(ctx, (envelope, orderId) =>
      nenya.buildStatusUpdate(envelope, orderId, "cancelled"),
    )
    await buyer.sync()

    expect(buyer.state()).toBe("CANCELLED")
    expect(use(buyer).lateProofWanted(buyer.thread())).toBe(true)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "hidden"})

    expect((await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))).sent).toBe(true)
    tick()
    await buyer.sync()

    expect(buyer.state()).toBe("CANCELLED")
    expect(use(buyer).lateProofWanted(buyer.thread())).toBe(false)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "review", ended: true})

    const posted = await buyer.call((m: any, t: any) =>
      m.postReview(t, {stars: 1, content: "", named: true, title: "Lighthouse"}),
    )

    expect(posted.sent).toBe(true)
    expect(summaryOf(buyer, seller.pk).named.total).toMatchObject({count: 1, points: -1})

    // Another device of the buyer reads the proof with the cancellation and can review too.
    const fresh = await makeReviewer(relay, {sk: buyer.sk, storage: new Map()})

    await fresh.sync()
    expect(use(fresh).reviewStatus(fresh.thread())).toMatchObject({show: "review"})
  })

  it("offers no box for a late proof after the buyer's own cancellation", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {invoice} = await realBill()

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    expect((await buyer.call((m: any, t: any) => m.cancelOrder(t))).sent).toBe(true)
    tick()
    await buyer.sync()

    expect(buyer.state()).toBe("CANCELLED")
    expect(use(buyer).lateProofWanted(buyer.thread())).toBe(false)
    expect(use(buyer).reviewStatus(buyer.thread())).toMatchObject({show: "hidden"})
  })

  it("offers no box for a late proof when the cancelled bill was a pretend one", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx

    await toCommitted(ctx)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)
    tick()
    await sendAsSeller(ctx, (envelope, orderId) =>
      nenya.buildStatusUpdate(envelope, orderId, "cancelled"),
    )
    await buyer.sync()

    expect(buyer.state()).toBe("CANCELLED")
    expect(use(buyer).lateProofWanted(buyer.thread())).toBe(false)
  })
})
