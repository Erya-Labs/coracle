import {DAY, now} from "@welshman/lib"
import {WRAP} from "@welshman/util"
import type {Filter, TrustedEvent} from "@welshman/util"
import {network} from "src/engine/core"

// The messages of orders are private messages, so a relay can't tell which of them an order needs, and it
// gives only its newest few hundred at once. A look therefore asks for them page by page.

// The date on a private message lies up to two days before it was sent (NIP-59), and the sender's clock can
// be wrong. One that was sent just now is therefore among those dated since then.
const BACK = 3 * DAY

const PAGE = 500

// The most pages a relay is asked for at one look. The next look goes on from there, so one that never
// comes to an end can't keep the app busy.
const PAGES = 20

// `ended` is false when the relay didn't answer to the end.
type Page = {events: TrustedEvent[]; ended: boolean}
type Ask = (url: string, filter: Filter) => Promise<Page>

const askRelay: Ask = async (url, filter) => {
  const events: TrustedEvent[] = []
  let ended = false
  // Nobody can take back an order message by asking for its deletion, so those count too.
  const add = (event: unknown) => events.push(event as TrustedEvent)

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

export const orderFilter = (pubkey: string): Filter => ({kinds: [WRAP], "#p": [pubkey]})

export const recentOrderFilter = (pubkey: string): Filter => ({
  ...orderFilter(pubkey),
  since: now() - BACK,
})

// How far each relay was read for each account: whatever is dated before `since` was read. A look that is
// not finished began at `began` and goes on at `until`.
const places = new Map<string, {since: number; began?: number; until?: number}>()

// One look at one relay. Answers whether it was read to its end.
const readRelay = async (url: string, pubkey: string, ask: Ask) => {
  const key = `${pubkey} ${url}`
  const {since, began = now(), until: start} = places.get(key) ?? {since: 0}
  const seen = new Set<string>()
  let until = start ?? Infinity

  for (let i = 0; i < PAGES; i++) {
    const {events, ended} = await ask(url, {
      ...orderFilter(pubkey),
      limit: PAGE,
      ...(since > 0 ? {since} : {}),
      ...(until < Infinity ? {until} : {}),
    })

    if (events.length === 0) {
      if (ended) places.set(key, {since: began - BACK})

      return ended
    }

    const size = seen.size

    for (const {id, created_at} of events) {
      seen.add(id)
      until = Math.min(until, created_at)
    }

    // The next page begins with the second this one ended in, which can hold more messages, and with the
    // second before it once nothing new came.
    if (seen.size === size) until--

    places.set(key, {since, began, until})
  }

  return false
}

const reading = new Map<string, Promise<boolean>>()

// One look at each relay. Waits until half of them were read to the end, all have answered or `wait`
// milliseconds passed. The others go on, and what they bring is in the repository for the next poll.
export const readOrderMessages = (
  urls: string[],
  pubkey: string,
  {ask = askRelay, wait = 10_000}: {ask?: Ask; wait?: number} = {},
) =>
  new Promise<void>(resolve => {
    let open = urls.length
    let toEnd = Math.ceil(urls.length / 2)

    setTimeout(resolve, wait)

    for (const url of urls) {
      const key = `${pubkey} ${url}`

      if (!reading.has(key)) {
        reading.set(
          key,
          readRelay(url, pubkey, ask)
            .catch(() => false)
            .finally(() => reading.delete(key)),
        )
      }

      reading.get(key)!.then(ended => {
        open--
        if (ended) toEnd--
        if (open === 0 || toEnd === 0) resolve()
      })
    }
  })
