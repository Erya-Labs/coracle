<script lang="ts">
  import {Profiles, nip01} from "@welshman/app"
  import Button from "src/partials/Button.svelte"
  import {showInfo, showWarning} from "src/partials/Toast.svelte"
  import {
    APPROVE_LINE,
    CANCEL,
    CHANGE,
    CHOOSE_NAME,
    CHOOSE_STARS,
    EARLY_REVIEW_BUYER,
    EARLY_REVIEW_SELLER,
    FEE_LINE,
    HIDE_NAME,
    OFFER_BIDS_LINE,
    PAYMENT_PROOF_LINE,
    POST_REVIEW,
    PUBLIC_BIDS_LINE,
    QUEUED_LINE,
    REMOVE,
    REMOVING_LINE,
    REVIEW_BUYER,
    REVIEW_POSTED,
    REVIEW_QUEUED,
    REVIEW_REMOVED,
    REVIEW_REMOVE_QUEUED,
    REVIEW_SELLER,
    SHOW_NAME,
    STAR_HIGH,
    STAR_LOW,
    STUCK_LINE,
    SWITCH_TO_ANONYMOUS,
    SWITCH_TO_NAMED,
    TEXT_LABEL,
    TEXT_PLACEHOLDER,
    TRY_AGAIN,
    anonymousLines,
    bidFilters,
    doneLine,
    myReview,
    namedLines,
    namedWithdrawnAt,
    notPosted,
    orderReviewView,
    plainWords,
    postReview,
    queuedReviewOf,
    removeReview,
    replacesEarlier,
    retryConfirmation,
    reviewKeysOf,
    reviewReason,
    reviewRecords,
    reviewStatus,
    reviewSummary,
    reviewsOfFilter,
    starLabel,
    theyReviewed,
  } from "src/domain"
  import {noop} from "@welshman/lib"
  import {env, myLoad, userMutedPubkeys} from "src/engine"
  import {canSign, deriveEvents, fromApp, session} from "src/engine/core"

  // The review part of an order card (NENYA-1 §19): why the order can't be reviewed, the button or
  // the small link that opens the form, the form itself, and the reviews once posted.
  export let thread
  export let me: string
  // The listing's title, which the review's text must not contain.
  export let title: string | null = null

  const subject = me === thread.providerKey ? thread.buyerKey : thread.providerKey
  const name = fromApp($app => $app.use(Profiles).display(subject).$)
  const ofThemEvents = deriveEvents([reviewsOfFilter(subject)])
  const ofMeEvents = deriveEvents([reviewsOfFilter(me)])
  // Public bids on this listing by either of the two, which can give an anonymous review away.
  const bidEvents = deriveEvents(bidFilters(thread.item))

  // What this device holds for the review, read again whenever it changes.
  const stored = (_version: number) => ({
    record: myReview(me, thread.orderId),
    queued: queuedReviewOf(thread),
  })

  $: status = reviewStatus(thread)
  $: keys = reviewKeysOf(thread)
  $: view = orderReviewView({
    me,
    record: stored($reviewRecords).record,
    queued: stored($reviewRecords).queued,
    ofThem: reviewSummary(subject, $ofThemEvents, $userMutedPubkeys),
    ofMe: reviewSummary(me, $ofMeEvents, $userMutedPubkeys),
    myKey: keys.myKey,
    theirKey: keys.theirKey,
    // A named review removed on another device shows as removed here too.
    withdrawnAt: namedWithdrawnAt(subject, $ofThemEvents, me),
  })
  $: reviewingSeller = status.role === "buyer"
  $: visible = status.show !== "hidden" || Boolean(view.mine || view.theirs)
  $: localKey = $session?.session?.method === nip01.method
  $: request = thread.item.startsWith("30404:")
  $: offerBids =
    !request && $bidEvents.some(e => [thread.buyerKey, thread.providerKey].includes(e.pubkey))
  // While the pay form shows, the order card says right above it why the trade can't be
  // reviewed, so the line is not repeated here.
  $: payFormShown =
    status.role === "buyer" &&
    thread.order?.state === "AWAITING_PAYMENT" &&
    !thread.settlements.provider &&
    Boolean(thread.requests.provider)
  $: reasonShown =
    (status.show === "reason" || status.show === "confirming") &&
    !(payFormShown && ["sellerNoSetup", "billNoPermission"].includes(status.reason))

  let open = false
  let stars = 0
  let text = ""
  // No default: the reviewer chooses each time.
  let named: boolean | null = null
  let busy = false

  const startForm = () => {
    stars = view.mine?.stars ?? 0
    text = view.mine?.content ?? ""
    named = view.mine ? view.mine.named : null
    open = true

    if (!request) myLoad({relays: env.DEFAULT_RELAYS, filters: bidFilters(thread.item)}).catch(noop)
  }

  $: lines =
    named === true
      ? [
          ...namedLines($name),
          ...(view.earlierNamed ? [replacesEarlier($name)] : []),
          ...(view.mine && !view.mine.named ? [SWITCH_TO_NAMED] : []),
          ...(localKey ? [] : [APPROVE_LINE]),
        ]
      : named === false
        ? [
            ...anonymousLines($name),
            ...(request ? [PUBLIC_BIDS_LINE] : offerBids ? [OFFER_BIDS_LINE] : []),
            ...(thread.order?.feePayeeRequired ? [FEE_LINE] : []),
            ...(view.mine?.named ? [SWITCH_TO_ANONYMOUS] : []),
          ]
        : []

  const post = async () => {
    if (busy || stars < 1 || named === null) return

    busy = true

    try {
      const result: any = await postReview(thread, {
        stars,
        content: text.trim(),
        named,
        title: title ?? "",
      })

      if (!result.sent) return showWarning(notPosted(plainWords(result.words)))

      showInfo(result.queued ? REVIEW_QUEUED : REVIEW_POSTED)
      open = false
    } finally {
      busy = false
    }
  }

  const remove = async () => {
    if (busy) return

    busy = true

    try {
      const result: any = await removeReview(thread)

      if (!result.sent) return showWarning(plainWords(result.words))

      showInfo(result.queued ? REVIEW_REMOVE_QUEUED : REVIEW_REMOVED)
    } finally {
      busy = false
    }
  }

  const retry = async () => {
    const result: any = await retryConfirmation(thread)

    if (!result.sent && result.words) showWarning(plainWords(result.words))
  }
</script>

{#if visible}
  <div class="mt-2 flex flex-col gap-2">
    {#if reasonShown}
      <p class="text-sm text-neutral-400">
        {reviewReason(status.reason)}
        {#if status.retry && $canSign}
          <button type="button" class="cursor-pointer text-tinted-400 underline" on:click={retry}>
            {TRY_AGAIN}
          </button>
        {/if}
      </p>
    {/if}
    {#if view.mine && !open}
      <p class="text-sm">
        {doneLine($name, view.mine.stars, view.mine.named)}
        {#if $canSign}
          {#if status.show === "review"}
            ·
            <button
              type="button"
              class="cursor-pointer text-tinted-400 underline"
              disabled={busy}
              on:click={startForm}>
              {CHANGE}
            </button>
          {/if}
          ·
          <button
            type="button"
            class="cursor-pointer text-tinted-400 underline"
            disabled={busy}
            on:click={remove}>
            {REMOVE}
          </button>
        {/if}
      </p>
      {#if view.mine.stuck}
        <p class="text-xs text-neutral-400">{STUCK_LINE}</p>
      {:else if view.mine.state === "queued"}
        <p class="text-xs text-neutral-400">{QUEUED_LINE}</p>
      {:else if view.mine.state === "removing"}
        <p class="text-xs text-neutral-400">{REMOVING_LINE}</p>
      {/if}
    {:else if status.show === "review" && !open && $canSign}
      {#if status.ended}
        <Button class="btn btn-accent self-start" on:click={startForm}>
          {reviewingSeller ? REVIEW_SELLER : REVIEW_BUYER}
        </Button>
      {:else}
        <button
          type="button"
          class="cursor-pointer self-start text-sm text-tinted-400 underline"
          on:click={startForm}>
          {#if status.stalled}
            {reviewingSeller ? EARLY_REVIEW_SELLER : EARLY_REVIEW_BUYER}
          {:else}
            {reviewingSeller ? REVIEW_SELLER : REVIEW_BUYER}
          {/if}
        </button>
      {/if}
    {/if}
    {#if open && status.show === "review"}
      <form
        class="flex flex-col gap-3 rounded border border-solid border-neutral-600 p-3"
        on:submit|preventDefault={post}>
        <p class="font-bold">{reviewingSeller ? REVIEW_SELLER : REVIEW_BUYER}</p>
        <div class="flex w-48 flex-col gap-1">
          <div class="flex justify-between" role="group">
            {#each [1, 2, 3, 4, 5] as n (n)}
              <button
                type="button"
                class="cursor-pointer text-2xl leading-none"
                class:text-accent={n <= stars}
                class:text-neutral-500={n > stars}
                aria-label={starLabel(n)}
                aria-pressed={n === stars}
                on:click={() => (stars = n)}>
                {n <= stars ? "★" : "☆"}
              </button>
            {/each}
          </div>
          <div class="flex justify-between text-xs text-neutral-400">
            <span>{STAR_LOW}</span>
            <span>{STAR_HIGH}</span>
          </div>
        </div>
        <label class="flex flex-col gap-1 text-sm">
          <span class="text-neutral-400">{TEXT_LABEL}</span>
          <textarea
            class="rounded border border-solid border-neutral-600 bg-transparent px-3 py-2 text-sm"
            rows="3"
            bind:value={text}
            placeholder={TEXT_PLACEHOLDER} />
        </label>
        <div class="flex flex-col gap-2 text-sm">
          <label class="flex cursor-pointer items-center gap-2">
            <input
              type="radio"
              name="review-name-{thread.orderId}"
              value={true}
              bind:group={named} />
            {SHOW_NAME}
          </label>
          <label class="flex cursor-pointer items-center gap-2">
            <input
              type="radio"
              name="review-name-{thread.orderId}"
              value={false}
              bind:group={named} />
            {HIDE_NAME}
          </label>
        </div>
        {#if lines.length > 0 || reviewingSeller}
          <ul class="flex list-disc flex-col gap-1 pl-5 text-xs text-neutral-400">
            {#each lines as line (line)}
              <li>{line}</li>
            {/each}
            {#if reviewingSeller}
              <li>{PAYMENT_PROOF_LINE}</li>
            {/if}
          </ul>
        {/if}
        {#if stars < 1 || named === null}
          <p class="text-xs text-neutral-400">{stars < 1 ? CHOOSE_STARS : CHOOSE_NAME}</p>
        {/if}
        <div class="flex flex-wrap gap-2">
          <Button
            type="submit"
            class="btn btn-accent"
            loading={busy}
            disabled={stars < 1 || named === null}>
            {POST_REVIEW}
          </Button>
          <Button class="btn btn-low" disabled={busy} on:click={() => (open = false)}
            >{CANCEL}</Button>
        </div>
      </form>
    {/if}
    {#if view.theirs}
      <p class="text-sm text-neutral-400">{theyReviewed($name, view.theirs.stars)}</p>
    {/if}
  </div>
{/if}
