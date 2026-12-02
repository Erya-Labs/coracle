<script lang="ts">
  import cx from "classnames"
  import {orderScoreLine, reviewSummary, reviewsOfFilter, scoreChip} from "src/domain"
  import {userMutedPubkeys, userSettings} from "src/engine"
  import {deriveEvents} from "src/engine/core"
  import {router} from "src/app/util/router"
  import {requestReviews, requestReviewsApart} from "src/app/util/reviews"

  // A person's review score in the marketplace: "+7 from 9 reviews · plus 3 anonymous". Tapping it
  // opens their reviews. Shown only while the marketplace is on.
  export let pubkey: string
  // On an order card, the other person's part in the order.
  export let role: "seller" | "buyer" | null = null
  // In a list row.
  export let small = false
  // Asked for alone, never together with the other people on the screen: on My Orders, where
  // they are the people the user trades with.
  export let alone = false

  // Not shown, nor asked for, for a person the user muted, as with the portfolio button.
  $: enabled = $userSettings.enable_market && !$userMutedPubkeys.has(pubkey)
  $: if (enabled) (alone ? requestReviewsApart : requestReviews)([pubkey])
  $: events = deriveEvents([reviewsOfFilter(pubkey)])
  $: summary = reviewSummary(pubkey, $events, $userMutedPubkeys)
  $: chip = scoreChip(summary.named.total, summary.anonymous.total.count)

  // Inside a list row, which is a link itself, the tap opens the reviews only.
  const open = (event: Event) => {
    event.preventDefault()
    event.stopPropagation()
    router.at("market/reviews").of(pubkey).open()
  }
</script>

{#if enabled}
  <button
    type="button"
    class={cx(
      $$props.class,
      chip.classes,
      small ? "text-xs" : "text-sm",
      "relative z-feature cursor-pointer self-start text-left underline decoration-dotted underline-offset-2",
    )}
    on:click={open}>
    {role ? orderScoreLine(role, chip) : chip.text}
  </button>
{/if}
