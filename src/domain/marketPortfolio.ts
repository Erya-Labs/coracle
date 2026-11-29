import {stripMetadata} from "src/util/stripMetadata"
import {uploadPublicFile} from "src/domain/marketOrder"

// A seller's portfolio: images only, every one picked by the seller. Each image is an ordinary
// picture post (NIP-68, kind 20), and the seller's picture set (NIP-51, kind 30006) titled
// "Portfolio" lists them in the order they were added. None of this is a nenya rule: these are
// standard nostr events, so other picture apps can show them too.

export const PICTURE_KIND = 20
export const PICTURE_SET_KIND = 30006
export const PORTFOLIO_D = "portfolio"
export const PORTFOLIO_TITLE = "Portfolio"
export const PORTFOLIO_MAX = 60
export const PORTFOLIO_IMAGE_MAX_MB = 10

const MAX_BYTES = PORTFOLIO_IMAGE_MAX_MB * 1024 * 1024
const TITLE_MAX = 100
const ALT_MAX = 500
const ID = /^[0-9a-f]{64}$/

const MIME = {jpeg: "image/jpeg", png: "image/png"} as const
const EXT = {jpeg: "jpg", png: "png"} as const

// The picture types NIP-68 accepts.
const SHOWN_TYPES = new Set([
  "image/apng",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

export type PortfolioFile = {bytes: Uint8Array; mime: string; ext: string; x: string; size: number}

export type PortfolioImage = {
  id: string
  url: string
  mime: string
  title: string
  alt: string
  dim: string
}

type Template = {kind: number; content: string; tags: string[][]}
type EventLike = {id: string; pubkey: string; kind: number; created_at: number; tags: string[][]}

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")

const oneLine = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max)

// Only JPEG and PNG for now, because those are the two formats this app can clean of hidden
// details such as the place a photo was taken. Anything it could not clean is refused.
export const preparePortfolioImage = async (
  bytes: Uint8Array,
): Promise<PortfolioFile | {error: string}> => {
  if (bytes.length === 0) return {error: "The file is empty."}

  if (bytes.length > MAX_BYTES) {
    return {error: `An image can be at most ${PORTFOLIO_IMAGE_MAX_MB} MB.`}
  }

  const clean = stripMetadata(bytes)

  if (!clean.format) return {error: "Only JPEG and PNG images can go in a portfolio for now."}

  if (!clean.checked) {
    return {
      error:
        "This image could not be cleaned of hidden details, such as where it was taken, so it was not uploaded.",
    }
  }

  const x = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", clean.bytes)))

  return {
    bytes: clean.bytes,
    mime: MIME[clean.format],
    ext: EXT[clean.format],
    x,
    size: clean.bytes.length,
  }
}

// The file host serves the image at its hash; the extension lets picture apps see it is an image.
export const uploadPortfolioImage = async (file: PortfolioFile) => {
  const url = await uploadPublicFile(file.bytes, file.x)

  return url ? `${url}.${file.ext}` : null
}

export const makePictureTemplate = ({
  url,
  file,
  title,
  alt = "",
  dim = "",
}: {
  url: string
  file: PortfolioFile
  title: string
  alt?: string
  dim?: string
}): Template => {
  const shortTitle = oneLine(title, TITLE_MAX) || "Portfolio image"
  const description = oneLine(alt, ALT_MAX)
  const imeta = ["imeta", `url ${url}`, `m ${file.mime}`, `x ${file.x}`, `size ${file.size}`]

  if (/^\d{1,5}x\d{1,5}$/.test(dim)) imeta.push(`dim ${dim}`)
  if (description) imeta.push(`alt ${description}`)

  return {
    kind: PICTURE_KIND,
    content: description,
    tags: [["title", shortTitle], imeta, ["m", file.mime], ["x", file.x]],
  }
}

export const portfolioFilter = (pubkey: string) => ({
  kinds: [PICTURE_SET_KIND],
  authors: [pubkey],
  "#d": [PORTFOLIO_D],
})

// The newest version of an addressable event; equal times go to the lower id, as NIP-01 says.
export const latestEvent = <E extends EventLike>(events: E[]): E | undefined =>
  events.reduce<E | undefined>(
    (best, e) =>
      !best ||
      e.created_at > best.created_at ||
      (e.created_at === best.created_at && e.id < best.id)
        ? e
        : best,
    undefined,
  )

// The picture ids a set lists, oldest first, each once.
export const portfolioIds = (set?: EventLike) => {
  const ids: string[] = []

  for (const t of set?.tags || []) {
    if (t[0] === "e" && ID.test(t[1]) && !ids.includes(t[1])) ids.push(t[1])
  }

  return ids
}

export const withPicture = (ids: string[], id: string) =>
  [...ids.filter(i => i !== id), id].slice(-PORTFOLIO_MAX)

export const withoutPicture = (ids: string[], id: string) => ids.filter(i => i !== id)

// The new set keeps whatever else the old one carried (a description, private items in its
// content) and replaces only the list of pictures.
export const makePortfolioSetTemplate = (
  set: (EventLike & {content?: string}) | undefined,
  ids: string[],
): Template => {
  const kept = (set?.tags || []).filter(t => !["d", "title", "e"].includes(t[0]))

  return {
    kind: PICTURE_SET_KIND,
    content: set?.content || "",
    tags: [
      ["d", PORTFOLIO_D],
      ["title", PORTFOLIO_TITLE],
      ...kept,
      ...ids.slice(-PORTFOLIO_MAX).map(id => ["e", id]),
    ],
  }
}

const imetaFields = (tag: string[]) => {
  const fields: Record<string, string> = {}

  for (const entry of tag.slice(1)) {
    const at = entry.indexOf(" ")

    if (at > 0 && !(entry.slice(0, at) in fields)) fields[entry.slice(0, at)] = entry.slice(at + 1)
  }

  return fields
}

// A picture post shows in a portfolio only if its owner wrote it, it is a picture post, and its
// first image is an https address of a picture type. A set may name anyone's posts; only the
// owner's own count.
export const readPortfolioPicture = (
  event: EventLike & {content?: string},
  owner: string,
): PortfolioImage | null => {
  if (event.kind !== PICTURE_KIND || event.pubkey !== owner) return null

  const imeta = event.tags.find(t => t[0] === "imeta")

  if (!imeta) return null

  const fields = imetaFields(imeta)
  const url = fields.url || ""
  const mime = fields.m || ""

  if (!url.startsWith("https://") || !SHOWN_TYPES.has(mime)) return null

  return {
    id: event.id,
    url,
    mime,
    title: oneLine(event.tags.find(t => t[0] === "title")?.[1] || "", TITLE_MAX),
    alt: oneLine(fields.alt || event.content || "", ALT_MAX),
    dim: fields.dim || "",
  }
}

// Newest first, the owner's own pictures only.
export const portfolioImages = (
  ids: string[],
  events: (EventLike & {content?: string})[],
  owner: string,
) => {
  const byId = new Map(events.map(e => [e.id, e]))
  const images: PortfolioImage[] = []

  for (const id of [...ids].reverse()) {
    const event = byId.get(id)
    const image = event && readPortfolioPicture(event, owner)

    if (image) images.push(image)
  }

  return images
}
