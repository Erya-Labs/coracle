<script lang="ts">
  import Button from "src/partials/Button.svelte"
  import {UNSENT_WORDS} from "src/domain"

  // A step of an order that the other person doesn't have yet.
  export let step: string
  export let sending: boolean
</script>

<div class="mt-2 flex flex-col gap-2">
  {#if sending}
    <p class="text-sm text-neutral-400">{UNSENT_WORDS.sending}</p>
  {:else}
    <p class="text-sm">{UNSENT_WORDS[step]}</p>
    <p class="text-sm text-neutral-400">{UNSENT_WORDS.again}</p>
    <Button class="btn btn-low self-start" on:click>{UNSENT_WORDS.button}</Button>
  {/if}
</div>
