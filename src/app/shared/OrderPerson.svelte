<script lang="ts">
  import {displayPubkey} from "@welshman/domain"
  import {Profiles} from "@welshman/app"
  import Link from "src/partials/Link.svelte"
  import {fromApp} from "src/engine/core"
  import {router} from "src/app/util/router"

  // The other person of an order. Anyone can take another person's name, so a short form of the key
  // always stands next to it, in a place of its own that a long name can't push away.
  export let pubkey: string
  export let label: string

  const name = fromApp($app => $app.use(Profiles).display(pubkey).$)
  const key = displayPubkey(pubkey)
</script>

<span class="flex min-w-0 max-w-full items-baseline gap-1 text-sm">
  <span class="whitespace-nowrap text-neutral-400">{label}</span>
  <Link
    modal
    href={router.at("people").of(pubkey).toString()}
    class="relative z-feature flex min-w-0 items-baseline gap-1">
    {#if $name !== key}
      <bdi class="truncate font-bold">{$name}</bdi>
    {/if}
    <span class="whitespace-nowrap text-neutral-400">{key}</span>
  </Link>
</span>
