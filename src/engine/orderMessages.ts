import {DAY, noop, now} from "@welshman/lib"
import {WRAP} from "@welshman/util"
import type {Filter, TrustedEvent} from "@welshman/util"
import {app, network} from "src/engine/core"

// The messages of orders are private messages, so a relay can't tell which of them an order needs, and it
// gives only its newest few hundred at once. A look therefore asks for them page by page.

// The date on a private message lies up to two days before it was sent (NIP-59), and the sender's clock can
// be wrong. One that was sent just now is therefore among those dated since then.
const BACK = 3 * DAY

const PAGE = 500

// The most pages a relay is asked for at one look. The next look goes on from there, so one that never
// comes to an end can't keep the app busy.
const PAGES = 20

// Nobody gets this many private messages dated the same second by chance.
const CROWD = 100

// `ended` is false when the relay didn't answer to the end.
type Page = {events: TrustedEvent[]; ended: boolean}
type Ask = (url: string, filter: Filter, onEvent: () => void) => Promise<Page>

const askRelay: Ask = async (url, filter, onEvent) => {
  const events: TrustedEvent[] = []
  let ended = false
  // Nobody can take back an order message by asking for its deletion, so those count too.
  const add = (event: unknown) => {
    events.push(event as TrustedEvent)
    onEvent()
  }

  await network.get().request({
    relays: [url],
    filters: [filter],
    autoClose: true,
    signal: AbortSignal.timeout(10_000),
    onEvent: add,
    onDeleted: add,
    onEose: () => (ended = true),
  })

  return {events, ended}
}

// One event, asked for at every relay. `ended` is true when all of them answered to the end, so an event that
// none of them gave is on none of them.
export const askForEvent = async (urls: string[], id: string, ask = askRelay) => {
  const pages = await Promise.all(
    urls.map(url => ask(url, {ids: [id]}, noop).catch(() => ({events: [], ended: false}))),
  )

  return {
    events: pages.flatMap(page => page.events),
    ended: pages.length > 0 && pages.every(page => page.ended),
  }
}

export const orderFilter = (pubkey: string): Filter => ({kinds: [WRAP], "#p": [pubkey]})

export const recentOrderFilter = (pubkey: string): Filter => ({
  ...orderFilter(pubkey),
  since: now() - BACK,
})

// How far each relay was read: whatever is dated before `since` was read. A look that is not finished began
// at `began` and goes on at `until`, where the relay gave no answer `silent` times in a row.
type Place = {since: number; began?: number; until?: number; silent?: number}
type Reader = {places: Map<string, Place>; reading: Map<string, Promise<boolean>>; crowded: boolean}

// One for each login. After a change of account the repository is a new one, so all is asked for again.
const readers = new WeakMap<object, Reader>()

const getReader = () => {
  const login = app.get()

  if (!readers.has(login)) {
    readers.set(login, {places: new Map(), reading: new Map(), crowded: false})
  }

  return readers.get(login)!
}

// A relay gave many messages that all have the same date. It gives the same ones each time, and nothing
// tells whether it holds more of them, so one of an order can be missing.
export const ordersMayBeMissing = () => getReader().crowded

// One look at one relay. Answers whether it was read to its end.
const readRelay = async (url: string, pubkey: string, ask: Ask, onEvent: () => void) => {
  const reader = getReader()
  const {places} = reader
  const {since, began = now(), until: start, silent = 0} = places.get(url) ?? {since: 0}
  let until = start ?? Infinity
  let askedForAll = false

  const finish = () => {
    places.set(url, {since: began - BACK})

    return true
  }

  for (let i = 0; i < PAGES && getReader() === reader; i++) {
    // The first page has no earliest date. A step that waited for days goes out with the date it was made.
    const filter = {
      ...orderFilter(pubkey),
      limit: PAGE,
      ...(since > 0 && until < Infinity ? {since} : {}),
      ...(until < Infinity ? {until} : {}),
    }
    const {events, ended} = await ask(url, filter, onEvent)

    if (events.length === 0) {
      if (ended) return finish()

      // The second time in a row, the next look begins with the newest again.
      if (i === 0 && start !== undefined) {
        places.set(url, silent > 0 ? {since} : {since, began, until, silent: 1})
      }

      return false
    }

    until = Math.min(until, ...events.map(e => e.created_at))

    // The next page begins with the second this one ended in, which can hold more messages. A page that is
    // all of one second would only come again, so the next one begins with the second before it.
    if (events.every(e => e.created_at === until)) {
      if (events.length >= CROWD) {
        reader.crowded = true

        // Some relays give more when they are asked for more.
        if (!askedForAll) {
          const all = {...orderFilter(pubkey), since: until, until, limit: 10 * PAGE}

          askedForAll = true
          await ask(url, all, onEvent)
        }
      }

      until--
    }

    // Nothing is dated before 0, and some relays refuse to be asked for it.
    if (until < since) return ended && finish()

    places.set(url, {since, began, until})
  }

  return false
}

// One look at each relay. Waits until half of them were read to the end, all have answered or `wait`
// milliseconds passed, and less than that when none of them gives anything. The others go on, and what they
// bring is in the repository for the next poll.
export const readOrderMessages = (
  urls: string[],
  pubkey: string,
  {ask = askRelay, wait = 10_000}: {ask?: Ask; wait?: number} = {},
) =>
  new Promise<void>(resolve => {
    const {reading} = getReader()
    let open = urls.length
    let toEnd = Math.ceil(urls.length / 2)
    let silent = true

    setTimeout(resolve, wait)
    setTimeout(() => silent && resolve(), wait * 0.3)

    for (const url of urls) {
      if (!reading.has(url)) {
        reading.set(
          url,
          readRelay(url, pubkey, ask, () => (silent = false))
            .catch(() => false)
            .finally(() => reading.delete(url)),
        )
      }

      reading.get(url)!.then(ended => {
        open--
        if (ended) toEnd--
        if (open === 0 || toEnd === 0) resolve()
      })
    }
  })
