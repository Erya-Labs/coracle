import * as nenya from "nenya"
import {schnorr} from "@noble/curves/secp256k1"
import {writable} from "svelte/store"

// Reviews (NENYA-1 §19): the public side. Every rule is the nenya library's: it builds the
// reviews and withdrawals, checks and verifies them, and counts the score. This file only keeps
// the answers, signs anonymous reviews with the review key, holds the queue of anonymous reviews
// and sends them. The order channel's side (keys, statements, the bill check) is in
// marketOrder.ts.

export const REVIEW_KIND = 31555

const HEX64 = /^[0-9a-f]{64}$/

const clock = () => Math.floor(Date.now() / 1000)

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")

// --- fetching ----------------------------------------------------------------------------------

// About 100 people per request (§19.9).
export const reviewFilters = (pubkeys: string[], size = 100) => {
  const unique = [...new Set(pubkeys.filter(pk => HEX64.test(pk)))]
  const filters = []

  for (let at = 0; at < unique.length; at += size) {
    filters.push({kinds: [REVIEW_KIND], "#p": unique.slice(at, at + size), "#t": ["nenya"]})
  }

  return filters
}

// The reviews of one person in the app's event store.
export const reviewsOfFilter = (pubkey: string) => ({
  kinds: [REVIEW_KIND],
  "#p": [pubkey],
  "#t": ["nenya"],
})

// A signed event in the object form the library reads (§7.1): exactly these seven fields.
export const eventJson = (e: any) =>
  JSON.stringify({
    id: e.id,
    pubkey: e.pubkey,
    created_at: e.created_at,
    kind: e.kind,
    tags: e.tags,
    content: e.content,
    sig: e.sig,
  })

// --- verdicts ------------------------------------------------------------------------------------

// Each signature is checked once and its verdict kept by what was checked, so the score of a
// person shown in many places costs one check per review.
const verdicts = new Map<string, string>()

const verify = (pubkey: string, message: string, signature: string) => {
  const key = `${pubkey}:${message}:${signature}`
  let verdict = verdicts.get(key)

  if (!verdict) {
    try {
      verdict = schnorr.verify(signature, message, pubkey) ? "VALID" : "INVALID"
    } catch {
      verdict = "INVALID"
    }

    if (verdicts.size > 20_000) verdicts.clear()

    verdicts.set(key, verdict)
  }

  return verdict
}

export const reviewEnvironment = () =>
  new nenya.JsEnvironment(
    () => String(clock()),
    count => {
      try {
        return hex(crypto.getRandomValues(new Uint8Array(count)))
      } catch {
        return null
      }
    },
    verify,
    null,
  )

// --- the score -----------------------------------------------------------------------------------

export type Tally = {count: number; points: number; good: number; okay: number; bad: number}

export type ReviewEntry = {
  id: string
  author: string
  named: boolean
  // The part the reviewed person played: "seller" or "buyer".
  role: "seller" | "buyer"
  stars: number
  createdAt: number
  content: string
  // One per order and party: the review key of the statement it carries.
  reviewKey: string
}

export type ReviewSummary = {
  subject: string
  named: {total: Tally; seller: Tally; buyer: Tally}
  anonymous: {total: Tally; seller: Tally; buyer: Tally}
  // Only the reviews that count (§19.6), newest first.
  reviews: ReviewEntry[]
  // Reviews left out because the user muted their author.
  mutedHidden: number
}

const tally = (t: any): Tally => ({
  count: t.count,
  points: t.points,
  good: t.good,
  okay: t.okay,
  bad: t.bad,
})

const summary = (s: any) => ({
  total: tally(s.total),
  seller: tally(s.asSeller),
  buyer: tally(s.asBuyer),
})

const ROLES = new Map([
  ["SELLER", "seller"],
  ["BUYER", "buyer"],
])

const entry = (r: any): ReviewEntry | null => {
  const role = ROLES.get(r.role) as "seller" | "buyer" | undefined

  if (!role || (r.mode !== "NAMED" && r.mode !== "ANONYMOUS")) return null

  return {
    id: r.idHex,
    author: r.author,
    named: r.mode === "NAMED",
    role,
    stars: r.stars,
    createdAt: Number(r.createdAtSeconds),
    content: r.content,
    reviewKey: r.reviewKey,
  }
}

const counts = (s: any) => s.named.total.count + s.anonymous.total.count

const summaries = new Map<string, ReviewSummary>()

// The library selects and counts (§19.6); the answer is kept until the events or the muted list
// change.
export const reviewSummary = (
  subject: string,
  events: any[],
  muted: Iterable<string> = [],
): ReviewSummary => {
  const mine = events.filter(e => e?.kind === REVIEW_KIND)
  const silenced = [...muted].filter(pk => mine.some(e => e.pubkey === pk)).sort()
  const key = [
    subject,
    mine
      .map(e => e.id)
      .sort()
      .join(","),
    silenced.join(","),
  ].join("|")
  const kept = summaries.get(key)

  if (kept) return kept

  const env = reviewEnvironment()
  const json = mine.map(eventJson)
  const score = nenya.scoreReviews(subject, json, silenced, env)
  const unmuted = silenced.length > 0 ? nenya.scoreReviews(subject, json, [], env) : score
  const result: ReviewSummary = {
    subject,
    named: summary(score.named),
    anonymous: summary(score.anonymous),
    reviews: score.counted.map(entry).filter(Boolean) as ReviewEntry[],
    mutedHidden: Math.max(0, counts(unmuted) - counts(score)),
  }

  if (summaries.size > 2000) summaries.clear()

  summaries.set(key, result)

  return result
}

// The user's own review for an order: one whose statement names the user's review key for that
// order, written by the user (named) or by that key (anonymous). Anyone the other person gave a
// statement over the user's key could post a review with it too, and that one is not the user's.
export const ownReview = (r: ReviewEntry, me: string, myKey: string) =>
  r.reviewKey === myKey && (r.author === me || r.author === myKey)

// When the user last withdrew their named review of this person, as the library reads the
// withdrawals among these events, or null.
export const namedWithdrawnAt = (subject: string, events: any[], me: string) => {
  const env = reviewEnvironment()
  let at: number | null = null

  for (const e of events) {
    if (e?.kind !== REVIEW_KIND || e.pubkey !== me) continue

    const read = nenya.decodeReview(eventJson(e), env)
    const withdrawal = read.kind === "withdrawn" ? read.withdrawal : null

    if (withdrawal && withdrawal.subject === subject && withdrawal.author === me) {
      at = Math.max(at ?? 0, Number(withdrawal.createdAtSeconds))
    }
  }

  return at
}

// --- signing with the review key --------------------------------------------------------------

// An anonymous review, or its withdrawal, is signed here with the review key's secret: a BIP-340
// signature over the id the library computed. The user's signer never sees that secret.
export const signWithReviewKey = (built: any, secretHex: string) => {
  const text = built?.unsignedJson?.()

  if (!text?.ok || !HEX64.test(secretHex)) return null

  try {
    const unsigned = JSON.parse(text.value)

    return {...unsigned, sig: hex(schnorr.sign(unsigned.id, secretHex))}
  } catch {
    return null
  }
}

// --- sending without a login ---------------------------------------------------------------------

type SocketLike = {
  send: (data: string) => void
  close: () => void
  onopen: any
  onmessage: any
  onerror: any
  onclose: any
}

type SocketMaker = new (url: string) => SocketLike

// One review over one new connection: it carries this event and nothing else, never answers a
// relay's request to log in (NIP-42), and closes once the relay answered. Counts as sent only
// when the relay said it kept the event.
export const sendOverFreshConnection = (
  url: string,
  event: any,
  {Socket, timeoutMs = 10_000}: {Socket?: SocketMaker; timeoutMs?: number} = {},
) =>
  new Promise<boolean>(resolve => {
    const Make = Socket ?? ((globalThis as any).WebSocket as SocketMaker)
    let socket: SocketLike | null = null
    let finished = false

    const finish = (ok: boolean) => {
      if (finished) return

      finished = true
      clearTimeout(timer)

      try {
        socket?.close()
      } catch {
        // already closed
      }

      resolve(ok)
    }

    const timer = setTimeout(() => finish(false), timeoutMs)

    if (!url.startsWith("wss://") && !url.startsWith("ws://")) return finish(false)

    try {
      socket = new Make(url)
    } catch {
      return finish(false)
    }

    socket.onopen = () => socket!.send(JSON.stringify(["EVENT", event]))
    socket.onmessage = (message: any) => {
      let data: any

      try {
        data = JSON.parse(String(message?.data))
      } catch {
        return
      }

      // An AUTH request is left unanswered on purpose.
      if (Array.isArray(data) && data[0] === "OK" && data[1] === event.id) finish(data[2] === true)
    }
    socket.onerror = () => finish(false)
    socket.onclose = () => finish(false)
  })

// An anonymous review to each relay over its own new connection. Sent when one of the `counted`
// relays kept it, or, with no such list, when any relay did. The app counts only its default
// relays: a relay the person reviewed chose could keep the review and still leave it out of
// what it hands others (§19.9), so its word alone never ends the wait.
export const sendAnonymousReview = async (
  event: any,
  relays: string[],
  options: {Socket?: SocketMaker; timeoutMs?: number; counted?: string[]} = {},
) => {
  const urls = [...new Set(relays)]
  const kept = await Promise.all(urls.map(url => sendOverFreshConnection(url, event, options)))
  const counts = (url: string) => !options.counted?.length || options.counted.includes(url)

  return urls.some((url, i) => kept[i] && counts(url))
}

// --- where reviews go ----------------------------------------------------------------------------

// Supplied by the app: a named review goes out like any public event of the user's, to their
// write relays, the subject's read relays and the defaults; an anonymous one goes out over fresh
// connections to the subject's read relays and the defaults, never through the user's own
// relays or the app's event store. The relays of an anonymous review are worked out when it is
// queued, so nothing is looked up for the subject just before it goes out.
export type ReviewTransport = {
  publishNamed: (event: any, subject: string) => Promise<boolean>
  sendAnonymous: (event: any, subject: string, relays?: string[]) => Promise<boolean>
  anonymousRelays: (subject: string) => Promise<string[]>
}

const noTransport: ReviewTransport = {
  publishNamed: async () => false,
  sendAnonymous: async () => false,
  anonymousRelays: async () => [],
}

let transport: ReviewTransport = noTransport

export const connectReviewTransport = (t: Partial<ReviewTransport>) => {
  transport = {...noTransport, ...t}
}

export const reviewTransport = () => transport

// --- what this device posted ---------------------------------------------------------------------

// Bumped whenever a record or the queue changes, so screens read them again.
export const reviewRecords = writable(0)

const bump = () => reviewRecords.update(n => n + 1)

const read = (key: string, fallback: any) => {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") ?? fallback
  } catch {
    return fallback
  }
}

const write = (key: string, value: any) => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // storage full or blocked: the next open starts from what was saved before
  }

  bump()
}

const RECORDS_KEY = "nenya-my-reviews"

export type MyReview = {
  role: "buyer" | "seller"
  subject: string
  named: boolean
  stars: number
  content: string
  reviewKey: string
  // The created_at of the version that went out last, or null while none went out.
  createdAt: string | null
  // "posted", "queued", "removing", "removed", or "replaced" when a named review from a later
  // order with the same person took its place.
  state: string
}

const recordKey = (owner: string, orderId: string) => `${owner}:${orderId}`

export const myReview = (owner: string, orderId: string): MyReview | null =>
  read(RECORDS_KEY, {})[recordKey(owner, orderId)] ?? null

export const myReviews = (owner: string): Record<string, MyReview> => {
  const all = read(RECORDS_KEY, {})
  const mine: Record<string, MyReview> = {}

  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith(`${owner}:`)) mine[key.slice(owner.length + 1)] = value as MyReview
  }

  return mine
}

export const saveMyReview = (owner: string, orderId: string, patch: Partial<MyReview>) => {
  const all = read(RECORDS_KEY, {})
  const key = recordKey(owner, orderId)

  all[key] = {...all[key], ...patch}
  write(RECORDS_KEY, all)

  return all[key] as MyReview
}

// The later of two created_at readings.
export const later = (a: string | null | undefined, b: string | null | undefined) => {
  const x = a ? Number(a) : -1
  const y = b ? Number(b) : -1

  return x < 0 && y < 0 ? null : String(Math.max(x, y))
}

// The created_at of the last version this device sent, for each author and subject: the pair one
// version replaces another under (§19.6). An anonymous review's author is its review key and a
// named one's the user, so a named version and an anonymous one never share a date, and switching
// between them twice still dates each new version after the last one of its kind.
const VERSIONS_KEY = "nenya-review-versions"

export const lastVersion = (author: string, subject: string): string | null =>
  read(VERSIONS_KEY, {})[`${author}:${subject}`] ?? null

export const noteVersion = (author: string, subject: string, createdAt: string | number) => {
  const all = read(VERSIONS_KEY, {})
  const key = `${author}:${subject}`

  all[key] = later(all[key], String(createdAt))
  write(VERSIONS_KEY, all)
}

// --- the anonymous queue -------------------------------------------------------------------------

// An anonymous review waits on this device for 1 to 48 hours. The queue keeps what the review is
// made from, never a signed event: it is built, signed and checked only when it goes out, so its
// date is the day it was published (§19.9).
const QUEUE_KEY = "nenya-review-queue"

export type QueuedReview = {
  id: string
  owner: string
  orderId: string
  subject: string
  action: "post" | "withdraw"
  at: number
  reviewKey: string
  secret: string
  previousSeconds: string | null
  statementJson?: string
  stars?: number
  content?: string
  preimage?: string | null
  forbidden?: string[]
  // The subject's read relays and the defaults, worked out when it was queued.
  relays?: string[]
  // When a send first found no relay that kept it.
  failedAt?: number
  // When a send last found no relay that kept it.
  triedAt?: number
}

export const reviewQueue = (): QueuedReview[] => {
  const items = read(QUEUE_KEY, [])

  return Array.isArray(items) ? items : []
}

const HOUR = 3600

// 1 to 48 hours.
export const randomDelay = (random = Math.random) =>
  HOUR + Math.floor(Math.max(0, Math.min(random(), 0.999999)) * 47 * HOUR)

export const queueAnonymous = (
  item: Omit<QueuedReview, "id" | "at">,
  {now = clock(), random = Math.random}: {now?: number; random?: () => number} = {},
) => {
  const queued: QueuedReview = {
    ...item,
    id: hex(crypto.getRandomValues(new Uint8Array(8))),
    at: now + randomDelay(random),
  }

  // One waiting item per order and person: a newer choice replaces the one still waiting.
  write(QUEUE_KEY, [
    ...reviewQueue().filter(q => !(q.owner === item.owner && q.orderId === item.orderId)),
    queued,
  ])

  return queued
}

export const dropQueued = (owner: string, orderId: string) =>
  write(
    QUEUE_KEY,
    reviewQueue().filter(q => !(q.owner === owner && q.orderId === orderId)),
  )

export const queuedFor = (owner: string, orderId: string) =>
  reviewQueue().find(q => q.owner === owner && q.orderId === orderId) ?? null

// Builds one waiting item at the moment it goes out, or answers why it can't be built.
export const buildQueued = (item: QueuedReview, now = clock(), env = reviewEnvironment()) => {
  const record = myReview(item.owner, item.orderId)
  const previous = [
    record?.reviewKey === item.reviewKey && !record?.named ? record.createdAt : null,
    lastVersion(item.reviewKey, item.subject),
  ].reduce(later, item.previousSeconds)

  if (item.action === "withdraw") {
    const built = nenya.buildReviewWithdrawal(item.subject, item.reviewKey, String(now), previous)

    if (!built.ok) return {event: null, refusal: built}

    const event = signWithReviewKey(built.event, item.secret)
    const check = event ? nenya.decodeReview(eventJson(event), env) : null

    return check?.kind === "withdrawn" ? {event, refusal: null} : {event: null, refusal: check}
  }

  const statement = nenya.checkStatement(item.statementJson ?? "", env)

  if (!statement.verified) return {event: null, refusal: statement}

  const built = nenya.buildReview(
    statement.statement!,
    "ANONYMOUS",
    item.stars ?? 0,
    item.content ?? "",
    String(now),
    previous,
    item.preimage ?? null,
    null,
    null,
    item.forbidden ?? [],
  )

  if (!built.ok) return {event: null, refusal: built}

  const event = signWithReviewKey(built.event, item.secret)
  const check = event ? nenya.decodeReview(eventJson(event), env) : null

  return check?.kind === "review" && check.review?.mode === "ANONYMOUS"
    ? {event, refusal: null}
    : {event: null, refusal: check}
}

let running = false

// The record of this order's review, when it is still about this anonymous item: the same review
// key, and not switched to a named review since. A take-down of the anonymous copy after a switch
// to a named review must leave the named review's record alone.
const anonymousRecord = (item: QueuedReview) => {
  const record = myReview(item.owner, item.orderId)

  return record && record.reviewKey === item.reviewKey && !record.named ? record : null
}

// Sends one built item and records what happened. Answers 1 when a relay that counts kept it.
const sendQueued = async (item: QueuedReview, event: any, now: number) => {
  if (!(await transport.sendAnonymous(event, item.subject, item.relays))) {
    // failedAt is noted once, so the order card can say when no relay has taken it for a long
    // time; triedAt each time, so the next run tries another item first.
    write(
      QUEUE_KEY,
      reviewQueue().map(q =>
        q.id === item.id ? {...q, failedAt: q.failedAt ?? now, triedAt: now} : q,
      ),
    )

    return 0
  }

  noteVersion(item.reviewKey, item.subject, event.created_at)

  const record = anonymousRecord(item)
  // Another tab of the same account, which shares this storage, sent this same item while this
  // one was sending it: the record then says it is posted, dated this version or later.
  const sentByAnotherTab =
    record?.state === "posted" && Number(record.createdAt ?? -1) >= event.created_at
  // Taken back while it was being sent: Remove, a switch to the name, or a pretend trade dropped
  // it, and no newer choice waits for this order. What went out comes down again, signed with the
  // same key and sent the same delayed way.
  const takenBack =
    item.action === "post" &&
    !reviewQueue().some(q => q.id === item.id) &&
    !queuedFor(item.owner, item.orderId) &&
    !sentByAnotherTab

  // Taken off only if no newer choice replaced it while it was being sent.
  write(
    QUEUE_KEY,
    reviewQueue().filter(q => q.id !== item.id),
  )

  if (takenBack) {
    queueAnonymous(
      {
        owner: item.owner,
        orderId: item.orderId,
        subject: item.subject,
        action: "withdraw",
        reviewKey: item.reviewKey,
        secret: item.secret,
        previousSeconds: String(event.created_at),
        relays: item.relays,
      },
      {now},
    )

    if (record) {
      saveMyReview(item.owner, item.orderId, {
        createdAt: later(record.createdAt, String(event.created_at)),
        state: "removing",
      })
    }

    return 1
  }

  const replaced = queuedFor(item.owner, item.orderId)

  if (record) {
    saveMyReview(item.owner, item.orderId, {
      createdAt: later(record.createdAt, String(event.created_at)),
      state: replaced ? record.state : item.action === "withdraw" ? "removed" : "posted",
    })
  }

  return 1
}

// Sends one of the current account's items whose time has come, so one account's queue never goes
// out while another account is logged in. One at most per run: two reviews sent back to back could
// be tied to each other, so the wait between runs spaces them out. Items never tried go first, in
// the order they were queued, then the one tried least recently, so one that no relay takes never
// holds the others up. An item that could not be sent waits for a later run; one that can no longer
// be built is dropped, and the next one is tried. Answers how many went out: 0 or 1.
export const runReviewQueue = async (now = clock(), owner?: string) => {
  if (running) return 0

  running = true

  let sent = 0

  try {
    const due = reviewQueue()
      .filter(q => q.at <= now && (owner === undefined || q.owner === owner))
      .sort((a, b) => (a.triedAt ?? 0) - (b.triedAt ?? 0))

    for (const listed of due) {
      // Read again, so the item goes out as it is stored now.
      const item = reviewQueue().find(q => q.id === listed.id)

      if (!item) continue

      const {event} = buildQueued(item, now)

      if (!event) {
        dropQueued(item.owner, item.orderId)

        const record = anonymousRecord(item)

        // What went out before stays out.
        if (record) {
          saveMyReview(item.owner, item.orderId, {
            state: record.createdAt ? "posted" : "removed",
          })
        }

        continue
      }

      sent = await sendQueued(item, event, now)

      break
    }
  } finally {
    running = false
  }

  return sent
}

// --- what an order card shows --------------------------------------------------------------------

export type OrderReviewView = {
  // The user's own review of the other person for this order. stuck: it has waited more than a
  // day past its time because no relay took it.
  mine: {stars: number; named: boolean; content: string; state: string; stuck: boolean} | null
  // The other person's review of the user for this order.
  theirs: {stars: number} | null
  // The user already has a named review of this person from another order.
  earlierNamed: boolean
}

const DAY = 86_400

const GONE = ["removed", "replaced"]

// myKey is the user's review key for this order and theirKey the other person's: a review of the
// other person carries a statement naming myKey, and their review of the user one naming theirKey.
// withdrawnAt is when the user last withdrew their named review of the other person, as
// namedWithdrawnAt reads it from the relays' events.
export const orderReviewView = ({
  me,
  record,
  queued,
  ofThem,
  ofMe,
  myKey,
  theirKey,
  withdrawnAt = null,
  now = clock(),
}: {
  me: string
  record: MyReview | null
  queued: QueuedReview | null
  ofThem: ReviewSummary | null
  ofMe: ReviewSummary | null
  myKey: string | null
  theirKey: string | null
  withdrawnAt?: number | null
  now?: number
}): OrderReviewView => {
  const found = myKey ? (ofThem?.reviews.find(r => ownReview(r, me, myKey)) ?? null) : null
  const theirs = theirKey ? ofMe?.reviews.find(r => r.reviewKey === theirKey) : null
  const otherNamed = ofThem?.reviews.find(r => r.named && r.author === me && r.reviewKey !== myKey)
  const kept = record && record.reviewKey === myKey ? record : null
  // A named review this device posted that the user took down since, on another device: the
  // relays hold a newer withdrawal of the user's named review of this person, and no named review
  // of this order counted after it.
  const withdrawnElsewhere = Boolean(
    kept?.named &&
      !GONE.includes(kept.state) &&
      withdrawnAt !== null &&
      withdrawnAt > Number(kept.createdAt ?? 0) &&
      !found?.named,
  )
  const ours = withdrawnElsewhere ? null : kept
  // What waits on this device is about this record only while the record is the review without
  // the name, with the same key: after a switch to the name, a waiting take-down of the copy
  // without it says nothing about the named review.
  const pending =
    queued && ours && !ours.named && queued.reviewKey === ours.reviewKey ? queued : null
  // A named review from a later order with the same person took this one's place on the relays.
  const replaced = Boolean(
    ours?.named &&
      otherNamed &&
      otherNamed.createdAt >= Number(ours.createdAt ?? 0) &&
      !found?.named,
  )
  // The relays hold a newer version of this named review, changed on another device.
  const newer =
    ours?.named && found?.named && found.createdAt > Number(ours.createdAt ?? 0) ? found : null

  let mine: OrderReviewView["mine"] = null

  if (ours && !GONE.includes(ours.state) && !replaced) {
    mine = {
      stars: (newer ?? ours).stars,
      named: ours.named,
      content: (newer ?? ours).content,
      state: pending
        ? pending.action === "withdraw"
          ? "removing"
          : "queued"
        : ours.state === "removing"
          ? "removing"
          : "posted",
      stuck: Boolean(pending?.failedAt && now - pending.at > DAY),
    }
  } else if (found && !(kept && GONE.includes(kept.state))) {
    mine = {
      stars: found.stars,
      named: found.named,
      content: found.content,
      state: "posted",
      stuck: false,
    }
  }

  return {mine, theirs: theirs ? {stars: theirs.stars} : null, earlierNamed: Boolean(otherNamed)}
}
