import {noop, uniq} from "@welshman/lib"
import {PublishStatus} from "@welshman/net"
import {inbox, normalizeRelayUrl} from "@welshman/util"
import {
  connectReviewTransport,
  reviewFilters,
  runReviewQueue,
  sendAnonymousReview,
} from "src/domain"
import {env, myLoad, userSettings} from "src/engine"
import {getWriteRelays, pubkey, publisher, relayLists, resolveRelays} from "src/engine/core"

// Reviews (NENYA-1 §19.9) are read from the app's default relays and the read relays of the
// people reviewed, and published there too.

// One request reaches at most this many of the people's own relays, beside the defaults.
const MAX_READ_RELAYS = 60

// All of these people's read relays, up to `each` per person. Without a limit the relay router
// keeps only 3 relays in all, which would miss reviews kept only on a person's own relays.
const readRelays = async (pubkeys: string[], each = 5) => {
  try {
    return await resolveRelays(
      pubkeys.map(pk => inbox(pk)),
      {limit: Math.min(MAX_READ_RELAYS, Math.max(3, pubkeys.length * each))},
    )
  } catch {
    return []
  }
}

// --- fetching on public screens: one request for everything a screen shows -----------------------
// Only for people shown in public anyway, such as sellers in the market list. My Orders asks for
// each person alone, below.

const asked = new Set<string>()
let waiting = new Set<string>()
let timer: ReturnType<typeof setTimeout> | null = null

const flush = async () => {
  timer = null

  const people = [...waiting]

  waiting = new Set()

  for (const filter of reviewFilters(people)) {
    const relays = uniq([...env.DEFAULT_RELAYS, ...(await readRelays(filter["#p"]))])

    myLoad({relays, filters: [filter]}).catch(noop)
  }
}

// Asks for the reviews of these people. Asks made in the same moment, from every score on a
// screen, go out together, about 100 people per request; each person is asked for once per visit.
export const requestReviews = (pubkeys: string[]) => {
  if (!userSettings.get().enable_market) return

  for (const pk of pubkeys) {
    if (pk && !asked.has(pk)) {
      asked.add(pk)
      waiting.add(pk)
    }
  }

  if (waiting.size > 0 && !timer) timer = setTimeout(flush, 50)
}

// Asks again, for a screen that wants what changed since.
export const refreshReviews = (pubkeys: string[]) => {
  pubkeys.forEach(pk => asked.delete(pk))
  requestReviews(pubkeys)
}

// --- fetching for My Orders: one person per request ----------------------------------------------

// My Orders shows the people the user trades with. Asked for together, every relay asked would get
// the whole list, so each person is asked for in a request of their own, at the default relays and
// that person's own read relays only; the user's own reviews come from the defaults and the user's
// own read relays. Requests made in the same moment still go out together, one per relay, so a
// relay that several of these people list (or the user and one of them) sees all of them, and the
// default relays see everyone asked for. Only a relay that one person alone lists learns of that
// person and no one else.
//
// One round reaches at most MAX_READ_RELAYS of these people's own relays in all, beside the
// defaults, as one request for a public screen does: up to 5 of each person's, in the order the
// people are given, and once the round holds that many, only those of a person's relays already in
// it.
const loadApart = async (people: string[]) => {
  const own = await Promise.all(people.map(pk => readRelays([pk])))
  const chosen = new Set<string>()

  people.forEach((pk, i) => {
    const relays = own[i].filter(url => {
      if (env.DEFAULT_RELAYS.includes(url) || chosen.has(url)) return true
      if (chosen.size >= MAX_READ_RELAYS) return false

      chosen.add(url)

      return true
    })

    for (const filter of reviewFilters([pk])) {
      myLoad({relays: uniq([...env.DEFAULT_RELAYS, ...relays]), filters: [filter]}).catch(noop)
    }
  })
}

export const requestReviewsApart = (pubkeys: string[]) => {
  if (!userSettings.get().enable_market) return

  const people = uniq(pubkeys).filter(pk => pk && !asked.has(pk))

  people.forEach(pk => asked.add(pk))

  if (people.length > 0) loadApart(people)
}

// Asks again, each person alone, for My Orders, which wants what changed since.
export const refreshReviewsApart = (pubkeys: string[]) => {
  pubkeys.forEach(pk => asked.delete(pk))
  requestReviewsApart(pubkeys)
}

// For one visit to My Orders: the returned function asks, each person alone, for everyone it is
// given that this visit has not asked for yet. Anyone asked for before the visit began is asked
// for again, so the people in closed orders, which the refresh every minute leaves out, are read
// again each time the screen opens. Anyone first asked for during the visit, such as by the score
// on an order card, is not asked for twice.
export const reviewsForVisit = () => {
  const before = new Set(asked)
  const askedHere = new Set<string>()

  return (pubkeys: string[]) => {
    const fresh = uniq(pubkeys).filter(pk => pk && !askedHere.has(pk))

    fresh.forEach(pk => askedHere.add(pk))
    fresh.filter(pk => before.has(pk)).forEach(pk => asked.delete(pk))
    requestReviewsApart(fresh)
  }
}

// --- publishing ------------------------------------------------------------------------------------

const sameRelay = (url: string) => {
  try {
    return normalizeRelayUrl(url)
  } catch {
    return url
  }
}

// Whether a relay that counts kept it: one of `counted`, or, when that is empty, any relay.
const keptAt = (kept: string[], counted: string[]) => {
  const wanted = counted.map(sameRelay)

  return kept.some(url => wanted.length === 0 || wanted.includes(sameRelay(url)))
}

connectReviewTransport({
  // A named review goes out like the user's own public events. It counts as posted only when one
  // of the user's write relays or a default relay kept it: a relay the person reviewed chose could
  // keep it and still leave it out of what it hands others.
  publishNamed: async (event, subject) => {
    const me = pubkey.get()
    const mine = me ? getWriteRelays(me) : []
    const relays = uniq([...mine, ...(await readRelays([subject], 20)), ...env.DEFAULT_RELAYS])
    const pub = publisher.get().publish({event, relays})

    await pub.settled()

    return keptAt(pub.getUrlsWithStatus(PublishStatus.Success), [...mine, ...env.DEFAULT_RELAYS])
  },
  // Worked out when an anonymous review is queued, hours before it goes out, so the lookup of the
  // subject's relays never comes right before the review over the user's own connections.
  anonymousRelays: async subject =>
    uniq([...(await readRelays([subject], 20)), ...env.DEFAULT_RELAYS]),
  // An anonymous one goes over new connections that never log in, one review each, to the
  // subject's read relays and the defaults; never through the user's own relays or the app's
  // event store. An item queued without its relays uses the relay list already held, and
  // fetches nothing. It counts as sent only when a default relay kept it; otherwise it waits and
  // is tried again later.
  sendAnonymous: async (event, subject, relays) =>
    sendAnonymousReview(
      event,
      uniq([
        ...(relays?.length ? relays : relayLists.get().readUrls(subject).get()),
        ...env.DEFAULT_RELAYS,
      ]),
      {counted: env.DEFAULT_RELAYS},
    ),
})

// --- the anonymous queue ---------------------------------------------------------------------------

const MINUTE = 60 * 1000

// Sends the current account's anonymous reviews whose time has come, one per run: a random 1 to
// 15 minutes after the app opens, so they don't go out together with the user's own connections
// opening, then again a random 10 to 15 minutes after each run ends, while the app stays open, so
// two reviews never go out back to back. No fixed timer runs beside it, so no run comes before the
// random first wait. Nothing goes out while the marketplace is off.
export const startReviewQueue = () => {
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const run = async () => {
    const me = pubkey.get()

    if (me && userSettings.get().enable_market) await runReviewQueue(undefined, me).catch(noop)

    if (!stopped) timer = setTimeout(run, 10 * MINUTE + Math.floor(Math.random() * 5 * MINUTE))
  }

  timer = setTimeout(run, MINUTE + Math.floor(Math.random() * 14 * MINUTE))

  return () => {
    stopped = true

    if (timer) clearTimeout(timer)
  }
}
