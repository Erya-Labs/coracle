<script lang="ts">
  import {get} from "svelte/store"
  import {fly} from "src/util/transition"
  import {LOGOUT_WORDS, lostOnLogout} from "src/domain"
  import {clearStorage} from "src/engine/storage"
  import Button from "src/partials/Button.svelte"
  import Content from "src/partials/Content.svelte"
  import {router} from "src/app/util/router"

  const lost = lostOnLogout()

  // My Orders can tell only of a key and a payment that they are no longer needed.
  const canShorten = lost
    .flatMap(({reasons}) => reasons)
    .some(reason => [LOGOUT_WORDS.key, LOGOUT_WORDS.paid].includes(reason))

  let leaving = false

  // Only the button does this: anyone can send the user a link to this page.
  const logOut = () => {
    leaving = true
    clearStorage()
    localStorage.clear()

    // Do a hard refresh so everything gets totally cleared. Give them a moment to see the state
    // transition. IndexedDB also apparently needs some time
    setTimeout(() => {
      window.location.href = "/notes"
    }, 2000)
  }

  const stay = () => (get(router.history).length > 1 ? router.pop() : router.at("notes").replace())

  document.title = "Log Out"
</script>

<Content size="lg" class={leaving ? "text-center" : ""}>
  {#if leaving}
    <div in:fly={{y: 20}}>{LOGOUT_WORDS.clearing}</div>
  {:else}
    <h2 class="staatliches text-2xl">{LOGOUT_WORDS.ask}</h2>
    <p>{LOGOUT_WORDS.clears}</p>
    {#if lost.length > 0}
      <p>{LOGOUT_WORDS.lost}</p>
      {#if canShorten}
        <p class="text-sm text-neutral-400">{LOGOUT_WORDS.finished}</p>
      {/if}
      <ul class="flex flex-col gap-4">
        {#each lost as { orderId, title, reasons } (orderId)}
          <li>
            <p class="truncate font-bold">{title || `Order ${orderId.slice(0, 8)}…`}</p>
            {#if title}
              <p class="text-sm text-neutral-400">Order {orderId.slice(0, 8)}…</p>
            {/if}
            {#each reasons as reason}
              <p class="text-sm">{reason}</p>
            {/each}
          </li>
        {/each}
      </ul>
    {/if}
    <div class="flex flex-wrap gap-2">
      <Button class="btn btn-danger" on:click={logOut}>{LOGOUT_WORDS.logOut}</Button>
      <Button class="btn" on:click={stay}>{LOGOUT_WORDS.stay}</Button>
    </div>
  {/if}
</Content>
