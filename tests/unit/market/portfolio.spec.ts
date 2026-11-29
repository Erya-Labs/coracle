import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {createHash} from "node:crypto"
import {finalizeEvent, generateSecretKey, verifyEvent} from "nostr-tools/pure"
import {
  PICTURE_KIND,
  PICTURE_SET_KIND,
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
  readPortfolioPicture,
  uploadPortfolioImage,
  withPicture,
  withoutPicture,
} from "src/domain/marketPortfolio"
import {fileHost, stubFetchWithFileHost} from "../../utils/marketParty"

const ascii = (s: string) => Array.from(s, c => c.charCodeAt(0))

const segment = (marker: number, payload: number[]) => [
  0xff,
  marker,
  (payload.length + 2) >> 8,
  (payload.length + 2) & 0xff,
  ...payload,
]

// A tiny JPEG with a comment saying where it was taken.
const jpeg = new Uint8Array([
  0xff,
  0xd8,
  ...segment(0xfe, ascii("GPS 35.68N 139.69E")),
  ...segment(0xdb, [0x00, 1, 2, 3]),
  0xff,
  0xda,
  0x00,
  0x04,
  0x01,
  0x02,
  0xaa,
  0xff,
  0xd9,
])

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const id = (n: number) => n.toString(16).padStart(64, "0")
const OWNER = "a".repeat(64)
const OTHER = "b".repeat(64)

const picture = (
  n: number,
  author = OWNER,
  url = `https://host.example/${id(n)}.jpg`,
  extra: string[][] = [],
) => ({
  id: id(n),
  pubkey: author,
  kind: PICTURE_KIND,
  created_at: 1000 + n,
  content: `piece ${n}`,
  tags: [["title", `Piece ${n}`], ["imeta", `url ${url}`, "m image/jpeg", `x ${id(n)}`], ...extra],
})

const prepared = async () => {
  const out = await preparePortfolioImage(jpeg)

  if ("error" in out) throw new Error(out.error)

  return out
}

describe("preparing a portfolio image", () => {
  it("removes hidden details and hashes what is left", async () => {
    const out = await prepared()

    expect(out.mime).toBe("image/jpeg")
    expect(out.ext).toBe("jpg")
    expect(String.fromCharCode(...out.bytes)).not.toMatch(/GPS/)
    expect(out.x).toBe(sha(out.bytes))
    expect(out.size).toBe(out.bytes.length)
  })

  it("refuses files it cannot clean or does not accept", async () => {
    expect(await preparePortfolioImage(new Uint8Array())).toEqual({error: "The file is empty."})
    expect(await preparePortfolioImage(new Uint8Array(ascii("GIF89a....")))).toEqual({
      error: "Only JPEG and PNG images can go in a portfolio for now.",
    })
    // A JPEG cut off in the middle of a segment cannot be checked.
    const broken = await preparePortfolioImage(jpeg.subarray(0, 8))

    expect("error" in broken && broken.error).toMatch(/could not be cleaned/)
    expect(await preparePortfolioImage(new Uint8Array(10 * 1024 * 1024 + 1))).toEqual({
      error: "An image can be at most 10 MB.",
    })
  })
})

describe("uploading a portfolio image", () => {
  beforeEach(() => stubFetchWithFileHost())
  afterEach(() => vi.unstubAllGlobals())

  it("stores the cleaned image at its hash, with an extension, under a one-off key", async () => {
    const file = await prepared()
    const url = await uploadPortfolioImage(file)

    expect(url).toBe(`https://nostr.download/${file.x}.jpg`)
    expect(Array.from(fileHost.blobs.get(file.x)!)).toEqual(Array.from(file.bytes))
    expect(fileHost.uploads[0].content).toBe("Upload a file")
  })

  it("answers null when no file host takes it", async () => {
    const file = await prepared()

    fileHost.down = true
    expect(await uploadPortfolioImage(file)).toBeNull()
  })

  it("tells the file host the image's type", async () => {
    const seen: string[] = []
    const real = globalThis.fetch

    vi.stubGlobal("fetch", (url: string, init: any = {}) => {
      if (init.method === "PUT") seen.push(init.headers["Content-Type"])

      return real(url, init)
    })
    await uploadPortfolioImage(await prepared())
    expect(seen).toEqual(["image/jpeg"])
  })

  it("loads by itself only from the app's own file hosts", () => {
    expect(isAppFileHost("https://nostr.download/abc.jpg")).toBe(true)
    expect(isAppFileHost("https://tracker.example/abc.jpg")).toBe(false)
    expect(isAppFileHost("not a url")).toBe(false)
  })
})

describe("picture posts", () => {
  it("are NIP-68 kind 20 events with one imeta tag, and can be signed", async () => {
    const file = await prepared()
    const t = makePictureTemplate({
      url: "https://nostr.download/x.jpg",
      file,
      title: "  Cat\nportrait ",
      alt: "An orange cat",
      dim: "640x480",
      now: 1_800_000_000,
    })

    expect(t.kind).toBe(20)
    expect(t.created_at).toBe(1_800_000_000)
    expect(t.content).toBe("An orange cat")
    expect(t.tags).toEqual([
      ["title", "Cat portrait"],
      [
        "imeta",
        "url https://nostr.download/x.jpg",
        "m image/jpeg",
        `x ${file.x}`,
        `size ${file.size}`,
        "dim 640x480",
        "alt An orange cat",
      ],
      ["m", "image/jpeg"],
      ["x", file.x],
    ])
    expect(verifyEvent(finalizeEvent(t, generateSecretKey()))).toBe(true)
  })

  it("leave out a malformed size and fall back to a plain title", async () => {
    const t = makePictureTemplate({
      url: "https://h/x.jpg",
      file: await prepared(),
      title: " ",
      dim: "big",
    })

    expect(t.tags[0]).toEqual(["title", "Portfolio image"])
    expect(t.tags[1].some(e => e.startsWith("dim "))).toBe(false)
    expect(Number.isInteger(t.created_at)).toBe(true)
  })

  it("show only the owner's own https pictures, noting the host and any content warning", () => {
    expect(readPortfolioPicture(picture(1), OWNER)).toMatchObject({
      url: `https://host.example/${id(1)}.jpg`,
      host: "host.example",
      sensitive: false,
    })
    expect(
      readPortfolioPicture(picture(1, OWNER, undefined, [["content-warning", "nsfw"]]), OWNER)
        ?.sensitive,
    ).toBe(true)
    expect(readPortfolioPicture(picture(1, OTHER), OWNER)).toBeNull()
    expect(readPortfolioPicture(picture(1, OWNER, "http://host.example/x.jpg"), OWNER)).toBeNull()
    expect(readPortfolioPicture({...picture(1), kind: 1}, OWNER)).toBeNull()
  })
})

describe("the Portfolio picture set", () => {
  it("is a NIP-51 kind 30006 set found by author and d tag, and can be signed", () => {
    expect(portfolioFilter(OWNER)).toEqual({
      kinds: [30006],
      authors: [OWNER],
      "#d": ["portfolio"],
    })

    const t = makePortfolioSetTemplate(undefined, [id(1), id(2)], 1_800_000_000)

    expect(t.kind).toBe(PICTURE_SET_KIND)
    expect(t.created_at).toBe(1_800_000_000)
    expect(t.tags).toEqual([
      ["d", "portfolio"],
      ["title", "Portfolio"],
      ["e", id(1)],
      ["e", id(2)],
    ])
    expect(verifyEvent(finalizeEvent(t, generateSecretKey()))).toBe(true)
  })

  it("is always newer than the set it replaces, even within the same second", () => {
    const old = {id: id(9), pubkey: OWNER, kind: PICTURE_SET_KIND, created_at: 2000, tags: []}

    expect(makePortfolioSetTemplate(old, [], 2000).created_at).toBe(2001)
    expect(makePortfolioSetTemplate(old, [], 1990).created_at).toBe(2001)
    expect(makePortfolioSetTemplate(old, [], 3000).created_at).toBe(3000)
  })

  it("keeps an existing set's other tags and content, replacing only the pictures", () => {
    const old = {
      id: id(9),
      pubkey: OWNER,
      kind: PICTURE_SET_KIND,
      created_at: 5,
      content: "encrypted private items",
      tags: [
        ["d", "portfolio"],
        ["title", "Old"],
        ["description", "My work"],
        ["e", id(1)],
      ],
    }
    const t = makePortfolioSetTemplate(old, withPicture(portfolioIds(old), id(2)))

    expect(t.content).toBe("encrypted private items")
    expect(t.tags).toEqual([
      ["d", "portfolio"],
      ["title", "Portfolio"],
      ["description", "My work"],
      ["e", id(1)],
      ["e", id(2)],
    ])
  })

  it("adds a picture once, at the end, and never drops an older one", () => {
    expect(withPicture([id(1), id(2)], id(1))).toEqual([id(2), id(1)])
    expect(withoutPicture([id(1), id(2)], id(1))).toEqual([id(2)])

    const many = Array.from({length: PORTFOLIO_MAX + 5}, (_, i) => id(i + 1))

    expect(portfolioFull(many)).toBe(true)
    expect(portfolioFull(many.slice(0, PORTFOLIO_MAX - 1))).toBe(false)
    // A longer set made by another app is never cut short by an edit here.
    expect(makePortfolioSetTemplate(undefined, withoutPicture(many, id(1))).tags).toHaveLength(
      2 + PORTFOLIO_MAX + 4,
    )
  })

  it("reads ids once, ignoring tags that are not picture ids", () => {
    const set = {
      id: id(9),
      pubkey: OWNER,
      kind: PICTURE_SET_KIND,
      created_at: 5,
      tags: [
        ["e", id(1)],
        ["e", "not-an-id"],
        ["e", id(1)],
        ["p", OTHER],
        ["e", id(2)],
      ],
    }

    expect(portfolioIds(set)).toEqual([id(1), id(2)])
  })

  it("uses the newest version of the set", () => {
    const a = {id: id(2), pubkey: OWNER, kind: PICTURE_SET_KIND, created_at: 5, tags: []}
    const b = {...a, id: id(1), created_at: 6}
    const c = {...a, id: id(0), created_at: 6}

    expect(latestEvent([a, b, c])?.id).toBe(id(0))
    expect(latestEvent([])).toBeUndefined()
  })

  it("shows the owner's pictures newest first, skipping missing and foreign ones", () => {
    const events = [picture(1), picture(2, OTHER), picture(3)]
    const images = portfolioImages([id(1), id(2), id(3), id(4)], events, OWNER)

    expect(images.map(i => i.id)).toEqual([id(3), id(1)])
    expect(images[0]).toMatchObject({title: "Piece 3", alt: "piece 3", mime: "image/jpeg"})
  })
})
