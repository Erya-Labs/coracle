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

const toPaid = async ({seller, buyer, listing}: any) => {
  const {invoice, preimage} = await realBill()

  await buyer.call((m: any) => m.proposeOrder(listing))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.acceptOrder(t))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.commitFile(t, PNG, "image/png"))
  await both(buyer, seller)
  await seller.call((m: any, t: any) => m.sendBill(t, invoice))
  await both(buyer, seller)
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

    const envelope = (from: any, to: any, content = "") =>
      new nenya.JsRumorEnvelope(from.pk, String(Math.floor(Date.now() / 1000)), [[to.pk]], content)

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

  it("is read and kept on a later load when the device failed to", async () => {
    const ctx = await start({reviews: false})
    const {relay, seller, buyer, listing} = ctx
    const {getAll, bulkPut} = messageStore(buyer.messages)
    const messages = {getAll: vi.fn(getAll), bulkPut: vi.fn(bulkPut)}

    messages.getAll.mockRejectedValueOnce(new Error("no database"))
    messages.bulkPut.mockRejectedValueOnce(new Error("no room"))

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

    await both(buyer, seller)

    expect(messages.getAll).toHaveBeenCalledTimes(2)
    expect(buyer.messages.size).toBe(1)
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
