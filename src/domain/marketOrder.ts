import * as nenya from "nenya"
import {sleep} from "@welshman/lib"
import type {ISigner} from "@welshman/signer"
import {schnorr} from "@noble/curves/secp256k1"
import {finalizeEvent, generateSecretKey, getPublicKey} from "nostr-tools/pure"
import {decrypt, encrypt, getConversationKey} from "nostr-tools/nip44"
import {npubEncode} from "nostr-tools/nip19"
import {writable} from "svelte/store"
import {billWriter, expiryOf, paymentHashOf} from "src/util/bolt11.js"
import {stripMetadata} from "src/util/stripMetadata"
import {done, failed, reasonCode, sizeWords} from "src/domain/orderSteps"
import type {Shown} from "src/domain/orderSteps"
import {
  REVIEW_KIND,
  dropQueued,
  eventJson,
  lastVersion,
  later,
  myReview,
  myReviews,
  noteVersion,
  ownReview,
  queueAnonymous,
  queuedFor,
  reviewQueue,
  reviewSummary,
  reviewTransport,
  saveMyReview,
} from "src/domain/marketReview"
import {
  BILL_RAN_OUT,
  FEE_WORDS,
  FILE_WORDS,
  KEY_WORDS,
  LOCKED_FOR_OTHER,
  LOGOUT_WORDS,
  NOT_TAKEN,
  PAY_WORDS,
  TOO_LATE,
  UNSENT_WORDS,
  changedBeforeAccept,
  fileTypeWord,
  lockedFileWords,
  otherFileLocked,
  typeAndSize,
} from "src/domain/marketLabels"
import {REVIEW_REASONS, REVIEW_WORDS} from "src/domain/reviewLabels"
import type {ReviewReason} from "src/domain/reviewLabels"

// The whole private side of a trade: proposal, acceptance, bills, payment proofs,
// commitment, release, delivery checks. Every rule is the nenya library's; this file
// only moves its results around. Ported from the stage-1 demo page's trade flow.
//
// The signer is the logged-in session's, of any kind, as long as it supports nip44:
// nenya's sealAsync/openAsync drive the sealed channel through its promises, so an
// extension, a signer app and the dev test signer work alike. Remaining PoC shortcuts: the
// default bill is pretend (real BOLT-11, genuine preimage, nothing actually paid)
// unless the seller pastes a real invoice; the payment voucher rides the relay. The encrypted
// file goes to a Blossom file host, and a small one may ride the relay when no host takes it.

const HEX = Array.from({length: 256}, (_, i) => i.toString(16).padStart(2, "0"))

// In pieces with a lookup table: a 25 MB delivery must not become 25 million small strings at
// once on a phone.
const hex = (bytes: Uint8Array) => {
  let out = ""

  for (let at = 0; at < bytes.length; at += 0x10000) {
    const end = Math.min(at + 0x10000, bytes.length)
    const part = new Array(end - at)

    for (let i = at; i < end; i++) part[i - at] = HEX[bytes[i]]

    out += part.join("")
  }

  return out
}

const unhex = (s: string) => Uint8Array.from(s.match(/../g)!.map(h => parseInt(h, 16)))

const b64 = (bytes: Uint8Array) => {
  let s = ""

  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }

  return btoa(s)
}

const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))

const sha256 = async (bytes: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))

const clock = () => Math.floor(Date.now() / 1000)

// A replayed message is judged at the moment this device first saw it, not at the moment of
// the reload: otherwise a bill or an acceptance that was fine when it arrived is refused for
// being old, and the whole order falls apart on reload.
let judgedAt: number | null = null

const FIRST_SEEN_KEY = "nenya-first-seen"

// The list as it was last read or written here. It can be long, so it is parsed again only when another
// window changed it.
let savedText: string | null = null
let savedTimes: Record<string, number> = {}

// Every message this window saw. Anyone can send thousands that name orders nobody knows, so only those of
// orders that have a card here are saved (keepSeen).
const seenTimes: Record<string, number> = {}

// When this device first saw these messages, which are noted as seen now when it didn't.
const firstSeenAll = (ids: string[], now = clock()) => {
  const text = localStorage.getItem(FIRST_SEEN_KEY)

  if (text !== savedText) {
    try {
      savedTimes = JSON.parse(text || "{}")
    } catch {
      savedTimes = {}
    }

    savedText = text
  }

  for (const id of ids) seenTimes[id] = savedTimes[id] ?? seenTimes[id] ?? now

  return seenTimes
}

const firstSeen = (id: string, now = clock()) => firstSeenAll([id], now)[id]

const saveSeen = (ids: string[], now = clock()) => {
  const seen = firstSeenAll(ids, now)
  const added = ids.filter(id => !savedTimes[id])

  if (added.length === 0) return

  for (const id of added) savedTimes[id] = seen[id]

  try {
    const text = JSON.stringify(savedTimes)

    localStorage.setItem(FIRST_SEEN_KEY, text)
    savedText = text
  } catch {
    // The browser's storage is full. The messages count all the same, and the next save tries again.
  }
}

// --- keys, signer, environment -------------------------------------------------

// The order channel is sealed with nip44 end to end, so the signer must support it.
export const orderChannelCapable = (signer: ISigner | undefined) => Boolean(signer?.nip44)

// Throwaway signers for the wrap layer are minted locally, so these stay synchronous.
const makeSigner = (sk: Uint8Array) => {
  const pk = getPublicKey(sk)

  return new nenya.JsSigner(
    () => pk,
    serialisation => {
      try {
        const [, , created_at, kind, tags, content] = JSON.parse(serialisation)

        return finalizeEvent({kind, created_at, tags, content}, sk).sig
      } catch {
        return null
      }
    },
    (counterparty, plaintext) => {
      try {
        return encrypt(plaintext, getConversationKey(sk, counterparty))
      } catch {
        return null
      }
    },
    (counterparty, payload) => {
      let ck
      try {
        ck = getConversationKey(sk, counterparty)
      } catch {
        return null
      }
      try {
        return new nenya.JsDecryption(true, decrypt(payload, ck))
      } catch {
        return new nenya.JsDecryption(false)
      }
    },
  )
}

// Completes exactly once: with the signer's string, or null when it refused, failed or
// answered with anything else.
const settle = (
  ask: () => Promise<unknown>,
  complete: (value: any) => void,
  wrap = (s: string): any => s,
) =>
  Promise.resolve()
    .then(ask)
    .then(
      value => complete(typeof value === "string" ? wrap(value) : null),
      () => complete(null),
    )

// nenya's async signer: the same four calls in completion form, answered by the session signer.
export const makeAsyncSigner = (signer: ISigner) =>
  new nenya.JsAsyncSigner(
    complete => settle(() => signer.getPubkey(), complete),
    (serialisation, complete) =>
      settle(async () => {
        const [, , created_at, kind, tags, content] = JSON.parse(serialisation)

        return (await signer.sign({kind, created_at, tags, content}))?.sig
      }, complete),
    (counterparty, plaintext, complete) =>
      settle(() => signer.nip44.encrypt(counterparty, plaintext), complete),
    (counterparty, payload, complete) =>
      settle(
        () => signer.nip44.decrypt(counterparty, payload),
        complete,
        plaintext => new nenya.JsDecryption(true, plaintext),
      ),
  )

export const makeEnvironment = () =>
  new nenya.JsEnvironment(
    () => String(judgedAt ?? clock()),
    count => {
      try {
        return hex(crypto.getRandomValues(new Uint8Array(count)))
      } catch {
        return null
      }
    },
    (pubkey, message, signature) => {
      try {
        return schnorr.verify(signature, message, pubkey) ? "VALID" : "INVALID"
      } catch {
        return "INVALID"
      }
    },
    () => {
      try {
        return makeSigner(generateSecretKey())
      } catch {
        return null
      }
    },
  )

// Where the messages that counted for an order are kept, one place for each account. The event
// store and the relays lose messages: they drop old ones, and whoever sealed one can ask for its
// deletion. A message that once counted goes on counting (NENYA-1 §7.1), so every load starts
// from here. `seen` is when this device first saw the message, which is the moment it is judged at.
// `n` is its place among the messages that counted, given by the store when the message is first added
// there; one kept by an older version has none.
type KeptMessage = {id: string; wrap: any; seen: number; n?: number}
type MessageStore = {
  getAll: () => Promise<KeptMessage[]>
  append: (messages: KeptMessage[]) => Promise<void>
}

// A listing as it stood when the user ordered from it, or accepted an order on it. Its author can publish it
// again with any other title, text or price, so it is kept in the same place. An order from an older version of
// the app has only the title.
export type KeptListing = {title: string; summary?: string; content?: string; priceMsat?: string}
type ListingStore = {
  getAll: () => Promise<(KeptListing & {id: string})[]>
  append: (listings: (KeptListing & {id: string})[]) => Promise<void>
}

// How far reading those messages has come. With "unreadable" (the device's storage failed) or
// "unopened" (the login didn't open them all) no order is shown until the user reloads or goes on
// without them.
export const keptOrders = writable<"reading" | "read" | "unreadable" | "unopened" | "without">(
  "reading",
)

// The messages that counted since could not be kept, at least not until the next try.
export const keepFailed = writable(false)

// A read or write that takes longer than this counts as failed until it answers.
const READ_LIMIT = 10_000

let state: any = null
let pending: ISigner | undefined

// Another signer is another person, so the old state and its threads are dropped.
const initState = async (signer: ISigner | undefined) => {
  if (state && state.source === signer) return state

  state = null
  pending = signer
  orderThreads.set(new Map())
  keptOrders.set("reading")
  keepFailed.set(false)

  if (!signer?.nip44) return null

  const pk = await signer.getPubkey().catch(() => null)

  if (!pk || pending !== signer) return null

  const env = makeEnvironment()
  const records = new Map()
  const store = new nenya.JsPaymentRequestStore(
    (orderIdHex: string, payee: string) => records.get(`${orderIdHex}:${payee}`) ?? null,
    (record: any) => records.set(`${record.orderIdHex}:${record.payee}`, record),
    (orderIdHex: string, payee: string) => records.delete(`${orderIdHex}:${payee}`),
  )

  state = {
    pk,
    source: signer,
    signer: makeAsyncSigner(signer),
    env,
    machine: new nenya.JsOrderMachine(env),
    store,
    seenWraps: new Set<string>(),
    opening: new Set<string>(),
    tries: new Map<string, number>(),
    // The messages of the first full load.
    firstLoad: null as Set<string> | null,
    seenRumors: new Set<string>(),
    // The ids of the messages whose first-seen times are not saved, by order.
    unsavedSeen: new Map<string, string[]>(),
    // The practice payments whose secret fits the bill they name, by message id.
    fitting: new Set<string>(),
    // The bill the user's own payment proof paid, by order, when this device has no note of it.
    proven: new Map<string, string>(),
    messages: {getAll: async () => [], append: async () => {}} as MessageStore,
    listings: new Map<string, KeptListing>(),
    listingStore: null as ListingStore | null,
    // The messages that counted before: the read of them from `messages` and whether it took too
    // long, those still to be opened, how many loads tried to, and those opened.
    read: null as Promise<KeptMessage[] | null> | null,
    readLate: false,
    unopened: null as KeptMessage[] | null,
    openTries: 0,
    reopened: [] as any[],
    reading: null as Promise<boolean> | null,
    keptRan: false,
    withoutKept: false,
    // Each message opened since, by the id of what was sealed in it, and those that counted and
    // are still to be kept.
    fresh: new Map<string, KeptMessage>(),
    counted: [] as KeptMessage[],
    keeping: false,
    waiting: [] as any[],
    held: [] as any[],
    // Loads running now: a load that ends while another is still opening its messages leaves
    // the confirmation decision to the last one.
    loading: 0,
  }

  return state
}

// --- per-order secrets that only this window knows ------------------------------

const SECRETS_KEY = "nenya-order-secrets"

const secrets = (): any => {
  try {
    return JSON.parse(localStorage.getItem(SECRETS_KEY) || "{}")
  } catch {
    return {}
  }
}

const saveSecret = (orderId: string, patch: any) => {
  const all = secrets()

  all[orderId] = {...all[orderId], ...patch}
  localStorage.setItem(SECRETS_KEY, JSON.stringify(all))
}

// A review key, its secret, its backup and the salt, kept apart for each side of an order, so one
// browser holding both accounts of a trade never overwrites one side with the other.
// unsent: the buyer's sealed confirmation, as an older version kept it (see Waiting).
type ReviewSecret = {
  key?: string
  secret?: string
  salt?: string
  backup?: string
  sentAt?: string
  unsent?: any[] | null
}

const REVIEW_SIDES = {buyer: "buyerReview", seller: "sellerReview"} as const

export const reviewSecretOf = (orderId: string, role: "buyer" | "seller"): ReviewSecret | null =>
  secrets()[orderId]?.[REVIEW_SIDES[role]] ?? null

const saveReviewSecret = (orderId: string, role: "buyer" | "seller", patch: ReviewSecret) =>
  saveSecret(orderId, {[REVIEW_SIDES[role]]: {...reviewSecretOf(orderId, role), ...patch}})

// --- the user's own steps that are not out yet ---------------------------------

// A message of the user counts here only once a relay took the copy for the other person: what
// counted counts for good, so a key that never left this device would show as sent for ever. Both
// sealed copies are saved before the first one goes out, for each account, and the same ones are
// sent again until relays took them.
const STEPS = [
  "order",
  "accept",
  "confirm",
  "file",
  "bill",
  "practice",
  "proof",
  "key",
  "cancel",
] as const

export type OwnStep = (typeof STEPS)[number]

type Waiting = {
  // The copy for the other person and the user's own.
  wraps: any[]
  // The id of the message sealed in them, and when it was sealed.
  id: string
  at: number
  // What it says, to tell whether the user asks for the same thing again.
  what?: string
  // An order and its acceptance are of no use after the seller's time to accept, nor a bill after it ran out.
  until?: number
  // A relay took it, or the other person sent what only someone who got it can send.
  taken?: boolean
  answered?: boolean
}

const waitingOf = (orderId: string, me = state!.pk): Partial<Record<OwnStep, Waiting>> =>
  secrets()[orderId]?.unsent?.[me] ?? {}

const allWaiting = (me = state!.pk) =>
  Object.entries(secrets()).flatMap(([orderId, saved]: any) =>
    STEPS.filter(step => saved.unsent?.[me]?.[step]).map(step => ({
      orderId,
      step,
      waiting: saved.unsent[me][step] as Waiting,
    })),
  )

// A step saved as undefined is forgotten.
const saveWaiting = (
  orderId: string,
  me: string,
  steps: Partial<Record<OwnStep, Waiting>>,
  patch = {},
) => {
  const unsent = secrets()[orderId]?.unsent

  saveSecret(orderId, {...patch, unsent: {...unsent, [me]: {...unsent?.[me], ...steps}}})
}

// --- threads -------------------------------------------------------------------

// `words` is the full account of a step, kept for tests and as a hover title. The My Orders screen
// shows the step's name or code and its few words, which orderSteps.ts defines and explains.
export type OrderLine = {by: string; call: string; ok: boolean; words: string} & Shown

export const orderThreads = writable(new Map<string, any>())

const logLine = (
  thread: any,
  by: string,
  call: string,
  ok: boolean,
  words: string,
  shown: Shown,
) => {
  thread.log = [...thread.log, {by, call, ok, words, ...shown}]
}

const touch = (thread: any) =>
  orderThreads.update(m => {
    m.set(thread.orderId, thread)

    return new Map(m)
  })

const tagOf = (tags: string[][], name: string) => tags.find(t => t[0] === name)

const orderEvent = (type: string, f: any = {}) =>
  new nenya.JsOrderEvent(
    type,
    f.createdAt ?? null,
    f.orderIdHex ?? null,
    f.terms ?? null,
    f.statusToken ?? null,
    f.fromParty ?? null,
    f.commitment ?? null,
    f.release ?? null,
    f.proposalRumor ?? null,
    f.acceptanceRumor ?? null,
    f.providerPubkey ?? null,
    f.requests,
    f.settlements,
    f.servedBytesHex ?? null,
    f.plaintextBytesHex ?? null,
    f.maxServedBytes ?? null,
    f.deliveryFailure ?? null,
  )

const envelope = (counterparties: string[], content = "", extraTags: string[][] = []) =>
  new nenya.JsRumorEnvelope(
    state!.pk,
    String(clock()),
    counterparties.map(pk => [pk]),
    content,
    undefined,
    extraTags,
  )

const buildWords = (result: any) =>
  [result.reason, result.tagReason, result.detail].filter(Boolean).join(" — ")

// --- publishing: the caller supplies publish/load so engine stays out of domain --

type Publish = (event: any) => Promise<{ok: boolean}>
type LoadByFilter = (filters: any[], options?: {includeDeleted?: boolean}) => Promise<any[]>

let publish: Publish = () => {
  throw new Error("order channel not connected")
}
let loadByFilter: LoadByFilter = async () => []

// Reviews are set up only for a login that can sign and encrypt (not "Login as").
let reviewSetup = true

export const connectOrderChannel = async (
  p: Publish,
  l: LoadByFilter,
  signer: ISigner | undefined,
  options: {reviews?: boolean; messages?: MessageStore; listings?: ListingStore} = {},
) => {
  publish = p
  loadByFilter = l

  if (options.reviews !== undefined) reviewSetup = options.reviews

  const current = await initState(signer)

  if (current && options.messages) current.messages = options.messages

  if (current && options.listings && !current.listingStore) {
    current.listingStore = options.listings
    void readListings(current)
  }

  return current?.pk ?? null
}

// No order waits for these: until they are read, the title saved with the order shows.
const readListings = async (current: any) => {
  const kept = await current.listingStore.getAll().catch(() => [])

  for (const {id, ...listing} of kept) current.listings.set(id, listing)

  if (state === current) redraw()
}

const listingParts = ({title, summary, content, priceMsat}: any): KeptListing => ({
  title,
  summary: summary ?? "",
  content,
  priceMsat,
})

// Kept when the user's own step was saved to be sent. The first one of an order stays.
const keepListing = ({listings, listingStore}: any, id: string, newest: any) => {
  if (listings.has(id)) return

  const listing = listingParts(newest)

  listings.set(id, listing)
  listingStore?.append([{id, ...listing}]).catch(() => null)
}

// What the user ordered, or accepted as the seller. Null before that step, and on a device that didn't make
// it.
export const keptListing = (thread: any): KeptListing | null => {
  const title = secrets()[thread.orderId]?.titles?.[0]
  const stepMade = state!.pk === thread.buyerKey || thread.acceptance

  return state!.listings.get(thread.orderId) ?? (title && stepMade ? {title} : null)
}

// The newest version of the listing has another title, text or price.
export const listingChanged = (kept: KeptListing, newest: any) =>
  (["title", "summary", "content", "priceMsat"] as const).some(
    part => kept[part] !== undefined && kept[part] !== (newest[part] ?? ""),
  )

const sealOne = (event: any, to: string) =>
  new Promise<any>(resolve => nenya.sealAsync(event, to, state!.signer, resolve, state!.env))

type Sent = {sent: boolean; words: string; waiting?: boolean}

const sealStep = async (
  built: any,
  to: string,
  about: {what?: string; until?: number} = {},
): Promise<{waiting?: Waiting; words: string}> => {
  if (!built.ok) return {words: buildWords(built)}

  const sealed = await sealOne(built.event, to)

  if (!sealed.ok) return {words: buildWords(sealed)}

  const wraps = [sealed.toRecipient, sealed.toSelf].map((copy: any) => JSON.parse(copy.json))
  const {id} = JSON.parse(built.event.unsignedJson().value)

  return {waiting: {wraps, id, at: clock(), ...about}, words: ""}
}

// The steps being sent in this window, and when each was last tried.
const sending = new Set<string>()
const lastTry = new Map<string, number>()
const RESEND_PAUSE = 30

const waitingKey = (orderId: string, step: OwnStep, me: string) => `${me}:${orderId}:${step}`

const redraw = () => orderThreads.update(m => new Map(m))

// Sends a waiting step: the copy for the other person first, the user's own only once a relay took
// that one. A relay that gets the same copy twice keeps one.
export const sendWaiting = async (
  orderId: string,
  step: OwnStep,
  me = state!.pk,
): Promise<Sent> => {
  const key = waitingKey(orderId, step, me)
  const waiting = waitingOf(orderId, me)[step]
  const thread = getThreads().get(orderId)

  if (!waiting) return {sent: true, words: ""}
  if (thread && !waiting.taken && heldBack(thread, step)) {
    return {sent: false, words: heldBack(thread, step)}
  }

  // Another tab may have finished it, or the user replaced it, while this one was sending.
  const update = (patch: Partial<Waiting> | null) => {
    const now = waitingOf(orderId, me)[step]
    const same = now?.id === waiting.id

    if (same) saveWaiting(orderId, me, {[step]: patch ? {...now, ...patch} : undefined})

    return same
  }

  const started = clock()

  sending.add(key)
  lastTry.set(key, started)
  redraw()

  try {
    if (!waiting.taken) {
      if (isLapsed(waiting)) return {sent: false, words: TOO_LATE}
      if (!(await publish(waiting.wraps[0])).ok) {
        return {sent: false, words: NOT_TAKEN, waiting: true}
      }

      // This app judges the message at the time it went out, as the other person's does, however late it
      // reads its own copy. A cancellation has no deadline, and gives way to a payment proof seen with
      // it (tradeStep).
      if (step !== "cancel") saveSeen([waiting.id], started)

      // The buyer has the key now.
      if (step === "key") saveEnded(orderId, "maker")

      if (!update({taken: true})) return {sent: true, words: ""}
    }

    if ((await publish(waiting.wraps[1])).ok) update(null)

    // A pretend trade can't be reviewed, so the seller's review of this buyer comes down once the
    // pretend bill went out.
    const pretend = step === "bill" && secrets()[orderId].pretendBill === waiting.what

    if (pretend && !waiting.taken && thread) {
      await removeReview(thread).catch(() => null)
    }

    return {sent: true, words: ""}
  } finally {
    sending.delete(key)
    redraw()
  }
}

const sendStep = async (
  orderId: string,
  step: OwnStep,
  built: any,
  to: string,
  {patch, listing, ...about}: {patch?: any; listing?: any; what?: string; until?: number} = {},
): Promise<Sent> => {
  const current = state!
  const me = current.pk
  const {waiting, words} = await sealStep(built, to, about)

  if (!waiting) return {sent: false, words}

  // When another tab sealed this step while the login was busy, that one goes out.
  if (!isUnsent(waitingOf(orderId, me)[step])) {
    saveWaiting(orderId, me, {[step]: waiting}, patch)

    if (listing) keepListing(current, orderId, listing)
  }

  return sendWaiting(orderId, step, me)
}

// Why a file, its bill or its key doesn't go out, or "" when it may.
const heldBack = (thread: any, step: OwnStep) => {
  if (step === "bill" || step === "practice") return noBillReason(thread)
  if (step === "key") return noKeyReason(thread)

  return step === "file" && lockedForOther(thread) ? LOCKED_FOR_OTHER : ""
}

const isUnsent = (waiting?: Waiting) => Boolean(waiting && !waiting.taken && !waiting.answered)

// Its time is over, so it goes out no more: sent now, it would be refused. It is kept, because the other
// person may have got it in time and only the relay's answer was lost (noteAnswered).
const isLapsed = (waiting?: Waiting) => isUnsent(waiting) && clock() >= (waiting!.until ?? Infinity)

const goesOut = (waiting?: Waiting) => isUnsent(waiting) && !isLapsed(waiting)

// The seller's last real bill ran out that way, so the buyer may have paid it.
export const billRanOut = (thread: any) => {
  const {bill} = waitingOf(thread.orderId)

  return isLapsed(bill) && bill!.what === secrets()[thread.orderId].bill
}

// The steps of an order that the other person doesn't have yet. The confirmation has a line of its own.
const stepsToSend = (waiting: Partial<Record<OwnStep, Waiting>>) =>
  STEPS.filter(
    s => s !== "confirm" && goesOut(waiting[s]) && !(s === "practice" && isLapsed(waiting.bill)),
  )

// The one its card shows.
export const unsentStep = (thread: any) => {
  const step = stepsToSend(waitingOf(thread.orderId)).find(s => !heldBack(thread, s))

  return step ? {step, sending: sending.has(waitingKey(thread.orderId, step, state!.pk))} : null
}

// The orders that no relay took yet. They have no thread: nothing of them counts.
export const unsentOrders = () =>
  state
    ? allWaiting()
        .filter(w => w.step === "order" && goesOut(w.waiting))
        .map(({orderId, waiting}) => ({
          orderId,
          title: secrets()[orderId].titles?.[0] ?? "",
          to: tagOf(waiting.wraps[0].tags, "p")![1],
          sending: sending.has(waitingKey(orderId, "order", state!.pk)),
        }))
    : []

// What the other person sends only after getting a step, as tradeStep numbers it. Any message answers an
// order.
const ANSWERS: Partial<Record<OwnStep, number[]>> = {
  accept: [1.5, 5],
  file: [5],
  bill: [5],
  practice: [5],
  proof: [6],
}

// A relay can take a message and its answer get lost. When the other person then answers the step, it
// counts, before the answer, and as of the time it was sealed.
const noteAnswered = (rumors: any[]) => {
  const unsent = allWaiting().filter(w => isUnsent(w.waiting))

  for (const {orderId, step, waiting} of unsent) {
    const to = tagOf(waiting.wraps[0].tags, "p")?.[1]
    const answered = rumors.some(
      r =>
        orderOf(r) === orderId &&
        r.author === to &&
        (step === "order" || ANSWERS[step]?.includes(tradeStep(r))) &&
        // The payment proof can be for a bill sent from another device.
        (step !== "bill" || billIn(r) === waiting.what),
    )

    if (!answered) continue

    saveSeen([waiting.id], waiting.at)
    saveWaiting(orderId, state!.pk, {[step]: {...waiting, answered: true}})
  }
}

// The last state of the order in which each step still makes sense.
const PROGRESS = ["PROPOSED", "ACCEPTED", "COMMITTED", "AWAITING_PAYMENT", "PAID"]
const LAST_STATE: Partial<Record<OwnStep, string>> = {
  accept: "PROPOSED",
  file: "ACCEPTED",
  bill: "COMMITTED",
  practice: "AWAITING_PAYMENT",
  proof: "AWAITING_PAYMENT",
  key: "PAID",
  cancel: "AWAITING_PAYMENT",
}

// The order ended, or went on with another message for this step, sent from another device. An order that
// was never sent can only run out of time (isLapsed).
const isOutdated = (thread: any, step: OwnStep, waiting: Waiting) => {
  if (step === "order" || !isUnsent(waiting) || state!.seenRumors.has(waiting.id)) return false
  if (step === "confirm") return cancelled(thread)

  const orderState = thread.order?.state

  // Whoever paid proves it also after a cancellation from the seller.
  if (step === "proof" && orderState === "CANCELLED" && paidHere(thread)) {
    return Boolean(thread.settlements.provider)
  }

  return !PROGRESS.slice(0, PROGRESS.indexOf(LAST_STATE[step]!) + 1).includes(orderState)
}

// Run after each load. One that no relay takes is tried again after a pause.
const resendWaiting = async () => {
  const me = state!.pk

  await Promise.all(
    allWaiting().map(async ({orderId, step, waiting}) => {
      const thread = getThreads().get(orderId)

      if (!thread && step !== "order") return

      if (isOutdated(thread, step, waiting)) {
        return saveWaiting(
          orderId,
          me,
          {[step]: undefined, ...(step === "bill" ? {practice: undefined} : {})},
          step === "cancel" ? {cancelled: false} : {},
        )
      }

      // A practice payment is for the bill before it.
      if (step === "practice" && isUnsent(waitingOf(orderId, me).bill)) return
      if (clock() - (lastTry.get(waitingKey(orderId, step, me)) ?? 0) < RESEND_PAUSE) return

      await sendWaiting(orderId, step, me)
    }),
  )
}

// --- where the encrypted file lives ------------------------------------------------
// NENYA-1 §10: the locked file sits at a URL. It goes to a Blossom file host (BUD-02) at the
// address of its own SHA-256, which is the commitment's `x`. A small file may still ride a
// relay as one event when no file host takes it, because relays cap an event's size.

const BLOB_KIND = 9876
// A 40,000-byte file plus its 16-byte AES-GCM tag: about 54 KB as an event, under the
// 64 KB many relays take.
const RELAY_BLOB_MAX = 40_016

// The largest file a phone comfortably locks, hashes, checks and saves in one go.
export const MAX_FILE_MB = 25
const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024
// Its locked form: the file plus the 16-byte AES-GCM tag.
const MAX_BLOB_BYTES = MAX_FILE_BYTES + 16

// A transfer gets two minutes, or longer for a big file on a slow phone link (64 KB/s).
const transferDeadline = (bytes: number) => Math.max(120_000, Math.ceil(bytes / 65_536) * 1000)

export const blossomServers = (): string[] =>
  String(import.meta.env.VITE_BLOSSOM_SERVERS || "https://nostr.download")
    .split(",")
    .map(s => s.trim().replace(/\/+$/, ""))
    .filter(s => s.startsWith("https://"))

// The deadline also covers reading the body, so a host that sends its headers and then
// stalls is cut off instead of holding the order forever. Any failure answers null.
const fetchWithin = async <T>(
  url: string,
  init: RequestInit,
  ms: number,
  read: (response: Response, controller: AbortController) => Promise<T | null>,
): Promise<T | null> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)

  try {
    return await read(await fetch(url, {...init, signal: controller.signal}), controller)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// At most limit bytes: a bigger answer is refused as soon as it shows, before it fills memory.
const readCapped = async (response: Response, limit: number, controller: AbortController) => {
  if (!response.ok) return null

  if (Number(response.headers.get("content-length")) > limit) {
    controller.abort()

    return null
  }

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())

    return bytes.length <= limit ? bytes : null
  }

  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0

  for (;;) {
    const {done, value} = await reader.read()

    if (done) break

    total += value.length

    if (total > limit) {
      controller.abort()

      return null
    }

    parts.push(value)
  }

  const bytes = new Uint8Array(total)
  let at = 0

  for (const part of parts) {
    bytes.set(part, at)
    at += part.length
  }

  return bytes
}

// A file at one of this app's own file hosts, at the address of its own hash. Only such a
// file is fetched without asking, because fetching shows the host the buyer's internet address.
const isOwnHostUrl = (url: string, x: string) => {
  try {
    const u = new URL(url)

    return (
      blossomServers().includes(u.origin) &&
      u.pathname === `/${x}` &&
      !u.search &&
      !u.username &&
      !u.password
    )
  } catch {
    return false
  }
}

// The name of the host in a web address this app can fetch a file from, or null. The seller writes the whole
// address, and this is the only part of it that is ever shown.
export const fileHostOf = (url: string) => {
  try {
    const {protocol, hostname, username, password} = new URL(url)
    const named = /^([a-z0-9_-]+\.)+[a-z0-9-]+\.?$|^\[[0-9a-f:.]+\]$/.test(hostname)

    return protocol === "https:" && named && !username && !password ? hostname : null
  } catch {
    return null
  }
}

const relayBlobId = (url: string) => /^nostr-blob:([0-9a-f]{64})$/.exec(url)?.[1]

// Why this app can never fetch the locked file, as the seller's message about it stands, or null.
export const fileProblem = (thread: any): "address" | "size" | null => {
  if (!thread.commitment) return null
  if (!relayBlobId(thread.fileUrl) && !fileHostOf(thread.fileUrl)) return "address"

  return Number(thread.commitment.sizeBytes) > MAX_BLOB_BYTES ? "size" : null
}

// The host of a file that is not on one of the app's own.
const otherHost = (thread: any) =>
  isOwnHostUrl(thread.fileUrl, thread.commitment.xHex) ? null : fileHostOf(thread.fileUrl)

// What the buyer is told about the locked file until it is here.
export const fileForBuyer = (thread: any) => {
  const {commitment, delivered, order, settlements} = thread
  const shown = ["COMMITTED", "AWAITING_PAYMENT", "PAID", "RELEASED"].includes(order?.state)

  if (!commitment || delivered || !shown) return null

  const problem = fileProblem(thread)
  const paid = paidHere(thread) || Boolean(settlements.provider)

  return {
    // The seller's word. The locked file is 16 bytes larger than the one in it.
    stated: typeAndSize(
      fileTypeWord(commitment.mimeType),
      Math.max(Number(commitment.sizeBytes) - 16, 0),
    ),
    problem: problem ? FILE_WORDS[problem][paid ? "paid" : "unpaid"] : "",
    missing: Boolean(thread.fileMissing) && !paid,
    host: problem || thread.hostAllowed ? null : otherHost(thread),
  }
}

type AskRelays = (id: string) => Promise<{events: any[]; ended: boolean}>

const isBlob = async (content: string, x: string) => hex(await sha256(unb64(content))) === x

// Whether the file is certainly not in the place the seller gave. A host that is slow or can't be reached
// says nothing about it, nor does a relay. A host that is not the app's own isn't asked, because that shows
// it the buyer's internet address.
const isFileMissing = async (url: string, x: string, askRelays: AskRelays) => {
  const id = relayBlobId(url)

  if (id) {
    const {events, ended} = await askRelays(id)

    if (events.length === 0) return ended

    return !(await isBlob(events[0].content, x).catch(() => false))
  }

  if (!isOwnHostUrl(url, x)) return false

  // Only the answer's first line is read.
  const status = await fetchWithin(url, {}, 20_000, async (response, controller) => {
    controller.abort()

    return response.status
  })

  return status === 404 || status === 410
}

// Asked once for each order before the buyer pays.
export const checkFile = async (thread: any, askRelays: AskRelays) => {
  const before = ["COMMITTED", "AWAITING_PAYMENT"].includes(thread.order?.state)

  if (thread.fileAsked || !before || fileProblem(thread)) return

  thread.fileAsked = true
  thread.fileMissing = await isFileMissing(thread.fileUrl, thread.commitment.xHex, askRelays)
  redraw()
}

// The upload is authorised by a key made for this one file, so the file host never learns
// who the seller is.
const uploadToBlossom = async (
  server: string,
  bytes: Uint8Array,
  x: string,
  label = "Upload a locked file",
  contentType = "application/octet-stream",
) => {
  const auth = finalizeEvent(
    {
      kind: 24242,
      created_at: clock(),
      tags: [
        ["t", "upload"],
        ["x", x],
        ["expiration", String(clock() + 600)],
      ],
      content: label,
    },
    generateSecretKey(),
  )

  return fetchWithin(
    `${server}/upload`,
    {
      method: "PUT",
      headers: {
        Authorization: `Nostr ${btoa(JSON.stringify(auth))}`,
        "Content-Type": contentType,
      },
      body: bytes,
    },
    transferDeadline(bytes.length),
    async response => {
      if (!response.ok) return null

      const descriptor = await response.json()

      return descriptor?.sha256 === x ? `${server}/${x}` : null
    },
  )
}

const uploadToRelay = async (bytes: Uint8Array) => {
  const event = finalizeEvent(
    {kind: BLOB_KIND, created_at: clock(), tags: [], content: b64(bytes)},
    generateSecretKey(),
  )

  return (await publish(event)).ok ? `nostr-blob:${event.id}` : null
}

// A public file, such as a portfolio image: the same file hosts and the same one-off upload
// key, but never the relay fallback, because a public picture must have a real address. The
// key is thrown away, so the file cannot be deleted from the host later.
export const uploadPublicFile = async (bytes: Uint8Array, x: string, contentType: string) => {
  for (const server of blossomServers()) {
    const url = await uploadToBlossom(server, bytes, x, "Upload a file", contentType)

    if (url) return url
  }

  return null
}

const uploadBlob = async (bytes: Uint8Array, x: string) => {
  for (const server of blossomServers()) {
    const url = await uploadToBlossom(server, bytes, x)

    if (url) return url
  }

  return bytes.length <= RELAY_BLOB_MAX ? uploadToRelay(bytes) : null
}

// At most limit bytes, the size the commitment states.
const downloadBlob = async (url: string, limit: number) => {
  const id = relayBlobId(url)

  if (id) {
    const events = await loadByFilter([{ids: [id]}])

    return events.length > 0 ? unb64(events[0].content) : null
  }

  return fetchWithin(url, {}, transferDeadline(limit), (response, controller) =>
    readCapped(response, limit, controller),
  )
}

// --- file locking (AES-256-GCM, same as the demo page) ---------------------------

const lockFile = async (plain: Uint8Array) => {
  const key = crypto.getRandomValues(new Uint8Array(32))
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"])
  const blob = new Uint8Array(
    await crypto.subtle.encrypt({name: "AES-GCM", iv: nonce, tagLength: 128}, cryptoKey, plain),
  )

  return {key, nonce, blob, x: hex(await sha256(blob)), ox: hex(await sha256(plain))}
}

const unlockFile = async (blob: Uint8Array, keyHex: string, nonceHex: string) => {
  try {
    const cryptoKey = await crypto.subtle.importKey("raw", unhex(keyHex), "AES-GCM", false, [
      "decrypt",
    ])

    return new Uint8Array(
      await crypto.subtle.decrypt(
        {name: "AES-GCM", iv: unhex(nonceHex), tagLength: 128},
        cryptoKey,
        blob,
      ),
    )
  } catch {
    return null
  }
}

// --- pretend lightning: real bills, genuine preimages, no money ------------------

let billWriterInstance: any = null

const getBillWriter = async () => {
  if (!billWriterInstance) {
    const doc = await fetch("/vectors/bolt11/11-payment-encoding.md").then(r => r.text())

    billWriterInstance = billWriter(doc)
  }

  return billWriterInstance
}

// --- the dispatcher: every incoming rumor, exactly as the demo handles them -------

const newThread = (orderId: string): any => ({
  orderId,
  // The messages that counted and are not kept yet, because the user has sent none in this order.
  unkept: [] as KeptMessage[],
  joined: false,
  item: "",
  buyerKey: null,
  providerKey: null,
  proposal: null,
  acceptance: null,
  order: null,
  acceptedOrder: null,
  sightings: [],
  requests: {},
  settlements: {},
  proofRumor: null,
  commitment: null,
  commitmentRumor: null,
  // The fingerprint of each locked file the seller's account promised, also one that doesn't count.
  promised: [] as string[],
  fileUrl: null,
  release: null,
  releaseRumor: null,
  vouchers: {},
  allVouchers: [],
  paid: {},
  delivered: null,
  downloads: 0,
  log: [],
  review: newReviewState(),
})

// What an order holds for reviews (NENYA-1 §19.2). Rebuilt from the replayed messages on every
// load, so a new device gets it back.
const newReviewState = () => ({
  // The review key and salt the acceptance carried, as readReviewKeyTags read them: the seller's
  // Q, its backup (useful only to the seller) and its salt.
  acceptance: null as any,
  // Seller: buyer's confirmations that came before the seller's own acceptance was read.
  pending: [] as any[],
  // Seller: the first valid confirmation from the buyer, with the buyer's statement.
  buyerStatement: null as any,
  // Buyer: the review keys, backups and salts of its own confirmations.
  ownConfirmations: [] as any[],
  // Buyer: the seller's bill and what checkBillStatement answered about it.
  billRumor: null as any,
  billCheck: null as any,
  billCheckFor: "",
  // Buyer: the payment proof read back from its own receipt.
  ownPreimage: null as string | null,
  // Buyer: sending the confirmation now, or the login did not approve it.
  confirming: false,
  confirmFailed: false,
  // Buyer: on a device with no record of the order, one full load was waited for before
  // confirming.
  waited: false,
})

const feeSighting = (point: string, tags: string[][]) =>
  new nenya.JsFeeTermSighting(point, tagOf(tags, "fee") ?? null)

const agreedTerms = (thread: any) => {
  const o = thread.acceptedOrder

  return new nenya.JsOrderTerms(
    o.priceMsat,
    o.feeBasisPoints ?? null,
    o.expirationSeconds ?? null,
    o.deliverBySeconds ?? null,
  )
}

// The app can't show or pay a fee yet, so it takes part in no order that has one, however small
// (NENYA-1 §8.1 allows such a limit). Read from the message that was signed, or is about to be.
const hasFee = (event: any) => Number(tagOf(event.tags, "fee")?.[1] ?? 0) !== 0

export const orderHasFee = (thread: any) => hasFee(thread.proposal.event)

// The library keeps a bill or a proof whatever the order's state, so a bill that came before
// the commitment, or a proof before the seller's own copy of it, moves the order on later.
const stepPayments = (thread: any) => {
  const needed = thread.order?.feePayeeRequired ? ["provider", "fee"] : ["provider"]

  if (thread.order?.state === "COMMITTED" && needed.every(p => thread.requests[p])) {
    const step = nenya.stepOrder(
      state!.machine,
      thread.order,
      orderEvent("payment_requests_received", {requests: needed.map(p => thread.requests[p])}),
    )

    if (step.ok) thread.order = step.order

    logLine(
      thread,
      "nenya",
      "stepOrder(payment_requests_received)",
      step.ok,
      step.ok ? `All bills in. Order: ${thread.order.state}.` : buildWords(step),
      step.ok ? done("BILLS", "All bills in") : failed(302, step.reason),
    )
  }

  // The payment to the seller makes the order paid, also when a fee's bill is missing (NENYA-1 §11.2):
  // that bill goes to the buyer alone, and a new device may not get it either. A fee's payment is
  // recorded next to it, before or after, and never holds the order back (§9.2).
  if (
    ["COMMITTED", "AWAITING_PAYMENT"].includes(thread.order?.state) &&
    thread.settlements.provider
  ) {
    const step = nenya.stepOrder(
      state!.machine,
      thread.order,
      orderEvent("receipts_verified", {settlements: [thread.settlements.provider]}),
    )

    if (step.ok) thread.order = step.order

    logLine(
      thread,
      "nenya",
      "stepOrder(receipts_verified)",
      step.ok,
      step.ok
        ? `The payment to the seller is evidenced. Order: ${thread.order.state}.`
        : buildWords(step),
      step.ok ? done("PAID", "Order paid") : failed(403, step.reason),
    )
  }

  if (thread.order?.feeOpen && thread.settlements.fee) {
    const step = nenya.recordFeeReceipt(thread.order, thread.settlements.fee)

    if (step.ok) thread.order = step.order
  }
}

// Refusals that only mean the order is not there yet: the message waits for the order to move.
const WAITS = [
  "WRONG_STATE_FOR_EVENT",
  "RELEASE_ORDER_NOT_PAID",
  "NO_STORED_REQUEST",
  "FEE_RECEIPT_STATE_NOT_AWAITING_PAYMENT",
]

const waits = (result: any) => !result.ok && WAITS.includes(result.reason)

// The seller of the order a proposal opens, or null. On an offer the maker is the offer's author.
// On a request the requester buys from the bidder the proposal is addressed to (NENYA-1 decision
// H), so the request must be the proposer's own.
const makerOf = (rumor: any, proposal: any): string | null => {
  const [itemKind, itemAuthor] = proposal.itemCoordinate.split(":")

  if (itemKind === "30404") {
    return itemAuthor === rumor.author ? (proposal.counterparties[0]?.[0] ?? null) : null
  }

  return itemAuthor ?? null
}

// The message changed one of the user's orders, so it counts from now on (see MessageStore). One
// that changed nothing is not kept, and an order's messages are kept only once the user has sent one
// in it: anyone can send orders, and a device has to read all it keeps each time the app opens.
const count = (thread: any, rumor: any) => {
  const message = state!.fresh.get(rumor.idHex)

  if (message) thread.unkept.push(message)
  if (rumor.author === state!.pk) thread.joined = true
  if (thread.joined) state!.counted.push(...thread.unkept.splice(0))
}

// Answers the refusal's words when the message waits, and nothing when it was handled.
const handle = (rumor: any): string | void => {
  const orderId = rumor.orderIdHex
  const tags: string[][] = rumor.event.tags.map((t: string[]) => [...t])
  const threads = new Map(getThreads())

  if (rumor.kindNumber === 14) {
    // Chat doubles as the pretend payment rail: a voucher from the bill's issuer.
    // A chat rumor carries its order id in the "order" tag rather than on the rumor.
    const chatOrderId = orderId || tagOf(tags, "order")?.[1]

    try {
      const voucher = JSON.parse(rumor.event.content)

      const thread = chatOrderId ? threads.get(chatOrderId) : null

      // Only the seller, who issued the bill, can send its practice payment.
      if (voucher.lnsim && thread && [thread.providerKey, state!.pk].includes(rumor.author)) {
        const kept = thread.vouchers[voucher.payee]
        const bill = thread.requests[voucher.payee]

        // Every voucher is kept for the pretend rule, so a later one can't hide an earlier one.
        // Only one that fits its bill pays it (pretendVouchers).
        thread.allVouchers = [
          ...thread.allVouchers,
          {...voucher, fits: state!.fitting.has(rumor.idHex)},
        ]

        if (!(kept && bill && kept.invoice === bill.invoice)) {
          thread.vouchers[voucher.payee] = voucher
        }

        count(thread, rumor)

        // The other person wrote `payee`, so it is never repeated; the app says which bill in its own words.
        const forBill =
          voucher.payee === "provider"
            ? " for the seller's bill"
            : voucher.payee === "fee"
              ? " for the fee bill"
              : ""

        logLine(
          thread,
          "app",
          "voucher",
          true,
          `A pretend-lightning voucher arrived${forBill}.`,
          done("VOUCHER", voucher.payee === "fee" ? "Practice fee payment" : "Practice payment"),
        )
        touch(thread)
      }
    } catch {
      return
    }

    return
  }

  if (rumor.kindNumber === 16 && rumor.messageType === "PROPOSAL") {
    // The first proposal under an order id wins.
    if (threads.has(orderId)) return

    const read = nenya.decodeProposal(rumor)

    if (!read.ok) return

    const item = read.proposal.itemCoordinate
    const maker = makerOf(rumor, read.proposal)

    if (!maker) return

    // My own proposal names the maker I chose; anyone else's must name me.
    if (rumor.author !== state!.pk && maker !== state!.pk) return

    const thread = newThread(orderId)

    thread.item = item
    thread.buyerKey = rumor.author
    thread.providerKey = maker
    thread.proposal = rumor
    thread.sightings = [nenya.proposalFeeSighting(rumor).sighting]

    const opened = nenya.openOrderFromProposal(state!.machine, rumor)

    if (opened.ok) thread.order = opened.order

    count(thread, rumor)
    logLine(
      thread,
      "nenya",
      "openOrderFromProposal",
      opened.ok,
      opened.ok
        ? `Nenya opened the order: ${thread.order.totalMsat} msat total, state ${thread.order.state}.`
        : buildWords(opened),
      opened.ok ? done("OPEN", "Order opened") : failed(101, opened.reason),
    )
    touch(thread)

    return
  }

  const thread = threads.get(orderId)

  if (!thread) return

  if (rumor.kindNumber === 16 && rumor.messageType === "STATUS_UPDATE") {
    const status = tagOf(tags, "status")?.[1]
    const step = nenya.stepOrderWithStatusUpdate(
      state!.machine,
      thread.order,
      thread.proposal,
      rumor,
      thread.providerKey,
    )

    if (waits(step)) return buildWords(step)

    if (step.ok) count(thread, rumor)

    if (status === "accepted") {
      if (step.ok) {
        thread.order = step.order
        thread.acceptedOrder = step.order
        thread.acceptance = rumor
        thread.sightings.push(nenya.acceptanceFeeSighting(rumor).sighting)
        readAcceptanceReviewKeys(thread, rumor)
      }

      logLine(
        thread,
        "nenya",
        "stepOrderWithStatusUpdate(accepted)",
        step.ok,
        step.ok
          ? `Nenya checked the acceptance repeats every term exactly. Order: ${thread.order.state}.`
          : `Nenya refused the acceptance: ${buildWords(step)}`,
        step.ok ? done("ACCEPT", "Terms match") : failed(102, step.reason),
      )
    } else {
      if (step.order) thread.order = step.order

      logLine(
        thread,
        "nenya",
        "stepOrderWithStatusUpdate",
        step.ok,
        step.ok
          ? `Status "${status}" moved the order to ${thread.order.state}.`
          : `Nenya: a bare status decides nothing (${buildWords(step)}).`,
        step.ok
          ? done("STATUS", status ? `Status: ${status}` : "Status update")
          : failed(103, step.reason),
      )
    }

    touch(thread)

    return
  }

  if (rumor.kindNumber === 16 && rumor.messageType === "REVIEW_STATEMENT") {
    readConfirmation(thread, rumor)
    touch(thread)

    return
  }

  if (rumor.kindNumber === 16 && rumor.messageType === "DELIVERY_COMMITMENT") {
    const x = nenya.decodeCommitment(rumor).commitment?.commitment.xHex

    if (x && rumor.author === thread.providerKey && !thread.promised.includes(x)) {
      thread.promised = [...thread.promised, x]
    }

    const step = nenya.stepOrderWithCommitment(
      state!.machine,
      thread.order,
      thread.proposal,
      rumor,
      thread.providerKey,
    )

    if (waits(step)) return buildWords(step)

    if (step.ok) {
      const read = nenya.decodeCommitment(rumor)

      thread.order = step.order
      thread.commitmentRumor = rumor
      thread.fileUrl = read.commitment.url
      thread.commitment = read.commitment.commitment
      count(thread, rumor)
    }

    logLine(
      thread,
      "nenya",
      "stepOrderWithCommitment",
      step.ok,
      step.ok
        ? `The maker committed to the file's fingerprints before any payment. Order: ${thread.order.state}.`
        : buildWords(step),
      step.ok ? done("COMMIT", "File committed") : failed(201, step.reason),
    )
    stepPayments(thread)
    touch(thread)

    return
  }

  const isBill = rumor.kindNumber === 16 && rumor.messageType === "PAYMENT_REQUEST"

  // Bills and payment proofs are checked against the acceptance, so with none they wait.
  if ((isBill || rumor.kindNumber === 17) && !thread.acceptance) {
    return "a bill or payment proof came before any acceptance"
  }

  if (isBill) {
    const payee = tagOf(tags, "payee")?.[1] ?? "provider"
    const accepted = nenya.acceptPaymentRequest(
      rumor,
      thread.proposal,
      thread.acceptance,
      thread.providerKey,
      state!.store,
      state!.env,
      thread.sightings.slice(),
      thread.order,
    )

    if (waits(accepted)) return buildWords(accepted)

    logLine(
      thread,
      "nenya",
      "acceptPaymentRequest",
      accepted.ok,
      accepted.ok
        ? `Nenya checked the ${payee} bill against the agreed terms and stored it.`
        : `Nenya refused the bill: ${buildWords(accepted)}`,
      accepted.ok
        ? done("BILL", payee === "fee" ? "Fee bill checked" : "Bill checked")
        : failed(payee === "fee" ? 303 : 301, accepted.reason),
    )

    if (!accepted.ok) {
      if (rumor.author === state!.pk && accepted.reason !== "REQUEST_ALREADY_STORED") {
        saveSecret(orderId, {refusedBill: tagOf(tags, "payment")?.[2]})
      }

      touch(thread)

      return
    }

    thread.requests[payee] = accepted.request
    count(thread, rumor)

    if (payee === "fee") thread.sightings.push(feeSighting("FEE_PAYMENT_REQUEST", tags))

    // One payment would settle both bills, so the library dropped the fee's, which came first.
    if (thread.requests.fee && !state!.store.find(orderId, "fee")) {
      delete thread.requests.fee
      thread.sightings = thread.sightings.filter((s: any) => s.point !== "FEE_PAYMENT_REQUEST")
      logLine(
        thread,
        "nenya",
        "acceptPaymentRequest",
        false,
        "Nenya dropped the fee bill: one payment would settle it together with the seller's.",
        failed(303, "INVOICE_STORED_FOR_OTHER_PAYEE"),
      )
    }

    // The buyer checks the seller's bill for a review permission before the pay form shows.
    if (payee === "provider" && state!.pk === thread.buyerKey) {
      thread.review.billRumor = rumor
      checkBill(thread)
    }

    stepPayments(thread)
    touch(thread)

    return
  }

  if (rumor.kindNumber === 17) {
    const payee = tagOf(tags, "payee")?.[1] ?? "provider"
    const result =
      payee === "fee"
        ? nenya.verifyFeeReceipt(rumor, state!.store, thread.order, thread.sightings.slice())
        : nenya.verifySettlement(rumor, state!.store, agreedTerms(thread), thread.buyerKey)
    const good = result.ok && result.settlement?.evidenced

    if (waits(result)) return buildWords(result)

    logLine(
      thread,
      "nenya",
      payee === "fee" ? "verifyFeeReceipt" : "verifySettlement",
      Boolean(good),
      good
        ? `The payment proof is genuine: the secret matches the bill's payment fingerprint.`
        : `Nenya refused the payment proof: ${buildWords(result)}`,
      good
        ? done("PROOF", payee === "fee" ? "Fee proven" : "Payment proven")
        : failed(payee === "fee" ? 402 : 401, result.reason),
    )

    if (!good) {
      touch(thread)

      return
    }

    // The same proof again changes nothing.
    if (!thread.settlements[payee]) count(thread, rumor)

    thread.settlements[payee] = result.settlement

    // The buyer's own receipt carries its payment proof as the payment row's fourth value, so a
    // new device gets it back for a review of the seller.
    if (payee === "provider" && rumor.author === state!.pk) {
      thread.review.ownPreimage = tagOf(tags, "payment")?.[3] ?? null
      thread.proofRumor = rumor
    }

    stepPayments(thread)
    touch(thread)

    return
  }

  if (rumor.kindNumber === 15) {
    const read = (n: string) => tagOf(tags, n)?.[1] ?? null
    const step = nenya.stepOrderWithRelease(
      state!.machine,
      thread.order,
      thread.proposal,
      rumor,
      thread.providerKey,
    )

    if (waits(step)) return buildWords(step)

    if (step.order) thread.order = step.order

    if (step.ok) {
      thread.release = {keyHex: read("decryption-key"), nonceHex: read("decryption-nonce")}
      thread.releaseRumor = rumor
      count(thread, rumor)
    }

    // A key message that differs from the commitment is not refused: the library moves the
    // order to DISPUTED and names the ground. Only a key that left the order RELEASED passed.
    const released = step.ok && thread.order.state === "RELEASED"

    logLine(
      thread,
      "nenya",
      "stepOrderWithRelease",
      released,
      released
        ? `The key message matches the commitment. Order: ${thread.order.state}.`
        : step.ok
          ? `The key message does not match the commitment (${thread.order.disputeGround}). Order: ${thread.order.state}.`
          : `Nenya refused the key message: ${buildWords(step)} — order: ${thread.order.state}.`,
      released
        ? done("KEY", "Key released")
        : failed(501, step.ok ? thread.order.disputeGround : step.reason),
    )
    touch(thread)
  }
}

const getThreads = () => {
  let value: Map<string, any> = new Map()

  orderThreads.update(m => ((value = m), m))

  return value
}

// Two messages first seen in the same second run in the order a trade makes them. The time on a
// message is never used: NENYA-1 §4.6 forbids ordering an order's messages by created_at.
const tradeStep = (rumor: any) => {
  if (rumor.messageType === "PROPOSAL") return 0
  if (rumor.messageType === "STATUS_UPDATE") {
    if (tagOf(rumor.event.tags, "status")?.[1] === "accepted") return 1
    // Any other status, a cancellation from either side included, comes after the payment proofs
    // seen in the same second, so the library refuses it once payment is proven: when money has
    // moved, the payment counts. A late cancellation can't undo a finished trade on a new device.
    // One split remains, and only the buyer can cause it: a cancellation that the seller's device
    // applied first, then a payment proof. The seller's device stays cancelled; a device that reads
    // both at once shows paid. payAndProve refuses once a relay took the cancellation, so it takes a
    // second device of the buyer's, or a cancellation that a relay took while its answer got lost.
    return 5.5
  }
  // The buyer's confirmation follows the acceptance and comes before any bill it permits.
  if (rumor.messageType === "REVIEW_STATEMENT") return 1.5
  if (rumor.messageType === "DELIVERY_COMMITMENT") return 2
  if (rumor.messageType === "PAYMENT_REQUEST") return 3
  if (rumor.kindNumber === 14) return 4
  if (rumor.kindNumber === 17) return 5
  if (rumor.kindNumber === 15) return 6

  return 7
}

const openOne = (wrapJson: string) =>
  new Promise<any>(resolve => nenya.openAsync(wrapJson, state!.signer, resolve, state!.env))

// A signer that declined or timed out may answer on a later poll.
const RETRIED = ["COULD_NOT_DECRYPT_WRAP", "COULD_NOT_DECRYPT_SEAL"]

export const processWraps = async (events: any[]) => {
  if (!state) return

  const current = state

  current.loading++

  try {
    await processLoad(events)
  } finally {
    current.loading--
  }

  if (state === current) await afterLoad()
}

// The bill to the seller in a bill, or the one a payment proof names.
const billIn = (rumor: any) =>
  tagOf(rumor.event.tags, "payee")?.[1] === "fee" ? null : tagOf(rumor.event.tags, "payment")?.[2]

// The bill the user paid runs before any other bill of its order. Two tabs can each have counted
// another one, and the first one that runs is the bill of the order.
const paidBillFirst = (rumors: any[]) => {
  const ordered = [...rumors]

  for (const orderId of new Set(rumors.map(orderOf))) {
    const own = rumors.filter(r => orderOf(r) === orderId && billIn(r))
    const proof = own.find(r => r.kindNumber === 17 && r.author === state!.pk)
    const paid = secrets()[orderId]?.paidBill ?? (proof && billIn(proof))
    const bills = own.filter(r => r.messageType === "PAYMENT_REQUEST")
    const bill = bills.find(r => billIn(r) === paid)

    if (!bill || bill === bills[0]) continue

    ordered.splice(ordered.indexOf(bill), 1)
    ordered.splice(ordered.indexOf(bills[0]), 0, bill)
  }

  return ordered
}

// What counted on this device before runs first, in the order it counted, whatever the clock says of
// it: what comes later then can't undo it. Until all of it was read and opened nothing else runs
// either, or a second bill could take the place of the first. Answers whether the rest may run.
const runKept = async (current: any): Promise<boolean> => {
  if (current.keptRan) return true

  // A read that failed is tried again with the next load. One that takes too long goes on, and the
  // next loads only look whether it has answered.
  current.read ??= current.messages.getAll().catch(() => (current.read = null))
  current.unopened ??= await Promise.race([
    current.read,
    sleep(current.readLate ? 0 : READ_LIMIT).then(() => {
      current.readLate = true

      return null
    }),
  ])

  // A login that declined or didn't answer is asked again on the next loads, 3 times in all.
  if (state === current && current.unopened && current.openTries < 3) {
    const declined = []

    for (const message of current.unopened) {
      const result = await openOne(JSON.stringify(message.wrap))

      if (state !== current) return false

      if (!result.ok && RETRIED.includes(result.reason)) {
        declined.push(message)
        continue
      }

      state.seenWraps.add(message.id)

      if (!result.ok || state.seenRumors.has(result.rumor.idHex)) continue

      state.seenRumors.add(result.rumor.idHex)
      firstSeen(result.rumor.idHex, message.seen)
      current.reopened.push({rumor: result.rumor, n: message.n ?? 0})
    }

    current.unopened = declined
    current.openTries++
    await notePaidBills(current.reopened.map((m: any) => m.rumor))
    await noteFitting(current.reopened.map((m: any) => m.rumor))
  }

  // Another account took over while this load waited: its messages are not this load's to handle.
  if (state !== current) return false

  const missing = !current.unopened ? "unreadable" : current.unopened.length > 0 ? "unopened" : ""

  if (missing && !current.withoutKept) {
    if (missing === "unreadable" || current.openTries === 3) keptOrders.set(missing)

    return false
  }

  // Those without a number are from an older version and counted before all others.
  const bySeen = seenOrder(current.reopened.map((m: any) => m.rumor))
  const reopened = current.reopened.sort((a: any, b: any) => a.n - b.n || bySeen(a.rumor, b.rumor))

  current.keptRan = true
  keptOrders.set(missing ? "without" : "read")
  runAll(paidBillFirst(reopened.map((m: any) => m.rumor)))
  noteOtherBillPaid()

  return true
}

// The user goes on with what the relays still hold, from the next load on.
export const goOnWithoutKept = () => {
  if (state) state.withoutKept = true
}

const processLoad = async (events: any[]) => {
  const current = state
  // One clock reading for the whole batch: a slow signer must not spread it over several
  // seconds, or the order the relay sent the wraps in would replace trade order.
  const now = clock()
  const opened: any[] = []
  let unnoted: any[] = []
  let notedAt = now

  // The first-seen times of a long load are noted once a second, not for each message.
  const noteSeen = () => {
    const seen = firstSeenAll(
      unnoted.map(m => m.rumor.idHex),
      now,
    )

    for (const {rumor, wrap} of unnoted) {
      const orderId = orderOf(rumor)

      state.fresh.set(rumor.idHex, {id: wrap.id, wrap, seen: seen[rumor.idHex]})

      if (!state.unsavedSeen.has(orderId)) state.unsavedSeen.set(orderId, [])
      state.unsavedSeen.get(orderId).push(rumor.idHex)
    }

    keepSeen()
    unnoted = []
    notedAt = clock()
  }

  current.reading ??= runKept(current).finally(() => (current.reading = null))

  // The same messages are passed in again with the next load.
  if (!(await current.reading) || state !== current) return

  current.firstLoad ??= new Set(events.map(e => e.id))

  const open = async (wraps: any[]) => {
    for (const wrap of wraps) {
      if (state.seenWraps.has(wrap.id) || state.opening.has(wrap.id)) continue

      state.opening.add(wrap.id)

      const result = await openOne(JSON.stringify(wrap))

      if (state !== current) return

      const tries = (state.tries.get(wrap.id) ?? 0) + 1

      state.opening.delete(wrap.id)

      if (!result.ok && RETRIED.includes(result.reason) && tries < 3) {
        state.tries.set(wrap.id, tries)
        continue
      }

      state.tries.delete(wrap.id)
      state.seenWraps.add(wrap.id)

      if (!result.ok) continue

      const rumor = result.rumor

      // A private message that names no order is none of ours.
      if (!orderOf(rumor) || state.seenRumors.has(rumor.idHex)) continue

      state.seenRumors.add(rumor.idHex)
      opened.push(rumor)
      unnoted.push({rumor, wrap})

      if (clock() > notedAt) noteSeen()
    }

    noteSeen()
  }

  await open(events)

  if (state !== current) return

  // The user's own steps that the other person has, when no relay handed back the user's own copy.
  noteAnswered(opened)
  await open(
    allWaiting()
      .filter(w => !isUnsent(w.waiting))
      .map(w => w.waiting.wraps[1])
      .filter(own => !events.some(e => e.id === own.id)),
  )

  if (state !== current) return

  await notePaidBills(opened)
  await noteFitting(opened)

  if (state !== current) return

  const waiting = [...state.waiting, ...opened]

  waiting.sort(seenOrder(waiting))
  state.waiting = []
  runAll(waiting)
  keepSeen()
  noteOtherBillPaid()
  void keepCounted(current)
}

// The times of an order's messages are saved once the order has a card here, also before the user
// answers it: after a reload the first proposal under its number must still come first.
const keepSeen = () => {
  const saved = secrets()
  const threads = getThreads()
  const ids: string[] = []

  for (const [orderId, unsaved] of state.unsavedSeen) {
    if (!saved[orderId] && !threads.has(orderId)) continue

    ids.push(...unsaved)
    state.unsavedSeen.delete(orderId)
  }

  saveSeen(ids)
}

// In the order this device first saw them, then by trade step; never by the sender's clock.
const seenOrder = (rumors: any[]) => {
  const seen = firstSeenAll(rumors.map(r => r.idHex))

  return (a: any, b: any) => seen[a.idHex] - seen[b.idHex] || tradeStep(a) - tradeStep(b)
}

const runAll = (rumors: any[]) => {
  // A message whose order has not arrived yet waits for the next batch.
  for (const rumor of rumors) {
    if (rumor.messageType !== "PROPOSAL" && !getThreads().has(orderOf(rumor))) {
      state.waiting.push(rumor)
      continue
    }

    run(rumor, 1)
  }
}

// One write at a time, so the messages are kept in the order they counted.
const keepCounted = async (current: any) => {
  if (current.keeping) return

  current.keeping = true

  try {
    while (current.counted.length > 0) {
      const counted = [...current.counted]

      await Promise.race([
        current.messages.append(counted),
        sleep(READ_LIMIT).then(() => Promise.reject(new Error("the write took too long"))),
      ])
      current.counted.splice(0, counted.length)
      if (state === current) keepFailed.set(false)
    }
  } catch {
    // Tried again with the next load.
    if (state === current) keepFailed.set(true)
  } finally {
    current.keeping = false
  }
}

const orderOf = (rumor: any) => rumor.orderIdHex || tagOf(rumor.event.tags, "order")?.[1]

// A message refused only because its order was not ready is held, and handed back in each time
// that order moves on, for at most 3 tries in all.
const run = (rumor: any, tries: number) => {
  const orderId = orderOf(rumor)
  const thread = getThreads().get(orderId)
  const before = thread?.order?.state
  const linesBefore = thread?.log.length ?? 0
  let words

  judgedAt = firstSeen(rumor.idHex)

  try {
    words = handle(rumor)
  } finally {
    judgedAt = null
  }

  if (words) {
    if (tries === 1) {
      logLine(
        thread,
        "app",
        "wait",
        false,
        `Held until the order moves on: ${words}`,
        failed(900, reasonCode(words.split(" — ")[0])),
      )
      touch(thread)
    }

    if (tries < 3) state.held.push({rumor, tries: tries + 1})

    return
  }

  noteNews(rumor, orderId, linesBefore)

  if (getThreads().get(orderId)?.order?.state === before) return

  const again = state.held.filter((h: any) => orderOf(h.rumor) === orderId)

  state.held = state.held.filter((h: any) => orderOf(h.rumor) !== orderId)
  again.forEach((h: any) => run(h.rumor, h.tries))
}

// --- news: what reached an order since the user last looked ------------------------------

// An order has news when a message from the other person changed it. Each such message is
// counted once by its id, so processing the same messages again after a reload counts the same,
// and the count the user has seen is kept per account and order.
const SEEN_KEY = "nenya-orders-seen"

const noteNews = (rumor: any, orderId: string, linesBefore: number) => {
  const thread = getThreads().get(orderId)

  if (!thread || thread.log.length === linesBefore) return

  // Only the other party of the order brings news, never a stranger who knows its id.
  const other = state!.pk === thread.providerKey ? thread.buyerKey : thread.providerKey

  if (rumor.author !== other) return

  const heard: string[] = thread.fromOther ?? []

  if (heard.includes(rumor.idHex)) return

  thread.fromOther = [...heard, rumor.idHex]
  touch(thread)
}

const seenAll = (): any => {
  try {
    return JSON.parse(localStorage.getItem(SEEN_KEY) || "{}")
  } catch {
    return {}
  }
}

// The ids seen are kept, not a count, so messages a relay returns late or not at all after a
// reload neither come back as news nor hide a new one.
export const newsCount = (thread: any) => {
  const stored = seenAll()[state?.pk ?? ""]?.[thread.orderId]
  const seen = new Set(Array.isArray(stored) ? stored : [])

  return (thread.fromOther ?? []).filter((id: string) => !seen.has(id)).length
}

export const markSeen = (threads: any[]) => {
  if (!state?.pk) return

  const all = seenAll()
  const mine = (all[state.pk] = all[state.pk] ?? {})

  for (const thread of threads) {
    const before = Array.isArray(mine[thread.orderId]) ? mine[thread.orderId] : []

    mine[thread.orderId] = [...new Set([...before, ...(thread.fromOther ?? [])])]
  }

  localStorage.setItem(SEEN_KEY, JSON.stringify(all))
  orderThreads.update(m => new Map(m))
}

// Closed: the library's final states, and a seller's order once the key is out, since nothing
// is left for the seller to do.
const FINAL_STATES = ["SETTLED", "CANCELLED", "EXPIRED", "DISPUTED"]

export const isClosedOrder = (thread: any, role: string) =>
  FINAL_STATES.includes(thread.order?.state) ||
  (role === "maker" && thread.order?.state === "RELEASED")

// Saved with the order, apart for each side, because logging out asks about it without the messages.
const saveEnded = (orderId: string, role: "maker" | "buyer") => {
  const {ended} = secrets()[orderId]

  if (!ended?.[role]) saveSecret(orderId, {ended: {...ended, [role]: true}})
}

// A dispute is not the end for whoever paid, nor for a seller who still has the key. The key of a seller's
// order counts only for the account that locked its file: two accounts on one device can each have an order
// under the same number.
const noteEnded = () => {
  const saved = secrets()
  const me = state!.pk

  for (const thread of getThreads().values()) {
    const role = me === thread.providerKey ? "maker" : "buyer"
    const {ended, keyHex, lockedBy = me} = saved[thread.orderId] ?? {}

    if (!saved[thread.orderId] || ended?.[role] || !isClosedOrder(thread, role)) continue
    if (thread.order.state === "DISPUTED" && !(role === "maker" && thread.release)) continue
    if (role === "maker" && (!keyHex || lockedBy !== me || lockedForOther(thread))) continue

    saveEnded(thread.orderId, role)
  }
}

// What logging out would remove for good, of every account on this device: for each order that is not
// known to be finished, its saved title and why. Read without the messages, since My Orders may never
// have been opened.
export const lostOnLogout = (): {orderId: string; title: string; reasons: string[]}[] => {
  const all = secrets()
  const queue = reviewQueue()

  return [...new Set([...Object.keys(all), ...queue.map(q => q.orderId)])].flatMap(orderId => {
    const {ended = {}, titles = [], unsent = {}, keyHex, paidBill, ...saved} = all[orderId] ?? {}
    const {paidPreimageHex, paidVia, wrongProof} = saved
    const paid =
      paidBill || (paidPreimageHex && paidVia !== "pretend" && paidPreimageHex !== wrongProof)
    const steps = Object.values(unsent).flatMap((waiting: any) => stepsToSend(waiting))
    const reviews = queue.filter(q => q.orderId === orderId).map(q => q.action)
    const reasons = [
      ...(keyHex && !ended.maker ? [LOGOUT_WORDS.key] : []),
      ...(paid && !ended.buyer ? [LOGOUT_WORDS.paid] : []),
      // The key has a reason of its own.
      ...steps.filter(step => step !== "key").map(step => UNSENT_WORDS[step]),
      ...(reviews.includes("post") ? [LOGOUT_WORDS.review] : []),
      ...(reviews.includes("withdraw") ? [LOGOUT_WORDS.reviewRemoval] : []),
    ]

    return reasons.length > 0 ? [{orderId, title: titles[0] ?? "", reasons}] : []
  })
}

// The people whose reviews My Orders shows: the user first, then everyone in the user's orders.
// With openOnly, only the people in orders still open, for the refresh while the screen stays
// open: a review of the user on any order comes with the user's own, and the scores of people in
// closed orders are read once each time the screen opens.
export const reviewPeopleOf = (
  threads: Iterable<any>,
  me: string,
  {openOnly = false}: {openOnly?: boolean} = {},
) => {
  const people = [me]

  for (const thread of threads) {
    const role = me === thread.providerKey ? "maker" : me === thread.buyerKey ? "buyer" : "watcher"

    if (!openOnly || !isClosedOrder(thread, role)) people.push(thread.buyerKey, thread.providerKey)
  }

  return [...new Set(people.filter(Boolean))]
}

// --- the actions each role takes, in order ---------------------------------------

export const proposeOrder = async (listing: any) => {
  const orderId = hex(crypto.getRandomValues(new Uint8Array(32)))
  const terms = new nenya.JsOrderTerms(
    listing.priceMsat,
    listing.feeBasisPoints ?? null,
    String(clock() + 2 * 86_400),
    listing.deliverBySeconds ?? null,
  )
  const built = nenya.buildProposalAgainst(
    listing,
    state!.env,
    envelope([listing.authorPubkey]),
    orderId,
    terms,
    listing.feeRecipient ?? null,
  )

  if (built.ok && hasFee(built.event)) return {sent: false, words: FEE_WORDS.offer}

  return sendOrder(orderId, built, listing.authorPubkey, listing)
}

// An order pressed again while the same one has not gone out is still one order.
const sendOrder = async (orderId: string, built: any, to: string, listing: any) => {
  if (!built.ok) return {sent: false, words: buildWords(built)}

  const tags: string[][] = built.event.tags.map((t: string[]) => [...t])
  const what = JSON.stringify(tags.filter(([name]) => !["order", "expiration"].includes(name)))
  const same = allWaiting().find(
    w => w.step === "order" && goesOut(w.waiting) && w.waiting.what === what,
  )

  if (same) return sendWaiting(same.orderId, "order")

  return sendStep(orderId, "order", built, to, {
    what,
    until: Number(tagOf(tags, "expiration")![1]),
    // The listing's title as the buyer saw it, which a review's text must not contain. It also
    // records that this device proposed the order.
    patch: {titles: [listing.title].filter(Boolean)},
    listing,
  })
}

// An order at a bid's price and terms, accepted before the bid's delivery deadline. The buyer
// always proposes (NENYA-1 decision H): on my own request I buy from the bidder, and on an offer
// my own bid is my counter-offer, so I buy from the offer's author.
export const proposeOrderForBid = async (listing: any, bid: any) => {
  const provider = listing.kind === 30404 ? bid.bidderPubkey : listing.authorPubkey
  const orderId = hex(crypto.getRandomValues(new Uint8Array(32)))
  const twoDays = clock() + 2 * 86_400
  const deliverBy =
    bid.deliverBySeconds === null || bid.deliverBySeconds === undefined
      ? null
      : Number(bid.deliverBySeconds)
  const acceptBy = deliverBy === null ? twoDays : Math.min(twoDays, deliverBy - 60)
  const built = nenya.buildProposalForBid(
    listing,
    bid,
    state!.env,
    envelope([provider]),
    orderId,
    String(acceptBy),
  )

  if (built.ok && hasFee(built.event)) return {sent: false, words: FEE_WORDS.bid}

  return sendOrder(orderId, built, provider, listing)
}

// A deleted or closed listing takes no more orders, so an order not yet accepted stays so. The
// library checks the listing's deadlines but not its status, which is the app's to judge.
// `shown` is the listing as the seller's screen has it, which can be older than the newest version.
export const acceptOrder = async (
  thread: any,
  shown: any = null,
): Promise<Sent & {reviewsOff?: boolean}> => {
  if (orderHasFee(thread)) return {sent: false, words: FEE_WORDS.order}
  if (waitingOf(thread.orderId).accept) return sendWaiting(thread.orderId, "accept")

  const [kind, author, ...d] = thread.item.split(":")
  const events = await loadByFilter(
    [
      {kinds: [parseInt(kind)], authors: [author], "#d": [d.join(":")]},
      {kinds: [5], authors: [author], "#a": [thread.item]},
    ],
    {includeDeleted: true},
  )
  const versions = events
    .filter((e: any) => e.kind === parseInt(kind))
    .sort((a: any, b: any) => b.created_at - a.created_at)
  const deletedAt = Math.max(
    0,
    ...events.filter((e: any) => e.kind === 5).map((e: any) => e.created_at),
  )
  const read = versions.length > 0 ? nenya.decodeListing(JSON.stringify(versions[0])) : null

  if (!read?.ok) return {sent: false, words: "the listing this order is for could not be read"}

  if (deletedAt >= versions[0].created_at || read.listing.status !== "ACTIVE") {
    return {sent: false, words: "this listing was deleted or closed, so it takes no more orders"}
  }

  if (shown && listingChanged(listingParts(shown), read.listing)) {
    return {sent: false, words: changedBeforeAccept(thread.item)}
  }

  // The title the order was accepted under, which a review's text must not contain.
  noteTitles(thread.orderId, [read.listing.title])

  // The acceptance carries the seller's review key and salt (NENYA-1 §19.2). They are not terms, and
  // an acceptance without them is still an acceptance.
  const setup = await sellerReviewRows(thread)
  const built = nenya.buildAgreementAgainst(
    read.listing,
    state!.env,
    envelope([thread.buyerKey], "", setup.rows),
    thread.proposal,
  )
  const sent = await sendStep(thread.orderId, "accept", built, thread.buyerKey, {
    until: Number(thread.order.expirationSeconds ?? Infinity),
    listing: read.listing,
  })

  return {...sent, reviewsOff: sent.sent && setup.rows.length === 0}
}

// This device paid the order's bill. An older version also saved a proof that doesn't fit the bill, which
// pays nothing.
const provedHere = async (thread: any) => {
  const {paidPreimageHex} = secrets()[thread.orderId] ?? {}

  if (!paidPreimageHex) return false

  const bill = thread.requests.provider?.invoice

  return !bill || paidHere(thread) || proofFits(bill, paidPreimageHex).catch(() => true)
}

export const cancelOrder = async (thread: any) => {
  // A cancellation recovers no payment, so a buyer who sent a proof can no longer cancel.
  if (await provedHere(thread)) {
    return {sent: false, words: "a payment proof was already sent for this order"}
  }

  if (waitingOf(thread.orderId).cancel) return sendWaiting(thread.orderId, "cancel")

  // Noted before it goes out: from then on the order shows no code to pay and sends no confirmation
  // for reviews.
  return sendStep(
    thread.orderId,
    "cancel",
    nenya.buildStatusUpdate(envelope([thread.providerKey]), thread.orderId, "cancelled"),
    thread.providerKey,
    {patch: {cancelled: true}},
  )
}

// The user cancelled the order on this device, whether or not a relay took that yet.
export const cancelledHere = (thread: any) => Boolean(secrets()[thread.orderId]?.cancelled)

// The file is locked once per order: a second commit while the first is still uploading
// would make a second key and a second file.
const committing = new Set<string>()

// The key saved for an order is for the item and price its file was locked for. When the order's first
// message is lost, another order can stand under the same number. A key from an older version has no note
// of the two: it is for another order when this one was accepted after the file was locked or not at all,
// which counts only until a bill is out, since clocks change and a buyer who paid is owed the key.
export const lockedForOther = (thread: any) => {
  const {keyHex, at, lockedFor} = secrets()[thread.orderId] ?? {}

  if (!keyHex || !thread.order) return false
  if (lockedFor) {
    return lockedFor.item !== thread.item || lockedFor.priceMsat !== thread.order.priceMsat
  }

  return (
    !thread.requests.provider &&
    Number(thread.acceptance?.createdAtSeconds ?? Infinity) > Number(at)
  )
}

// This device has the key of the file the order promises.
const keyHere = (thread: any) => {
  const {keyHex, x} = secrets()[thread.orderId] ?? {}

  return Boolean(keyHex) && x === thread.commitment?.xHex
}

// Why this device sends no bill for the order, or "" when it may: a buyer who pays needs the key.
export const noBillReason = (thread: any) => {
  if (lockedForOther(thread)) return LOCKED_FOR_OTHER
  if (thread.promised.length > 1) return KEY_WORDS.twoFiles

  return keyHere(thread) ? "" : KEY_WORDS.noBill
}

// Why it sends no key, or "" when it may.
export const noKeyReason = (thread: any) => {
  if (lockedForOther(thread)) return LOCKED_FOR_OTHER

  return keyHere(thread) ? "" : KEY_WORDS.noKey
}

const fileOf = ({name, mimeType, size}: any) =>
  lockedFileWords({name, mimeType, size: Number(size) - 16})

// The file this device locked for the order, for the seller's card.
export const lockedFile = (thread: any) => {
  const saved = secrets()[thread.orderId]
  const counts = !thread.commitment || keyHere(thread)

  return saved?.url && counts && !lockedForOther(thread) ? fileOf(saved) : ""
}

// No message for the buyer was made of it, for example because the login declined.
export const fileNotSent = (thread: any) => Boolean(secrets()[thread.orderId]?.unsealed)

// In one window at a time, where the browser can tell.
export const commitFile = async (
  thread: any,
  plain: Uint8Array,
  mimeType: string,
  name = "",
): Promise<Sent> => {
  const busy = {sent: false, words: "this order's file is still being locked and uploaded"}

  if (committing.has(thread.orderId)) return busy

  committing.add(thread.orderId)

  try {
    const locks = globalThis.navigator?.locks
    const lockAndSend = () => lockAndSendFile(thread, plain, mimeType, name)

    return locks
      ? await locks.request(`nenya-file-${thread.orderId}`, {ifAvailable: true}, held =>
          held ? lockAndSend() : busy,
        )
      : await lockAndSend()
  } finally {
    committing.delete(thread.orderId)
  }
}

const lockAndSendFile = async (
  thread: any,
  plain: Uint8Array,
  mimeType: string,
  name: string,
): Promise<Sent> => {
  const {orderId} = thread
  const me = state!.pk

  if (lockedForOther(thread)) return {sent: false, words: LOCKED_FOR_OTHER}
  if (thread.commitment && !keyHere(thread)) return {sent: false, words: KEY_WORDS.noBill}
  if (plain.length === 0) return {sent: false, words: "the file is empty"}

  if (plain.length > MAX_FILE_BYTES) {
    return {sent: false, words: `the file is over ${MAX_FILE_MB} MB`}
  }

  const clean = stripMetadata(plain)

  // A picture whose metadata could not be removed is not sent at all.
  if (clean.format && !clean.checked) {
    return {
      sent: false,
      words: "this picture could not be read, so its place and time details were not removed",
    }
  }

  const ox = hex(await sha256(clean.bytes))
  let saved = secrets()[orderId]

  // A locked file that was never sealed into a message for the buyer gives way to another one.
  if (!saved?.url || (saved.unsealed && saved.ox !== ox)) {
    // The file's own first bytes name its type when they show a JPEG or PNG.
    const type = clean.format ? `image/${clean.format}` : mimeType

    if (clean.removed > 0) {
      logLine(
        thread,
        "app",
        "strip",
        true,
        `Removed ${clean.removed} metadata part(s), such as place, time and camera, before locking.`,
        done("STRIP", "Metadata removed"),
      )
    } else if (!clean.format && /^(image|video|audio)\//.test(type)) {
      logLine(
        thread,
        "app",
        "strip",
        true,
        `Metadata is removed from JPEG and PNG only; this ${type} file is sent as it is.`,
        done("STRIP", "Sent unchanged"),
      )
    }

    touch(thread)

    const locked = await lockFile(clean.bytes)
    const url = await uploadBlob(locked.blob, locked.x)

    if (!url) {
      return {
        sent: false,
        words:
          locked.blob.length > RELAY_BLOB_MAX
            ? "no file host accepted the locked file"
            : "no file host or relay kept the locked file",
      }
    }

    const before = saved?.x

    saved = secrets()[orderId]

    // One that another window locked or sealed meanwhile stays.
    if (!saved?.url || (saved.unsealed && saved.x === before)) {
      saved = {
        keyHex: hex(locked.key),
        nonceHex: hex(locked.nonce),
        x: locked.x,
        ox: locked.ox,
        size: String(locked.blob.length),
        mimeType: type,
        name,
        url,
        at: String(clock()),
        lockedFor: {item: thread.item, priceMsat: thread.order.priceMsat},
        lockedBy: me,
        unsealed: true,
      }
      saveSecret(orderId, saved)
    }
  }

  if (saved.ox !== ox) return {sent: false, words: otherFileLocked(fileOf(saved))}

  // Committing again resends the very same rumor, so the buyer never sees a second key.
  const built = nenya.buildCommitment(
    new nenya.JsRumorEnvelope(me, saved.at, [[thread.buyerKey]]),
    orderId,
    new nenya.JsCommitment(saved.x, saved.ox, saved.mimeType, saved.size),
    saved.url,
  )
  const {waiting, words} = await sealStep(built, thread.buyerKey)

  if (!waiting) return {sent: false, words}
  if (secrets()[orderId]?.x !== saved.x) return {sent: false, words: KEY_WORDS.changed}

  if (!isUnsent(waitingOf(orderId, me).file)) {
    saveWaiting(orderId, me, {file: waiting}, {unsealed: false})
  }

  return sendWaiting(orderId, "file", me)
}

// When a bill runs out. One that can't be read is for the library to refuse.
const endOf = (invoice: string) => {
  try {
    return expiryOf(invoice)
  } catch {
    return Infinity
  }
}

export const sendBill = async (
  thread: any,
  realInvoice = "",
  {withoutReviews = false}: {withoutReviews?: boolean} = {},
): Promise<Sent & {permissionFailed?: boolean}> => {
  if (orderHasFee(thread)) return {sent: false, words: FEE_WORDS.order}
  if (noBillReason(thread)) return {sent: false, words: noBillReason(thread)}

  const me = state!.pk
  const {orderId} = thread

  // With a real invoice from the seller's own wallet, the trade is a real one: the
  // buyer pays it in their wallet and proves it with the preimage the wallet shows.
  // Without one, the demo writes a pretend bill and vouchers its preimage across.
  const pasted = realInvoice.trim()
  let invoice = pasted.toLowerCase().replace(/^lightning:/, "")
  let preimage: Uint8Array | null = null
  // A send that looked failed may still have reached the buyer, who keeps the first bill it
  // reads. Only a bill this device's library refused can be replaced, or one that ran out before
  // a relay took it. Asked again once sealed, because another send may have gone out while the
  // signer was busy.
  const already = () => {
    const {bill, refusedBill} = secrets()[orderId] ?? {}
    const waiting = waitingOf(orderId, me).bill

    if (isLapsed(waiting)) return ""
    if (bill && bill !== refusedBill && invoice !== bill) {
      return "a real bill was already sent for this order; paste that same bill again"
    }

    return pasted && isUnsent(waiting) && waiting!.what !== invoice
      ? "a pretend bill for this order is still waiting to be sent"
      : ""
  }

  if (already()) return {sent: false, words: already()}

  if (!pasted) {
    const writer = await getBillWriter()

    preimage = crypto.getRandomValues(new Uint8Array(32))
    invoice = writer.write(BigInt(thread.order.priceMsat), await sha256(preimage), clock())
  }

  const until = endOf(invoice)

  // Also the last one again, which is kept as it was sealed.
  if (clock() >= until) return {sent: false, words: BILL_RAN_OUT}

  // A real bill carries the seller's permission for the buyer to review it, when the buyer
  // confirmed the order (NENYA-1 §19.2). A pretend bill never does.
  let extraTags: string[][] = []

  if (pasted && !withoutReviews && thread.review.buyerStatement) {
    const made = await billStatementRows(thread, invoice)

    // Never held back: whether the login declined or the library refused the permission, the
    // seller is offered the bill without it.
    if (!made.rows) {
      return {...(made.refusal ?? {sent: false, words: ""}), permissionFailed: true}
    }

    extraTags = made.rows
  }

  const built = nenya.buildPaymentRequest(
    envelope([thread.buyerKey], "", extraTags),
    thread.orderId,
    "provider",
    invoice,
  )

  const bill = await sealStep(built, thread.buyerKey, {what: invoice, until})

  if (!bill.waiting) return {sent: false, words: bill.words}

  // Sealed together, so a pretend bill that goes out later still has its pretend payment.
  const practice = preimage
    ? await sealStep(
        nenya.buildChat(
          envelope(
            [thread.buyerKey],
            JSON.stringify({lnsim: 1, payee: "provider", invoice, preimageHex: hex(preimage)}),
          ),
          orderId,
        ),
        thread.buyerKey,
      )
    : null

  if (practice && !practice.waiting) return {sent: false, words: practice.words}
  if (already()) return {sent: false, words: already()}

  // One that still waits goes out instead: the buyer never gets two different ones.
  if (!goesOut(waitingOf(orderId, me).bill)) {
    saveWaiting(
      orderId,
      me,
      {bill: bill.waiting, practice: practice?.waiting},
      preimage ? {pretendBill: invoice} : {bill: invoice},
    )
  }

  const sent = await sendWaiting(orderId, "bill", me)

  return sent.sent ? sendWaiting(orderId, "practice", me) : sent
}

export const payAndProve = async (thread: any, realPreimageHex = "") => {
  const stored = thread.requests.provider

  if (!stored) return {sent: false, words: "no accepted bill yet"}

  let preimageHex = realPreimageHex.trim().toLowerCase()
  const typed = Boolean(preimageHex)
  const fits = typed && (await proofFits(stored.invoice, preimageHex).catch(() => false))
  const {cancel, proof} = waitingOf(thread.orderId)

  // A cancellation already went out, so a proof sent now would race it: the seller's device, which
  // may have read the cancellation first, would end the order cancelled while a device that reads
  // both at once ends it paid. The same way, cancelOrder refuses once a proof went out. A
  // cancellation that still waits gives way to the proof of a buyer who paid.
  if (cancelledHere(thread) && !(fits && isUnsent(cancel))) {
    return {
      sent: false,
      words: typed && isUnsent(cancel) ? PAY_WORDS.notThisBill : PAY_WORDS.cancelled,
    }
  }

  if (paidOtherBill(thread)) return {sent: false, words: PAY_WORDS.paidOther}

  // Neither saved nor sent: the seller's device would refuse it without a word to the buyer.
  if (typed && !fits) return {sent: false, words: PAY_WORDS.notThisBill}

  const problem = fileProblem(thread)

  // Not paid from here. A buyer who paid in a wallet can still prove it.
  if (!typed && problem) return {sent: false, words: FILE_WORDS[problem].unpaid}

  const pretend = pretendVouchers(thread)

  // A proof the buyer typed in is for a bill already paid in their wallet, in an order from before
  // this app refused fees, so it still goes out.
  if (!preimageHex && orderHasFee(thread)) return {sent: false, words: FEE_WORDS.order}

  if (!preimageHex) {
    // A bill with the seller's review permission is a real one: the seller's wallet made it. A
    // pretend payment for it would make the trade pretend and block the buyer's review, so only a
    // proof the buyer typed in pays it.
    if (thread.review.billCheck?.valid) return {sent: false, words: PAY_WORDS.realBill}
    if (!thread.vouchers.provider)
      return {sent: false, words: "no pretend payment yet — for a real bill, paste the preimage"}
    if (pretend.length === 0) {
      return {sent: false, words: "the pretend payment does not fit the accepted bill"}
    }

    preimageHex = pretend[0].preimageHex
  }

  // How it was paid decides whether the buyer may review the seller: a pretend payment never. A
  // proof the buyer typed in for a bill that carries the seller's review permission is a real
  // payment, even when the seller also sent that proof as a pretend payment: the seller's wallet
  // made the bill, so the seller knows the proof and could send it to block the review.
  const real =
    typed &&
    (Boolean(thread.review.billCheck?.valid) ||
      !pretend.some((v: any) => v.preimageHex === preimageHex))

  // The proof of a payment, or the same one again, goes out as it was sealed.
  if (proof && (proof.what === preimageHex || paidHere(thread))) {
    return sendWaiting(thread.orderId, "proof")
  }

  // The paid bill is noted here too, because the login may never open the user's own copy of the proof.
  saveWaiting(
    thread.orderId,
    state!.pk,
    {cancel: undefined, proof: undefined},
    {
      paidPreimageHex: preimageHex,
      paidVia: real ? "real" : "pretend",
      paidTyped: typed,
      cancelled: false,
      ...(fits ? {paidBill: stored.invoice} : {}),
    },
  )
  touch(thread)

  const built = nenya.buildReceipt(
    envelope([thread.providerKey]),
    thread.orderId,
    "provider",
    stored.invoice,
    preimageHex,
  )

  return sendStep(thread.orderId, "proof", built, thread.providerKey, {what: preimageHex})
}

// The proof went out and counts here, but a relay may have lost it since, or the seller never got it.
export const canSendProofAgain = (thread: any) =>
  state?.pk === thread.buyerKey && thread.order?.state === "PAID" && Boolean(thread.proofRumor)

// The same message in a new wrap: a seller who has it ignores it.
export const sendProofAgain = async (thread: any): Promise<Sent> => {
  if (isUnsent(waitingOf(thread.orderId).proof)) return sendWaiting(thread.orderId, "proof")

  const same = {ok: true, event: thread.proofRumor.event}

  return sendStep(thread.orderId, "proof", same, thread.providerKey, {
    what: thread.review.ownPreimage,
  })
}

// The seller still has to send the key: the payment is proven.
export const keyDue = (thread: any) => thread.order?.state === "PAID"

// The key went out, but a relay may have lost it since, or an older version of the app counted a key
// that no relay took. The seller's device never learns whether the buyer opened the file.
export const canSendKeyAgain = (thread: any) =>
  state?.pk === thread.providerKey && thread.order?.state === "RELEASED" && !noKeyReason(thread)

export const releaseKey = async (thread: any): Promise<Sent> => {
  const secret = secrets()[thread.orderId]
  const {key} = waitingOf(thread.orderId)

  if (noKeyReason(thread)) return {sent: false, words: noKeyReason(thread)}
  if (key && (isUnsent(key) || keyDue(thread))) return sendWaiting(thread.orderId, "key")

  // The same message in a new wrap: a buyer who has it ignores it.
  if (canSendKeyAgain(thread)) {
    const same = {ok: true, event: thread.releaseRumor.event}

    return sendStep(thread.orderId, "key", same, thread.buyerKey)
  }

  // The library takes the settlement itself and throws on none.
  if (!thread.settlements.provider) return {sent: false, words: "no verified payment yet"}

  const built = nenya.buildReleaseAfterPayment(
    envelope([thread.buyerKey]),
    thread.commitmentRumor,
    thread.settlements.provider,
    secret.keyHex,
    secret.nonceHex,
  )

  return sendStep(thread.orderId, "key", built, thread.buyerKey)
}

// The buyer agreed to fetch the file from a host this app does not use by itself.
export const allowFileHost = (thread: any) => {
  thread.hostAllowed = true
  touch(thread)
}

// One run at a time per order: a second run racing the first would find the order already
// settled and log a refused delivery for a file that was delivered.
export const verifyDelivery = async (thread: any) => {
  if (thread.downloads >= 5 || thread.verifyingDelivery) return

  thread.verifyingDelivery = true

  try {
    await verifyDeliveryOnce(thread)
  } finally {
    thread.verifyingDelivery = false
  }
}

const verifyDeliveryOnce = async (thread: any) => {
  const url = thread.fileUrl

  // The card says why.
  if (fileProblem(thread)) return

  // The seller chose this address. Fetching it shows that host the buyer's internet address,
  // so a host other than this app's own waits for the buyer to agree.
  if (otherHost(thread) && !thread.hostAllowed) {
    if (!thread.unknownHost) {
      thread.unknownHost = otherHost(thread)
      logLine(
        thread,
        "app",
        "download",
        true,
        FILE_WORDS.otherHost,
        done("HOST", "Other file host"),
      )
      touch(thread)
    }

    return
  }

  const committed = Number(thread.commitment.sizeBytes)
  const limit = committed > 0 ? committed : MAX_BLOB_BYTES
  const blob = await downloadBlob(url, limit)

  if (!blob) {
    thread.downloads++
    logLine(
      thread,
      "app",
      "download",
      false,
      "The locked file could not be downloaded.",
      failed(601),
    )
    touch(thread)

    return
  }

  logLine(
    thread,
    "app",
    "download",
    true,
    `Downloaded the locked file (${blob.length} bytes).`,
    done("DOWNLOAD", `Downloaded ${sizeWords(blob.length)}`),
  )

  const served = nenya.verifyServedBytes(thread.commitment, hex(blob), null)

  logLine(
    thread,
    "nenya",
    "verifyServedBytes",
    served.ok,
    served.ok
      ? "The downloaded file matches the commitment. Only now may it be unlocked."
      : `Nenya refused the downloaded file before anything was unlocked: ${buildWords(served)}`,
    served.ok ? done("CHECK", "File matches") : failed(602, served.reason),
  )

  if (!served.ok) {
    const step = nenya.stepOrder(
      state!.machine,
      thread.order,
      orderEvent("delivery_refused", {deliveryFailure: "SERVED_BYTES_HASH_MISMATCH"}),
    )

    if (step.order) thread.order = step.order

    touch(thread)

    return
  }

  const plain = await unlockFile(blob, thread.release.keyHex, thread.release.nonceHex)

  if (!plain) {
    const step = nenya.stepOrder(
      state!.machine,
      thread.order,
      orderEvent("delivery_refused", {deliveryFailure: "BLOB_DID_NOT_DECRYPT"}),
    )

    if (step.order) thread.order = step.order

    logLine(thread, "app", "unlock", false, "The key did not unlock the file.", failed(603))
    touch(thread)

    return
  }

  const step = nenya.stepOrder(
    state!.machine,
    thread.order,
    orderEvent("delivery_verified", {
      commitment: thread.commitment,
      servedBytesHex: hex(blob),
      plaintextBytesHex: hex(plain),
    }),
  )

  if (step.ok) {
    thread.order = step.order
    thread.delivered = plain
  } else if (thread.order.state === "RELEASED") {
    if (step.deliveryFailure) {
      const report = nenya.stepOrder(
        state!.machine,
        thread.order,
        orderEvent("delivery_refused", {deliveryFailure: step.deliveryFailure}),
      )

      if (report.order) thread.order = report.order
    }
  }

  logLine(
    thread,
    "nenya",
    "stepOrder(delivery_verified)",
    step.ok,
    step.ok
      ? `Both fingerprints match the promise. Order: ${thread.order.state}.`
      : `Nenya refused the delivery: ${buildWords(step)} — order: ${thread.order.state}.`,
    step.ok ? done("DELIVER", "Delivered") : failed(604, step.reason),
  )
  touch(thread)
}

// --- reviews: the order channel's side (NENYA-1 §19.2) -------------------------------------------
// The seller's acceptance carries its review key Q and a salt. Once the library accepted it, the
// buyer sends one confirmation (a type=7) with its own review key R, a salt and its signed order
// statement, which lets the seller review the buyer. A real bill then carries the seller's signed
// bill statement, which lets the buyer review the seller once paid. Every check is the library's.

const HEX64 = /^[0-9a-f]{64}$/

const reviewRole = (thread: any): "buyer" | "seller" | null =>
  state?.pk === thread.providerKey ? "seller" : state?.pk === thread.buyerKey ? "buyer" : null

// The review values the acceptance carried, read by the library. The buyer uses Q and the salt
// only when they were carried; the backup is the seller's, for the seller's own recovery.
const readAcceptanceReviewKeys = (thread: any, rumor: any) => {
  const read = nenya.readReviewKeyTags(rumor, thread.providerKey, thread.buyerKey)

  thread.review.acceptance = {
    kind: read.kind,
    reviewKey: read.reviewKey ?? null,
    backup: read.backup ?? null,
    salt: read.salt ?? null,
  }

  const pending = thread.review.pending

  thread.review.pending = []
  pending.forEach((r: any) => readConfirmation(thread, r))
}

// A buyer's confirmation. The buyer keeps its own copies (they hold its backup and salt); the
// seller keeps the first one the library finds valid and ignores the rest.
const readConfirmation = (thread: any, rumor: any) => {
  if (rumor.author === state!.pk && state!.pk === thread.buyerKey) {
    const read = nenya.readReviewKeyTags(rumor, thread.providerKey, thread.buyerKey)

    if (
      read.kind === "carried" &&
      !thread.review.ownConfirmations.some((c: any) => c.reviewKey === read.reviewKey)
    ) {
      thread.review.ownConfirmations = [
        ...thread.review.ownConfirmations,
        {reviewKey: read.reviewKey, backup: read.backup, salt: read.salt},
      ]
      count(thread, rumor)
      checkBill(thread)
    }

    return
  }

  if (state!.pk !== thread.providerKey || thread.review.buyerStatement) return

  const acceptance = thread.review.acceptance

  if (!acceptance) {
    thread.review.pending.push(rumor)

    return
  }

  if (acceptance.kind !== "carried") return

  const check = nenya.checkReviewStatementMessage(
    rumor,
    thread.proposal,
    state!.pk,
    acceptance.reviewKey,
    acceptance.salt,
    state!.env,
  )

  if (check.valid) {
    thread.review.buyerStatement = {
      statement: check.statement,
      buyerReviewKey: check.buyerReviewKey,
      buyerSalt: check.buyerSalt,
    }
    count(thread, rumor)
  }
}

// The buyer's review keys that went out: the one this device recorded, and any read back off its
// own confirmations.
const sentReviewKeys = (thread: any) => {
  const saved = reviewSecretOf(thread.orderId, "buyer")
  const keys: any[] = []

  if (saved?.sentAt && saved.key && saved.salt) {
    keys.push({reviewKey: saved.key, salt: saved.salt, backup: saved.backup ?? null})
  }

  for (const c of thread.review.ownConfirmations) {
    if (!keys.some(k => k.reviewKey === c.reviewKey)) keys.push(c)
  }

  return keys
}

const confirmationSent = (thread: any) => sentReviewKeys(thread).length > 0

const billAsked = (thread: any) =>
  `${thread.review.billRumor?.idHex}:${sentReviewKeys(thread)
    .map(k => k.reviewKey)
    .join(",")}`

// The buyer checks the seller's bill with each review key it sent, and keeps the first valid
// answer. Run again when another of its keys turns up.
const checkBill = (thread: any) => {
  const bill = thread.review.billRumor

  if (!bill || !thread.acceptance || state!.pk !== thread.buyerKey) return

  const keys = sentReviewKeys(thread)
  const asked = billAsked(thread)

  if (thread.review.billCheckFor === asked) return

  thread.review.billCheckFor = asked
  thread.review.billCheck = null

  for (const k of keys) {
    const check = nenya.checkBillStatement(
      bill,
      thread.proposal,
      thread.acceptance,
      thread.providerKey,
      k.reviewKey,
      k.salt,
      state!.env,
    )

    thread.review.billCheck = {
      kind: check.kind,
      valid: check.valid,
      statement: check.valid ? check.statement : null,
      reviewKey: k.reviewKey,
      salt: k.salt,
      backup: k.backup,
    }

    if (check.valid) break
  }

  touch(thread)
}

// Done before the pay form shows: true once the bill was checked, or when there is nothing to
// check because the buyer sent no review key.
export const billChecked = (thread: any) =>
  !confirmationSent(thread) ||
  !thread.review.billRumor ||
  thread.review.billCheckFor === billAsked(thread)

// --- the bill this device paid ---------------------------------------------------------------------

const proofFits = async (bill: string, proof: string) =>
  HEX64.test(proof) && hex(await sha256(unhex(proof))) === hex(paymentHashOf(bill)!)

// The bill this device paid is noted once the proof in the user's own payment message fits the bill
// that message names. The proof alone is saved before anything checks it, so it may be mistyped, and
// a practice payment the app made is no payment. A proof the user typed is one, also when the seller
// sent the same proof as a practice payment: the seller knows the proof of a real payment too. Noted
// before the messages run, so no other bill shows its code.
const notePaidBills = async (rumors: any[]) => {
  const {pk: own, proven} = state!

  for (const rumor of rumors.filter(r => r.kindNumber === 17 && r.author === own && billIn(r))) {
    const orderId = rumor.orderIdHex
    const [, , bill, proof] = tagOf(rumor.event.tags, "payment")!

    if (secrets()[orderId]?.paidBill || !(await proofFits(bill, proof).catch(() => false))) continue

    const saved = secrets()[orderId] ?? {}

    // Sent from another device, or before this one was cleared. Without a note of how it was paid, it
    // counts as a payment once the order has another bill.
    if (proof !== saved.paidPreimageHex) proven.set(orderId, bill)
    // An older version saved only how the order was paid.
    else if (saved.paidTyped ?? saved.paidVia === "real") saveSecret(orderId, {paidBill: bill})
  }
}

// Run right after the messages, so no other bill of an order the user paid ever shows its code.
const noteOtherBillPaid = () => {
  for (const [orderId, bill] of state!.proven) {
    const {requests, settlements} = getThreads().get(orderId) ?? {}

    if (!requests?.provider || requests.provider.invoice === bill || settlements.provider) continue

    state!.proven.delete(orderId)
    saveSecret(orderId, {paidBill: bill})
  }
}

// A practice payment is one only when its secret fits the bill it names, as any payment proof must.
const noteFitting = async (rumors: any[]) => {
  const {fitting} = state!

  for (const rumor of rumors.filter(r => r.kindNumber === 14)) {
    try {
      const {lnsim, invoice, preimageHex} = JSON.parse(rumor.event.content)

      if (lnsim && (await proofFits(invoice, preimageHex))) fitting.add(rumor.idHex)
    } catch {
      continue
    }
  }
}

// An older version saved a payment proof before anything checked it. One that doesn't fit the bill and
// is still waiting never goes out.
const dropWrongProofs = async () => {
  const me = state!.pk

  for (const {orderId, step, waiting} of allWaiting()) {
    const thread = getThreads().get(orderId)
    const bill = thread?.requests.provider?.invoice

    if (step !== "proof" || !isUnsent(waiting) || !bill || paidHere(thread)) continue
    if (await proofFits(bill, waiting.what ?? "").catch(() => true)) continue

    saveWaiting(orderId, me, {proof: undefined})
  }

  // Logging out asks about such a proof without the messages, so it is noted that it paid nothing. Only the
  // buyer's own account can tell: another account can have an order under the same number.
  for (const thread of getThreads().values()) {
    const {paidPreimageHex, paidVia, wrongProof} = secrets()[thread.orderId] ?? {}

    if (thread.buyerKey !== me || !paidPreimageHex || paidVia === "pretend") continue
    if (wrongProof === paidPreimageHex) continue
    if (await provedHere(thread)) continue

    saveSecret(thread.orderId, {wrongProof: paidPreimageHex})
  }
}

// This device paid the order: it never shows a code to pay again, whatever bill the order has now.
export const paidHere = (thread: any) => Boolean(secrets()[thread.orderId]?.paidBill)

// This device paid the order, but messages of it were lost, so it is back at a step before the payment.
export const paidAndLost = (thread: any) =>
  paidHere(thread) && ["PROPOSED", "ACCEPTED", "COMMITTED"].includes(thread.order?.state)

// The order has another bill than the paid one, whose message was lost. Its proof fits no other bill.
export const paidOtherBill = (thread: any) =>
  paidHere(thread) &&
  Boolean(thread.requests.provider) &&
  thread.requests.provider.invoice !== secrets()[thread.orderId].paidBill

// --- the buyer's confirmation ---------------------------------------------------------------------

// Orders whose confirmation was tried in this window, for each account, and whether the login app
// then did not approve: a login that did not approve is asked again only on the next open, or
// when the user taps Try again. Kept apart from the orders, which are built again when the account
// changes, so switching accounts and back still offers Try again.
const confirmationTried = new Map<string, boolean>()

const triedKey = (thread: any) => `${state!.pk}:${thread.orderId}`

const confirmFailed = (thread: any) =>
  Boolean(thread.review.confirmFailed || confirmationTried.get(triedKey(thread)))

const shouldConfirm = (thread: any) =>
  Boolean(
    reviewSetup &&
      state!.pk === thread.buyerKey &&
      thread.acceptedOrder &&
      thread.review.acceptance?.kind === "carried" &&
      !cancelled(thread) &&
      !confirmationSent(thread) &&
      !confirmationTried.has(triedKey(thread)),
  )

// This device saved something for the order: it proposed the order, or acted on it.
const knownHere = (thread: any) => Boolean(secrets()[thread.orderId])

// A pretend trade can't be reviewed: a review of it still waiting on this device never goes out.
// Only what waits is dropped, so no login app is asked; what went out before stays out.
const dropPretendReview = (thread: any) => {
  const waiting = queuedFor(state!.pk, thread.orderId)

  if (!waiting || waiting.action !== "post" || !pretendTrade(thread)) return

  const record = myReview(state!.pk, thread.orderId)

  dropQueued(state!.pk, thread.orderId)

  if (record && record.reviewKey === waiting.reviewKey && !record.named) {
    saveMyReview(state!.pk, thread.orderId, {state: record.createdAt ? "posted" : "removed"})
  }
}

// Decided only after a whole load was handled, never inside the handling of one message, so a
// replayed acceptance does not send a second confirmation: one already sent shows up as the
// buyer's own copy or as this device's record. While a message of the first full load waits to be
// opened again or is still being opened, or any sits opened in another load not yet handled, the
// decision waits too, since that message may be the buyer's own copy. One that came later doesn't hold
// it back: anyone can send the user messages that never open.
const afterLoad = async () => {
  for (const thread of getThreads().values()) {
    checkBill(thread)
    dropPretendReview(thread)
    moveOldConfirmation(thread)
  }

  noteEnded()

  const current = state!

  await dropWrongProofs()

  if (state !== current) return

  await resendWaiting()

  if (state !== current || current.loading > 0) return
  if ([...current.tries.keys(), ...current.opening].some(id => current.firstLoad?.has(id))) return

  for (const thread of [...getThreads().values()]) {
    if (shouldConfirm(thread)) {
      // A device with no record of the order waits one more full load after it first saw the
      // acceptance: a relay may hand over the buyer's own copy of a confirmation sent from another
      // device only then. This narrows the gap; it can't close it.
      if (!knownHere(thread) && !thread.review.waited) {
        thread.review.waited = true
        continue
      }

      await confirmOrder(thread)
    }
  }
}

const encryptToSelf = async (text: string) => {
  try {
    const sealed = await state!.source.nip44.encrypt(state!.pk, text)

    return typeof sealed === "string" && sealed ? sealed : null
  } catch {
    return null
  }
}

// An event signed by the user's own login, in the library's object form, or null when the login
// did not sign it.
const signWithLogin = async (event: any) => {
  try {
    const signed = await state!.source.sign({
      kind: event.kind,
      created_at: Number(event.createdAtSeconds),
      tags: event.tags.map((t: string[]) => [...t]),
      content: event.content,
    })

    return signed?.sig && signed.pubkey === state!.pk ? JSON.parse(eventJson(signed)) : null
  } catch {
    return null
  }
}

// A statement signed by the user's login and read back by the library (§19.3).
const signStatement = async (event: any) => {
  const signed = await signWithLogin(event)

  if (!signed) return null

  const check = nenya.checkStatement(eventJson(signed), state!.env)

  return check.verified ? check.statement : null
}

const randomHex = (count: number) => hex(crypto.getRandomValues(new Uint8Array(count)))

// A review key and salt for one side of an order, made once and backed up to the user's own key.
const reviewValues = async (orderId: string, role: "buyer" | "seller") => {
  let values = reviewSecretOf(orderId, role) ?? {}

  if (!values.secret || !values.key || !values.salt) {
    const sk = generateSecretKey()

    values = {key: getPublicKey(sk), secret: hex(sk), salt: randomHex(32)}
  }

  if (!values.backup) {
    const backup = await encryptToSelf(values.secret!)

    if (!backup) return null

    values = {...values, backup}
  }

  saveReviewSecret(orderId, role, values)

  return values as Required<ReviewSecret>
}

const sellerReviewRows = async (thread: any) => {
  if (!reviewSetup) return {rows: [] as string[][]}

  const values = await reviewValues(thread.orderId, "seller")

  if (!values) return {rows: [] as string[][]}

  const rows = nenya.reviewKeyTags(
    values.key,
    values.backup,
    values.salt,
    state!.pk,
    thread.buyerKey,
  )

  return {rows: rows.ok ? rows.rows!.map((r: string[]) => [...r]) : []}
}

const confirmOrder = async (thread: any) => {
  const key = triedKey(thread)

  confirmationTried.set(key, false)
  thread.review.confirming = true
  thread.review.confirmFailed = false
  touch(thread)

  // The screen says what is happening before the login app asks.
  await new Promise(resolve => setTimeout(resolve, 0))

  try {
    const result = await sendConfirmation(thread)

    thread.review.confirmFailed = !result.sent
    confirmationTried.set(key, !result.sent)

    return result
  } finally {
    thread.review.confirming = false
    // A bill that came before the confirmation is checked again with the key now sent.
    checkBill(thread)
    touch(thread)
  }
}

const sendConfirmation = async (thread: any) => {
  const acceptance = thread.review.acceptance
  const values = await reviewValues(thread.orderId, "buyer")

  if (!values) return {sent: false, words: "ENCRYPTION_UNAVAILABLE"}

  const built = nenya.buildOrderStatement(
    state!.pk,
    acceptance.reviewKey,
    acceptance.salt,
    thread.providerKey,
  )

  if (!built.ok) return {sent: false, words: buildWords(built)}

  const statement = await signStatement(built.event)

  if (!statement) return {sent: false, words: "SIGNATURE_UNAVAILABLE"}

  const message = nenya.buildReviewStatementMessage(
    envelope([thread.providerKey]),
    thread.orderId,
    values.key,
    values.backup,
    values.salt,
    statement.json,
  )

  const me = state!.pk
  const {waiting, words} = await sealStep(message, thread.providerKey)

  if (!waiting) return {sent: false, words}

  // A buyer who cancelled while the login app was asking never sends it.
  if (reviewSecretOf(thread.orderId, "buyer")?.sentAt) {
    return {sent: false, words: "this order was already confirmed"}
  }
  if (cancelled(thread)) return {sent: false, words: "this order was cancelled"}

  // Recorded as sent before it goes out: a confirmation is sent at most once.
  saveReviewSecret(thread.orderId, "buyer", {sentAt: String(clock())})
  saveWaiting(thread.orderId, me, {confirm: waiting})

  return sendWaiting(thread.orderId, "confirm", me)
}

const cancelled = (thread: any) =>
  cancelledHere(thread) || getThreads().get(thread.orderId)?.order?.state === "CANCELLED"

// An older version kept the copies of a confirmation in a place of their own.
const moveOldConfirmation = (thread: any) => {
  const wraps = state!.pk === thread.buyerKey && reviewSecretOf(thread.orderId, "buyer")?.unsent

  if (!wraps || !wraps.length) return

  saveReviewSecret(thread.orderId, "buyer", {unsent: null})
  saveWaiting(thread.orderId, state!.pk, {confirm: {wraps, id: wraps[1].id, at: clock()}})
}

// The user tapped Try again after the login app did not approve, or after no relay kept the
// confirmation.
export const retryConfirmation = async (thread: any) => {
  confirmationTried.delete(triedKey(thread))

  if (waitingOf(thread.orderId).confirm && !cancelled(thread)) {
    return sendWaiting(thread.orderId, "confirm")
  }

  return shouldConfirm(thread) ? confirmOrder(thread) : {sent: false, words: ""}
}

// --- the seller's bill ----------------------------------------------------------------------------

const billStatementRows = async (
  thread: any,
  invoice: string,
): Promise<{rows: string[][] | null; refusal?: {sent: boolean; words: string}}> => {
  const held = thread.review.buyerStatement
  const built = nenya.buildBillStatement(
    state!.pk,
    invoice,
    held.buyerReviewKey,
    held.buyerSalt,
    thread.buyerKey,
  )

  if (!built.ok) return {rows: null, refusal: {sent: false, words: buildWords(built)}}

  const statement = await signStatement(built.event)

  if (!statement) return {rows: null}

  const rows = nenya.reviewStatementTag(statement)

  return rows.ok
    ? {rows: rows.rows!.map((r: string[]) => [...r])}
    : {rows: null, refusal: {sent: false, words: buildWords(rows)}}
}

// What the seller's bill form says about reviews: "ready" when the buyer confirmed (a pretend
// bill would then remove the seller's review), "waiting" when the acceptance offered reviews and
// no confirmation came yet, "none" otherwise.
export const sellerBillReview = (thread: any) => {
  if (reviewRole(thread) !== "seller" || pretendTrade(thread)) return "none"
  if (thread.review.acceptance?.kind !== "carried") return "none"

  return thread.review.buyerStatement ? "ready" : "waiting"
}

// --- pretend trades ------------------------------------------------------------------------------

// The pretend payments for the seller's bill: every one that names the stored bill and fits it, or
// every fitting one while no bill is stored. All are kept, so a later one naming another bill hides none.
const pretendVouchers = (thread: any): any[] => {
  const bill = thread.requests.provider

  return thread.allVouchers.filter(
    (v: any) => v.payee === "provider" && v.fits && (!bill || v.invoice === bill.invoice),
  )
}

// The bill of the order can be paid with a practice payment. One with the seller's review permission is a
// real one, so it offers none, which would block the buyer's review.
export const practiceOffered = (thread: any) =>
  Boolean(thread.requests.provider) &&
  !thread.review.billCheck?.valid &&
  pretendVouchers(thread).length > 0

const paidPreimage = (thread: any): string | null =>
  secrets()[thread.orderId]?.paidPreimageHex ?? thread.review.ownPreimage ?? null

// A pretend trade can't be reviewed. For the seller: it sent a pretend bill. For the buyer: how
// this device paid decides. A real payment stays real whatever arrives later: the seller knows the
// real proof too, and could send it as a pretend payment to block the review. Without that record
// (another device, or cleared data), a pretend payment for the bill makes the trade pretend when
// the buyer has not paid yet, or paid with that pretend payment's proof. A bill with the seller's
// review permission can still be paid for real before the buyer paid, so it is not pretend yet.
export const pretendTrade = (thread: any) => {
  const saved = secrets()[thread.orderId] ?? {}
  const vouchers = pretendVouchers(thread)

  if (reviewRole(thread) === "seller") {
    const bill = thread.requests.provider

    return (
      vouchers.length > 0 ||
      Boolean(saved.pretendBill && (!bill || bill.invoice === saved.pretendBill))
    )
  }

  if (saved.paidVia === "real") return false
  if (saved.paidVia === "pretend") return true
  if (vouchers.length === 0) return false

  const paid = paidPreimage(thread)

  if (!paid) return !thread.review.billCheck?.valid

  return vouchers.some((v: any) => v.preimageHex === paid)
}

// --- what the order card shows -------------------------------------------------------------------

const SELLER_ENDED = ["RELEASED", "SETTLED", "DISPUTED", "CANCELLED", "EXPIRED"]
const BUYER_PAID = ["PAID", "RELEASED", "SETTLED", "DISPUTED"]
const BUYER_ENDED = ["SETTLED", "DISPUTED"]

export type ReviewStatus = {
  role: "buyer" | "seller" | null
  subject: string | null
  // "hidden", "reason", "confirming" or "review".
  show: "hidden" | "reason" | "confirming" | "review"
  reason: ReviewReason | null
  // After the trade ended the full button shows, before it a small link.
  ended: boolean
  // Before the end, the other person is the one holding the trade up: the seller's bill waits to
  // be paid, or the buyer paid and waits for the key. Only then does the small link ask about it.
  stalled: boolean
  // The reason comes with a Try again link.
  retry: boolean
}

const status = (
  thread: any,
  show: ReviewStatus["show"],
  reason: ReviewReason | null = null,
  extra: Partial<ReviewStatus> = {},
): ReviewStatus => {
  const role = reviewRole(thread)

  return {
    role,
    subject: role === "seller" ? thread.buyerKey : role === "buyer" ? thread.providerKey : null,
    show,
    reason,
    ended: false,
    stalled: false,
    retry: false,
    ...extra,
  }
}

export const reviewStatus = (thread: any): ReviewStatus => {
  const role = reviewRole(thread)
  const orderState = thread.order?.state

  if (!role || !thread.acceptedOrder) return status(thread, "hidden")

  if (role === "seller") {
    const acceptance = thread.review.acceptance

    // This app tells the buyer not to pay an order with a fee, so not paying it is nothing to review.
    if (orderHasFee(thread) && !thread.settlements.provider) return status(thread, "hidden")
    if (!reviewSetup) return status(thread, "reason", "noSigner")
    if (pretendTrade(thread)) return status(thread, "reason", "pretend")
    if (acceptance?.kind !== "carried") return status(thread, "reason", "ownSetupOff")

    if (!thread.review.buyerStatement) {
      if (orderState === "CANCELLED") return status(thread, "hidden")

      // A buyer who paid and never confirmed: an app without reviews, or a login that declined.
      return status(
        thread,
        "reason",
        thread.settlements.provider ? "buyerUnsupported" : "buyerWaiting",
      )
    }

    const ended = SELLER_ENDED.includes(orderState)

    return status(thread, "review", null, {
      ended,
      stalled: !ended && Boolean(thread.requests.provider) && !thread.settlements.provider,
    })
  }

  // A cancelled order can still be reviewed by a buyer who proved paying the seller's bill: the
  // seller cancelled after the payment, before the proof reached it (NENYA-1 §19.8).
  const paidThenCancelled = orderState === "CANCELLED" && Boolean(thread.settlements.provider)

  const bill = thread.review.billRumor

  if (orderState === "CANCELLED" && !paidThenCancelled) return status(thread, "hidden")
  if (!reviewSetup) return status(thread, "reason", "noSigner")
  if (pretendTrade(thread)) return status(thread, "reason", "pretend")
  if (thread.review.acceptance?.kind !== "carried") return status(thread, "reason", "sellerNoSetup")
  // The seller's app set up reviews, but this bill came without its permission: sent before the
  // confirmation arrived, or sent anyway when the seller's login declined. Said first, whatever the
  // confirmation still waits for: the buyer has to know it before paying.
  if (bill && !thread.review.billCheck?.valid) return status(thread, "reason", "billNoPermission")
  if (thread.review.confirming) return status(thread, "confirming", "confirming")

  if (!confirmationSent(thread)) {
    return confirmFailed(thread)
      ? status(thread, "reason", "confirmFailed", {retry: true})
      : status(thread, "hidden")
  }

  // A valid permission shows the seller got the confirmation, so it no longer holds the review up.
  if (isUnsent(waitingOf(thread.orderId).confirm) && !thread.review.billCheck?.valid) {
    return status(thread, "reason", "confirmUnsent", {retry: true})
  }
  if (!bill) return status(thread, "hidden")
  if (!(BUYER_PAID.includes(orderState) || paidThenCancelled) || !paidPreimage(thread)) {
    return status(thread, "hidden")
  }

  return status(thread, "review", null, {
    ended: BUYER_ENDED.includes(orderState) || paidThenCancelled,
    stalled: orderState === "PAID",
  })
}

// A cancelled order whose real bill (one carrying the seller's review permission) the buyer may
// have paid before the cancellation: the card offers a box for the payment proof, which lets the
// buyer review the seller. Not after this device cancelled, since it then sends no proof.
export const lateProofWanted = (thread: any) =>
  reviewRole(thread) === "buyer" &&
  thread.order?.state === "CANCELLED" &&
  Boolean(thread.requests.provider) &&
  Boolean(thread.review.billCheck?.valid) &&
  !thread.settlements.provider &&
  !cancelledHere(thread) &&
  !paidOtherBill(thread) &&
  !pretendTrade(thread)

// The user's review key for this order and the other person's: a review of the other person
// names the user's key, and their review of the user names theirs.
export const reviewKeysOf = (thread: any) => {
  const role = reviewRole(thread)
  const acceptance = thread.review.acceptance
  const q = acceptance?.kind === "carried" ? acceptance.reviewKey : null

  if (role === "seller") {
    return {myKey: q, theirKey: thread.review.buyerStatement?.buyerReviewKey ?? null}
  }

  if (role === "buyer") {
    const check = thread.review.billCheck
    const mine = check?.valid ? check.reviewKey : (sentReviewKeys(thread)[0]?.reviewKey ?? null)

    return {myKey: mine, theirKey: q}
  }

  return {myKey: null, theirKey: null}
}

// --- posting, changing and removing ----------------------------------------------------------------

// The user's side of the order for reviews: who is reviewed, with which key and salt, and where
// the key's backup is.
const reviewParty = (thread: any) => {
  const role = reviewRole(thread)
  const {myKey, theirKey} = reviewKeysOf(thread)

  if (!role || !myKey) return null

  if (role === "seller") {
    const acceptance = thread.review.acceptance

    return {
      role,
      subject: thread.buyerKey,
      myKey,
      theirKey,
      salt: acceptance.salt,
      backup: acceptance.backup,
    }
  }

  const sent = sentReviewKeys(thread).find(k => k.reviewKey === myKey)

  return {
    role,
    subject: thread.providerKey,
    myKey,
    theirKey,
    salt: sent?.salt ?? null,
    backup: sent?.backup ?? null,
  }
}

// The review key's secret, from this device or else from the backup on the user's own copy of
// the acceptance or confirmation, which only the user's login can open.
const reviewSecret = async (thread: any, party: any) => {
  const saved = reviewSecretOf(thread.orderId, party.role)

  if (saved?.secret && saved.key === party.myKey) return saved.secret

  if (!party.backup) return null

  let plain: unknown

  try {
    plain = await state!.source.nip44.decrypt(state!.pk, party.backup)
  } catch {
    return null
  }

  if (typeof plain !== "string" || !HEX64.test(plain)) return null

  try {
    if (getPublicKey(unhex(plain)) !== party.myKey) return null
  } catch {
    return null
  }

  saveReviewSecret(thread.orderId, party.role, {
    key: party.myKey,
    secret: plain,
    salt: party.salt,
    backup: party.backup,
  })

  return plain
}

// The created_at of the user's newest named review of this person, or its withdrawal, from any
// order: a new version must come after it (§19.8).
const latestNamedVersion = async (subject: string) => {
  const events = await loadByFilter([
    {kinds: [REVIEW_KIND], authors: [state!.pk], "#d": [`p:${subject}`]},
  ]).catch(() => [])
  const recorded = Object.values(myReviews(state!.pk))
    .filter(r => r.subject === subject && r.named)
    .map(r => r.createdAt)

  return [
    ...events.map((e: any) => String(e.created_at)),
    ...recorded,
    lastVersion(state!.pk, subject),
  ].reduce((a: string | null, b: string | null) => later(a, b), null)
}

// What the relays hold of the user's reviews of this person: the one from this order, and the
// user's named one, which can come from another order (a user has one named review of a person).
// keyVersion is the created_at of the newest version this order's review key signed of this
// person, review or take-down alike: a new version without the name must come after it (§19.8),
// also on a device that never sent one. It is read from the reviews of the person, never asked
// for by the review key, which would tie the key to the user's connection.
const relayReviews = async (party: any) => {
  const events = await loadByFilter([
    {kinds: [REVIEW_KIND], "#p": [party.subject], "#t": ["nenya"]},
  ]).catch(() => [])
  const reviews = reviewSummary(party.subject, events).reviews
  const keyVersion = events
    .filter(
      (e: any) =>
        e.kind === REVIEW_KIND &&
        e.pubkey === party.myKey &&
        tagOf(e.tags, "d")?.[1] === `p:${party.subject}`,
    )
    .map((e: any) => String(e.created_at))
    .reduce((a: string | null, b: string | null) => later(a, b), null)

  return {
    mine: reviews.find(r => ownReview(r, state!.pk, party.myKey)) ?? null,
    named: reviews.find(r => r.named && r.author === state!.pk) ?? null,
    keyVersion,
  }
}

// The user's review of this order as the relays hold it, for a device with no record of it.
const postedReview = async (party: any) => {
  const {mine} = await relayReviews(party)

  return mine ? {named: mine.named, createdAt: String(mine.createdAt)} : null
}

const GONE = ["removed", "replaced"]

// A named review from another order with the same person, posted from this device at or after
// this order's own: it took this one's place.
const laterNamedRecord = (subject: string, orderId: string) => {
  const own = myReview(state!.pk, orderId)

  return Object.entries(myReviews(state!.pk)).some(
    ([other, r]) =>
      other !== orderId &&
      r.subject === subject &&
      r.named &&
      !GONE.includes(r.state) &&
      Number(r.createdAt ?? 0) >= Number(own?.createdAt ?? 0),
  )
}

// A named review for this order replaces the user's named review of the same person from any
// other order (§19.7), so those orders' records say so and offer no Remove.
const markReplaced = (subject: string, orderId: string) => {
  for (const [other, r] of Object.entries(myReviews(state!.pk))) {
    if (other !== orderId && r.subject === subject && r.named && !GONE.includes(r.state)) {
      saveMyReview(state!.pk, other, {state: "replaced"})
    }
  }
}

// Every title the order's listing is known to have had, which a review's text must not contain:
// the one the screen shows, the ones this device saw when the order was proposed or accepted, and
// those of every version of the listing the relays still hold. A seller can change the title
// after the trade, so the newest alone is not enough. Null when no title is known at all.
const knownTitles = async (thread: any, shown?: string | null) => {
  const [kind, author, ...d] = thread.item.split(":")
  const events = await loadByFilter(
    [{kinds: [parseInt(kind)], authors: [author], "#d": [d.join(":")]}],
    {includeDeleted: true},
  ).catch(() => [])
  const loaded = events
    .filter((e: any) => e.kind === parseInt(kind))
    .map((e: any) => nenya.decodeListing(JSON.stringify(e)))
    .filter((read: any) => read?.ok)
    .map((read: any) => String(read.listing!.title ?? ""))
  const saved: string[] = secrets()[thread.orderId]?.titles ?? []

  if (loaded.length === 0 && saved.length === 0 && !shown) return null

  const titles = [...new Set([shown ?? "", ...saved, ...loaded].filter(Boolean))]

  noteTitles(thread.orderId, titles)

  return titles
}

// Kept for the order, so a review can still keep a title out after the listing changed it.
const noteTitles = (orderId: string, titles: string[]) => {
  const saved: string[] = secrets()[orderId]?.titles ?? []
  const added = titles.filter(t => t && !saved.includes(t))

  if (added.length > 0 || !secrets()[orderId]) saveSecret(orderId, {titles: [...saved, ...added]})
}

const publishWithLogin = async (built: any, expect: string, subject: string) => {
  if (!built.ok) return {sent: false, words: buildWords(built)}

  const signed = await signWithLogin(built.event)

  if (!signed) return {sent: false, words: REVIEW_WORDS.notSigned}

  if (nenya.decodeReview(eventJson(signed), state!.env).kind !== expect) {
    return {sent: false, words: REVIEW_WORDS.notChecked}
  }

  if (!(await reviewTransport().publishNamed(signed, subject))) {
    return {sent: false, words: REVIEW_WORDS.noRelay}
  }

  noteVersion(state!.pk, subject, signed.created_at)

  return {sent: true, words: "", createdAt: String(signed.created_at)}
}

const withdrawNamed = async (subject: string) =>
  publishWithLogin(
    nenya.buildReviewWithdrawal(
      subject,
      state!.pk,
      String(clock()),
      await latestNamedVersion(subject),
    ),
    "withdrawn",
    subject,
  )

// An anonymous review comes down the way it went out: still waiting, it is simply dropped;
// already out, a withdrawal signed with the review key waits its own random time.
const takeDownAnonymous = async (thread: any, party: any, createdAt: string | null) => {
  const out = [
    lastVersion(party.myKey, party.subject),
    (await relayReviews(party)).keyVersion,
  ].reduce(later, createdAt)

  if (!out) {
    dropQueued(state!.pk, thread.orderId)

    return {sent: true, words: "", queued: false}
  }

  const secret = await reviewSecret(thread, party)

  if (!secret) return {sent: false, words: REVIEW_REASONS.lostKey}

  queueAnonymous({
    owner: state!.pk,
    orderId: thread.orderId,
    subject: party.subject,
    action: "withdraw",
    reviewKey: party.myKey,
    secret,
    previousSeconds: out,
    relays: await reviewTransport().anonymousRelays(party.subject),
  })

  return {sent: true, words: "", queued: true}
}

type ReviewInput = {stars: number; content: string; named: boolean; title?: string}

export const postReview = async (thread: any, input: ReviewInput) => {
  const party = reviewParty(thread)

  if (!party || reviewStatus(thread).show !== "review") {
    return {sent: false, words: REVIEW_WORDS.notAvailable}
  }

  const statement =
    party.role === "buyer"
      ? thread.review.billCheck.statement
      : thread.review.buyerStatement.statement
  const preimage = party.role === "buyer" ? paidPreimage(thread) : null
  const invoice = thread.requests.provider?.invoice ?? secrets()[thread.orderId]?.bill ?? ""
  // The text must not give the trade away: no order number, listing, bill or title. Every title
  // the listing is known to have had counts, not only its newest, and with none known the review
  // is not posted, since its text could not be checked.
  const titles = await knownTitles(thread, input.title)

  if (!titles) return {sent: false, words: REVIEW_WORDS.noTitle}

  const forbidden = [thread.orderId, thread.item, invoice, ...titles].filter(Boolean)
  const prior = await priorReview(thread, party)
  const now = String(clock())
  const base = {
    role: party.role,
    subject: party.subject,
    stars: input.stars,
    content: input.content,
    reviewKey: party.myKey,
  }

  if (input.named) {
    const built = nenya.buildReview(
      statement,
      "NAMED",
      input.stars,
      input.content,
      now,
      await latestNamedVersion(party.subject),
      preimage,
      state!.pk,
      party.salt,
      forbidden,
    )
    const sent = await publishWithLogin(built, "review", party.subject)

    if (!sent.sent) return sent

    // A version of this review without the name comes down: the named one now counts instead.
    if (prior && !prior.named) await takeDownAnonymous(thread, party, prior.createdAt)

    saveMyReview(state!.pk, thread.orderId, {
      ...base,
      named: true,
      createdAt: sent.createdAt,
      state: "posted",
    })
    markReplaced(party.subject, thread.orderId)

    return {sent: true, words: "", queued: false}
  }

  // Without the name, the review must not contain the user's own account either.
  const hidden = [...forbidden, state!.pk, npubEncode(state!.pk)]
  const trial = nenya.buildReview(
    statement,
    "ANONYMOUS",
    input.stars,
    input.content,
    now,
    null,
    preimage,
    null,
    null,
    hidden,
  )

  if (!trial.ok) return {sent: false, words: buildWords(trial)}

  const secret = await reviewSecret(thread, party)

  if (!secret) return {sent: false, words: REVIEW_REASONS.lostKey}

  // A named version comes down first, or it would keep counting; but only when it is still this
  // order's, never a later order's review of the same person.
  if (prior?.named && (await ownsNamed(party, thread.orderId))) {
    const down = await withdrawNamed(party.subject)

    if (!down.sent) return down
  }

  const previous = prior && !prior.named ? prior.createdAt : null

  queueAnonymous({
    owner: state!.pk,
    orderId: thread.orderId,
    subject: party.subject,
    action: "post",
    reviewKey: party.myKey,
    secret,
    // Dated after the newest version this key signed, a take-down included, so a review posted
    // again from a device that never saw the take-down still counts.
    previousSeconds: later(previous, (await relayReviews(party)).keyVersion),
    statementJson: statement.json,
    stars: input.stars,
    content: input.content,
    preimage,
    forbidden: hidden,
    relays: await reviewTransport().anonymousRelays(party.subject),
  })
  saveMyReview(state!.pk, thread.orderId, {
    ...base,
    named: false,
    createdAt: previous,
    state: "queued",
  })

  return {sent: true, words: "", queued: true}
}

// The user's current review for this order: this device's record, or else what the relays hold.
// A record that says the review is gone is checked against the relays too, so a review still
// counted there is never left behind. createdAt is null for an anonymous review that has not gone
// out yet.
const priorReview = async (thread: any, party: any) => {
  const record = myReview(state!.pk, thread.orderId)

  if (record && record.reviewKey === party.myKey && !GONE.includes(record.state)) {
    return {named: record.named, createdAt: record.createdAt}
  }

  return postedReview(party)
}

// Whether the user's named review of this person is still this order's. A named review from a
// later order replaces it (§19.7), and withdrawing would then take that later review down.
const ownsNamed = async (party: any, orderId: string) => {
  const {named} = await relayReviews(party)

  return named ? named.reviewKey === party.myKey : !laterNamedRecord(party.subject, orderId)
}

export const removeReview = async (thread: any) => {
  const party = reviewParty(thread)

  if (!party) return {sent: false, words: REVIEW_WORDS.notAvailable, queued: false}

  const posted = await priorReview(thread, party)

  if (!posted) return {sent: true, words: "", queued: false}

  if (posted.named) {
    // Replaced by a later order's review: only this device's record of it goes.
    const owned = await ownsNamed(party, thread.orderId)

    if (owned) {
      const down = await withdrawNamed(party.subject)

      if (!down.sent) return {...down, queued: false}
    }

    saveMyReview(state!.pk, thread.orderId, {
      state: owned ? "removed" : "replaced",
      reviewKey: party.myKey,
    })

    return {sent: true, words: "", queued: false}
  }

  const down = await takeDownAnonymous(thread, party, posted.createdAt)

  if (down.sent) {
    saveMyReview(state!.pk, thread.orderId, {
      state: down.queued ? "removing" : "removed",
      reviewKey: party.myKey,
      named: false,
      createdAt: posted.createdAt,
    })
  }

  return down
}

// What is waiting on this device for this order's review, for the order card.
export const queuedReviewOf = (thread: any) => (state ? queuedFor(state.pk, thread.orderId) : null)
