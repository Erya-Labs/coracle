import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {schnorr} from "@noble/curves/secp256k1"
import {FakeRelay, makeListing, makeParty, stubFetch, tick} from "../../utils/marketParty"

// Anonymous reviews (NENYA-1 §19.9): the queue keeps what a review is made from, and the review is
// built and signed with the review key only when it goes out, after a random 1 to 48 hours, over
// a new connection that never logs in and carries nothing else.

const PNG = new Uint8Array(512).map((_, i) => i % 251)
const DAY = 86_400

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

const env = new nenya.JsEnvironment(
  () => String(Math.floor(Date.now() / 1000)),
  n => hex(crypto.getRandomValues(new Uint8Array(n))),
  (pk, msg, sig) => (schnorr.verify(sig, msg, pk) ? "VALID" : "INVALID"),
  null,
)

const now = () => Math.floor(Date.now() / 1000)

const makeReviewer = async (relay: FakeRelay) => {
  const party = await makeParty(relay)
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

const both = async (a: any, b: any) => {
  tick()
  await a.sync()
  await b.sync()
}

// The seller has the buyer's confirmation, so the seller can review the buyer.
const reviewableSeller = async () => {
  const relay = new FakeRelay()
  const seller = await makeReviewer(relay)
  const buyer = await makeReviewer(relay)
  const listing = await makeListing(seller)

  await buyer.call((m: any) => m.proposeOrder(listing))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.acceptOrder(t))
  await both(buyer, seller)
  await seller.sync()
  await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
  await both(buyer, seller)

  return {relay, seller, buyer}
}

const queueOf = (party: any) => JSON.parse(party.storage.get("nenya-review-queue") || "[]")

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("the anonymous queue", () => {
  it("keeps what the review is made from, never a signed event", async () => {
    const {seller} = await reviewableSeller()
    const written = now()

    const posted = await seller.call((m: any, t: any) =>
      m.postReview(t, {stars: 3, content: "Fine", named: false}),
    )

    expect(posted).toMatchObject({sent: true, queued: true})

    const [item] = queueOf(seller)

    expect(item).toMatchObject({action: "post", stars: 3, content: "Fine", owner: seller.pk})
    expect(item.reviewKey).toBe(seller.thread().review.acceptance.reviewKey)
    expect(nenya.checkStatement(item.statementJson, env).verified).toBe(true)
    expect(item.at).toBeGreaterThanOrEqual(written + 3600)
    expect(item.at).toBeLessThanOrEqual(written + 48 * 3600)
    expect(item).not.toHaveProperty("sig")
    expect(item).not.toHaveProperty("tags")
    expect(item).not.toHaveProperty("created_at")

    // Nothing went out, through the user's relays or otherwise.
    expect(seller.sent.named).toHaveLength(0)
    expect(seller.sent.anonymous).toHaveLength(0)
  })

  it("waits for its time, then builds and signs it with the review key, dated that day", async () => {
    const {seller, buyer} = await reviewableSeller()

    await seller.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))

    const [item] = queueOf(seller)

    seller.enter()
    expect(await seller.reviews.runReviewQueue(item.at - 1)).toBe(0)
    expect(seller.sent.anonymous).toHaveLength(0)

    const later = item.at + 3 * DAY

    expect(await seller.reviews.runReviewQueue(later)).toBe(1)
    expect(queueOf(seller)).toHaveLength(0)

    const [event] = seller.sent.anonymous
    const read = nenya.decodeReview(JSON.stringify(event), env)

    expect(read.kind).toBe("review")
    expect(read.review!.mode).toBe("ANONYMOUS")
    expect(event.pubkey).toBe(item.reviewKey)
    expect(event.pubkey).not.toBe(seller.pk)
    expect(event.created_at).toBe(later - (later % DAY))
    expect(event.tags.some((t: string[]) => t[0] === "client")).toBe(false)
    expect(JSON.stringify(event)).not.toContain(seller.pk)
    expect(seller.sent.named).toHaveLength(0)

    seller.enter()
    expect(seller.reviews.myReview(seller.pk, seller.thread().orderId)).toMatchObject({
      named: false,
      state: "posted",
      createdAt: String(event.created_at),
    })
    expect(buyer.pk).toBeTruthy()
  })

  it("replaces a waiting review with the newer choice, and drops it when removed", async () => {
    const {seller} = await reviewableSeller()

    await seller.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))
    await seller.call((m: any, t: any) => m.postReview(t, {stars: 2, content: "", named: false}))

    expect(queueOf(seller)).toHaveLength(1)
    expect(queueOf(seller)[0].stars).toBe(2)

    await seller.call((m: any, t: any) => m.removeReview(t))

    expect(queueOf(seller)).toHaveLength(0)
    seller.enter()
    expect(seller.reviews.myReview(seller.pk, seller.thread().orderId).state).toBe("removed")
  })

  it("takes a posted review down with a withdrawal signed by the review key, sent the same way", async () => {
    const {seller, relay, buyer} = await reviewableSeller()

    await seller.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))
    seller.enter()
    await seller.reviews.runReviewQueue(now() + 49 * 3600)

    await seller.call((m: any, t: any) => m.removeReview(t))

    const [item] = queueOf(seller)

    expect(item).toMatchObject({action: "withdraw"})
    expect(item).not.toHaveProperty("statementJson")

    seller.enter()
    await seller.reviews.runReviewQueue(item.at + 1)

    const withdrawal = seller.sent.anonymous[1]

    expect(nenya.decodeReview(JSON.stringify(withdrawal), env).kind).toBe("withdrawn")
    expect(withdrawal.pubkey).toBe(item.reviewKey)
    expect(withdrawal.created_at).toBeGreaterThan(seller.sent.anonymous[0].created_at)
    expect(seller.sent.named).toHaveLength(0)

    const ofBuyer = seller.reviews.reviewSummary(
      buyer.pk,
      relay.query([seller.reviews.reviewsOfFilter(buyer.pk)]),
    )

    expect(ofBuyer.reviews).toHaveLength(0)
  })

  it("keeps an item that no relay took, for the next open", async () => {
    const {seller} = await reviewableSeller()

    await seller.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))
    seller.reviews.connectReviewTransport({
      publishNamed: async () => true,
      sendAnonymous: async () => false,
    })
    seller.enter()

    expect(await seller.reviews.runReviewQueue(now() + 49 * 3600)).toBe(0)
    expect(queueOf(seller)).toHaveLength(1)
  })

  it("looks up the subject's relays when the review is queued, never when it goes out", async () => {
    const {seller, buyer} = await reviewableSeller()
    const asked: string[] = []
    const used: any[] = []

    seller.reviews.connectReviewTransport({
      publishNamed: async () => true,
      anonymousRelays: async (subject: string) => {
        asked.push(subject)

        return ["wss://subject-read.example", "wss://default.example"]
      },
      sendAnonymous: async (_event: any, _subject: string, relays: string[]) => {
        used.push(relays)

        return true
      },
    })

    await seller.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))

    expect(asked).toEqual([buyer.pk])
    expect(queueOf(seller)[0].relays).toEqual([
      "wss://subject-read.example",
      "wss://default.example",
    ])

    seller.enter()
    expect(await seller.reviews.runReviewQueue(now() + 49 * 3600, seller.pk)).toBe(1)
    expect(asked).toHaveLength(1)
    expect(used).toEqual([["wss://subject-read.example", "wss://default.example"]])
  })

  it("sends only the logged-in account's reviews", async () => {
    const {seller} = await reviewableSeller()

    await seller.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))
    seller.enter()

    expect(await seller.reviews.runReviewQueue(now() + 49 * 3600, "ab".repeat(32))).toBe(0)
    expect(seller.sent.anonymous).toHaveLength(0)
    expect(await seller.reviews.runReviewQueue(now() + 49 * 3600, seller.pk)).toBe(1)
  })

  it("says so on the order card when no relay has taken it for over a day", async () => {
    const {seller} = await reviewableSeller()

    await seller.call((m: any, t: any) => m.postReview(t, {stars: 4, content: "", named: false}))
    seller.reviews.connectReviewTransport({sendAnonymous: async () => false})
    seller.enter()

    const [waiting] = queueOf(seller)

    await seller.reviews.runReviewQueue(waiting.at + 60)

    const [failed] = queueOf(seller)

    expect(failed.failedAt).toBe(waiting.at + 60)

    const view = (at: number) =>
      seller.reviews.orderReviewView({
        me: seller.pk,
        record: seller.reviews.myReview(seller.pk, seller.thread().orderId),
        queued: failed,
        ofThem: null,
        ofMe: null,
        myKey: failed.reviewKey,
        theirKey: null,
        now: at,
      })

    expect(view(waiting.at + 3600).mine).toMatchObject({state: "queued", stuck: false})
    expect(view(waiting.at + 2 * DAY).mine).toMatchObject({state: "queued", stuck: true})
  })
})

describe("the random delay", () => {
  it("is between 1 and 48 hours", async () => {
    const {randomDelay} = await import("src/domain/marketReview")

    expect(randomDelay(() => 0)).toBe(3600)
    expect(randomDelay(() => 0.999999999)).toBeLessThanOrEqual(48 * 3600)
    expect(randomDelay(() => 0.5)).toBeGreaterThan(3600)
  })
})

// A relay connection in memory: it asks every new connection to log in, then answers the event.
class FakeSocket {
  static made: FakeSocket[] = []
  static answer = (event: any, _url: string) => ["OK", event.id, true, ""]

  sent: any[] = []
  closed = false
  onopen: any
  onmessage: any
  onerror: any
  onclose: any

  constructor(public url: string) {
    FakeSocket.made.push(this)
    setTimeout(() => {
      this.onopen?.()
      this.onmessage?.({data: JSON.stringify(["AUTH", "challenge-for-" + url])})
    }, 0)
  }

  send(data: string) {
    const message = JSON.parse(data)

    this.sent.push(message)

    if (message[0] === "EVENT") {
      setTimeout(
        () => this.onmessage?.({data: JSON.stringify(FakeSocket.answer(message[1], this.url))}),
        0,
      )
    }
  }

  close() {
    this.closed = true
  }
}

describe("a fresh connection", () => {
  beforeEach(() => {
    FakeSocket.made = []
    FakeSocket.answer = (event: any, _url: string) => ["OK", event.id, true, ""]
  })

  it("carries the review and nothing else, and never answers a request to log in", async () => {
    const {sendAnonymousReview} = await import("src/domain/marketReview")
    const event = {id: "ab".repeat(32), kind: 31555}

    const kept = await sendAnonymousReview(
      event,
      ["wss://one.example", "wss://two.example", "wss://one.example"],
      {Socket: FakeSocket as any},
    )

    expect(kept).toBe(true)
    expect(FakeSocket.made.map(s => s.url)).toEqual(["wss://one.example", "wss://two.example"])

    for (const socket of FakeSocket.made) {
      expect(socket.sent).toEqual([["EVENT", event]])
      expect(socket.closed).toBe(true)
    }
  })

  it("counts it as sent only when a relay that counts kept it, not the subject's relay alone", async () => {
    const {sendAnonymousReview} = await import("src/domain/marketReview")
    const relays = ["wss://subject.example", "wss://default.example"]
    const counted = ["wss://default.example"]
    const event = {id: "05".repeat(32), kind: 31555}

    FakeSocket.answer = (e: any, url: string) =>
      url === "wss://subject.example"
        ? ["OK", e.id, true, ""]
        : ["OK", e.id, false, "rate-limited: slow down"]

    expect(await sendAnonymousReview(event, relays, {Socket: FakeSocket as any, counted})).toBe(
      false,
    )
    expect(FakeSocket.made.map(s => s.url)).toEqual(relays)

    FakeSocket.answer = (e: any, url: string) =>
      url === "wss://default.example"
        ? ["OK", e.id, true, ""]
        : ["OK", e.id, false, "blocked: not today"]

    expect(await sendAnonymousReview(event, relays, {Socket: FakeSocket as any, counted})).toBe(
      true,
    )
  })

  it("uses one new connection for each review", async () => {
    const {sendOverFreshConnection} = await import("src/domain/marketReview")

    await sendOverFreshConnection(
      "wss://one.example",
      {id: "01".repeat(32)},
      {Socket: FakeSocket as any},
    )
    await sendOverFreshConnection(
      "wss://one.example",
      {id: "02".repeat(32)},
      {Socket: FakeSocket as any},
    )

    expect(FakeSocket.made).toHaveLength(2)
    expect(FakeSocket.made.map(s => s.sent.length)).toEqual([1, 1])
  })

  it("counts a review as not sent when the relay wants a login first", async () => {
    const {sendOverFreshConnection} = await import("src/domain/marketReview")

    FakeSocket.answer = (event: any) => ["OK", event.id, false, "auth-required: log in first"]

    expect(
      await sendOverFreshConnection(
        "wss://one.example",
        {id: "03".repeat(32)},
        {
          Socket: FakeSocket as any,
        },
      ),
    ).toBe(false)
    expect(FakeSocket.made[0].sent).toHaveLength(1)
  })

  it("refuses an address that is not a relay", async () => {
    const {sendOverFreshConnection} = await import("src/domain/marketReview")

    expect(
      await sendOverFreshConnection(
        "https://one.example",
        {id: "04".repeat(32)},
        {
          Socket: FakeSocket as any,
        },
      ),
    ).toBe(false)
    expect(FakeSocket.made).toHaveLength(0)
  })
})
