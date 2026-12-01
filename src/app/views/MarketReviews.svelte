<script lang="ts">
  import {Profiles} from "@welshman/app"
  import FilterChip from "src/app/shared/FilterChip.svelte"
  import PersonBadgeSmall from "src/app/shared/PersonBadgeSmall.svelte"
  import {
    MARKET_OFF,
    OWN_REVIEWS_TITLE,
    RELAYS_CAN_HIDE,
    REVIEW_FILTERS,
    SELF_REVIEW_WARNING,
    anonymousAuthor,
    anonymousFold,
    mutedLine,
    reviewDate,
    reviewSummary,
    reviewsOfFilter,
    reviewsTitle,
    scoreBreakdown,
    scoreClasses,
    starsText,
    tradeLine,
  } from "src/domain"
  import {userMutedPubkeys, userSettings} from "src/engine"
  import {deriveEvents, fromApp, session} from "src/engine/core"
  import {refreshReviews} from "src/app/util/reviews"

  // Everything said about a person in the marketplace: the reviews that count, the anonymous ones
  // apart from the score, and why a score is only as good as who wrote it.
  export let pubkey: string

  const name = fromApp($app => $app.use(Profiles).display(pubkey).$)
  const events = deriveEvents([reviewsOfFilter(pubkey)])

  // "all", "seller" or "buyer".
  let filter = "all"

  $: enabled = $userSettings.enable_market
  $: if (enabled) refreshReviews([pubkey])
  $: own = $session?.pubkey === pubkey
  $: who = own ? "you" : $name
  $: summary = reviewSummary(pubkey, $events, $userMutedPubkeys)
  $: part = (filter === "seller" || filter === "buyer" ? filter : "total") as
    | "total"
    | "seller"
    | "buyer"
  $: named = summary.named[part]
  $: anonymousCount = summary.anonymous[part].count
  $: shown = summary.reviews.filter(r => filter === "all" || r.role === filter)
  $: withNames = shown.filter(r => r.named)
  $: withoutNames = shown.filter(r => !r.named)

  const stars = (n: number) => "★".repeat(n) + "☆".repeat(Math.max(0, 5 - n))
</script>

<div class="flex flex-col gap-4">
  <h1 class="staatliches text-2xl">{own ? OWN_REVIEWS_TITLE : reviewsTitle($name)}</h1>
  {#if !enabled}
    <p class="text-neutral-400">{MARKET_OFF}</p>
  {:else}
    <p class={scoreClasses(named.count > 0 ? named.points : 0)}>
      {scoreBreakdown(named, anonymousCount)}
    </p>
    <div class="flex flex-wrap gap-2">
      {#each REVIEW_FILTERS as [value, label] (value)}
        <FilterChip active={filter === value} on:click={() => (filter = value)}>{label}</FilterChip>
      {/each}
    </div>
    {#each withNames as review (review.id)}
      <div class="flex flex-col gap-1 rounded border border-solid border-neutral-700 p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <PersonBadgeSmall pubkey={review.author} />
          <span class="whitespace-nowrap text-sm">
            <span class="text-accent" aria-hidden="true">{stars(review.stars)}</span>
            {starsText(review.stars)}
          </span>
        </div>
        <p class="text-xs text-neutral-400">
          {tradeLine(review.role, who)} · {reviewDate(review.createdAt)}
        </p>
        {#if review.content}
          <p class="whitespace-pre-wrap break-words text-sm">{review.content}</p>
        {/if}
      </div>
    {/each}
    {#if withoutNames.length > 0}
      <details class="rounded border border-solid border-neutral-700 p-3">
        <summary class="cursor-pointer text-sm text-neutral-400">
          {anonymousFold(withoutNames.length)}
        </summary>
        <div class="mt-3 flex flex-col gap-3">
          {#each withoutNames as review (review.id)}
            <div class="flex flex-col gap-1">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-sm">{anonymousAuthor(review.role)}</span>
                <span class="whitespace-nowrap text-sm">
                  <span class="text-accent" aria-hidden="true">{stars(review.stars)}</span>
                  {starsText(review.stars)}
                </span>
              </div>
              <p class="text-xs text-neutral-400">{reviewDate(review.createdAt)}</p>
              {#if review.content}
                <p class="whitespace-pre-wrap break-words text-sm">{review.content}</p>
              {/if}
            </div>
          {/each}
        </div>
      </details>
    {/if}
    <div class="flex flex-col gap-1 text-xs text-neutral-500">
      <p>{SELF_REVIEW_WARNING}</p>
      {#if summary.mutedHidden > 0}
        <p>{mutedLine(summary.mutedHidden)}</p>
      {/if}
      <p>{RELAYS_CAN_HIDE}</p>
    </div>
  {/if}
</div>
