<script lang="ts">
  import {noop, uniq} from "@welshman/lib"
  import {getIdFilters, outbox} from "@welshman/util"
  import Button from "src/partials/Button.svelte"
  import Card from "src/partials/Card.svelte"
  import Field from "src/partials/Field.svelte"
  import Input from "src/partials/Input.svelte"
  import Link from "src/partials/Link.svelte"
  import {showInfo, showWarning} from "src/partials/Toast.svelte"
  import {router} from "src/app/util/router"
  import {
    PORTFOLIO_IMAGE_MAX_MB,
    latestEvent,
    makePictureTemplate,
    makePortfolioSetTemplate,
    portfolioFilter,
    portfolioIds,
    portfolioImages,
    preparePortfolioImage,
    uploadPortfolioImage,
    withPicture,
    withoutPicture,
  } from "src/domain"
  import {env, myLoad, sign} from "src/engine"
  import {deriveEvents, getWriteRelays, publisher, resolveRelays, session} from "src/engine/core"

  export let pubkey: string
  // On a listing: a few pictures and a link to the profile, nothing to edit.
  export let compact = false
  export let limit = 6

  const sets = deriveEvents([portfolioFilter(pubkey)])

  let file: File | null = null
  let title = ""
  let alt = ""
  let adding = false
  let removing = ""
  let input: HTMLInputElement

  $: mine = !compact && $session?.pubkey === pubkey
  $: set = latestEvent($sets)
  $: ids = portfolioIds(set)
  $: pictures = deriveEvents(getIdFilters(ids))
  $: images = portfolioImages(ids, $pictures, pubkey)
  $: shown = compact ? images.slice(0, limit) : images

  const relaysOf = async (who: string) => {
    try {
      return uniq([...(await resolveRelays([outbox(who)])), ...env.DEFAULT_RELAYS])
    } catch {
      return env.DEFAULT_RELAYS
    }
  }

  relaysOf(pubkey)
    .then(relays => myLoad({relays, filters: [portfolioFilter(pubkey)]}))
    .catch(noop)

  $: if (ids.length > 0) {
    relaysOf(pubkey)
      .then(relays => myLoad({relays, filters: getIdFilters(ids)}))
      .catch(noop)
  }

  const publish = async (template: {kind: number; content: string; tags: string[][]}) => {
    const event = await sign(template)

    publisher
      .get()
      .publish({event, relays: uniq([...getWriteRelays(pubkey), ...env.DEFAULT_RELAYS])})

    return event
  }

  const pick = (e: Event) => {
    file = (e.target as HTMLInputElement).files?.[0] || null
    title = file ? file.name.replace(/\.[^.]*$/, "") : ""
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
    if (!file) return

    adding = true

    try {
      const prepared = await preparePortfolioImage(new Uint8Array(await file.arrayBuffer()))

      if ("error" in prepared) return showWarning(prepared.error)

      const url = await uploadPortfolioImage(prepared)

      if (!url) return showWarning("No file host took the image. Please try again later.")

      const picture = await publish(
        makePictureTemplate({
          url,
          file: prepared,
          title,
          alt,
          dim: await sizeOf(prepared.bytes, prepared.mime),
        }),
      )

      await publish(makePortfolioSetTemplate(set, withPicture(ids, picture.id)))
      showInfo("The image is in your portfolio.")
      file = null
      title = ""
      alt = ""

      if (input) input.value = ""
    } finally {
      adding = false
    }
  }

  const remove = async (id: string) => {
    removing = id

    try {
      await publish(makePortfolioSetTemplate(set, withoutPicture(ids, id)))
      showInfo("Removed from your portfolio. The picture post itself still exists.")
    } finally {
      removing = ""
    }
  }
</script>

{#if compact}
  {#if shown.length > 0}
    <div class="flex flex-col gap-2">
      <p class="text-sm text-neutral-400">Portfolio, picked by the seller</p>
      <div class="flex flex-wrap gap-2">
        {#each shown as image (image.id)}
          <a href={image.url} target="_blank" rel="noopener noreferrer" title={image.title}>
            <img
              src={image.url}
              alt={image.alt || image.title}
              loading="lazy"
              class="h-20 w-20 rounded object-cover" />
          </a>
        {/each}
      </div>
      {#if images.length > shown.length}
        <Link class="text-sm underline" href={router.at("people").of(pubkey).toString()}>
          See all {images.length} on their profile
        </Link>
      {/if}
    </div>
  {/if}
{:else}
  <div class="flex flex-col gap-4">
    {#if mine}
      <Card>
        <div class="flex flex-col gap-3">
          <p>
            Add work you want buyers to see before they order. Only images you add appear here.
            Hidden details such as where a photo was taken are removed before upload. Each image is
            also an ordinary picture post, so picture apps can show it.
          </p>
          <input bind:this={input} type="file" accept="image/jpeg,image/png" on:change={pick} />
          {#if file}
            <Field label="Title">
              <Input bind:value={title} maxlength={100} />
            </Field>
            <Field label="Description (optional, also read aloud by screen readers)">
              <Input bind:value={alt} maxlength={500} />
            </Field>
            <div>
              <Button class="btn btn-accent" loading={adding} on:click={add}>
                <i class="fa fa-plus" /> Add to portfolio
              </Button>
            </div>
          {/if}
          <p class="text-sm text-neutral-400">
            JPEG or PNG, up to {PORTFOLIO_IMAGE_MAX_MB} MB.
          </p>
        </div>
      </Card>
    {/if}
    {#if images.length === 0}
      <p class="py-8 text-center text-neutral-400">
        {mine ? "Your portfolio is empty." : "No portfolio yet."}
      </p>
    {:else}
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {#each images as image (image.id)}
          <div class="flex flex-col gap-1">
            <a href={image.url} target="_blank" rel="noopener noreferrer">
              <img
                src={image.url}
                alt={image.alt || image.title}
                loading="lazy"
                class="aspect-square w-full rounded object-cover" />
            </a>
            <p class="truncate text-sm">{image.title}</p>
            {#if mine}
              <Button
                class="btn btn-low text-sm"
                loading={removing === image.id}
                disabled={Boolean(removing)}
                on:click={() => remove(image.id)}>
                Remove
              </Button>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/if}
