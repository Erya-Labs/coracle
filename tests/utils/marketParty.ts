import {vi} from "vitest"
import * as nenya from "nenya"
import {get} from "svelte/store"
import {readFileSync} from "node:fs"
import {createHash} from "node:crypto"
import {join} from "node:path"
import {finalizeEvent, generateSecretKey, getPublicKey, verifyEvent} from "nostr-tools/pure"
import {decrypt, encrypt, getConversationKey} from "nostr-tools/nip44"
import {Nip01Signer} from "@welshman/signer"

// Two people trading in one test: a relay in memory, and each party with its own copy
// of the order module, its own signer and its own localStorage.

const matches = (e: any, f: any) => {
  if (f.ids && !f.ids.includes(e.id)) return false
  if (f.kinds && !f.kinds.includes(e.kind)) return false
  if (f.authors && !f.authors.includes(e.pubkey)) return false
  for (const key of Object.keys(f).filter(k => k.startsWith("#"))) {
    const name = key.slice(1)

    if (!e.tags.some((t: string[]) => t[0] === name && f[key].includes(t[1]))) return false
  }

  return true
}

// Refuses any message over its size limit, as a real relay does.
export class FakeRelay {
  events: any[] = []

  constructor(public maxMessage = Infinity) {}

  refuse = (e: any) => false

  // Takes the message, but its answer never arrives.
  lose = (e: any) => false

  publish = async (e: any) => {
    if (this.refuse(e)) return {ok: false}
    if (JSON.stringify(["EVENT", e]).length > this.maxMessage) return {ok: false}
    if (!verifyEvent(e)) throw new Error(`relay: bad signature on kind ${e.kind}`)
    if (!this.events.find(x => x.id === e.id)) this.events.push(e)

    return {ok: !this.lose(e)}
  }

  query = (filters: any[]) => this.events.filter(e => filters.some(f => matches(e, f)))
}

// The app's own files only: with no file host reachable, a locked file falls back to the relay.
export const stubFetch = () =>
  vi.stubGlobal(
    "fetch",
    async (url: string) => new Response(readFileSync(join(process.cwd(), "public", url))),
  )

// A Blossom file host in memory (BUD-01 GET /<sha256>, BUD-02 PUT /upload), next to the app's
// own files. It checks the upload's authorisation event as a real host does.
export const fileHost = {
  blobs: new Map<string, Uint8Array>(),
  down: false,
  uploads: [] as any[],
  gets: [] as string[],
}

export const stubFetchWithFileHost = () => {
  fileHost.blobs.clear()
  fileHost.uploads = []
  fileHost.gets = []
  fileHost.down = false

  vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
    if (!url.startsWith("https://")) {
      return new Response(readFileSync(join(process.cwd(), "public", url)))
    }

    if (fileHost.down) throw new TypeError("Failed to fetch")

    if (init.method === "PUT" && url.endsWith("/upload")) {
      const bytes = new Uint8Array(init.body)
      const x = createHash("sha256").update(bytes).digest("hex")
      const auth = JSON.parse(atob(String(init.headers.Authorization).replace(/^Nostr /, "")))
      const tag = (name: string) => auth.tags.find((t: string[]) => t[0] === name)?.[1]

      if (!verifyEvent(auth) || auth.kind !== 24242 || tag("t") !== "upload" || tag("x") !== x) {
        return new Response("bad authorization", {status: 401})
      }

      fileHost.blobs.set(x, bytes)
      fileHost.uploads.push(auth)

      const base = url.replace(/\/upload$/, "")

      return new Response(
        JSON.stringify({url: `${base}/${x}.bin`, sha256: x, size: bytes.length}),
        {status: 201},
      )
    }

    fileHost.gets.push(url)

    const blob = fileHost.blobs.get(url.split("/").pop()!.replace(/\..*$/, ""))

    return blob ? new Response(blob) : new Response("not found", {status: 404})
  })
}

export const tick = (seconds = 60) => vi.setSystemTime(Date.now() + seconds * 1000)

// Where an account's counted order messages are kept. Like the browser's database, it answers in the
// order of the ids, not in the order the messages came, and numbers each message when it is first added.
export const messageStore = (messages: Map<string, any>) => ({
  getAll: async () => [...messages.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
  append: async (kept: any[]) => {
    let last = Math.max(0, ...[...messages.values()].map(m => m.n ?? 0))

    for (const m of kept.filter(m => !messages.has(m.id))) {
      messages.set(m.id, {...structuredClone(m), n: ++last})
    }
  },
})

// Pass an earlier party to reopen the app as that person: the same key and the same device, which
// is its localStorage and the places its counted order messages and its listings are kept. Pass only a key and an
// empty storage for a new device. With reviews off, the seller's acceptance offers no review values
// and the buyer sends no confirmation, so the order channel carries only the trade's own messages.
// Pass `events` for an app with an event store: like the real one, it holds every message the app
// publishes, also when no relay takes it.
export const makeParty = async (
  relay: FakeRelay,
  keep?: {
    sk: Uint8Array
    storage: Map<string, string>
    messages?: Map<string, any>
    listings?: Map<string, any>
    events?: Map<string, any>
  },
  {reviews = true}: {reviews?: boolean} = {},
) => {
  const sk = keep?.sk ?? generateSecretKey()
  const pk = getPublicKey(sk)
  const storage = keep?.storage ?? new Map<string, string>()
  const messages = keep?.messages ?? new Map<string, any>()
  const listings = keep?.listings ?? new Map<string, any>()
  const events = keep?.events
  const publish = (e: any) => {
    events?.set(e.id, e)

    return relay.publish(e)
  }
  const enter = () =>
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    })

  vi.resetModules()
  enter()

  const mod: any = await import("src/domain/marketOrder")
  const signer = new Nip01Signer(Buffer.from(sk).toString("hex"))

  await mod.connectOrderChannel(publish, async (f: any[]) => relay.query(f), signer, {
    reviews,
    messages: messageStore(messages),
    listings: messageStore(listings),
  })

  const thread = () => [...get(mod.orderThreads as any).values()][0] as any

  return {
    sk,
    pk,
    storage,
    messages,
    listings,
    events,
    relay,
    signer,
    mod,
    enter,
    thread,
    state: () => thread()?.order?.state,
    sync: async () => {
      enter()
      const held = [...(events?.values() ?? [])].filter(
        e => e.kind === 1059 && e.tags.some((t: string[]) => t[0] === "p" && t[1] === pk),
      )

      await mod.processWraps([...relay.query([{kinds: [1059], "#p": [pk]}]), ...held])
    },
    call: async (fn: (m: any, t: any) => any) => {
      enter()
      return fn(mod, thread())
    },
  }
}

// The storage of another device of the same seller, which has the key of the order's locked file and
// nothing else of the order.
export const withKeyOf = (party: any) => {
  const {orderId} = party.thread()
  const {unsent, bill, pretendBill, ...lock} = JSON.parse(party.storage.get("nenya-order-secrets"))[
    orderId
  ]

  return new Map([["nenya-order-secrets", JSON.stringify({[orderId]: lock})]])
}

export const makeListing = async (seller: any) => {
  const market: any = await import("src/domain/market")
  const {template, error} = market.makeMarketOffer({
    pubkey: seller.pk,
    title: "Lighthouse",
    summary: "",
    priceSats: 21,
  })

  if (error) throw new Error(error)

  const signed = finalizeEvent(template, seller.sk)
  const read = market.readListing(signed)

  if (!read.ok) throw new Error(read.reason)

  await seller.relay.publish(signed)

  return read.listing
}

// A message the app would never send, sealed by this party as any other client could: to the other
// person, and to the party itself when it keeps its own copy.
export const sealAs = async (party: any, built: any, to: string, {own = false} = {}) => {
  if (!built.ok) throw new Error(`${built.reason} ${built.detail}`)

  party.enter()

  const sealed = await new Promise<any>(resolve =>
    nenya.sealAsync(
      built.event,
      to,
      party.mod.makeAsyncSigner(party.signer),
      resolve,
      party.mod.makeEnvironment(),
    ),
  )

  if (!sealed.ok) throw new Error(`seal refused: ${sealed.reason}`)

  await party.relay.publish(JSON.parse(sealed.toRecipient.json))

  if (own) await party.relay.publish(JSON.parse(sealed.toSelf.json))
}

// The same message in a gift wrap made by hand: its sender keeps the throwaway key, and can add
// tags to it. Opened here with the key of the person it is for.
export const rewrap = (wrap: any, to: {sk: Uint8Array; pk: string}, tags: string[][] = []) => {
  const seal = decrypt(wrap.content, getConversationKey(to.sk, wrap.pubkey))
  const sk = generateSecretKey()
  const event = finalizeEvent(
    {
      kind: 1059,
      created_at: wrap.created_at,
      tags: [["p", to.pk], ...tags],
      content: encrypt(seal, getConversationKey(sk, to.pk)),
    },
    sk,
  )

  return {event: JSON.parse(JSON.stringify(event)), sk}
}
