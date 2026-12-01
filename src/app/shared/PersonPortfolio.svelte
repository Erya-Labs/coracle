<script lang="ts">
  import {uniq} from "@welshman/lib"
  import {PublishStatus} from "@welshman/net"
  import Button from "src/partials/Button.svelte"
  import Card from "src/partials/Card.svelte"
  import Field from "src/partials/Field.svelte"
  import Input from "src/partials/Input.svelte"
  import Spinner from "src/partials/Spinner.svelte"
  import {showInfo, showWarning} from "src/partials/Toast.svelte"
  import {loadPortfolio} from "src/app/util/portfolio"
  import {
    PORTFOLIO_FULL_MESSAGE,
    PORTFOLIO_IMAGE_MAX_MB,
    PORTFOLIO_MAX,
    PORTFOLIO_NO_HOST_MESSAGE,
    addToPortfolio,
    isAppFileHost,
    latestEvent,
    makePortfolioPicture,
    portfolioFilter,
    portfolioFull,
    portfolioImages,
    portfolioRefusal,
    portfolioSensitive,
    preparePortfolioImage,
    removeFromPortfolio,
    uploadPortfolioImage,
  } from "src/domain"
  import type {PortfolioImage} from "src/domain"
  import {env, imgproxy, sign, userMutedPubkeys, userSettings} from "src/engine"
  import {app, canSign, deriveEvents, getWriteRelays, publisher, session} from "src/engine/core"

  export let pubkey: string

  let loaded = false
  let loadFailed = false
  let busy = false
  let confirming = ""
  let file: File | null = null
  let title = ""
  let alt = ""
  let input: HTMLInputElement
  // Other hosts the viewer agreed to load pictures from, for this visit only.
  let allowedHosts = new Set<string>()
  let failed = new Set<string>()

  $: enabled = $userSettings.enable_market
  $: muted = $userMutedPubkeys.has(pubkey)
  // A "Login as" session cannot sign, so it gets no editor: an upload would go out before the
  // signature that publishes it was refused.
  $: mine = $session?.pubkey === pubkey && $canSign
  $: lists = deriveEvents([portfolioFilter(pubkey)])
  $: list = latestEvent($lists)
  $: listed = portfolioImages(list, pubkey)
  // A content warning on the list hides every picture in it.
  $: hidden = portfolioSensitive(list) && $userSettings.hide_sensitive
  $: images = hidden ? [] : listed
  $: full = portfolioFull(list, pubkey)
  // The editor waits for the first load, and stays closed when no relay answered it, so it never
  // offers to change a list that only looks empty. Each edit checks this again (freshList).
  $: editable = loaded && !loadFailed

  // Waits for every relay, so "no relay answered" is not confused with "the fast half had
  // nothing".
  const load = async (who: string) => {
    let answered = 0

    loaded = false
    loadFailed = false

    try {
      answered = await loadPortfolio(who, {complete: true})
    } catch {
      answered = 0
    }

    if (who === pubkey) {
      loadFailed = answered === 0
      loaded = true
    }
  }

  $: if (enabled && !muted) load(pubkey)

  // A picture goes through the viewer's image proxy when they set one; otherwise it loads straight
  // from its host, which then sees the viewer's internet address, so only the app's own file hosts
  // load without asking.
  const proxied = (url: string) => imgproxy(url, {w: 480, h: 480}) !== url

  $: canShow = (image: PortfolioImage) =>
    $userSettings.show_media &&
    (isAppFileHost(image.url) || proxied(image.url) || allowedHosts.has(image.host))

  const allow = (host: string) => {
    allowedHosts = new Set([...allowedHosts, host])
  }

  const markFailed = (x: string) => {
    failed = new Set([...failed, x])
  }

  const publishSigned = async (event: any) => {
    const pub = publisher
      .get()
      .publish({event, relays: uniq([...getWriteRelays(pubkey), ...env.DEFAULT_RELAYS])})

    await pub.settled()

    const accepted = pub.hasStatus(PublishStatus.Success)

    // The app shows a new list before any relay has it. When none took it, that copy goes, so
    // the screen and the next edit go back to the list the relays hold.
    if (!accepted) app.get().repository.removeEvent(event.id)

    return accepted
  }

  const UNREACHABLE =
    "Your portfolio could not be loaded, so it was not changed. Please try again later."

  // Every edit starts from the newest copy of the list on the relays, never from what this screen
  // last showed, because publishing the list replaces all of it. It waits for every relay, so a
  // newer copy that only a slow relay holds is not lost. Null when no relay answered: an empty
  // answer then says nothing about what the list holds.
  const freshList = async () => {
    if ((await loadPortfolio(pubkey, {complete: true, skipCache: true})) === 0) return null

    return {list: latestEvent(app.get().repository.query([portfolioFilter(pubkey)]))}
  }

  const reason = (e: unknown) => (e instanceof Error && e.message ? e.message : String(e))

  const pick = (e: Event) => {
    file = (e.target as HTMLInputElement).files?.[0] || null
    title = ""
    alt = ""
  }

  const sizeOf = async (bytes: Uint8Array, mime: string) => {
    try {
      const bitmap = await createImageBitmap(new Blob([bytes], {type: mime}))

      return `${bitmap.width}x${bitmap.height}`
    } catch {
      return ""
    }
  }

  const add = async () => {
    if (!file || busy || !editable) return

    busy = true

    try {
      const before = await freshList()

      if (!before) return showWarning(UNREACHABLE)

      if (portfolioFull(before.list, pubkey)) return showWarning(PORTFOLIO_FULL_MESSAGE)

      const prepared = await preparePortfolioImage(new Uint8Array(await file.arrayBuffer()))

      if ("error" in prepared) return showWarning(prepared.error)

      const dim = await sizeOf(prepared.bytes, prepared.mime)
      // Already in it, full, or no room left for the text: said before anything is uploaded.
      const refusal = portfolioRefusal(before.list, pubkey, {file: prepared, title, alt, dim})

      if (refusal) return showWarning(refusal.error)

      const url = await uploadPortfolioImage(prepared)

      if (!url) return showWarning(PORTFOLIO_NO_HOST_MESSAGE)

      const picture = makePortfolioPicture({url, file: prepared, title, alt, dim})

      // The upload can take a while, so the list is read again just before it is replaced.
      const after = await freshList()

      if (!after) return showWarning(UNREACHABLE)

      const next = addToPortfolio(after.list, pubkey, picture)

      if ("error" in next) return showWarning(next.error)

      if (!(await publishSigned(await sign(next)))) {
        return showWarning(
          "No relay accepted the change, so the image is not in your portfolio. Please try again.",
        )
      }

      showInfo("Added to your portfolio.")
      file = null
      title = ""
      alt = ""

      if (input) input.value = ""
    } catch (e) {
      showWarning(`The image was not added: ${reason(e)}`)
    } finally {
      busy = false
    }
  }

  const remove = async (x: string) => {
    if (busy || !editable) return

    busy = true
    confirming = ""

    try {
      const before = await freshList()

      if (!before) return showWarning(UNREACHABLE)

      const next = removeFromPortfolio(before.list, pubkey, x)

      if (!next) return showInfo("This image is no longer in your portfolio.")

      if (!(await publishSigned(await sign(next)))) {
        return showWarning("No relay accepted the change, so the image is still in your portfolio.")
      }

      showInfo("Removed from your portfolio. The file stays online at the file host.")
    } catch (e) {
      showWarning(`The image was not removed: ${reason(e)}`)
    } finally {
      busy = false
    }
  }
</script>

{#if enabled && !muted}
  <div class="flex flex-col gap-4">
    {#if mine}
      <Card>
        <div class="flex flex-col gap-3">
          <p>Add work you want buyers to see before they order. Only images you add appear here.</p>
          <ul class="list-inside list-disc text-sm text-neutral-300">
            <li>Your portfolio is public: anyone can look at it.</li>
            <li>
              It shows only in the marketplace, on your offers and bids. It is not posted to your
              profile or to anyone's feed.
            </li>
            <li>
              Hidden details, such as where a photo was taken, are removed before upload. The title
              and description you type are public too.
            </li>
            <li>If you remove a picture, its file stays online at the file host.</li>
          </ul>
          {#if !loaded}
            <Spinner />
          {:else if loadFailed}
            <p class="text-sm">
              Your portfolio could not be loaded, so it cannot be changed right now. Please try
              again later.
            </p>
          {:else if full}
            <p class="text-sm">
              Your portfolio is full: it can hold {PORTFOLIO_MAX} images. Remove one to add another.
            </p>
          {:else}
            <input
              bind:this={input}
              type="file"
              accept="image/jpeg,image/png"
              aria-label="Choose an image for your portfolio"
              disabled={busy}
              on:change={pick} />
            {#if file}
              <Field label="Title (everyone can see it)">
                <Input bind:value={title} maxlength={100} placeholder="Portfolio image" />
              </Field>
              <Field label="Description (optional; also read aloud by screen readers)">
                <Input bind:value={alt} maxlength={500} />
              </Field>
              <div>
                <Button class="btn btn-accent" loading={busy} disabled={busy} on:click={add}>
                  <i class="fa fa-plus" /> Add to portfolio
                </Button>
              </div>
            {/if}
            <p class="text-sm text-neutral-400">
              JPEG or PNG, up to {PORTFOLIO_IMAGE_MAX_MB} MB. At most {PORTFOLIO_MAX} images. Long titles
              and descriptions take up room, so a portfolio can fill up sooner.
            </p>
          {/if}
        </div>
      </Card>
    {/if}
    {#if !loaded}
      <Spinner />
    {:else if images.length === 0}
      <p class="py-8 text-center text-neutral-400">
        {#if loadFailed}
          The portfolio could not be loaded.
        {:else if hidden && listed.length > 0}
          This portfolio is marked as sensitive, and your settings hide sensitive content.
        {:else}
          {mine ? "Your portfolio is empty." : "No portfolio yet."}
        {/if}
      </p>
    {:else}
      {#if !$userSettings.show_media}
        <p class="text-sm text-neutral-400">
          Media is turned off in your settings. Tap a picture to load it.
        </p>
      {/if}
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {#each images as image (image.x)}
          <div class="flex flex-col gap-1">
            {#if canShow(image) && !failed.has(image.x)}
              <a href={image.url} target="_blank" rel="noopener noreferrer">
                <img
                  src={imgproxy(image.url, {w: 480, h: 480})}
                  alt={image.alt || image.title}
                  loading="lazy"
                  on:error={() => markFailed(image.x)}
                  class="aspect-square w-full rounded object-cover" />
              </a>
            {:else if failed.has(image.x)}
              <div
                class="flex aspect-square w-full items-center justify-center rounded border border-neutral-600 bg-neutral-800 p-2 text-center text-sm text-neutral-400">
                This picture could not be loaded.
              </div>
            {:else}
              <button
                type="button"
                class="flex aspect-square w-full flex-col items-center justify-center gap-1 rounded border border-neutral-600 bg-neutral-800 p-2 text-center text-sm text-neutral-300"
                on:click={() => allow(image.host)}>
                <span>Show pictures from</span>
                <span class="break-all font-bold">{image.host}</span>
                <span class="text-xs text-neutral-400"
                  >That site will see your internet address.</span>
              </button>
            {/if}
            <p class="truncate text-sm">{image.title}</p>
            {#if mine}
              {#if confirming === image.x}
                <p class="text-xs text-neutral-300">
                  Remove it from your portfolio? The file stays online at the file host.
                </p>
                <div class="flex gap-2">
                  <Button
                    class="btn btn-danger text-sm"
                    loading={busy}
                    disabled={busy}
                    on:click={() => remove(image.x)}>
                    Remove
                  </Button>
                  <Button
                    class="btn btn-low text-sm"
                    disabled={busy}
                    on:click={() => (confirming = "")}>
                    Keep
                  </Button>
                </div>
              {:else}
                <Button
                  class="btn btn-low text-sm"
                  disabled={busy || !editable}
                  on:click={() => (confirming = image.x)}>
                  Remove
                </Button>
              {/if}
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/if}
