<script lang="ts">
  import {onDestroy, onMount} from "svelte"
  import {noop} from "@welshman/lib"
  import {getAddress} from "@welshman/util"
  import {Capacitor} from "@capacitor/core"
  import {Filesystem, Directory} from "@capacitor/filesystem"
  import FlexColumn from "src/partials/FlexColumn.svelte"
  import Card from "src/partials/Card.svelte"
  import Button from "src/partials/Button.svelte"
  import QRCode from "src/partials/QRCode.svelte"
  import Input from "src/partials/Input.svelte"
  import FilterChip from "src/app/shared/FilterChip.svelte"
  import OrderListingNote from "src/app/shared/OrderListingNote.svelte"
  import OrderPerson from "src/app/shared/OrderPerson.svelte"
  import OrderReview from "src/app/shared/OrderReview.svelte"
  import ReviewScoreChip from "src/app/shared/ReviewScoreChip.svelte"
  import UnsentStep from "src/app/shared/UnsentStep.svelte"
  import {showInfo, showWarning} from "src/partials/Toast.svelte"
  import {
    ACCEPTED_WITHOUT_REVIEWS,
    BILL_PERMISSION_FAILED,
    FEE_WORDS,
    FILE_WORDS,
    KEPT_WORDS,
    LOCKED_FOR_OTHER,
    NO_REVIEW_OF_BUYER,
    ORDER_STATE_LABELS,
    PAY_WORDS,
    PRETEND_BILL_WARNING,
    REVIEW_REASONS,
    REVIEW_WORDS,
    SEND_BILL_ANYWAY,
    UNSENT_WORDS,
    deliveredFile,
    fileNotSentWords,
    listingFilter,
    msatToSats,
    orderDeadlines,
    orderStateLabel,
    plainWords,
    readListing,
    reviewReason,
    roleWords,
    typeAndSize,
    typeOfEnding,
  } from "src/domain"
  import {
    acceptOrder,
    allowFileHost,
    billChecked,
    billRanOut,
    cancelOrder,
    cancelledHere,
    canSendKeyAgain,
    canSendProofAgain,
    checkFile,
    commitFile,
    connectOrderChannel,
    fileForBuyer,
    fileNotSent,
    goOnWithoutKept,
    isClosedOrder,
    keepFailed,
    keptListing,
    keptOrders,
    keyDue,
    lateProofWanted,
    listingChanged,
    lockedFile,
    lockedForOther,
    markSeen,
    MAX_FILE_MB,
    newsCount,
    noBillReason,
    noKeyReason,
    orderChannelCapable,
    orderHasFee,
    orderThreads,
    paidAndLost,
    paidHere,
    paidOtherBill,
    payAndProve,
    practiceOffered,
    processWraps,
    releaseKey,
    reviewPeopleOf,
    reviewStatus,
    sellerBillReview,
    sendBill,
    sendProofAgain,
    sendWaiting,
    unsentOrders,
    unsentStep,
    verifyDelivery,
  } from "src/domain"
  import {
    askForEvent,
    env,
    myLoad,
    orderFilter,
    ordersMayBeMissing,
    publishOrderEvent,
    readOrderMessages,
    recentOrderFilter,
  } from "src/engine"
  import {app, canSign, signer} from "src/engine/core"
  import {storage} from "src/engine/storage"
  import {router} from "src/app/util/router"
  import {refreshReviewsApart, reviewsForVisit} from "src/app/util/reviews"

  let timer
  let reviewTimer
  let myPubkey = ""
  let ready = false

  // The user and everyone the user trades with: their scores and reviews show on the cards. Each
  // is asked for in a request of their own, so a relay only one of them lists learns of no one
  // else; a relay several of them list still sees all of them (src/app/util/reviews.ts). Everyone
  // is asked for once each time the screen opens, and anyone new as they appear.
  const askReviews = reviewsForVisit()

  $: reviewPeople = reviewPeopleOf($orderThreads.values(), myPubkey)
  $: if (ready) askReviews(reviewPeople)
  const fileInputs = {}
  const verifying = new Set()

  // One poll at a time: with a slow login app, a poll can take longer than the 3 seconds between
  // polls, and two loads at once could each decide alone about an order's confirmation.
  let polling = false

  // Each relay is read page by page when the screen opens and every 30 seconds after that, so no number of
  // other messages can hide one of an order. In between only the newest are asked for.
  const LOOK_AGAIN = 30_000
  let lookedAt = 0
  let loaded = false
  let crowded = false

  // For the deadlines, in seconds. It moves on with each long look.
  let now = Math.floor(Date.now() / 1000)

  const poll = async () => {
    if (polling) return

    polling = true

    try {
      if (Date.now() - lookedAt >= LOOK_AGAIN) {
        lookedAt = Date.now()
        now = Math.floor(lookedAt / 1000)
        await readOrderMessages(env.DEFAULT_RELAYS, myPubkey)
      } else {
        await myLoad({
          relays: env.DEFAULT_RELAYS,
          filters: [recentOrderFilter(myPubkey)],
          skipCache: true,
        }).catch(() => null)
      }

      // Nobody can take back an order message by asking for its deletion.
      await processWraps(
        app.get().repository.query([orderFilter(myPubkey)], {includeDeleted: true}),
      )
      loaded = true
      crowded = ordersMayBeMissing()
    } finally {
      polling = false
    }

    for (const thread of $orderThreads.values()) {
      if (roleIn(thread) !== "buyer") continue

      checkFile(thread, id => askForEvent(env.DEFAULT_RELAYS, id))

      if (
        thread.order?.state === "RELEASED" &&
        thread.release &&
        !thread.delivered &&
        !verifying.has(thread.orderId)
      ) {
        verifying.add(thread.orderId)
        verifyDelivery(thread).finally(() => verifying.delete(thread.orderId))
      }
    }
  }

  const goOn = () => {
    goOnWithoutKept()
    poll()
  }

  onMount(async () => {
    if (!orderChannelCapable($signer)) return

    myPubkey =
      (await connectOrderChannel(
        publishOrderEvent,
        async (filters, options) => {
          await myLoad({relays: env.DEFAULT_RELAYS, filters, skipCache: true}).catch(() => null)

          return app.get().repository.query(filters, options)
        },
        $signer,
        // Reviews are set up only by a login that can sign.
        {
          reviews: $canSign,
          messages: storage.get()?.orderMessages,
          listings: storage.get()?.orderListings,
        },
      )) ?? ""

    if (!myPubkey) return

    ready = true
    poll()
    timer = setInterval(poll, 3000)
    // Reviews of the user, and of the people in orders still open, are asked for again now and
    // then.
    reviewTimer = setInterval(
      () => refreshReviewsApart(reviewPeopleOf($orderThreads.values(), myPubkey, {openOnly: true})),
      60_000,
    )
  })

  onDestroy(() => {
    clearInterval(timer)
    clearInterval(reviewTimer)

    for (const url of Object.values(objectUrls)) URL.revokeObjectURL(url as string)
  })

  const roleIn = thread =>
    myPubkey === thread.providerKey ? "maker" : myPubkey === thread.buyerKey ? "buyer" : "watcher"

  const report = ({sent, words, waiting = false}, did) =>
    sent ? showInfo(did) : showWarning(`Not sent${waiting ? " yet" : ""}. ${plainWords(words)}`)

  const again = async (orderId, step) => report(await sendWaiting(orderId, step), "Sent.")

  const accept = async (thread, shownListing) => {
    const result = await acceptOrder(thread, shownListing)

    report(result, result.reviewsOff && $canSign ? ACCEPTED_WITHOUT_REVIEWS : "Acceptance sent.")
  }

  const messages = {}
  const committing = {}

  // Each order's handshake steps stay folded away until asked for. While folded, the latest
  // step still shows if it failed, so a current problem is never hidden.
  const showDetails: Record<string, boolean> = {}

  // Opening an order's details counts as having seen its news.
  const toggleDetails = thread => {
    showDetails[thread.orderId] = !showDetails[thread.orderId]

    if (showDetails[thread.orderId]) {
      if (filter === "news") keptInUpdates = new Set([...keptInUpdates, thread.orderId])

      markSeen([thread])
    }
  }

  // Opened over the My Orders screen, so a pasted bill or proof on a card is kept.
  const openGuide = () => router.at("market/steps").open()

  // --- finding an order: search, filters and news ----------------------------------------

  let query = ""

  // "all", "open", "closed", "news", or one order state.
  let filter = "all"

  // The newest version of each order's listing. A deleted listing still names its orders.
  const newest: Record<string, any> = {}
  const asked = new Set<string>()

  const readNewest = (coordinates: Iterable<string>) => {
    for (const c of coordinates) {
      const events = app.get().repository.query([listingFilter(c)], {includeDeleted: true})
      const read = events.length > 0 ? readListing(events[0]) : null

      if (read?.ok) newest[c] = read.listing
    }
  }

  // A listing can arrive after its load has answered, and be changed while this screen is open.
  const onUpdate = ({added}) => readNewest(added.map(getAddress).filter(c => asked.has(c)))

  onMount(() => {
    const repository = app.get().repository

    repository.on("update", onUpdate)

    return () => repository.off("update", onUpdate)
  })

  $: {
    const fresh = [...$orderThreads.values()].map(t => t.item).filter(c => c && !asked.has(c))

    if (fresh.length > 0) {
      fresh.forEach(c => asked.add(c))
      readNewest(fresh)
      myLoad({relays: env.DEFAULT_RELAYS, filters: fresh.map(listingFilter)}).catch(noop)
    }
  }

  // An order goes by the title its listing had when the user ordered or accepted.
  const toEntries = (threads: Map<string, any>, me: string, listings: Record<string, any>) =>
    [...threads.values()].map(thread => {
      const kept = keptListing(thread)
      const listing = listings[thread.item]
      const role: "maker" | "buyer" | "watcher" =
        me === thread.providerKey ? "maker" : me === thread.buyerKey ? "buyer" : "watcher"

      return {
        thread,
        role,
        news: newsCount(thread),
        closed: isClosedOrder(thread, role),
        title: kept?.title ?? listing?.title ?? null,
        newTitle: listing?.title ?? null,
        changed: kept && listing && listingChanged(kept, listing) ? kept : null,
      }
    })

  const matches = (entry, words: string[]) => {
    const {thread, role, title} = entry
    const text = [
      title,
      thread.orderId,
      thread.order?.state,
      thread.order ? orderStateLabel(thread.order.state) : "",
      role,
      role === "maker" ? "seller" : "",
      thread.order ? `${msatToSats(thread.order.totalMsat)} sats` : "",
      thread.order ? `${msatToSats(thread.order.totalMsat).toLocaleString()} sats` : "",
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()

    return words.every(word => text.includes(word))
  }

  const inFilter = (entry, f: string) =>
    f === "all"
      ? true
      : f === "open"
        ? !entry.closed
        : f === "closed"
          ? entry.closed
          : f === "news"
            ? entry.news > 0
            : entry.thread.order?.state === f

  $: unsentNew = $orderThreads && ready ? unsentOrders() : []
  $: entries = toEntries($orderThreads, myPubkey, newest)
  $: words = query.toLowerCase().split(/\s+/).filter(Boolean)
  $: searched = entries.filter(e => matches(e, words))
  // An order opened from Updates stays listed there until the filter changes, though its news
  // is now seen.
  let keptInUpdates = new Set<string>()

  $: if (filter !== "news") keptInUpdates = new Set()
  $: shown = searched.filter(
    e => inFilter(e, filter) || (filter === "news" && keptInUpdates.has(e.thread.orderId)),
  )
  $: count = (f: string) => searched.filter(e => inFilter(e, f)).length
  $: stages = ORDER_STATE_LABELS.filter(([state]) =>
    entries.some(e => e.thread.order?.state === state),
  )
  // A stage chip goes once its last order moves on; the filter it set goes with it.
  $: if (
    !["all", "open", "closed", "news"].includes(filter) &&
    !stages.some(([state]) => state === filter)
  ) {
    filter = "all"
  }

  // By the ending of its name first: a phone often gives no type for a file, and a computer one that the
  // buyer's app doesn't know.
  const typeOf = (file: File) => typeOfEnding(file.name) || file.type || "application/octet-stream"

  // A file, or else a written message, delivered as plain text.
  const commit = async thread => {
    if (committing[thread.orderId]) return

    const file = fileInputs[thread.orderId]?.files?.[0]
    const message = messages[thread.orderId]?.trim()

    if (!file && !message) return showWarning("Pick a file or write a message first.")

    // Checked before reading, so a large video is not loaded into memory only to be refused.
    if (file && file.size > MAX_FILE_MB * 1024 * 1024) {
      return showWarning(`Not sent: the file is over ${MAX_FILE_MB} MB`)
    }

    committing[thread.orderId] = true

    try {
      const plain = file
        ? new Uint8Array(await file.arrayBuffer())
        : new TextEncoder().encode(messages[thread.orderId])
      const mimeType = file ? typeOf(file) : "text/plain"

      report(
        await commitFile(thread, plain, mimeType, file?.name),
        `${file ? "File" : "Message"} locked and uploaded. The buyer has its fingerprints now.`,
      )
    } catch (error) {
      showWarning(`Not sent: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      committing[thread.orderId] = false
    }
  }

  const invoices = {}
  const preimages = {}

  // A real bill carries the seller's permission for a review, which the seller's login signs.
  // When the login did not sign it, the seller can try again or send the bill without it.
  const permissionFailed: Record<string, boolean> = {}

  const bill = async (thread, withoutReviews = false) => {
    const real = invoices[thread.orderId]?.trim()
    const result = await sendBill(thread, real || "", {withoutReviews})

    if (result.permissionFailed) {
      permissionFailed[thread.orderId] = true

      return showWarning(
        result.words ? `Not sent. ${plainWords(result.words)}` : BILL_PERMISSION_FAILED,
      )
    }

    permissionFailed[thread.orderId] = false
    report(
      result,
      real ? "Your wallet's bill sent." : "Pretend bill sent. The buyer can now pay it (pretend).",
    )
  }

  // The payment proof that didn't fit, for each order, so its card says so until another one is typed.
  const wrongProofs = {}

  const pay = async thread => {
    const real = preimages[thread.orderId]?.trim()
    const result = await payAndProve(thread, real || "")

    if (result.words === PAY_WORDS.notThisBill) wrongProofs[thread.orderId] = real

    report(result, real ? "Payment proof sent." : "Paid (pretend) and payment proof sent.")
  }

  const proveAgain = async thread => report(await sendProofAgain(thread), "Payment proof sent.")

  const release = async thread => report(await releaseKey(thread), "Key sent to the buyer.")

  const cancellableStates = ["PROPOSED", "ACCEPTED", "COMMITTED", "AWAITING_PAYMENT"]
  const cancelSent = {}

  const cancel = async thread => {
    cancelSent[thread.orderId] = true

    const result = await cancelOrder(thread)

    cancelSent[thread.orderId] = result.sent
    report(result, "Cancellation sent.")
  }

  const deliveryOf = thread => deliveredFile(thread.delivered, thread.commitment.mimeType)

  // One object URL per delivery, made once instead of on every render.
  const objectUrls = {}

  const deliveredUrl = thread =>
    (objectUrls[thread.orderId] ??= URL.createObjectURL(
      new Blob([thread.delivered], {type: deliveryOf(thread).type}),
    ))

  // A long text shows its first 64 KB, decoded once; Save file keeps all of it.
  const PREVIEW_BYTES = 64 * 1024
  const texts = {}

  const deliveredText = thread =>
    (texts[thread.orderId] ??= new TextDecoder().decode(
      Uint8Array.from(thread.delivered.slice(0, PREVIEW_BYTES)),
    ))

  const fileName = thread => `order-${thread.orderId.slice(0, 8)}.${deliveryOf(thread).ending}`

  // In pieces, because one call with a whole large file overflows the call stack.
  const toBase64 = (bytes: Uint8Array) => {
    let binary = ""

    for (let at = 0; at < bytes.length; at += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
    }

    return btoa(binary)
  }

  // A long press on the delivery offers no save in the Android app, so save it on purpose:
  // to Documents in the app, as a download in a browser.
  const saveDelivery = async thread => {
    const name = fileName(thread)

    if (!Capacitor.isNativePlatform()) {
      const a = document.createElement("a")

      a.href = deliveredUrl(thread)
      a.download = name
      a.click()

      return
    }

    try {
      const status = await Filesystem.checkPermissions()

      if (status.publicStorage !== "granted") await Filesystem.requestPermissions()

      // In 1 MB pieces, so a large file never crosses to Android as one huge message.
      const bytes = Uint8Array.from(thread.delivered)
      const piece = 1024 * 1024

      await Filesystem.writeFile({
        path: name,
        data: toBase64(bytes.subarray(0, piece)),
        directory: Directory.Documents,
      })

      for (let at = piece; at < bytes.length; at += piece) {
        await Filesystem.appendFile({
          path: name,
          data: toBase64(bytes.subarray(at, at + piece)),
          directory: Directory.Documents,
        })
      }

      showInfo(`Saved to your Documents folder as ${name}.`)
    } catch (error) {
      showWarning(
        `The file was not saved: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
</script>

<FlexColumn>
  <div class="flex items-center justify-between gap-4">
    <div class="flex items-center gap-3">
      <i class="fa fa-handshake fa-lg text-accent" />
      <h2 class="staatliches text-2xl">My Orders</h2>
    </div>
    <button
      type="button"
      class="cursor-pointer text-sm text-tinted-400 underline"
      on:click={openGuide}>
      Step guide
    </button>
  </div>
  {#if ready && $keptOrders === "without"}
    <Card>
      <p class="text-neutral-400">{KEPT_WORDS.without}</p>
    </Card>
  {:else if ready && $keepFailed}
    <Card>
      <p>{KEPT_WORDS.notSaved}</p>
    </Card>
  {/if}
  {#if ready && crowded && entries.some(e => !e.closed)}
    <Card>
      <p>{KEPT_WORDS.crowded}</p>
    </Card>
  {/if}
  {#if !ready}
    <Card>
      <p class="text-neutral-400">
        Orders work only when your login can send private messages. If your signer app is asking for
        permission, approve it and reload.
      </p>
    </Card>
  {:else if $keptOrders === "unreadable" || $keptOrders === "unopened"}
    <Card>
      <div class="flex flex-col gap-3">
        <p>{KEPT_WORDS[$keptOrders]}</p>
        <p class="text-sm text-neutral-400">{KEPT_WORDS.goOn}</p>
        <Button class="btn btn-low self-start" on:click={goOn}>{KEPT_WORDS.goOnButton}</Button>
      </div>
    </Card>
  {:else if $keptOrders === "reading"}
    <Card>
      <p class="py-8 text-center text-neutral-400">{KEPT_WORDS.reading}</p>
    </Card>
  {:else if $orderThreads.size === 0}
    {#if unsentNew.length === 0}
      <Card>
        <p class="py-8 text-center text-neutral-400">
          {#if loaded}
            No orders yet. Open an offer in the market and choose "Order this", or open your own
            request and choose "Order from this bid".
          {:else}
            {KEPT_WORDS.looking}
          {/if}
        </p>
      </Card>
    {/if}
  {:else}
    <Input bind:value={query} placeholder="Search orders">
      <i slot="before" class="fa fa-search" />
    </Input>
    <div class="flex flex-wrap items-center gap-2">
      <FilterChip active={filter === "all"} on:click={() => (filter = "all")}>
        All <span class="opacity-70">{count("all")}</span>
      </FilterChip>
      <FilterChip active={filter === "open"} on:click={() => (filter = "open")}>
        Open <span class="opacity-70">{count("open")}</span>
      </FilterChip>
      <FilterChip active={filter === "closed"} on:click={() => (filter = "closed")}>
        Closed <span class="opacity-70">{count("closed")}</span>
      </FilterChip>
      <FilterChip active={filter === "news"} on:click={() => (filter = "news")}>
        <i class="fa fa-bell" /> Updates
        {#if count("news") > 0}
          <span class="ml-1 rounded-full bg-danger px-1.5 text-xs text-white">{count("news")}</span>
        {:else}
          <span class="opacity-70">0</span>
        {/if}
      </FilterChip>
      {#each stages as [state, label] (state)}
        <FilterChip active={filter === state} on:click={() => (filter = state)}>
          {label} <span class="opacity-70">{count(state)}</span>
        </FilterChip>
      {/each}
    </div>
    {#if filter === "news" && shown.length > 0}
      <button
        type="button"
        class="cursor-pointer self-start text-sm text-tinted-400 underline"
        on:click={() => markSeen(shown.map(e => e.thread))}>
        Mark all as seen
      </button>
    {/if}
    {#if shown.length === 0}
      <Card>
        <p class="py-8 text-center text-neutral-400">
          {filter === "news" && words.length === 0
            ? "No new updates. Updates appear here when the other person moves an order on."
            : "No orders match."}
        </p>
      </Card>
    {/if}
  {/if}
  {#each unsentNew as { orderId, title, to, sending } (orderId)}
    <Card>
      <p class="truncate font-bold">{title || `Order ${orderId.slice(0, 8)}…`}</p>
      <OrderPerson label="Seller:" pubkey={to} />
      <UnsentStep step="order" {sending} on:click={() => again(orderId, "order")} />
    </Card>
  {/each}
  {#each shown as { thread, role, news, title, newTitle, changed } (thread.orderId)}
    {@const open = Boolean(showDetails[thread.orderId])}
    {@const last = thread.log[thread.log.length - 1]}
    {@const lines = open ? thread.log : last && (!last.ok || news > 0) ? [last] : []}
    {@const fee = orderHasFee(thread)}
    {@const paid = paidHere(thread)}
    {@const unsent = unsentStep(thread)}
    {@const stopped = cancelledHere(thread)}
    {@const other = role === "buyer" ? thread.providerKey : thread.buyerKey}
    {@const deadlines =
      thread.order && role !== "watcher" ? orderDeadlines(thread.order, {role, paid, now}) : null}
    <Card>
      <div class="flex items-center justify-between gap-4">
        <div class="flex min-w-0 flex-col">
          <span class="flex min-w-0 items-center gap-2">
            <span class="truncate font-bold">
              {title ?? `Order ${thread.orderId.slice(0, 8)}…`}
            </span>
            {#if news > 0}
              <span class="whitespace-nowrap rounded-full bg-danger px-2 text-xs text-white">
                New
              </span>
            {/if}
          </span>
          <span class="text-sm text-neutral-400">
            {#if title}Order {thread.orderId.slice(0, 8)}… ·{/if}
            {roleWords(role)} · {thread.order
              ? `${msatToSats(thread.order.totalMsat).toLocaleString()} sats`
              : ""}
          </span>
        </div>
        <span class="whitespace-nowrap rounded bg-neutral-800 px-2 py-1 text-xs text-tinted-400">
          {thread.order ? orderStateLabel(thread.order.state) : "…"}
        </span>
      </div>
      {#if role !== "watcher"}
        <div class="flex flex-wrap items-baseline gap-x-3">
          <OrderPerson label={role === "buyer" ? "Seller:" : "Buyer:"} pubkey={other} />
          <ReviewScoreChip pubkey={other} alone />
        </div>
      {/if}
      {#if deadlines}
        {#each deadlines.lines as { text, urgent }}
          <p class="text-sm" class:text-neutral-400={!urgent}>
            {#if urgent}<i class="fa fa-triangle-exclamation" />{/if}
            {text}
          </p>
        {/each}
        {#if deadlines.note}
          <p class="mt-2 text-sm">{deadlines.note}</p>
        {/if}
      {/if}
      {#if changed}
        <OrderListingNote listing={changed} coordinate={thread.item} {role} />
      {/if}
      {#if thread.log.length > 0}
        <div class="mt-2 flex gap-4 text-sm">
          <button
            type="button"
            class="cursor-pointer text-tinted-400 underline"
            aria-expanded={open}
            on:click={() => toggleDetails(thread)}>
            {open ? "Hide details" : "Show details"}
          </button>
          {#if lines.length > 0}
            <button
              type="button"
              class="cursor-pointer text-tinted-400 underline"
              on:click={openGuide}>
              Step guide
            </button>
          {/if}
        </div>
      {/if}
      {#if lines.length > 0}
        <div class="mt-2 flex flex-col gap-1">
          {#each lines as line}
            <p
              class="text-sm"
              class:text-neutral-400={line.ok}
              class:text-danger={!line.ok}
              title={line.words}>
              <span class="rounded bg-neutral-800 px-1 text-xs uppercase">
                {line.by === "nenya" ? "Nenya" : "App"}
              </span>
              <span class="font-mono text-xs font-bold" class:text-neutral-100={line.ok}>
                {line.code ?? line.name}
              </span>
              {line.short}
              {#if line.reason}
                <span class="break-all font-mono text-xs text-neutral-500">{line.reason}</span>
              {/if}
            </p>
          {/each}
        </div>
      {/if}
      {#if unsent}
        <UnsentStep {...unsent} on:click={() => again(thread.orderId, unsent.step)} />
      {/if}
      {#if role === "maker" && lockedFile(thread)}
        {#if !fileNotSent(thread)}
          <p class="mt-2 break-words text-sm text-neutral-400">Locked file: {lockedFile(thread)}</p>
        {:else if thread.order?.state === "ACCEPTED" && !committing[thread.orderId]}
          <p class="mt-2 break-words text-sm">{fileNotSentWords(lockedFile(thread))}</p>
        {/if}
      {/if}
      {#if role === "maker" && !unsent}
        {#if lockedForOther(thread) && !isClosedOrder(thread, "maker")}
          <p class="mt-2 text-sm text-neutral-400">{LOCKED_FOR_OTHER}</p>
        {:else if keyDue(thread) && noKeyReason(thread)}
          <p class="mt-2 text-sm">{noKeyReason(thread)}</p>
        {:else if keyDue(thread)}
          <Button class="btn btn-accent mt-2" on:click={() => release(thread)}>
            Release the key
          </Button>
        {:else if canSendKeyAgain(thread)}
          <button
            type="button"
            class="mt-2 cursor-pointer text-sm text-tinted-400 underline"
            on:click={() => release(thread)}>
            {UNSENT_WORDS.keyAgain}
          </button>
        {:else if fee && cancellableStates.includes(thread.order?.state)}
          <p class="mt-2 text-sm text-neutral-400">{FEE_WORDS.order}</p>
        {:else if thread.order?.state === "PROPOSED" && !deadlines.over}
          <Button class="btn btn-accent mt-2" on:click={() => accept(thread, newest[thread.item])}>
            Accept the order
          </Button>
        {:else if thread.order?.state === "ACCEPTED"}
          <div class="mt-2 flex flex-col gap-2">
            <input type="file" bind:this={fileInputs[thread.orderId]} />
            <textarea
              class="rounded border border-solid border-neutral-600 bg-transparent px-3 py-2 text-sm"
              rows="3"
              bind:value={messages[thread.orderId]}
              placeholder="Or write a message to deliver instead of a file" />
            <p class="text-xs text-neutral-400">
              Any file up to {MAX_FILE_MB} MB. Place, time and camera details are removed from JPEG and
              PNG pictures before they are locked.
            </p>
            <Button
              class="btn btn-accent self-start"
              loading={committing[thread.orderId]}
              on:click={() => commit(thread)}>
              Lock and upload
            </Button>
          </div>
        {:else if thread.order?.state === "COMMITTED" && !thread.requests.provider && noBillReason(thread)}
          {#if billRanOut(thread)}
            <p class="mt-2 text-sm">{UNSENT_WORDS.ranOut}</p>
          {/if}
          <p class="mt-2 text-sm text-neutral-400">{noBillReason(thread)}</p>
        {:else if thread.order?.state === "COMMITTED" && !thread.requests.provider}
          {@const reviews = sellerBillReview(thread)}
          {@const real = Boolean(invoices[thread.orderId]?.trim())}
          {@const unsigned = real && permissionFailed[thread.orderId]}
          <div class="mt-2 flex flex-col gap-2">
            {#if billRanOut(thread)}
              <p class="text-sm">{UNSENT_WORDS.ranOut}</p>
            {/if}
            <input
              class="rounded border border-solid border-neutral-600 bg-transparent px-3 py-2 text-sm"
              bind:value={invoices[thread.orderId]}
              placeholder="Real trade: paste a Lightning invoice from your wallet for exactly {msatToSats(
                thread.order.priceMsat,
              ).toLocaleString()} sats (leave empty for a pretend bill)" />
            {#if real && reviews === "waiting"}
              <p class="text-sm text-neutral-400">{REVIEW_REASONS.buyerWaiting}</p>
            {:else if !real && reviews === "ready"}
              <p class="text-sm text-neutral-400">{PRETEND_BILL_WARNING}</p>
            {/if}
            {#if unsigned}
              <p class="text-sm text-neutral-400">{BILL_PERMISSION_FAILED}</p>
            {/if}
            <div class="flex flex-wrap gap-2">
              <Button class="btn btn-accent" on:click={() => bill(thread)}>
                {real
                  ? reviews === "waiting"
                    ? SEND_BILL_ANYWAY
                    : "Send the bill"
                  : "Send a pretend bill"}
              </Button>
              {#if unsigned}
                <Button class="btn btn-low" on:click={() => bill(thread, true)}>
                  {SEND_BILL_ANYWAY}
                </Button>
              {/if}
            </div>
            {#if real && (reviews === "waiting" || unsigned)}
              <p class="text-xs text-neutral-400">{NO_REVIEW_OF_BUYER}</p>
            {/if}
          </div>
        {/if}
      {/if}
      {#if role === "buyer"}
        {@const file = fileForBuyer(thread)}
        {#if file}
          <p class="mt-2 text-sm text-neutral-400">{FILE_WORDS.stated} {file.stated}</p>
          {#if file.problem}
            <p class="mt-2 text-sm">{file.problem}</p>
          {/if}
          {#if file.missing}
            <p class="mt-2 text-sm">
              <i class="fa fa-triangle-exclamation" />
              {FILE_WORDS.missing}
            </p>
          {/if}
          {#if file.host}
            <p class="mt-2 text-sm">{FILE_WORDS.otherHost}</p>
            <p class="break-all text-sm text-neutral-400">{FILE_WORDS.host} {file.host}</p>
            {#if thread.order.state === "RELEASED"}
              <Button class="btn btn-accent mt-2" on:click={() => allowFileHost(thread)}>
                {FILE_WORDS.download}
              </Button>
            {/if}
          {/if}
        {/if}
        {#if fee && cancellableStates.includes(thread.order?.state) && !thread.settlements.provider}
          <p class="mt-2 text-sm text-neutral-400">{FEE_WORDS.order}</p>
        {/if}
        <!-- Hidden once a cancellation went out: a proof sent after it would race it. While it has
             not, a buyer who paid first can still send the proof. -->
        {#if paidAndLost(thread)}
          <p class="mt-2 text-sm">{PAY_WORDS.paidLost}</p>
        {:else if thread.order?.state === "AWAITING_PAYMENT" && paidOtherBill(thread)}
          <p class="mt-2 text-sm">{PAY_WORDS.paidOther}</p>
        {:else if thread.order?.state === "AWAITING_PAYMENT" && !thread.settlements.provider && thread.requests.provider && unsent?.step !== "proof" && !cancelSent[thread.orderId] && (!stopped || unsent?.step === "cancel")}
          {@const typed = preimages[thread.orderId]?.trim()}
          {@const proofOnly = Boolean(fee || paid || stopped || file?.problem)}
          {@const practice = !proofOnly && practiceOffered(thread)}
          <div class="mt-2 flex flex-col gap-2">
            {#if !practice}
              {@const why = reviewStatus(thread)}
              {#if paid}
                <p class="text-sm text-neutral-400">{PAY_WORDS.paid}</p>
              {:else if stopped}
                <p class="text-sm text-neutral-400">{PAY_WORDS.paidFirst}</p>
              {:else if proofOnly}
                <!-- An order from before this app refused fees, or a file this app can never open: no
                     code to pay, only the box for the proof of a bill already paid. -->
                <p class="text-sm text-neutral-400">{FEE_WORDS.paid}</p>
              {:else}
                <p class="text-sm text-neutral-400">
                  Paying is final. Nothing makes the seller send the key after you pay. This test
                  build is for up to 1,000 sats.
                </p>
                <!-- Said before paying, next to the code: this trade can't be reviewed. -->
                {#if billChecked(thread) && why.show === "reason" && ["sellerNoSetup", "billNoPermission"].includes(why.reason)}
                  <p class="text-sm text-neutral-400">{reviewReason(why.reason)}</p>
                {/if}
                <!-- The bill is checked for a review permission before it can be paid. -->
                {#if Number(thread.order.totalMsat) <= 1000000 && billChecked(thread)}
                  <div>
                    <p class="text-sm">
                      You pay {msatToSats(thread.order.totalMsat).toLocaleString()} sats to:
                    </p>
                    <OrderPerson label="Seller:" pubkey={other} />
                  </div>
                  <QRCode code={thread.requests.provider.invoice} />
                {/if}
              {/if}
            {/if}
            <!-- The box stays whatever practice payments came: the buyer may have paid for real. -->
            <input
              class="rounded border border-solid border-neutral-600 bg-transparent px-3 py-2 text-sm"
              bind:value={preimages[thread.orderId]}
              placeholder={proofOnly
                ? "The payment proof, called the preimage (64 letters and digits)"
                : practice
                  ? "Only if you paid this bill in your wallet: the payment proof, called the preimage (64 letters and digits)"
                  : "Real trade: pay the bill in your wallet, then paste the payment proof your wallet shows after paying, called the preimage (64 letters and digits)"} />
            {#if typed && typed === wrongProofs[thread.orderId]}
              <p class="text-sm">{PAY_WORDS.notThisBill}</p>
            {/if}
            <Button
              class="btn btn-accent self-start"
              disabled={proofOnly && !typed}
              on:click={() => pay(thread)}>
              {practice && !typed
                ? `Pay ${msatToSats(thread.order.totalMsat).toLocaleString()} sats (pretend) and send proof`
                : "Send the payment proof"}
            </Button>
          </div>
        {/if}
        {#if canSendProofAgain(thread) && !unsent}
          <p class="mt-2 text-sm text-neutral-400">{PAY_WORDS.waitsForKey}</p>
          <button
            type="button"
            class="cursor-pointer text-sm text-tinted-400 underline"
            on:click={() => proveAgain(thread)}>
            {PAY_WORDS.proofAgain}
          </button>
        {/if}
        <!-- Cancelled after a real bill: a buyer who paid first can still send the proof, which
             lets it review the seller. -->
        {#if lateProofWanted(thread) && !unsent}
          <div class="mt-2 flex flex-col gap-2">
            <p class="text-sm text-neutral-400">{REVIEW_WORDS.paidBeforeCancel}</p>
            <input
              class="rounded border border-solid border-neutral-600 bg-transparent px-3 py-2 text-sm"
              bind:value={preimages[thread.orderId]}
              placeholder="The payment proof, called the preimage (64 letters and digits)" />
            {#if preimages[thread.orderId]?.trim() && preimages[thread.orderId].trim() === wrongProofs[thread.orderId]}
              <p class="text-sm">{PAY_WORDS.notThisBill}</p>
            {/if}
            <Button
              class="btn btn-low self-start"
              disabled={!preimages[thread.orderId]?.trim()}
              on:click={() => pay(thread)}>
              Send the payment proof
            </Button>
          </div>
        {/if}
        {#if cancellableStates.includes(thread.order?.state) && !thread.settlements.provider && !paid && !unsent && !cancelSent[thread.orderId]}
          <div class="mt-2 flex flex-col gap-2">
            {#if thread.order.state === "AWAITING_PAYMENT"}
              <p class="text-sm text-neutral-400">
                Cancelling does not get back a payment you already made. If you paid, send the
                payment proof instead.
              </p>
            {/if}
            <Button class="btn btn-low self-start" on:click={() => cancel(thread)}>
              Cancel the order
            </Button>
          </div>
        {/if}
        {#if thread.delivered}
          {@const {kind, word} = deliveryOf(thread)}
          <div class="mt-2">
            <p class="mb-1 text-sm text-neutral-400">{FILE_WORDS.delivered}</p>
            {#if kind === "image"}
              <img
                class="max-h-64 rounded"
                src={deliveredUrl(thread)}
                alt="What the seller delivered" />
            {:else if kind === "video"}
              <video class="max-h-64 rounded" controls src={deliveredUrl(thread)}>
                <track kind="captions" />
              </video>
            {:else if kind === "audio"}
              <audio controls src={deliveredUrl(thread)} />
            {:else if kind === "text"}
              <pre
                class="max-h-96 overflow-auto whitespace-pre-wrap rounded bg-neutral-800 p-3 text-sm">{deliveredText(
                  thread,
                )}</pre>
              {#if thread.delivered.length > PREVIEW_BYTES}
                <p class="text-xs text-neutral-400">
                  Showing the first 64 KB of {thread.delivered.length.toLocaleString()} bytes. Save the
                  file to read all of it.
                </p>
              {/if}
            {:else}
              <p class="text-sm">
                {FILE_WORDS.opened}
                {typeAndSize(word, thread.delivered.length)}. Save the file to open it.
              </p>
            {/if}
            <Button class="btn btn-low mt-2" on:click={() => saveDelivery(thread)}>
              <i class="fa fa-download" />
              {kind === "image" ? "Save picture" : "Save file"}
            </Button>
          </div>
        {/if}
      {/if}
      {#if role !== "watcher"}
        <OrderReview {thread} me={myPubkey} title={newTitle} />
      {/if}
    </Card>
  {/each}
</FlexColumn>
