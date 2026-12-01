<script lang="ts">
  import Card from "src/partials/Card.svelte"
  import Link from "src/partials/Link.svelte"
  import PersonBadgeSmall from "src/app/shared/PersonBadgeSmall.svelte"
  import ReviewScoreChip from "src/app/shared/ReviewScoreChip.svelte"
  import {router} from "src/app/util/router"
  import {activityLabel, msatToSats, listingActivity, sideBadge} from "src/domain"

  export let listing

  const href = router.at("market").of(listing.coordinate).toString()

  $: side = sideBadge(listing.side)
  $: activity = activityLabel(listingActivity(listing))
</script>

<Link {href}>
  <Card interactive>
    <div class="flex items-center justify-between gap-4">
      <div class="flex min-w-0 flex-col gap-1">
        <div class="flex items-center gap-2">
          <span class="whitespace-nowrap rounded px-2 py-1 text-xs {side.classes}">
            {side.label}
          </span>
          <span class="truncate font-bold">{listing.title}</span>
        </div>
        {#if listing.summary}
          <span class="truncate text-sm text-neutral-400">{listing.summary}</span>
        {/if}
        <PersonBadgeSmall pubkey={listing.authorPubkey} />
        <ReviewScoreChip pubkey={listing.authorPubkey} small />
      </div>
      <div class="flex flex-col items-end gap-1 whitespace-nowrap">
        <span class="font-bold">{msatToSats(listing.priceMsat).toLocaleString()} sats</span>
        {#if activity}
          <span class="text-xs text-neutral-400">{activity}</span>
        {/if}
      </div>
    </div>
  </Card>
</Link>
