<script lang="ts">
  import {Profiles} from "@welshman/app"
  import PersonPortfolio from "src/app/shared/PersonPortfolio.svelte"
  import {userMutedPubkeys, userSettings} from "src/engine"
  import {fromApp, session} from "src/engine/core"

  export let pubkey: string

  const name = fromApp($app => $app.use(Profiles).display(pubkey).$)

  // The editor inside PersonPortfolio appears only for the owner, logged in with a login that can
  // sign (not "Login as").
  $: own = $session?.pubkey === pubkey
</script>

<div class="flex flex-col gap-4">
  <h1 class="staatliches text-2xl">{own ? "Your portfolio" : `${$name}'s portfolio`}</h1>
  {#if !$userSettings.enable_market}
    <p class="text-neutral-400">
      The marketplace is off, and nothing is fetched while it stays off. Turn on "Enable the
      marketplace" in Settings to see portfolios.
    </p>
  {:else if $userMutedPubkeys.has(pubkey)}
    <p class="text-neutral-400">You have muted this person, so their portfolio is not shown.</p>
  {:else}
    <PersonPortfolio {pubkey} />
  {/if}
</div>
