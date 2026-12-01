<script lang="ts">
  import {uniq} from "@welshman/lib"
  import {getIdFilters} from "@welshman/util"
  import {PublishStatus} from "@welshman/net"
  import Button from "src/partials/Button.svelte"
  import Card from "src/partials/Card.svelte"
  import Field from "src/partials/Field.svelte"
  import Input from "src/partials/Input.svelte"
  import Spinner from "src/partials/Spinner.svelte"
  import {showInfo, showWarning} from "src/partials/Toast.svelte"
  import {loadPortfolioSet, portfolioRelays} from "src/app/util/portfolio"
  import {
    PORTFOLIO_IMAGE_MAX_MB,
    PORTFOLIO_MAX,
    isAppFileHost,
    latestEvent,
    makePictureTemplate,
    makePortfolioSetTemplate,
    portfolioFilter,
    portfolioFull,
    portfolioIds,
    portfolioImages,
    preparePortfolioImage,
    uploadPortfolioImage,
    withPicture,
    withoutPicture,
  } from "src/domain"
  import type {PortfolioImage} from "src/domain"
  import {env, imgproxy, myLoad, sign, userMutedPubkeys, userSettings} from "src/engine"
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
  $: sets = deriveEvents([portfolioFilter(pubkey)])
  $: set = latestEvent($sets)
  $: ids = portfolioIds(set)
  $: pictures = deriveEvents(getIdFilters(ids))
  $: images = portfolioImages(ids, $pictures, pubkey).filter(
    image => !(image.sensitive && $userSettings.hide_sensitive),
  )
  $: full = portfolioFull(ids)

  const loadSet = async (who: string) => {
    loaded = false
    loadFailed = false

    try {
      await loadPortfolioSet(who)
    } catch {
      loadFailed = true
    }

    if (who === pubkey) loaded = true
  }

  $: if (enabled && !muted) loadSet(pubkey)

  // The picture post ids the last finished fetch was for, so "none can be shown" waits for it.
  let picturesFetchedFor = ""

  const loadPictures = async (who: string, key: string, list: string[]) => {
    try {
      await myLoad({relays: await portfolioRelays(who), filters: getIdFilters(list)})
    } catch {
      // The grid shows whatever arrived.
    }

    picturesFetchedFor = key
  }

  $: idsKey = ids.join(",")
  $: picturesFetched = picturesFetchedFor === idsKey
  $: if (enabled && !muted && ids.length > 0) loadPictures(pubkey, idsKey, ids)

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

  const markFailed = (id: string) => {
    failed = new Set([...failed, id])
  }

  const publishSigned = async (event: any) => {
    const pub = publisher
      .get()
      .publish({event, relays: uniq([...getWriteRelays(pubkey), ...env.DEFAULT_RELAYS])})

    await pub.settled()

    return pub.hasStatus(PublishStatus.Success)
  }

  // Every edit starts from the newest copy of the set on the relays, never from what this screen
  // last showed, because publishing a set replaces the whole list.
  const freshSet = async () => {
    await loadPortfolioSet(pubkey, {skipCache: true})

    return latestEvent(app.get().repository.query([portfolioFilter(pubkey)]))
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
    if (!file || busy) return

    busy = true

    try {
      const current = await freshSet()
      const currentIds = portfolioIds(current)

      if (portfolioFull(currentIds)) {
        return showWarning(
          `Your portfolio already has ${PORTFOLIO_MAX} images. Remove one before adding another.`,
        )
      }

      const prepared = await preparePortfolioImage(new Uint8Array(await file.arrayBuffer()))

      if ("error" in prepared) return showWarning(prepared.error)

      const url = await uploadPortfolioImage(prepared)

      if (!url) return showWarning("No file host took the image. Please try again later.")

      // Both are signed before either is published, so a refused signature leaves nothing half done.
      const picture = await sign(
        makePictureTemplate({
          url,
          file: prepared,
          title,
          alt,
          dim: await sizeOf(prepared.bytes, prepared.mime),
        }),
      )
      const newSet = await sign(
        makePortfolioSetTemplate(current, withPicture(currentIds, picture.id)),
      )

      if (!(await publishSigned(picture))) {
        return showWarning("No relay accepted the picture post, so nothing was added.")
      }

      if (!(await publishSigned(newSet))) {
        return showWarning(
          "The picture was posted, but no relay accepted your portfolio list, so it is not in your portfolio yet. Try adding it again.",
        )
      }

      showInfo("Posted and added to your portfolio.")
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

  const remove = async (id: string) => {
    if (busy) return

    busy = true
    confirming = ""

    try {
      const current = await freshSet()
      const newSet = await sign(
        makePortfolioSetTemplate(current, withoutPicture(portfolioIds(current), id)),
      )

      if (!(await publishSigned(newSet))) {
        return showWarning("No relay accepted the change, so the image is still in your portfolio.")
      }

      showInfo(
        "Removed from your portfolio. The picture post is still among your notes, where you can delete it.",
      )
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
            <li>
              Each image is posted publicly: it shows in your notes and in your followers' feeds,
              here and in other apps.
            </li>
            <li>
              Hidden details, such as where a photo was taken, are removed before upload. The title
              and description you type are public too.
            </li>
            <li>
              The file stays online at its address even if you remove it from your portfolio later.
            </li>
          </ul>
          {#if !loaded}
            <Spinner />
          {:else if full}
            <p class="text-sm">
              Your portfolio has {PORTFOLIO_MAX} images, the most it can hold. Remove one to add another.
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
                  <i class="fa fa-plus" /> Post and add to portfolio
                </Button>
              </div>
            {/if}
            <p class="text-sm text-neutral-400">
              JPEG or PNG, up to {PORTFOLIO_IMAGE_MAX_MB} MB. At most {PORTFOLIO_MAX} images.
            </p>
          {/if}
        </div>
      </Card>
    {/if}
    {#if !loaded || (images.length === 0 && ids.length > 0 && !picturesFetched && !loadFailed)}
      <Spinner />
    {:else if images.length === 0}
      <p class="py-8 text-center text-neutral-400">
        {#if loadFailed}
          The portfolio could not be loaded.
        {:else if ids.length > 0}
          None of this portfolio's pictures can be shown. They may have been deleted, or hidden by
          your settings.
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
        {#each images as image (image.id)}
          <div class="flex flex-col gap-1">
            {#if canShow(image) && !failed.has(image.id)}
              <a href={image.url} target="_blank" rel="noopener noreferrer">
                <img
                  src={imgproxy(image.url, {w: 480, h: 480})}
                  alt={image.alt || image.title}
                  loading="lazy"
                  on:error={() => markFailed(image.id)}
                  class="aspect-square w-full rounded object-cover" />
              </a>
            {:else if failed.has(image.id)}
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
              {#if confirming === image.id}
                <p class="text-xs text-neutral-300">
                  Remove it from your portfolio? The picture post stays among your notes, and the
                  file stays online.
                </p>
                <div class="flex gap-2">
                  <Button
                    class="btn btn-danger text-sm"
                    loading={busy}
                    disabled={busy}
                    on:click={() => remove(image.id)}>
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
                  disabled={busy || !loaded}
                  on:click={() => (confirming = image.id)}>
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
