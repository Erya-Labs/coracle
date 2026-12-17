<script lang="ts">
  import {LISTING_WORDS, listingChangedWords, msatToSats} from "src/domain"
  import type {KeptListing} from "src/domain"

  // The listing of an order was changed after the user's own step; `listing` is how it stood then.
  export let listing: KeptListing
  export let coordinate: string
  export let role: string

  let open = false
</script>

<p class="mt-2 text-sm">
  {listingChangedWords(coordinate, role)}
  <!-- An order from an older version of the app has only the title, which the card shows already. -->
  {#if listing.priceMsat}
    <button
      type="button"
      class="cursor-pointer text-tinted-400 underline"
      aria-expanded={open}
      on:click={() => (open = !open)}>
      {open ? LISTING_WORDS.hide : LISTING_WORDS.show}
    </button>
  {/if}
</p>
{#if open}
  <div
    class="mt-2 flex max-h-96 flex-col gap-1 overflow-auto break-words rounded bg-neutral-800 p-3 text-sm">
    <p class="font-bold">{listing.title}</p>
    <p>{msatToSats(listing.priceMsat).toLocaleString()} sats</p>
    {#if listing.summary}
      <p class="text-neutral-400">{listing.summary}</p>
    {/if}
    {#if listing.content}
      <p class="whitespace-pre-wrap">{listing.content}</p>
    {/if}
  </div>
{/if}
