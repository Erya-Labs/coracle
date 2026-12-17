import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {finalizeEvent, generateSecretKey, getEventHash, getPublicKey} from "nostr-tools/pure"
import {encrypt, getConversationKey} from "nostr-tools/nip44"
import {FakeRelay, makeListing, makeParty, stubFetch, tick} from "../../utils/marketParty"

// Anyone can send the user thousands of private messages. My Orders asks for news every 3 seconds, so the
// list of when each message was first seen must not be read again for each of them.

const FIRST_SEEN = "nenya-first-seen"

const now = () => Math.floor(Date.now() / 1000)

const privateMessage = (to: string, tags: string[][] = []) => {
  const sk = generateSecretKey()
  const wrapSk = generateSecretKey()
  const rumor: any = {
    kind: 14,
    created_at: now(),
    tags: [["p", to], ...tags],
    content: "hi",
    pubkey: getPublicKey(sk),
  }

  rumor.id = getEventHash(rumor)

  const seal = finalizeEvent(
    {
      kind: 13,
      created_at: now(),
      tags: [],
      content: encrypt(JSON.stringify(rumor), getConversationKey(sk, to)),
    },
    sk,
  )
  const wrap = {
    kind: 1059,
    created_at: now(),
    tags: [["p", to]],
    content: encrypt(JSON.stringify(seal), getConversationKey(wrapSk, to)),
  }

  return JSON.parse(JSON.stringify(finalizeEvent(wrap, wrapSk)))
}

// Counts how often the list is read and written while something runs.
const countUses = async (party: any, work: () => Promise<unknown>) => {
  const {storage} = party
  const uses = {get: 0, set: 0}
  const {get, set} = storage

  storage.get = (k: string) => {
    if (k === FIRST_SEEN) uses.get++

    return get.call(storage, k)
  }
  storage.set = (k: string, v: string) => {
    if (k === FIRST_SEEN) uses.set++

    return set.call(storage, k, v)
  }

  await work()
  Object.assign(storage, {get, set})

  return uses
}

const start = async () => {
  const relay = new FakeRelay()
  const seller = await makeParty(relay, undefined, {reviews: false})
  const buyer = await makeParty(relay, undefined, {reviews: false})

  await buyer.call(async (m: any) => m.proposeOrder(await makeListing(seller)))
  tick()

  return {relay, seller, buyer}
}

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"], now: Date.UTC(2026, 10, 5, 12)})
  stubFetch()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("many private messages", () => {
  it("that name orders nobody knows cost a few reads of the list, not some for each message", async () => {
    const {relay, seller} = await start()

    for (let i = 0; i < 60; i++) {
      relay.events.push(
        privateMessage(seller.pk, [["order", Buffer.from(generateSecretKey()).toString("hex")]]),
      )
    }

    const first = await countUses(seller, seller.sync)

    expect(seller.state()).toBe("PROPOSED")
    // Nor do they fill the device: the times are saved only for orders that have a card.
    expect(first.set).toBe(1)
    expect(Object.keys(JSON.parse(seller.storage.get(FIRST_SEEN)!))).toEqual([
      seller.thread().proposal.idHex,
    ])

    tick(3)

    const later = await countUses(seller, seller.sync)

    expect(later.get).toBeLessThan(10)
    expect(later.set).toBe(0)
  })

  it("that name no order are not noted at all", async () => {
    const {relay, seller} = await start()

    await seller.sync()
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await seller.sync()

    const before = seller.storage.get(FIRST_SEEN)

    expect(before).toContain(seller.thread().proposal.idHex)

    for (let i = 0; i < 20; i++) relay.events.push(privateMessage(seller.pk))

    tick(3)
    await seller.sync()

    expect(seller.storage.get(FIRST_SEEN)).toBe(before)
  })

  it("are judged by the time another window saw them first", async () => {
    const {relay, seller} = await start()
    const second = await makeParty(relay, seller, {reviews: false})

    await seller.sync()
    await seller.call((m: any, t: any) => m.acceptOrder(t))
    await seller.sync()

    const noted = JSON.parse(seller.storage.get(FIRST_SEEN)!)

    expect(Object.keys(noted)).toContain(seller.thread().proposal.idHex)
    tick(3600)
    await second.sync()
    expect(JSON.parse(seller.storage.get(FIRST_SEEN)!)).toEqual(noted)

    // Each window notes what the other one wrote meanwhile, and keeps it.
    await second.call((m: any, t: any) => m.commitFile(t, new Uint8Array(64), "image/gif"))
    await second.sync()
    tick(3600)

    const all = JSON.parse(seller.storage.get(FIRST_SEEN)!)

    await seller.sync()
    expect(Object.keys(all).length).toBeGreaterThan(Object.keys(noted).length)
    expect(JSON.parse(seller.storage.get(FIRST_SEEN)!)).toEqual(all)
  })

  it("count all the same when the browser's storage is full", async () => {
    const {seller} = await start()
    const {storage} = seller
    const {set} = storage

    storage.set = (k: string, v: string) => {
      if (k === FIRST_SEEN) throw new Error("QuotaExceededError")

      return set.call(storage, k, v)
    }

    await seller.sync()
    expect((await seller.call((m: any, t: any) => m.acceptOrder(t))).sent).toBe(true)
    tick()
    await seller.sync()
    expect(seller.state()).toBe("ACCEPTED")
    expect(storage.has(FIRST_SEEN)).toBe(false)

    // With room again, the next save has them too.
    storage.set = set
    await seller.call((m: any, t: any) => m.commitFile(t, new Uint8Array(64), "image/gif"))

    const {proposal, acceptance} = seller.thread()

    expect(Object.keys(JSON.parse(storage.get(FIRST_SEEN)!))).toEqual(
      expect.arrayContaining([proposal.idHex, acceptance.idHex]),
    )
  })
})
