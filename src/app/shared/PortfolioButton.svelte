<script lang="ts">
  import {noop} from "@welshman/lib"
  import Button from "src/partials/Button.svelte"
  import {router} from "src/app/util/router"
  import {loadPortfolioSet} from "src/app/util/portfolio"
  import {latestEvent, portfolioFilter, portfolioIds} from "src/domain"
  import {userMutedPubkeys, userSettings} from "src/engine"
  import {deriveEvents} from "src/engine/core"

  export let pubkey: string
  export let label = "See portfolio"

  // Only the person's picture set is fetched here: a short list of picture post ids. No picture
  // post and no picture is loaded until the viewer opens the portfolio, so a stranger's file host
  // never sees this visit (NENYA-1 §12 item 10).
  $: enabled = $userSettings.enable_market
  $: muted = $userMutedPubkeys.has(pubkey)
  $: sets = deriveEvents([portfolioFilter(pubkey)])
  $: count = portfolioIds(latestEvent($sets)).length

  $: if (enabled && !muted) loadPortfolioSet(pubkey).catch(noop)

  const open = () => router.at("market/portfolio").of(pubkey).open()
</script>

{#if enabled && !muted && count > 0}
  <Button class="btn btn-low self-start text-sm" on:click={open}>
    <i class="fa fa-images" />
    {label} ({count})
  </Button>
{/if}
