import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {createHash} from "node:crypto"
import {finalizeEvent, generateSecretKey, getPublicKey, verifyEvent} from "nostr-tools/pure"
import {
  PORTFOLIO_FULL_MESSAGE,
  PORTFOLIO_HAS_MESSAGE,
  PORTFOLIO_KIND,
  PORTFOLIO_MAX,
  PORTFOLIO_MAX_BYTES,
  PORTFOLIO_NO_HOST_MESSAGE,
  PORTFOLIO_ROOM_MESSAGE,
  addToPortfolio,
  isAppFileHost,
  latestEvent,
  makePortfolioPicture,
  portfolioBytes,
  portfolioCount,
  portfolioFilter,
  portfolioFull,
  portfolioHas,
  portfolioImages,
  portfolioRefusal,
  portfolioSensitive,
  preparePortfolioImage,
  removeFromPortfolio,
  uploadPortfolioImage,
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
const hash = (n: number) => n.toString(16).padStart(64, "0")
const SK = generateSecretKey()
const OWNER = getPublicKey(SK)
const OTHER = getPublicKey(generateSecretKey())

// One entry as this app writes it.
const entry = (n: number, url = `https://host.example/${hash(n)}.jpg`, mime = "image/jpeg") => [
  "imeta",
  `url ${url}`,
  `m ${mime}`,
  `x ${hash(n)}`,
  "size 100",
  `summary Piece ${n}`,
  `alt piece ${n}`,
]

const list = (tags: string[][], {author = OWNER, created_at = 1000, content = ""} = {}) => ({
  id: hash(9999),
  pubkey: author,
  kind: PORTFOLIO_KIND,
  created_at,
  content,
  tags: [["d", "market-portfolio"], ["title", "Portfolio"], ...tags],
})

const listOf = (count: number) => list(Array.from({length: count}, (_, i) => entry(i + 1)))

const picture = (n: number) =>
  makePortfolioPicture({
    url: `https://nostr.download/${hash(n)}.jpg`,
    file: {bytes: new Uint8Array(), mime: "image/jpeg", ext: "jpg", x: hash(n), size: 42},
    title: `New ${n}`,
  })

// Edits that succeed answer a template; these tests sign it as the owner.
const signed = (t: ReturnType<typeof addToPortfolio> | null) => {
  if (!t || "error" in t) throw new Error(`no template: ${JSON.stringify(t)}`)

  return finalizeEvent(t, SK)
}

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

describe("a portfolio entry", () => {
  it("is one imeta tag with the file's address, type, hash, size, title and description", async () => {
    const file = await prepared()

    expect(
      makePortfolioPicture({
        url: "https://nostr.download/x.jpg",
        file,
        title: "  Cat\nportrait ",
        alt: " An orange\tcat ",
        dim: "640x480",
      }),
    ).toEqual([
      "imeta",
      "url https://nostr.download/x.jpg",
      "m image/jpeg",
      `x ${file.x}`,
      `size ${file.size}`,
      "dim 640x480",
      "summary Cat portrait",
      "alt An orange cat",
    ])
  })

  it("leaves out a malformed size and an empty description, and falls back to a plain title", async () => {
    const file = await prepared()

    expect(
      makePortfolioPicture({url: "https://h.example/x.jpg", file, title: " ", dim: "big"}),
    ).toEqual([
      "imeta",
      "url https://h.example/x.jpg",
      "m image/jpeg",
      `x ${file.x}`,
      `size ${file.size}`,
      "summary Portfolio image",
    ])
  })
})

describe("the portfolio list", () => {
  it("is one kind 30078 event of the owner's, found by author and d tag", () => {
    expect(portfolioFilter(OWNER)).toEqual({
      kinds: [30078],
      authors: [OWNER],
      "#d": ["market-portfolio"],
    })
  })

  it("starts with the first picture, and can be signed and read back", () => {
    const t = addToPortfolio(undefined, OWNER, picture(1), 1_800_000_000)

    expect(t).toEqual({
      kind: 30078,
      created_at: 1_800_000_000,
      content: "",
      tags: [["d", "market-portfolio"], ["title", "Portfolio"], picture(1)],
    })

    const event = signed(t)

    expect(verifyEvent(event)).toBe(true)
    expect(portfolioImages(event, OWNER)).toEqual([
      {
        x: hash(1),
        url: `https://nostr.download/${hash(1)}.jpg`,
        host: "nostr.download",
        mime: "image/jpeg",
        title: "New 1",
        alt: "",
        dim: "",
      },
    ])
  })

  it("adds at the end and removes by file, and both edits can be signed", () => {
    const first = signed(addToPortfolio(undefined, OWNER, picture(1), 100))
    const second = signed(addToPortfolio(first, OWNER, picture(2), 200))
    const third = signed(removeFromPortfolio(second, OWNER, hash(1), 300))

    expect([first, second, third].every(e => verifyEvent(e))).toBe(true)
    expect(second.tags.slice(2)).toEqual([picture(1), picture(2)])
    expect(third.tags.slice(2)).toEqual([picture(2)])
  })

  it("is always newer than the list it replaces, even within the same second", () => {
    const old = list([entry(1)], {created_at: 2000})

    for (const edit of [
      (now: number) => addToPortfolio(old, OWNER, picture(2), now),
      (now: number) => removeFromPortfolio(old, OWNER, hash(1), now),
    ]) {
      expect(signed(edit(2000)).created_at).toBe(2001)
      expect(signed(edit(1990)).created_at).toBe(2001)
      expect(signed(edit(3000)).created_at).toBe(3000)
    }
  })

  it("keeps tags and entries it does not know, and the content, changing only the pictures", () => {
    const old = list(
      [
        ["client", "another version"],
        entry(1),
        ["future", "something"],
        ["imeta", "url https://h.example/a.webm", "m video/webm", `x ${hash(7)}`],
        entry(2),
      ],
      {content: "kept"},
    )
    old.tags[1] = ["title", "Old title"]

    const added = signed(addToPortfolio(old, OWNER, picture(3), 5000))
    const removed = signed(removeFromPortfolio(old, OWNER, hash(1), 5000))

    expect(added.content).toBe("kept")
    expect(added.tags).toEqual([
      ["d", "market-portfolio"],
      ["title", "Portfolio"],
      ["client", "another version"],
      entry(1),
      ["future", "something"],
      ["imeta", "url https://h.example/a.webm", "m video/webm", `x ${hash(7)}`],
      entry(2),
      picture(3),
    ])
    expect(removed.tags).toEqual([
      ["d", "market-portfolio"],
      ["title", "Portfolio"],
      ["client", "another version"],
      ["future", "something"],
      ["imeta", "url https://h.example/a.webm", "m video/webm", `x ${hash(7)}`],
      entry(2),
    ])
  })

  it("refuses to add when full, and never cuts a longer list short", () => {
    const almost = listOf(PORTFOLIO_MAX - 1)
    const full = signed(addToPortfolio(almost, OWNER, picture(500)))

    expect(portfolioFull(almost, OWNER)).toBe(false)
    expect(portfolioCount(full, OWNER)).toBe(PORTFOLIO_MAX)
    expect(portfolioFull(full, OWNER)).toBe(true)
    expect(addToPortfolio(full, OWNER, picture(501))).toEqual({error: PORTFOLIO_FULL_MESSAGE})

    // A longer list made elsewhere keeps every entry when one is removed.
    const longer = listOf(PORTFOLIO_MAX + 5)
    const fewer = signed(removeFromPortfolio(longer, OWNER, hash(1)))

    expect(addToPortfolio(longer, OWNER, picture(500))).toEqual({error: PORTFOLIO_FULL_MESSAGE})
    expect(portfolioCount(fewer, OWNER)).toBe(PORTFOLIO_MAX + 4)
    expect(fewer.tags).toHaveLength(2 + PORTFOLIO_MAX + 4)
  })

  it("refuses a picture already in it, and a malformed one", () => {
    const old = list([entry(1)])

    expect(portfolioHas(old, OWNER, hash(1))).toBe(true)
    expect(portfolioHas(old, OWNER, hash(2))).toBe(false)
    expect(addToPortfolio(old, OWNER, entry(1))).toEqual({error: PORTFOLIO_HAS_MESSAGE})
    expect(addToPortfolio(old, OWNER, ["imeta", "url http://h.example/x.jpg"])).toHaveProperty(
      "error",
    )
  })

  it("answers nothing to remove a picture it does not have", () => {
    expect(removeFromPortfolio(list([entry(1)]), OWNER, hash(2))).toBeNull()
    expect(removeFromPortfolio(undefined, OWNER, hash(1))).toBeNull()
  })

  it("removes every entry for the same file", () => {
    const old = list([entry(1), entry(2), entry(1, "https://other.example/again.jpg")])

    expect(signed(removeFromPortfolio(old, OWNER, hash(1))).tags.slice(2)).toEqual([entry(2)])
  })

  it("shows the pictures newest first", () => {
    const shown = portfolioImages(list([entry(1), entry(2), entry(3)]), OWNER)

    expect(shown.map(i => i.x)).toEqual([hash(3), hash(2), hash(1)])
    expect(shown[0]).toMatchObject({title: "Piece 3", alt: "piece 3", host: "host.example"})
  })

  it("skips malformed entries, and counts each file once", () => {
    const event = list([
      entry(1),
      ["imeta", `url http://host.example/a.jpg`, "m image/jpeg", `x ${hash(2)}`],
      ["imeta", "m image/jpeg", `x ${hash(3)}`],
      ["imeta", `url https://host.example/a.svg`, "m image/svg+xml", `x ${hash(4)}`],
      ["imeta", `url https://host.example/a.jpg`, "m image/jpeg", `x ${hash(5).slice(1)}`],
      ["imeta", `url https://host.example/a.jpg`, "m image/jpeg", `x ${hash(0xabc).toUpperCase()}`],
      ["imeta", `url https://host.example/a.jpg`, "m image/jpeg"],
      ["imeta", "url  https://host.example/a.jpg", "m image/jpeg", `x ${hash(8)}`],
      ["imeta", "url https://", "m image/jpeg", `x ${hash(10)}`],
      ["e", hash(11)],
      entry(1),
      entry(12, undefined, "image/png"),
    ])

    expect(portfolioImages(event, OWNER).map(i => i.x)).toEqual([hash(12), hash(1)])
    expect(portfolioCount(event, OWNER)).toBe(2)
  })

  it("is read only from the owner's own list", () => {
    const foreign = list([entry(1)], {author: OTHER})

    expect(portfolioImages(foreign, OWNER)).toEqual([])
    expect(portfolioCount(foreign, OWNER)).toBe(0)
    expect(portfolioImages({...list([entry(1)]), kind: 30006}, OWNER)).toEqual([])
    expect(portfolioImages({...list([entry(1)]), tags: [["d", "other"], entry(1)]}, OWNER)).toEqual(
      [],
    )
    expect(portfolioImages(undefined, OWNER)).toEqual([])

    // Nor does an edit copy anything from someone else's list.
    const t = signed(addToPortfolio(foreign, OWNER, picture(2), 50))

    expect(t.tags.slice(2)).toEqual([picture(2)])
    expect(t.created_at).toBe(50)
  })

  it("is hidden as a whole when it carries a content warning", () => {
    expect(portfolioSensitive(list([entry(1), ["content-warning", "nudity"]]))).toBe(true)
    expect(portfolioSensitive(list([entry(1)]))).toBe(false)
    expect(portfolioSensitive(undefined)).toBe(false)
  })

  it("uses the newest version of the list", () => {
    const a = {...list([]), id: hash(2), created_at: 5}
    const b = {...a, id: hash(1), created_at: 6}
    const c = {...a, id: hash(0), created_at: 6}

    expect(latestEvent([a, b, c])?.id).toBe(hash(0))
    expect(latestEvent([])).toBeUndefined()
  })
})

// The bytes a relay receives for a signed event.
const sentBytes = (event: object) =>
  new TextEncoder().encode(JSON.stringify(["EVENT", event])).length

const fileOf = (n: number, size = 42) => ({
  bytes: new Uint8Array(),
  mime: "image/jpeg",
  ext: "jpg",
  x: hash(n),
  size,
})

// A picture with the longest title and description allowed, written in one letter.
const longPicture = (n: number, letter: string) =>
  makePortfolioPicture({
    url: `https://nostr.download/${hash(n)}.jpg`,
    file: fileOf(n, 10 * 1024 * 1024),
    title: letter.repeat(200),
    alt: letter.repeat(1000),
    dim: "12345x12345",
  })

describe("the size of the portfolio", () => {
  it("is counted as the signed event is sent, never less", () => {
    for (const t of [
      addToPortfolio(undefined, OWNER, picture(1), 1_800_000_000),
      addToPortfolio(listOf(10), OWNER, longPicture(500, "あ"), 1_800_000_000),
      addToPortfolio(list([entry(1)], {content: 'say "hi"\n'}), OWNER, longPicture(501, "😀")),
    ]) {
      if ("error" in t) throw new Error(t.error)

      // Measured before signing, because signing fills in the template itself.
      const estimate = portfolioBytes(t)
      const diff = estimate - sentBytes(signed(t))

      expect(diff).toBeGreaterThanOrEqual(0)
      expect(diff).toBeLessThan(10)
    }
  })

  it("holds 60 pictures with the longest English titles and descriptions", () => {
    let event: ReturnType<typeof signed> | undefined

    for (let n = 1; n <= PORTFOLIO_MAX; n++) {
      event = signed(addToPortfolio(event, OWNER, longPicture(n, "a"), 1000 + n))
    }

    expect(portfolioCount(event, OWNER)).toBe(PORTFOLIO_MAX)
    expect(sentBytes(event!)).toBeLessThanOrEqual(PORTFOLIO_MAX_BYTES)
  })

  it("refuses a picture whose text would take it past the size relays take", () => {
    let event: ReturnType<typeof signed> | undefined
    let count = 0

    for (;;) {
      const next = addToPortfolio(event, OWNER, longPicture(count + 1, "あ"), 1000 + count)

      if ("error" in next) {
        expect(next).toEqual({error: PORTFOLIO_ROOM_MESSAGE})
        break
      }

      event = signed(next)
      count++
      expect(sentBytes(event)).toBeLessThanOrEqual(PORTFOLIO_MAX_BYTES)
    }

    // Long Japanese text fills it well before 60 pictures, but not after a handful.
    expect(count).toBeGreaterThan(20)
    expect(count).toBeLessThan(PORTFOLIO_MAX)

    // The refused list really would have been too big.
    const over = finalizeEvent(
      {
        kind: PORTFOLIO_KIND,
        created_at: 1000 + count,
        content: "",
        tags: [...event!.tags, longPicture(count + 1, "あ")],
      },
      SK,
    )

    expect(sentBytes(over)).toBeGreaterThan(PORTFOLIO_MAX_BYTES - 10)
  })

  it("still lets a list made elsewhere that is too big lose pictures", () => {
    const big = list(Array.from({length: 40}, (_, i) => longPicture(i + 1, "あ")))

    expect(addToPortfolio(big, OWNER, picture(900))).toEqual({error: PORTFOLIO_ROOM_MESSAGE})

    const smaller = signed(removeFromPortfolio(big, OWNER, hash(1)))

    expect(portfolioCount(smaller, OWNER)).toBe(39)
  })
})

describe("checking a picture before its upload", () => {
  afterEach(() => vi.unstubAllEnvs())

  // A list that, with the picture added at url, is exactly bytes long.
  const filledTo = (bytes: number, url: string) => {
    const pic = makePortfolioPicture({url, file: fileOf(2), title: "Two"})
    const at = (k: number) => list([entry(1), ["note", "a".repeat(k)]])
    const size = (k: number) => {
      const t = addToPortfolio(at(k), OWNER, pic)

      if ("error" in t) throw new Error(t.error)

      return portfolioBytes(t)
    }

    return at(bytes - size(0))
  }

  it("answers nothing when the picture can be added", () => {
    expect(portfolioRefusal(list([entry(1)]), OWNER, {file: fileOf(2), title: "Two"})).toBeNull()
    expect(portfolioRefusal(undefined, OWNER, {file: fileOf(2), title: "Two"})).toBeNull()
  })

  it("refuses a full list, a picture already in it, and text there is no room for", () => {
    const check = (event: ReturnType<typeof list> | undefined, n: number) =>
      portfolioRefusal(event, OWNER, {file: fileOf(n), title: "Two"})
    const url = `https://nostr.download/${hash(2)}.jpg`

    expect(check(listOf(PORTFOLIO_MAX), 500)).toEqual({error: PORTFOLIO_FULL_MESSAGE})
    expect(check(list([entry(1)]), 1)).toEqual({error: PORTFOLIO_HAS_MESSAGE})
    expect(check(filledTo(PORTFOLIO_MAX_BYTES, url), 2)).toBeNull()
    expect(check(filledTo(PORTFOLIO_MAX_BYTES + 1, url), 2)).toEqual({
      error: PORTFOLIO_ROOM_MESSAGE,
    })
  })

  it("assumes the longest address the app's file hosts could give", () => {
    vi.stubEnv("VITE_BLOSSOM_SERVERS", "https://a.example,https://a-much-longer-host.example")

    const short = filledTo(PORTFOLIO_MAX_BYTES, `https://a.example/${hash(2)}.jpg`)
    const long = filledTo(PORTFOLIO_MAX_BYTES, `https://a-much-longer-host.example/${hash(2)}.jpg`)

    expect(portfolioRefusal(short, OWNER, {file: fileOf(2), title: "Two"})).toEqual({
      error: PORTFOLIO_ROOM_MESSAGE,
    })
    expect(portfolioRefusal(long, OWNER, {file: fileOf(2), title: "Two"})).toBeNull()
  })

  it("refuses when the app has no file host", () => {
    vi.stubEnv("VITE_BLOSSOM_SERVERS", "http://plain.example")

    expect(portfolioRefusal(undefined, OWNER, {file: fileOf(2), title: "Two"})).toEqual({
      error: PORTFOLIO_NO_HOST_MESSAGE,
    })
  })
})
