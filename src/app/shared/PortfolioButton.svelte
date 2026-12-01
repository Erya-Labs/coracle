<script lang="ts">
  import {noop} from "@welshman/lib"
  import Button from "src/partials/Button.svelte"
  import {router} from "src/app/util/router"
  import {loadPortfolio} from "src/app/util/portfolio"
  import {latestEvent, portfolioCount, portfolioFilter} from "src/domain"
  import {userMutedPubkeys, userSettings} from "src/engine"
  import {deriveEvents} from "src/engine/core"

  export let pubkey: string
  export let label = "See portfolio"

  // Only the person's portfolio list is fetched here: one event naming the pictures. No
  // picture is loaded until the viewer opens the portfolio, so a stranger's file host never sees
  // this visit (NENYA-1 §12 item 10).
  $: enabled = $userSettings.enable_market
  $: muted = $userMutedPubkeys.has(pubkey)
  $: lists = deriveEvents([portfolioFilter(pubkey)])
  $: count = portfolioCount(latestEvent($lists), pubkey)

  $: if (enabled && !muted) loadPortfolio(pubkey).catch(noop)

  const open = () => router.at("market/portfolio").of(pubkey).open()
</script>

{#if enabled && !muted && count > 0}
  <Button class="btn btn-low self-start text-sm" on:click={open}>
    <i class="fa fa-images" />
    {label} ({count})
  </Button>
{/if}
