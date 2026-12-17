import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import * as nenya from "nenya"
import {get} from "svelte/store"
import {finalizeEvent, generateSecretKey, getPublicKey} from "nostr-tools/pure"
import {Repository} from "@welshman/net"
import {Nip01Signer} from "@welshman/signer"
import {
  FakeRelay,
  makeListing,
  makeParty,
  messageStore,
  rewrap,
  sealAs,
  stubFetch,
  tick,
} from "../../utils/marketParty"
import {PAY_WORDS} from "src/domain/marketLabels"

// A message that once counted for an order goes on counting, whatever its sender, the event store
// or the relays do with it later (NENYA-1 §7.1).

const PNG = new Uint8Array(512).map((_, i) => i % 251)

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

const wrapsFor = (party: any) => [{kinds: [1059], "#p": [party.pk]}]

const start = async (options?: {reviews?: boolean}) => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay, undefined, options)
  const buyer = await makeParty(relay, undefined, options)
  const listing = await makeListing(seller)

  return {relay, seller, buyer, listing}
}

// Twice for the buyer, so the seller also reads the confirmation a review needs.
const both = async (a: any, b: any) => {
  tick()
  await a.sync()
  await b.sync()
  await a.sync()
  await b.sync()
}

const realBill = async () => {
  const {billWriter} = await import("src/util/bolt11.js")
  const doc = await (await fetch("/vectors/bolt11/11-payment-encoding.md")).text()
  const preimage = crypto.getRandomValues(new Uint8Array(32))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", preimage))

  return {
    invoice: billWriter(doc).write(21000n, hash, Math.floor(Date.now() / 1000)),
    preimage: hex(preimage),
  }
}

const toCommitted = async ({seller, buyer, listing}: any) => {
  await buyer.call((m: any) => m.proposeOrder(listing))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.acceptOrder(t))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
  await both(buyer, seller)
}

const toBill = async (ctx: any) => {
  const {seller, buyer} = ctx
  const bill = await realBill()

  await toCommitted(ctx)
  await seller.call((m: any, t: any) => m.sendBill(t, bill.invoice))
  await both(buyer, seller)

  return bill
}

const toPaid = async (ctx: any) => {
  const {seller, buyer} = ctx
  const {invoice, preimage} = await toBill(ctx)

  await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
  await both(buyer, seller)

  expect(buyer.state()).toBe("PAID")
  expect(seller.state()).toBe("PAID")

  return {invoice, preimage}
}

const toReleased = async (ctx: any) => {
  const {seller, buyer} = ctx
  const paid = await toPaid(ctx)

  await seller.call((m: any, t: any) => m.releaseKey(t))
  await both(buyer, seller)

  expect(buyer.state()).toBe("RELEASED")

  return paid
}

const reopen = async (party: any) => {
  tick(3600)

  const again = await makeParty(party.relay, party)

  await again.sync()

  return again
}

const envelope = (from: any, to: any, content = "") =>
  new nenya.JsRumorEnvelope(from.pk, String(Math.floor(Date.now() / 1000)), [[to.pk]], content)

const cancelFrom = (from: any, to: any, orderId: string) =>
  sealAs(from, nenya.buildStatusUpdate(envelope(from, to), orderId, "cancelled"), to.pk)

const billFrom = (from: any, to: any, orderId: string, invoice: string) =>
  sealAs(from, nenya.buildPaymentRequest(envelope(from, to), orderId, "provider", invoice), to.pk)

const keptStatus = (party: any) => get(party.mod.keptOrders)

const billOf = (party: any) => party.thread().requests.provider.invoice

const review = (party: any) =>
  party.call((m: any, t: any) => (t ? m.reviewStatus(t).show : "no order"))

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("a message its sender set to expire", () => {
  it("never counts, neither now nor after a reload", async () => {
    const {relay, seller, buyer, listing} = await start()

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)

    const before = new Set(relay.events.map(e => e.id))

    await seller.call((m: any, t: any) => m.acceptOrder(t))

    const sent = relay.query(wrapsFor(buyer)).find(e => !before.has(e.id))
    const at = String(Math.floor(Date.now() / 1000) + 7200)

    relay.events = relay.events.filter(e => e !== sent)
    await relay.publish(rewrap(sent, buyer, [["expiration", at]]).event)
    tick()
    await buyer.sync()

    expect(buyer.state()).toBe("PROPOSED")
    expect((await reopen(buyer)).state()).toBe("PROPOSED")

    // The same message without the expiry is an ordinary one.
    await relay.publish(rewrap(sent, buyer).event)

    expect((await reopen(buyer)).state()).toBe("ACCEPTED")
  })
})

describe("a message that counted", () => {
  it("counts after a reload when its sender had it deleted", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx
    const keys = new Map<string, Uint8Array>()
    const publish = relay.publish

    // The seller makes the wraps of its messages to the buyer by hand, so it holds their keys. The
    // signer of the other wraps here is the buyer's.
    const sealed = (e: any) => e.kind === 1059 && e.tags.some((t: string[]) => t[1] === buyer.pk)
    const sellerSends = async (fn: any) => {
      relay.publish = async (e: any) => {
        if (!sealed(e)) return publish(e)

        const {event, sk} = rewrap(e, buyer)

        keys.set(event.id, sk)

        return publish(event)
      }

      await seller.mod.connectOrderChannel(
        relay.publish,
        async (f: any[]) => relay.query(f),
        seller.signer,
      )

      return seller.call(fn).finally(() => (relay.publish = publish))
    }

    await toReleased({...ctx, seller: {...seller, call: sellerSends}})

    expect(keys.size).toBe(4)
    expect(await review(buyer)).toBe("review")

    for (const [id, sk] of keys) {
      await publish(
        finalizeEvent(
          {
            kind: 5,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ["e", id],
              ["k", "1059"],
            ],
            content: "",
          },
          sk,
        ),
      )
    }

    // The app's event store, which hides a deleted event from then on.
    const repository = new Repository()

    repository.load(relay.events)

    expect(repository.query(wrapsFor(buyer)).some(e => keys.has(e.id))).toBe(false)

    tick(3600)

    const reopened = await makeParty(relay, buyer)

    await reopened.call((m: any) => m.processWraps(repository.query(wrapsFor(buyer))))

    expect(reopened.state()).toBe("RELEASED")
    expect(await review(reopened)).toBe("review")
  })

  it("counts after a reload when the event store and every relay dropped it", async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx

    await toReleased(ctx)

    const heard = buyer.thread().fromOther.length

    relay.events = []

    const b2 = await reopen(buyer)
    const s2 = await reopen(seller)

    expect(b2.state()).toBe("RELEASED")
    expect(s2.state()).toBe("RELEASED")
    expect(await review(b2)).toBe("review")
    expect(await review(s2)).toBe("review")
    expect(b2.thread().fromOther.length).toBe(heard)

    // And again, from what is kept alone.
    expect((await reopen(b2)).state()).toBe("RELEASED")
  })

  it("counts in an order an older version of the app stored", async () => {
    const ctx = await start()
    const {relay, buyer} = ctx

    await toReleased(ctx)

    // An older version kept the event store and the first-seen times, and nothing else.
    buyer.messages.clear()

    const updated = await reopen(buyer)

    expect(updated.state()).toBe("RELEASED")

    relay.events = []

    expect((await reopen(updated)).state()).toBe("RELEASED")
  })

  it("is kept once, and a message that counts for nothing is not kept", async () => {
    const ctx = await start({reviews: false})
    const {relay, seller, buyer} = ctx
    const stranger = await makeParty(relay)
    const {preimage} = await toReleased(ctx)
    const {orderId} = buyer.thread()

    // Proposal, acceptance, commitment, bill, proof and key.
    expect(buyer.messages.size).toBe(6)
    expect(seller.messages.size).toBe(6)

    // A second bill, a late cancellation, the same proof again, a stranger's cancellation, a chat.
    await sealAs(
      seller,
      nenya.buildPaymentRequest(
        envelope(seller, buyer),
        orderId,
        "provider",
        (await realBill()).invoice,
      ),
      buyer.pk,
    )
    await sealAs(
      seller,
      nenya.buildStatusUpdate(envelope(seller, buyer), orderId, "cancelled"),
      buyer.pk,
    )
    await sealAs(
      seller,
      nenya.buildStatusUpdate(envelope(seller, buyer), orderId, "paid"),
      buyer.pk,
    )
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await sealAs(
      stranger,
      nenya.buildStatusUpdate(envelope(stranger, buyer), orderId, "cancelled"),
      buyer.pk,
    )
    await sealAs(stranger, nenya.buildChat(envelope(stranger, buyer, "hello"), orderId), buyer.pk)
    await both(buyer, seller)

    expect(buyer.messages.size).toBe(6)
    expect(seller.messages.size).toBe(6)
    expect((await reopen(buyer)).state()).toBe("RELEASED")
  })

  it("is judged by when this device first saw it, also when that list is lost", async () => {
    const ctx = await start()

    await toReleased(ctx)
    await reopen(ctx.buyer)

    // The bill has long expired, and the browser's other storage was emptied.
    tick(30 * 86_400)
    ctx.buyer.storage.delete("nenya-first-seen")
    ctx.relay.events = []

    expect((await reopen(ctx.buyer)).state()).toBe("RELEASED")
  })

  it("is kept only in an order the user has sent a message in", async () => {
    const {relay, seller, buyer, listing} = await start({reviews: false})

    await buyer.call((m: any) => m.proposeOrder(listing))
    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)

    const orders = () => [...(get(seller.mod.orderThreads as any) as Map<string, any>).keys()]

    expect(orders().length).toBe(2)
    expect(buyer.messages.size).toBe(2)
    expect(seller.messages.size).toBe(0)

    // Accepting one keeps it, with the order message that came before the acceptance.
    const accepted = seller.thread().orderId

    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)

    expect(seller.messages.size).toBe(2)

    relay.events = []

    const reopened = await reopen(seller)

    expect(reopened.thread().orderId).toBe(accepted)
    expect(reopened.state()).toBe("ACCEPTED")
    expect((get(reopened.mod.orderThreads as any) as Map<string, any>).size).toBe(1)
  })

  it("counts as not kept when writing it takes more than 10 seconds, and is written again", async () => {
    const {relay, buyer, listing} = await start({reviews: false})
    const {getAll, append} = messageStore(buyer.messages)
    const messages = {getAll, append: vi.fn(append)}

    messages.append.mockReturnValueOnce(new Promise(() => {}))

    await buyer.mod.connectOrderChannel(
      relay.publish,
      async (f: any[]) => relay.query(f),
      buyer.signer,
      {messages},
    )
    await buyer.call((m: any) => m.proposeOrder(listing))

    const now = Date.now()

    vi.useRealTimers()
    vi.useFakeTimers({toFake: ["Date", "setTimeout"], now})
    await buyer.sync()
    await vi.advanceTimersByTimeAsync(9_000)
    expect(get(buyer.mod.keepFailed)).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(get(buyer.mod.keepFailed)).toBe(true)

    await buyer.sync()
    await vi.advanceTimersByTimeAsync(0)
    expect(get(buyer.mod.keepFailed)).toBe(false)
    expect(buyer.messages.size).toBe(1)
  })

  it("is kept on a later load, in its place, when the device failed to write it", async () => {
    const ctx = await start({reviews: false})
    const {relay, seller, buyer, listing} = ctx
    const {getAll, append} = messageStore(buyer.messages)
    const messages = {getAll, append: vi.fn(append)}

    messages.append.mockRejectedValueOnce(new Error("no room"))

    await buyer.mod.connectOrderChannel(
      relay.publish,
      async (f: any[]) => relay.query(f),
      buyer.signer,
      {messages},
    )
    await buyer.call((m: any) => m.proposeOrder(listing))
    await buyer.sync()

    expect(buyer.state()).toBe("PROPOSED")
    expect(buyer.messages.size).toBe(0)
    // My Orders says so until it worked.
    expect(get(buyer.mod.keepFailed)).toBe(true)

    await buyer.sync()

    expect(buyer.messages.size).toBe(1)
    expect(get(buyer.mod.keepFailed)).toBe(false)

    await seller.sync()
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)

    expect([...buyer.messages.values()].map(m => m.n)).toEqual([1, 2])

    relay.events = []

    expect((await reopen(buyer)).state()).toBe("ACCEPTED")
  })
})

describe("the messages that counted run in the order they counted", () => {
  // Two minutes between steps, so a clock set back lands inside the trade.
  const slowly = async (a: any, b: any) => {
    await both(a, b)
    tick(120)
  }

  const paidSlowly = async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx
    const {invoice, preimage} = await realBill()

    await buyer.call((m: any) => m.proposeOrder(listing))
    await slowly(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await slowly(buyer, seller)
    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    await slowly(buyer, seller)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")

    return {...ctx, invoice, orderId: buyer.thread().orderId}
  }

  for (const back of [30, 300, 400]) {
    it(`when the device's clock went back ${back} seconds before a late bill and a late cancellation`, async () => {
      const {seller, buyer, invoice, orderId} = await paidSlowly()

      tick(-back)
      await billFrom(seller, buyer, orderId, (await realBill()).invoice)
      await cancelFrom(seller, buyer, orderId)
      await buyer.sync()

      expect(buyer.state()).toBe("PAID")

      const reopened = await reopen(buyer)

      expect(reopened.state()).toBe("PAID")
      expect(billOf(reopened)).toBe(invoice)
      expect(await review(reopened)).toBe("review")
    })
  }

  it("when the clock went back between two messages that both counted", async () => {
    const {seller, buyer, listing} = await start()
    const {invoice, preimage} = await realBill()

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    tick(600)
    await cancelFrom(seller, buyer, buyer.thread().orderId)
    await buyer.sync()

    expect(buyer.state()).toBe("CANCELLED")

    // The buyer had paid before that, and proves it once its clock was set right.
    tick(-300)
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await buyer.sync()

    const reopened = await reopen(buyer)

    for (const party of [buyer, reopened]) {
      expect(party.state()).toBe("CANCELLED")
      expect(party.thread().settlements.provider).toBeTruthy()
    }
  })

  // The login app leaves the request for the buyer's own order unanswered, in a load that opens the
  // seller's acceptance.
  const acceptanceFirst = async () => {
    const ctx = await start()
    const {relay, seller, buyer, listing} = ctx
    const {invoice, preimage} = await realBill()
    const decrypt = buyer.signer.nip44.decrypt

    await buyer.call((m: any) => m.proposeOrder(listing))

    const own = relay.query(wrapsFor(buyer))[0].content

    await seller.sync()
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    buyer.signer.nip44.decrypt = async (pk: string, text: string) => {
      if (text === own) throw new Error("no answer")

      return decrypt(pk, text)
    }
    await buyer.sync()
    buyer.signer.nip44.decrypt = decrypt
    await both(buyer, seller)
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)
    await cancelFrom(seller, buyer, buyer.thread().orderId)
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")

    return ctx
  }

  it("when the acceptance was opened before the buyer's own order", async () => {
    const {seller, buyer} = await acceptanceFirst()
    const reopened = await reopen(buyer)

    expect(reopened.state()).toBe("PAID")

    await seller.call((m: any, t: any) => m.releaseKey(t))
    await reopened.sync()

    expect(reopened.state()).toBe("RELEASED")
  })

  it("also when an older version kept them, with no number", async () => {
    const {seller, buyer} = await acceptanceFirst()

    buyer.messages.forEach((m: any) => delete m.n)

    const reopened = await reopen(buyer)

    expect(reopened.state()).toBe("PAID")

    // What counts from now on comes after them.
    await seller.call((m: any, t: any) => m.releaseKey(t))
    await reopened.sync()

    expect([...buyer.messages.values()].flatMap((m: any) => m.n ?? [])).toEqual([1])
    expect((await reopen(reopened)).state()).toBe("RELEASED")
  })

  it("when two tabs count at the same time and disagree", async () => {
    const {relay, seller, buyer, listing} = await start({reviews: false})
    const {invoice, preimage} = await realBill()

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    await both(buyer, seller)

    // The same person, device and kept messages in a second tab.
    const tab = await makeParty(relay, buyer, {reviews: false})

    await tab.sync()

    expect(tab.state()).toBe("AWAITING_PAYMENT")

    const before = relay.events.length

    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await buyer.sync()

    expect(buyer.state()).toBe("PAID")

    // The second tab hears of the seller's cancellation first, and of the payment after it.
    const proof = relay.events.splice(before)

    await cancelFrom(seller, buyer, buyer.thread().orderId)
    await tab.sync()
    relay.events.push(...proof)
    await tab.sync()

    expect(tab.state()).toBe("CANCELLED")

    const places = [...buyer.messages.values()].map((m: any) => m.n)

    expect(new Set(places).size).toBe(places.length)
    expect((await reopen(buyer)).state()).toBe("PAID")
  })
})

describe("while the kept messages can't be read or opened", () => {
  // A buyer who paid. The seller then had its first bill deleted and sent another one.
  const secondBill = async () => {
    const ctx = await start()
    const {relay, seller, buyer} = ctx
    const {invoice, preimage} = await toPaid(ctx)
    const first = buyer.messages.get(
      [...buyer.messages.values()].find((m: any) => m.n === 5)!.id,
    ).wrap
    const second = await realBill()

    relay.events = relay.events.filter(e => e.id !== first.id)
    await billFrom(seller, buyer, buyer.thread().orderId, second.invoice)
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")

    return {...ctx, first, invoice, preimage, second}
  }

  // The buyer's app opened again, with a storage or a login that fails.
  const openWith = async (buyer: any, {getAll, decrypt}: any) => {
    tick()

    const again = await makeParty(buyer.relay, buyer)
    const kept = messageStore(buyer.messages)

    if (decrypt) again.signer.nip44.decrypt = decrypt(again.signer.nip44.decrypt)

    await again.mod.connectOrderChannel(
      buyer.relay.publish,
      async (f: any[]) => buyer.relay.query(f),
      again.signer,
      {messages: {...kept, getAll: getAll ? getAll(kept.getAll) : kept.getAll}},
    )

    return again
  }

  it("nothing counts until a later load reads them", async () => {
    const {buyer, invoice} = await secondBill()
    const reopened = await openWith(buyer, {
      getAll: (read: any) => vi.fn(read).mockRejectedValueOnce(new Error("no database")),
    })

    expect(keptStatus(reopened)).toBe("reading")

    await reopened.sync()

    expect(keptStatus(reopened)).toBe("unreadable")
    expect(reopened.thread()).toBeUndefined()

    await reopened.sync()

    expect(keptStatus(reopened)).toBe("read")
    expect(reopened.state()).toBe("PAID")
    expect(billOf(reopened)).toBe(invoice)
  })

  it("a read that never ends counts as failed after 10 seconds, until it answers", async () => {
    const {buyer, invoice} = await secondBill()
    const fake = (...toFake: any[]) => {
      const now = Date.now()

      vi.useRealTimers()
      vi.useFakeTimers({toFake, now})
    }

    for (const answers of [true, false]) {
      let answer = () => {}
      const reopened = await openWith(buyer, {
        getAll: (read: any) => () => new Promise(resolve => (answer = () => resolve(read()))),
      })

      fake("Date", "setTimeout")

      const load = reopened.sync()

      await vi.advanceTimersByTimeAsync(9_000)

      expect(keptStatus(reopened)).toBe("reading")

      await vi.advanceTimersByTimeAsync(1_000)
      await load

      expect(keptStatus(reopened)).toBe("unreadable")
      expect(reopened.thread()).toBeUndefined()

      if (answers) answer()
      else reopened.mod.goOnWithoutKept()

      // Not waited for a second time.
      const next = reopened.sync()

      await vi.advanceTimersByTimeAsync(0)
      await next

      expect(keptStatus(reopened)).toBe(answers ? "read" : "without")
      expect(billOf(reopened) === invoice).toBe(answers)

      fake("Date")
    }
  })

  it("the user can go on without them, in a browser that never saves anything", async () => {
    const {relay, seller, buyer, listing} = await start({reviews: false})
    const never = async () => {
      throw new Error("no database")
    }

    await buyer.mod.connectOrderChannel(
      relay.publish,
      async (f: any[]) => relay.query(f),
      buyer.signer,
      {messages: {getAll: never, append: never}},
    )
    await buyer.call((m: any) => m.proposeOrder(listing))

    for (let i = 0; i < 4; i++) await both(buyer, seller)

    expect(keptStatus(buyer)).toBe("unreadable")
    expect(buyer.thread()).toBeUndefined()

    buyer.mod.goOnWithoutKept()
    await both(buyer, seller)

    expect(keptStatus(buyer)).toBe("without")
    expect(buyer.state()).toBe("PROPOSED")

    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)

    expect(buyer.state()).toBe("ACCEPTED")
  })

  it("nothing counts when the login leaves one unanswered, and it is asked 3 times in all", async () => {
    const {buyer, first, invoice} = await secondBill()
    let asked = 0
    const decrypt = (answer: any) => async (pk: string, text: string) => {
      if (text !== first.content) return answer(pk, text)

      asked++
      throw new Error("no answer")
    }
    const reopened = await openWith(buyer, {decrypt})

    for (const status of ["reading", "reading", "unopened", "unopened"]) {
      await reopened.sync()

      expect(keptStatus(reopened)).toBe(status)
      expect(reopened.thread()).toBeUndefined()
    }

    expect(asked).toBe(3)

    // Going on without it is the user's choice; the next time the app opens, the message counts again.
    reopened.mod.goOnWithoutKept()
    await reopened.sync()

    expect(keptStatus(reopened)).toBe("without")
    expect(reopened.thread()).toBeDefined()

    const answered = await reopen(reopened)

    expect(keptStatus(answered)).toBe("read")
    expect(answered.state()).toBe("PAID")
    expect(billOf(answered)).toBe(invoice)
  })

  it("they run together once the login opened the last one", async () => {
    const {buyer, first, invoice} = await secondBill()
    let missed = 0
    const reopened = await openWith(buyer, {
      decrypt: (answer: any) => async (pk: string, text: string) => {
        if (text === first.content && missed++ < 2) throw new Error("no answer")

        return answer(pk, text)
      },
    })

    await reopened.sync()
    await reopened.sync()

    expect(reopened.thread()).toBeUndefined()

    await reopened.sync()

    expect(reopened.state()).toBe("PAID")
    expect(billOf(reopened)).toBe(invoice)
  })
})

describe("an order this device paid", () => {
  const secretsOf = (party: any) =>
    JSON.parse(party.storage.get("nenya-order-secrets"))[party.thread().orderId]

  const forgetSecret = (party: any, ...names: string[]) => {
    const all = JSON.parse(party.storage.get("nenya-order-secrets"))

    for (const name of names) delete all[party.thread().orderId][name]

    party.storage.set("nenya-order-secrets", JSON.stringify(all))
  }

  const paidFlags = (party: any) =>
    party.call((m: any, t: any) => ({here: m.paidHere(t), other: m.paidOtherBill(t)}))

  // The messages a device without a place for them has lost: those of a kind this person was sent.
  const lose = (party: any, gone: (rumor: any) => boolean) => {
    const ids = [...party.messages.values()].filter(gone).map((m: any) => m.id)

    party.relay.events = party.relay.events.filter((e: any) => !ids.includes(e.id))
    party.messages.clear()
  }

  it("shows no code for another bill, and takes no second payment", async () => {
    // With the paid bill noted, and as an older version left the order: without the note.
    for (const noted of [true, false]) {
      const ctx = await start()
      const {seller, buyer} = ctx
      const {invoice, preimage} = await toPaid(ctx)

      expect(secretsOf(buyer).paidBill).toBe(invoice)
      expect(await paidFlags(buyer)).toEqual({here: true, other: false})

      if (!noted) forgetSecret(buyer, "paidBill")

      const second = await realBill()

      lose(buyer, (m: any) => m.n === 5)
      await billFrom(seller, buyer, buyer.thread().orderId, second.invoice)

      const reopened = await reopen(buyer)

      expect(reopened.state()).toBe("AWAITING_PAYMENT")
      expect(billOf(reopened)).toBe(second.invoice)
      expect(await paidFlags(reopened)).toEqual({here: true, other: true})

      const count = ctx.relay.events.length

      for (const proof of ["", second.preimage]) {
        expect(await reopened.call((m: any, t: any) => m.payAndProve(t, proof))).toEqual({
          sent: false,
          words: PAY_WORDS.paidOther,
        })
      }

      expect(ctx.relay.events.length).toBe(count)
      expect(secretsOf(reopened).paidPreimageHex).toBe(preimage)
    }
  })

  // One tab counts the first bill. It is gone when the other tab loads, which counts the second.
  const toTwoBills = async (ctx: any) => {
    const {relay, seller, buyer} = ctx

    await toCommitted(ctx)

    const tab = await makeParty(relay, buyer)

    await tab.sync()

    const {orderId} = buyer.thread()
    const [first, second] = [await realBill(), await realBill()]
    const before = [...relay.events]

    await billFrom(seller, buyer, orderId, first.invoice)
    await buyer.sync()
    relay.events = before
    await billFrom(seller, buyer, orderId, second.invoice)
    tick()
    await tab.sync()

    expect(billOf(buyer)).toBe(first.invoice)
    expect(billOf(tab)).toBe(second.invoice)

    return {tab, second}
  }

  it("keeps the bill it paid after a reload, also when another tab counted another one before", async () => {
    // With the paid bill noted, and with the buyer's own proof alone.
    for (const noted of [true, false]) {
      const ctx = await start()
      const {tab, second} = await toTwoBills(ctx)

      await tab.call((m: any, t: any) => m.payAndProve(t, second.preimage))
      tick()
      await tab.sync()

      expect(tab.state()).toBe("PAID")
      if (!noted) forgetSecret(ctx.buyer, "paidBill", "paidPreimageHex")

      const reopened = await reopen(ctx.buyer)

      expect(reopened.state()).toBe("PAID")
      expect(billOf(reopened)).toBe(second.invoice)
    }
  })

  it("keeps the bill it paid also while the proof still waits for a relay", async () => {
    const ctx = await start()
    const {tab, second} = await toTwoBills(ctx)

    ctx.relay.refuse = () => true
    await tab.call((m: any, t: any) => m.payAndProve(t, second.preimage))

    const reopened = await reopen(ctx.buyer)

    expect(reopened.state()).toBe("AWAITING_PAYMENT")
    expect(await paidFlags(reopened)).toEqual({here: true, other: false})

    ctx.relay.refuse = () => false
    tick()
    await reopened.sync()
    await reopened.sync()
    expect(reopened.state()).toBe("PAID")
  })

  it("says that it was paid when its bill was lost and no other came", async () => {
    const ctx = await start()
    const {buyer} = ctx
    const lost = (party: any) => party.call((m: any, t: any) => m.paidAndLost(t))

    await toPaid(ctx)

    expect(await lost(buyer)).toBe(false)

    lose(buyer, (m: any) => m.n === 5)

    const reopened = await reopen(buyer)

    expect(reopened.state()).toBe("COMMITTED")
    expect(await lost(reopened)).toBe(true)
  })

  it("takes the proof again when only the proof was lost", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {preimage} = await toPaid(ctx)

    lose(buyer, (m: any) => m.n === 6)

    const reopened = await reopen(buyer)

    expect(reopened.state()).toBe("AWAITING_PAYMENT")
    expect(await paidFlags(reopened)).toEqual({here: true, other: false})

    await reopened.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(reopened, seller)

    expect(reopened.state()).toBe("PAID")
  })

  it("is noted when the proof goes out, also when the login never opens the user's own copy", async () => {
    const ctx = await start()
    const {relay, buyer} = ctx
    const {invoice, preimage} = await toBill(ctx)
    const before = new Set(relay.events)
    const answer = buyer.signer.nip44.decrypt

    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))

    const own = relay.query(wrapsFor(buyer)).find(e => !before.has(e))

    buyer.signer.nip44.decrypt = async (pk: string, text: string) => {
      if (text === own.content) throw new Error("no answer")

      return answer(pk, text)
    }

    for (let i = 0; i < 4; i++) await buyer.sync()

    expect(buyer.state()).toBe("AWAITING_PAYMENT")
    expect(secretsOf(buyer).paidBill).toBe(invoice)
    expect(await paidFlags(buyer)).toEqual({here: true, other: false})
  })

  it("is noted also when the seller sent the same proof as a practice payment", async () => {
    // Noted when the proof goes out, and when the app reads it back. The bill has no review permission,
    // which would show by itself that it is a real one.
    for (const noted of [true, false]) {
      const ctx = await start({reviews: false})
      const {seller, buyer} = ctx
      const {invoice, preimage} = await toBill(ctx)
      const {orderId} = buyer.thread()
      const practice = JSON.stringify({lnsim: 1, payee: "provider", invoice, preimageHex: preimage})

      await sealAs(seller, nenya.buildChat(envelope(seller, buyer, practice), orderId), buyer.pk)
      await both(buyer, seller)
      await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))

      expect(secretsOf(buyer).paidBill).toBe(invoice)
      if (!noted) forgetSecret(buyer, "paidBill")

      await both(buyer, seller)

      expect(buyer.state()).toBe("PAID")
      expect(await paidFlags(buyer)).toEqual({here: true, other: false})
    }
  })

  it("is not one whose proof was mistyped", async () => {
    const ctx = await start()
    const {seller, buyer} = ctx
    const {preimage} = await toBill(ctx)

    await buyer.call((m: any, t: any) => m.payAndProve(t, "ab".repeat(32)))
    await both(buyer, seller)

    expect(buyer.state()).toBe("AWAITING_PAYMENT")
    expect(await paidFlags(buyer)).toEqual({here: false, other: false})
    expect(await paidFlags(await reopen(buyer))).toEqual({here: false, other: false})

    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")
    expect(await paidFlags(buyer)).toEqual({here: true, other: false})
  })

  it("is not one with a practice payment", async () => {
    const ctx = await start()
    const {seller, buyer, listing} = ctx

    await buyer.call((m: any) => m.proposeOrder(listing))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    await both(buyer, seller)
    await seller.call((m: any, t: any) => m.sendBill(t))
    await both(buyer, seller)
    await buyer.call((m: any, t: any) => m.payAndProve(t))
    await both(buyer, seller)

    expect(buyer.state()).toBe("PAID")
    expect(await paidFlags(buyer)).toEqual({here: false, other: false})
    expect(await paidFlags(await reopen(buyer))).toEqual({here: false, other: false})
  })
})

describe("two accounts on one device", () => {
  // One copy of the app and one localStorage, and a database for each account.
  const device = async () => {
    const relay = new FakeRelay()
    const {mod, enter} = await makeParty(relay)
    const account = () => {
      const sk = generateSecretKey()
      const messages = new Map<string, any>()
      const me = {
        relay,
        sk,
        pk: getPublicKey(sk),
        signer: new Nip01Signer(hex(sk)),
        messages,
        use: () =>
          mod.connectOrderChannel(relay.publish, async (f: any[]) => relay.query(f), me.signer, {
            reviews: true,
            messages: messageStore(messages),
          }),
        thread: () => [...(get(mod.orderThreads as any) as Map<string, any>).values()][0],
        state: () => me.thread()?.order?.state,
        sync: async () => {
          await me.use()
          await mod.processWraps(relay.query(wrapsFor(me)))
        },
        call: async (fn: any) => {
          await me.sync()

          return fn(mod, me.thread())
        },
      }

      return me
    }

    enter()

    return {relay, mod, seller: account(), buyer: account()}
  }

  it("each keep their own side of a trade between them", async () => {
    const {relay, mod, seller, buyer} = await device()
    const listing = await makeListing(seller)
    const {invoice, preimage} = await realBill()

    await buyer.call((m: any) => m.proposeOrder(listing))
    tick()
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    tick()
    // A device that did not see the acceptance before waits one more load to confirm.
    await buyer.sync()
    await mod.processWraps([])
    tick()
    await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
    tick()
    await seller.call((m: any, t: any) => m.sendBill(t, invoice))
    tick()
    await buyer.call((m: any, t: any) => m.payAndProve(t, preimage))
    tick()
    await seller.call((m: any, t: any) => m.releaseKey(t))
    tick()
    await seller.sync()
    await buyer.sync()

    relay.events = []

    for (const [me, role] of [
      [buyer, "buyer"],
      [seller, "seller"],
      [buyer, "buyer"],
    ] as any[]) {
      expect(me.messages.size).toBeGreaterThan(0)
      expect([...me.messages.values()].every((m: any) => m.wrap.tags[0][1] === me.pk)).toBe(true)

      await me.sync()

      expect(me.state()).toBe("RELEASED")
      expect(mod.reviewStatus(me.thread())).toMatchObject({role, show: "review"})
    }
  })

  it("lose nothing to each other when the account changes while messages are being read", async () => {
    const {relay, mod, seller, buyer} = await device()
    const listing = await makeListing(seller)

    await buyer.call((m: any) => m.proposeOrder(listing))
    tick()

    // The buyer's login app takes its time, and the user changes to the seller's account.
    const decrypt = buyer.signer.nip44.decrypt
    let answer = () => {}

    buyer.signer.nip44.decrypt = async (pk: string, message: string) => {
      await new Promise<void>(resolve => (answer = resolve))

      return decrypt(pk, message)
    }

    await buyer.use()

    const slow = mod.processWraps(relay.query(wrapsFor(buyer)))

    await new Promise(resolve => setTimeout(resolve, 0))
    await seller.use()
    buyer.signer.nip44.decrypt = decrypt
    answer()
    await slow
    await seller.sync()

    expect(seller.thread().providerKey).toBe(seller.pk)
    expect(buyer.messages.size).toBe(0)

    await mod.acceptOrder(seller.thread())
    await seller.sync()

    expect([...seller.messages.values()].every((m: any) => m.wrap.tags[0][1] === seller.pk)).toBe(
      true,
    )
    expect(seller.messages.size).toBe(2)

    await buyer.sync()

    expect(buyer.state()).toBe("ACCEPTED")
    expect(buyer.messages.size).toBeGreaterThan(1)
  })
})
