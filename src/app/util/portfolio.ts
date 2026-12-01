import {uniq} from "@welshman/lib"
import {outbox} from "@welshman/util"
import {portfolioFilter} from "src/domain"
import {env, myLoad} from "src/engine"
import {resolveRelays} from "src/engine/core"

// Where a person's portfolio is looked for: the relays they write to, and the app's defaults.
export const portfolioRelays = async (pubkey: string) => {
  try {
    return uniq([...(await resolveRelays([outbox(pubkey)])), ...env.DEFAULT_RELAYS])
  } catch {
    return env.DEFAULT_RELAYS
  }
}

// Fetches only the person's picture set (kind 30006): a short list of picture post ids. No
// picture post and no picture is fetched here.
export const loadPortfolioSet = async (pubkey: string, {skipCache = false} = {}) =>
  myLoad({relays: await portfolioRelays(pubkey), filters: [portfolioFilter(pubkey)], skipCache})
