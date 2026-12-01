import {stripMetadata} from "src/util/stripMetadata"
import {blossomServers, uploadPublicFile} from "src/domain/marketOrder"

// A seller's portfolio: images only, every one picked by the seller. The whole portfolio is one
// event of the seller's own: application data (NIP-78, kind 30078), which apps do not show as a
// post, so the pictures appear only where the marketplace shows the portfolio, never on the
// seller's profile or in anyone's feed. Each picture is one imeta tag, oldest first. The event is
// public: anyone can read it.

export const PORTFOLIO_KIND = 30078
export const PORTFOLIO_D = "market-portfolio"
export const PORTFOLIO_TITLE = "Portfolio"
export const PORTFOLIO_MAX = 60
export const PORTFOLIO_IMAGE_MAX_MB = 10
// The whole portfolio is one event, and many relays refuse an event over 64 KB, so the event as
// it is sent stays under this many bytes. Long titles and descriptions use it up, more so in
// scripts that take several bytes a letter, so a portfolio can run out of room before it holds
// PORTFOLIO_MAX images.
export const PORTFOLIO_MAX_BYTES = 60_000

const MAX_BYTES = PORTFOLIO_IMAGE_MAX_MB * 1024 * 1024
// What signing and sending add to a template: the id, the author and the signature with their
// names (285 bytes), and the ["EVENT", ...] around it (10), rounded up.
const SIGNED_EXTRA = 300
const TITLE_MAX = 100
const ALT_MAX = 500
const HASH = /^[0-9a-f]{64}$/
const DIM = /^\d{1,5}x\d{1,5}$/

const MIME = {jpeg: "image/jpeg", png: "image/png"} as const
const EXT = {jpeg: "jpg", png: "png"} as const

// The picture types a portfolio entry may name. This app writes only JPEG and PNG.
const SHOWN_TYPES = new Set([
  "image/apng",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

export type PortfolioFile = {bytes: Uint8Array; mime: string; ext: string; x: string; size: number}

// A picture is known by its file's hash (x), which appears once in a portfolio.
export type PortfolioImage = {
  x: string
  url: string
  host: string
  mime: string
  title: string
  alt: string
  dim: string
}

type Template = {kind: number; created_at: number; content: string; tags: string[][]}

type EventLike = {
  id: string
  pubkey: string
  kind: number
  created_at: number
  tags: string[][]
  content?: string
}

const nowSeconds = () => Math.floor(Date.now() / 1000)

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")

const oneLine = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max)

export const PORTFOLIO_FULL_MESSAGE = `Your portfolio is full: it can hold ${PORTFOLIO_MAX} images. Remove one before adding another.`

export const PORTFOLIO_HAS_MESSAGE = "This image is already in your portfolio."

export const PORTFOLIO_ROOM_MESSAGE =
  "Your portfolio has no room left for this image's text. Use a shorter title and description, or remove a picture first."

export const PORTFOLIO_NO_HOST_MESSAGE = "No file host took the image. Please try again later."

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

// The file host serves the image at its hash; the extension tells browsers it is an image.
export const uploadPortfolioImage = async (file: PortfolioFile) => {
  const url = await uploadPublicFile(file.bytes, file.x, file.mime)

  return url ? `${url}.${file.ext}` : null
}

// One of this app's own file hosts. Their pictures may load without asking, because the app
// already sends people's devices there; any other host learns a viewer's internet address only
// after the viewer agrees.
export const isAppFileHost = (url: string) => {
  try {
    return blossomServers().includes(new URL(url).origin)
  } catch {
    return false
  }
}

export const portfolioFilter = (pubkey: string) => ({
  kinds: [PORTFOLIO_KIND],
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

// The portfolio is read only from its owner's own event of the right kind and name.
const ownPortfolio = <E extends EventLike>(event: E | undefined, owner: string) =>
  event &&
  event.pubkey === owner &&
  event.kind === PORTFOLIO_KIND &&
  event.tags.find(t => t[0] === "d")?.[1] === PORTFOLIO_D
    ? event
    : undefined

const imetaFields = (tag: string[]) => {
  const fields: Record<string, string> = {}

  for (const entry of tag.slice(1)) {
    const at = entry.indexOf(" ")

    if (at > 0 && !(entry.slice(0, at) in fields)) fields[entry.slice(0, at)] = entry.slice(at + 1)
  }

  return fields
}

// One entry: an https address, a picture type and the file's hash, or nothing.
const readEntry = (tag: string[]): PortfolioImage | null => {
  if (tag[0] !== "imeta") return null

  const fields = imetaFields(tag)
  const url = fields.url || ""
  const mime = fields.m || ""
  const x = fields.x || ""
  let host = ""

  try {
    const parsed = new URL(url)

    if (parsed.protocol === "https:") host = parsed.host
  } catch {
    // Not an address.
  }

  if (!url.startsWith("https://") || !host || !SHOWN_TYPES.has(mime) || !HASH.test(x)) return null

  return {
    x,
    url,
    host,
    mime,
    title: oneLine(fields.summary || "", TITLE_MAX),
    alt: oneLine(fields.alt || "", ALT_MAX),
    dim: DIM.test(fields.dim || "") ? fields.dim : "",
  }
}

// The pictures a portfolio lists, oldest first, each file once. Malformed entries are skipped.
const portfolioEntries = (event: EventLike | undefined, owner: string) => {
  const entries: PortfolioImage[] = []

  for (const tag of ownPortfolio(event, owner)?.tags || []) {
    const entry = readEntry(tag)

    if (entry && !entries.some(e => e.x === entry.x)) entries.push(entry)
  }

  return entries
}

// Newest first, the way the portfolio is shown.
export const portfolioImages = (event: EventLike | undefined, owner: string) =>
  portfolioEntries(event, owner).reverse()

export const portfolioCount = (event: EventLike | undefined, owner: string) =>
  portfolioEntries(event, owner).length

export const portfolioFull = (event: EventLike | undefined, owner: string) =>
  portfolioCount(event, owner) >= PORTFOLIO_MAX

export const portfolioHas = (event: EventLike | undefined, owner: string, x: string) =>
  portfolioEntries(event, owner).some(e => e.x === x)

// A content warning on the list covers every picture in it.
export const portfolioSensitive = (event: EventLike | undefined) =>
  Boolean(event?.tags.some(t => t[0] === "content-warning"))

// One picture's entry, for the file just uploaded to url.
export const makePortfolioPicture = ({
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
}) => {
  const description = oneLine(alt, ALT_MAX)
  const tag = ["imeta", `url ${url}`, `m ${file.mime}`, `x ${file.x}`, `size ${file.size}`]

  if (DIM.test(dim)) tag.push(`dim ${dim}`)

  tag.push(`summary ${oneLine(title, TITLE_MAX) || "Portfolio image"}`)

  if (description) tag.push(`alt ${description}`)

  return tag
}

// The new list keeps everything else the old one carried (tags another version of this app may
// add, entries this version cannot read) and changes only what was asked. It is always newer
// than the list it replaces, so two quick edits in the same second cannot leave the older one in
// place.
const portfolioTemplate = (
  previous: EventLike | undefined,
  tags: string[][],
  now: number,
): Template => ({
  kind: PORTFOLIO_KIND,
  created_at: Math.max(now, (previous?.created_at ?? 0) + 1),
  content: previous?.content || "",
  tags: [["d", PORTFOLIO_D], ["title", PORTFOLIO_TITLE], ...tags],
})

const otherTags = (event: EventLike | undefined) =>
  (event?.tags || []).filter(t => t[0] !== "d" && t[0] !== "title")

// The size of the event a template becomes, as it is sent to a relay: at most this, never less.
export const portfolioBytes = (template: Template) =>
  new TextEncoder().encode(JSON.stringify(template)).length + SIGNED_EXTRA

// Adds one picture at the end. A full portfolio is refused, a longer list made elsewhere is
// never cut short, and a list that would grow past the size relays take is refused too.
export const addToPortfolio = (
  event: EventLike | undefined,
  owner: string,
  picture: string[],
  now = nowSeconds(),
): Template | {error: string} => {
  const previous = ownPortfolio(event, owner)
  const entry = readEntry(picture)

  if (!entry) return {error: "This image's details are not valid, so it was not added."}

  if (portfolioFull(previous, owner)) return {error: PORTFOLIO_FULL_MESSAGE}

  if (portfolioHas(previous, owner, entry.x)) return {error: PORTFOLIO_HAS_MESSAGE}

  const template = portfolioTemplate(previous, [...otherTags(previous), picture], now)

  if (portfolioBytes(template) > PORTFOLIO_MAX_BYTES) return {error: PORTFOLIO_ROOM_MESSAGE}

  return template
}

// Whether the picture can be added, checked before its file is uploaded so nothing is uploaded
// for a picture the list would refuse. Its address is not known yet, so the longest one the
// app's file hosts could give is assumed: a list with room for that has room for the real one.
export const portfolioRefusal = (
  event: EventLike | undefined,
  owner: string,
  {
    file,
    title,
    alt = "",
    dim = "",
  }: {file: PortfolioFile; title: string; alt?: string; dim?: string},
): {error: string} | null => {
  const hosts = blossomServers()

  if (hosts.length === 0) return {error: PORTFOLIO_NO_HOST_MESSAGE}

  const host = hosts.reduce((a, b) => (b.length > a.length ? b : a))
  const url = `${host}/${file.x}.${file.ext}`
  const next = addToPortfolio(event, owner, makePortfolioPicture({url, file, title, alt, dim}))

  return "error" in next ? next : null
}

// Takes every entry for the file out of the list. Null when the list does not have it.
export const removeFromPortfolio = (
  event: EventLike | undefined,
  owner: string,
  x: string,
  now = nowSeconds(),
): Template | null => {
  const previous = ownPortfolio(event, owner)
  const tags = otherTags(previous)
  const kept = tags.filter(t => !(t[0] === "imeta" && imetaFields(t).x === x))

  return previous && kept.length < tags.length ? portfolioTemplate(previous, kept, now) : null
}
