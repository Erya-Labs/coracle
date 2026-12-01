import {uniq} from "@welshman/lib"
import {LOCAL_RELAY_URL} from "@welshman/net"
import {outbox} from "@welshman/util"
import {portfolioFilter} from "src/domain"
import {env, myLoad} from "src/engine"
import {network, resolveRelays} from "src/engine/core"

// Where a person's portfolio is looked for: the relays they write to, and the app's defaults.
const portfolioRelays = async (pubkey: string) => {
  try {
    return uniq([...(await resolveRelays([outbox(pubkey)])), ...env.DEFAULT_RELAYS])
  } catch {
    return env.DEFAULT_RELAYS
  }
}

// Fetches only the person's portfolio: one event (kind 30078) listing the pictures, up to about
// 60 KB. No picture is fetched here.
//
// By default it returns once half the relays are done. With complete, it waits for every relay
// to answer, close or time out, so it sees a newer copy that only a slow relay holds. With
// skipCache, it asks only the network, not this device's own copy.
//
// Answers how many relays answered (sent the event or said they had nothing more). Zero means
// nothing was heard from the network, so an empty result says nothing about the portfolio.
export const loadPortfolio = async (pubkey: string, {complete = false, skipCache = false} = {}) => {
  const answered = new Set<string>()
  const answer = (url: string) => {
    if (url !== LOCAL_RELAY_URL) answered.add(url)
  }

  const relays = await portfolioRelays(pubkey)
  const filters = [portfolioFilter(pubkey)]
  const onEvent = (_: unknown, url: string) => answer(url)

  if (complete) {
    await network.get().loadComplete({
      relays: skipCache ? relays : [...relays, LOCAL_RELAY_URL],
      filters,
      onEvent,
      onEose: answer,
    })
  } else {
    await myLoad({relays, filters, skipCache, onEvent, onEose: answer})
  }

  return answered.size
}
