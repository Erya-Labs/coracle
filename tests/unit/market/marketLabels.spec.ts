import {describe, expect, it} from "vitest"
import {finalizeEvent, generateSecretKey, getPublicKey} from "nostr-tools/pure"
import {makeMarketBid, makeMarketOffer, readBid, readListing} from "src/domain/market"
import {
  DEADLINE_WORDS,
  ORDER_STATE_LABELS,
  REFUSAL_FALLBACK,
  REFUSAL_WORDS,
  activityLabel,
  deliveredFile,
  fileTypeWord,
  listingStatusLabel,
  orderDeadlines,
  orderStateLabel,
  plainWords,
  refusalDetails,
  refusalReason,
  refusalText,
  roleWords,
  sideBadge,
  typeOfEnding,
} from "src/domain/marketLabels"

// Strange values a newer library, a hostile event or a missing field could bring.
const UNKNOWN_VALUES = [undefined, null, "", "SOMETHING_NEW", "active", "constructor", 42, {}]

// What the library's sentences for developers carry and a person must never see as the main
// text: section signs, kind numbers, the specification's MUST, the library's name, quoted tag
// names and codes.
const SPEC_WORDS = /§|kind:|\bMUST\b|nenya|`|[A-Z]{2,}_[A-Z]|\b\d{4,}\b/

describe("listing side", () => {
  it("names an offer Selling, in green", () => {
    expect(sideBadge("WANT_TO_SELL")).toEqual({label: "Selling", classes: "bg-success text-black"})
  })

  it("names a request Buying, in yellow", () => {
    expect(sideBadge("WANT_TO_BUY")).toEqual({label: "Buying", classes: "bg-warning text-black"})
  })

  it("falls back to a neutral Listing", () => {
    for (const value of UNKNOWN_VALUES) {
      expect(sideBadge(value)).toEqual({
        label: "Listing",
        classes: "bg-neutral-800 text-tinted-400",
      })
    }
  })

  it("hands out a copy, so a caller cannot change the next answer", () => {
    sideBadge("WANT_TO_SELL").label = "changed"

    expect(sideBadge("WANT_TO_SELL").label).toBe("Selling")
  })
})

describe("listing and bid activity", () => {
  it("names each activity", () => {
    expect(activityLabel("ACTIVE")).toBe("Open")
    expect(activityLabel("EXPIRED")).toBe("Expired")
  })

  it("shows nothing when the library cannot say", () => {
    expect(activityLabel("CANNOT_SAY")).toBe("")
  })

  it("shows nothing for a value it does not know", () => {
    for (const value of UNKNOWN_VALUES) expect(activityLabel(value)).toBe("")
  })
})

describe("listing status", () => {
  it("names each status", () => {
    expect(listingStatusLabel("ACTIVE")).toBe("Open")
    expect(listingStatusLabel("SOLD")).toBe("Sold")
    expect(listingStatusLabel("AWARDED")).toBe("Seller chosen")
    expect(listingStatusLabel("FULFILLED")).toBe("Completed")
    expect(listingStatusLabel("CANCELLED")).toBe("Cancelled")
    expect(listingStatusLabel("UNKNOWN")).toBe("Unknown status")
  })

  it("falls back to Unknown status", () => {
    for (const value of UNKNOWN_VALUES) expect(listingStatusLabel(value)).toBe("Unknown status")
  })
})

describe("order state", () => {
  it("names every state in everyday words, in order", () => {
    expect(ORDER_STATE_LABELS).toEqual([
      ["PROPOSED", "Proposed"],
      ["ACCEPTED", "Accepted"],
      ["COMMITTED", "Delivery locked"],
      ["AWAITING_PAYMENT", "Awaiting payment"],
      ["PAID", "Paid"],
      ["RELEASED", "Key sent"],
      ["SETTLED", "Settled"],
      ["CANCELLED", "Cancelled"],
      ["EXPIRED", "Expired"],
      ["DISPUTED", "Disputed"],
      ["UNKNOWN", "Unknown"],
    ])
  })

  it("gives the badge the same words as the filters", () => {
    for (const [state, label] of ORDER_STATE_LABELS) expect(orderStateLabel(state)).toBe(label)
  })

  it("never shows a code as a label", () => {
    for (const [, label] of ORDER_STATE_LABELS) expect(label).not.toMatch(SPEC_WORDS)
  })

  it("falls back to Unknown", () => {
    for (const value of UNKNOWN_VALUES) expect(orderStateLabel(value)).toBe("Unknown")
  })
})

describe("role", () => {
  it("calls the maker the seller", () => {
    expect(roleWords("maker")).toBe("You are the seller")
    expect(roleWords("buyer")).toBe("You are the buyer")
  })

  it("says plainly when the viewer is neither", () => {
    expect(roleWords("watcher")).toBe("You are not the buyer or the seller")

    for (const value of UNKNOWN_VALUES) {
      expect(roleWords(value)).toBe("You are not the buyer or the seller")
    }
  })
})

describe("refusal", () => {
  it("chooses a plain sentence by the code, never the library's own sentence", () => {
    const result = {
      reason: "MISSING_REQUIRED_TAG",
      tagReason: "MISSING_REQUIRED",
      detail: "§5.3 marks `title` MUST on a kind:30402 listing and this event carries none",
    }

    expect(refusalReason(result)).toBe("It is missing required information.")
    expect(refusalText(result)).toBe("It is missing required information.")
  })

  it("has words for the codes the reviewers listed", () => {
    expect(refusalText({reason: "ID_MISMATCH"})).toBe("It was changed after it was signed.")
    expect(refusalText({reason: "TOO_FEW_OCCURRENCES"})).toBe("It is missing required information.")
    expect(refusalText({reason: "INVOICE_IN_PUBLIC_EVENT"})).toBe(
      "It shows a Lightning invoice in public, which is not allowed.",
    )
    expect(refusalText({reason: "SIDE_MISMATCH"})).toBe(
      "Its labels disagree about whether it is selling or buying.",
    )
  })

  it("reuses the step guide's words for order reasons", () => {
    expect(refusalText({reason: "INVOICE_EXPIRED"})).toBe(
      "The bill had expired when it was checked.",
    )
  })

  it("tries the tag's code when the main code has no words", () => {
    expect(refusalReason({reason: "SOMETHING_NEW", tagReason: "WRONG_ARITY"})).toBe(
      "Some of its information is not written the way the marketplace expects.",
    )
  })

  it("has a plain sentence for every listing, bid and signed-event code the library has", () => {
    const codes = [
      // ListingRejection
      "NOT_A_LISTING_KIND",
      "MISSING_REQUIRED_TAG",
      "TOO_FEW_OCCURRENCES",
      "MISSING_TOPIC",
      "SIDE_MISMATCH",
      "FORBIDDEN_TAG",
      "SELF_REFERENCE",
      "DUPLICATE_TAG",
      "STATUS_OUTSIDE_VOCABULARY",
      "UNKNOWN_IS_NOT_EMITTABLE",
      "ROW_IS_NOT_AN_EXTENSION",
      "LIMIT_EXCEEDED",
      "UNSUPPORTED",
      "MALFORMED_EVENT_FIELD",
      "MALFORMED_TAG",
      "INVOICE_IN_PUBLIC_EVENT",
      // BidRejection, beyond the above
      "NOT_A_BID_KIND",
      "SCOPED_BY_EVENT_ID",
      "SCOPE_DISAGREEMENT",
      "LISTING_KIND_MISMATCH",
      "LISTING_AUTHOR_MISMATCH",
      "NOT_A_LISTING_COORDINATE",
      "DOUBLE_BINDING",
      // WireRejection
      "EMPTY_TAG",
      "NULL_TAG_ELEMENT",
      "TOO_MANY_TAGS",
      "TAG_VALUE_TOO_LONG",
      "CONTENT_TOO_LONG",
      "SERIALISED_EVENT_TOO_LARGE",
      "WRONG_LENGTH",
      "NOT_HEX",
      "NEGATIVE_TIMESTAMP",
      "NON_POSITIVE_LIMIT",
      "UNPAIRED_SURROGATE",
      "ID_MISMATCH",
    ]

    for (const code of codes) expect(refusalReason({reason: code}), code).not.toBe("")
  })

  it("writes every sentence in everyday words", () => {
    for (const [code, words] of REFUSAL_WORDS) {
      expect(words, code).not.toMatch(SPEC_WORDS)
      expect(words, code).toMatch(/^[A-Z].*\.$/)
    }
  })

  it("says nothing extra for a code it has no words for", () => {
    for (const result of [
      undefined,
      null,
      {},
      {reason: "UNTERMINATED", detail: "the text ended inside the object"},
      {reason: "lower_case"},
      {reason: 12},
      {reason: "constructor"},
    ]) {
      expect(refusalReason(result)).toBe("")
      expect(refusalText(result)).toBe(REFUSAL_FALLBACK)
    }

    expect(REFUSAL_FALLBACK).toBe("It did not pass the marketplace's checks.")
  })
})

describe("refusal technical details", () => {
  it("keeps the codes and the library's sentence for anyone asking for help", () => {
    expect(
      refusalDetails({
        reason: "MALFORMED_TAG",
        tagReason: "MALFORMED_AMOUNT",
        detail: "  the price is not a number ",
      }),
    ).toBe("code: MALFORMED_TAG (MALFORMED_AMOUNT) — the price is not a number")
  })

  it("names a code once", () => {
    expect(refusalDetails({reason: "DUPLICATE_TAG", tagReason: "DUPLICATE_TAG"})).toBe(
      "code: DUPLICATE_TAG",
    )
  })

  it("leaves out what is missing or is not a code", () => {
    expect(refusalDetails({detail: "words only"})).toBe("words only")
    expect(refusalDetails({reason: "Some words", detail: 7})).toBe("")
    expect(refusalDetails(undefined)).toBe("")
    expect(refusalDetails(null)).toBe("")
  })
})

describe("refusal words for a toast", () => {
  it("turns a joined refusal into the plain sentence for its code and drops the rest", () => {
    expect(
      plainWords("INVOICE_STATIC_ADDRESS — §9.3: static Lightning addresses MUST NOT be used"),
    ).toBe("A Lightning address was sent instead of a one-time invoice.")
    expect(plainWords("MALFORMED_TAG — WRONG_ARITY — §4.2's coordinate is `<kind>`")).toBe(
      "Some of its information is not written the way the marketplace expects.",
    )
  })

  it("keeps the app's own sentences, dashes and all", () => {
    expect(plainWords("no pretend payment yet — for a real bill, paste the preimage")).toBe(
      "No pretend payment yet — for a real bill, paste the preimage.",
    )
    expect(plainWords("a bid needs a price above 0 sats")).toBe("A bid needs a price above 0 sats.")
  })

  it("falls back to a plain sentence for an unknown code or no words", () => {
    for (const words of [
      "UNTERMINATED — the text ended inside the object, at offset 1 of 1",
      "SOMETHING_NEW",
      "",
      " — ",
      undefined,
      null,
      5,
    ]) {
      expect(plainWords(words)).toBe(REFUSAL_FALLBACK)
    }
  })
})

describe("refusals from the real library", () => {
  const sk = generateSecretKey()
  const pubkey = getPublicKey(sk)

  const offer = () => {
    const {template, error} = makeMarketOffer({pubkey, title: "A logo", summary: "", priceSats: 21})

    if (error) throw new Error(error)

    return template
  }

  const sign = (template: any) => finalizeEvent(template, sk) as any

  const withTags = (template: any, change: (tags: string[][]) => string[][]) => ({
    ...template,
    tags: change(template.tags.map((tag: string[]) => [...tag])),
  })

  const shownFor = (result: any, code: string) => {
    expect(result.ok).toBe(false)
    expect(result.reason).toBe(code)
    // The library's own sentence carries what a person must not see...
    expect(result.detail).toMatch(SPEC_WORDS)

    const shown = refusalText(result)

    // ...and the screen shows a plain sentence instead, with the code kept for help.
    expect(shown).not.toBe(REFUSAL_FALLBACK)
    expect(shown).not.toMatch(SPEC_WORDS)
    expect(refusalDetails(result)).toContain(`code: ${code}`)

    return shown
  }

  it("explains a listing with no title", () => {
    const event = sign(withTags(offer(), tags => tags.filter(([name]) => name !== "title")))

    expect(shownFor(readListing(event), "MISSING_REQUIRED_TAG")).toBe(
      "It is missing required information.",
    )
  })

  it("explains a listing with too few topics", () => {
    const event = sign(withTags(offer(), tags => tags.filter(tag => tag.join() !== "t,wts")))

    expect(shownFor(readListing(event), "TOO_FEW_OCCURRENCES")).toBe(
      "It is missing required information.",
    )
  })

  it("explains a listing changed after it was signed", () => {
    const event = {...sign(offer()), content: "changed"}

    expect(shownFor(readListing(event), "ID_MISMATCH")).toBe("It was changed after it was signed.")
  })

  it("explains a listing that gives its title twice", () => {
    const event = sign(withTags(offer(), tags => [...tags, ["title", "Another"]]))

    expect(shownFor(readListing(event), "DUPLICATE_TAG")).toBe(
      "It gives the same information more than once.",
    )
  })

  it("explains a listing that carries a location", () => {
    const event = sign(withTags(offer(), tags => [...tags, ["g", "u4pruy"]]))

    shownFor(readListing(event), "FORBIDDEN_TAG")
  })

  it("explains an offer labelled as a request", () => {
    const event = sign(
      withTags(offer(), tags => tags.map(tag => (tag.join() === "t,wts" ? ["t", "request"] : tag))),
    )

    shownFor(readListing(event), "SIDE_MISMATCH")
  })

  it("explains a bid that names no listing", () => {
    const {template, error} = makeMarketBid({
      pubkey,
      coordinate: `30404:${pubkey}:nenya-1`,
      priceSats: 21,
    })

    if (error) throw new Error(error)

    const event = sign(withTags(template, tags => tags.filter(([name]) => name !== "A")))

    expect(shownFor(readBid(event), "MISSING_REQUIRED_TAG")).toBe(
      "It is missing required information.",
    )
  })

  it("says who didn't order, and whose bill was paid", () => {
    expect(plainWords("NOT_FROM_REQUEST_AUTHOR")).toBe(
      "This order is not from the person who posted the request.",
    )
    expect(plainWords("RELEASE_REQUEST_NOT_OWN")).toBe(
      "The payment was for a bill that you didn't send.",
    )
  })

  it("turns a refused bid build into a plain toast", () => {
    const {error} = makeMarketBid({pubkey, coordinate: "nonsense", priceSats: 21})

    expect(error).toMatch(SPEC_WORDS)
    expect(plainWords(error)).toBe(
      "Some of its information is not written the way the marketplace expects.",
    )
  })
})

describe("the deadlines of an order", () => {
  const now = Date.UTC(2026, 10, 5, 12) / 1000
  const HOUR = 3600
  const at = (hours: number) => String(now + hours * HOUR)
  const deadlines = (state: string, expiration: any, deliverBy: any, who: any = {}) =>
    orderDeadlines(
      {state, expirationSeconds: expiration, deliverBySeconds: deliverBy},
      {role: "buyer", paid: false, now, ...who},
    )

  const labels = (result: any) => result.lines.map((l: any) => l.text.split(" by ")[0])

  it("names both until the payment, then only the delivery", () => {
    for (const state of ["ACCEPTED", "COMMITTED", "AWAITING_PAYMENT"]) {
      expect(labels(deadlines(state, at(40), at(90)))).toEqual(["To be paid", "To be delivered"])
    }

    expect(labels(deadlines("PROPOSED", at(40), at(90)))).toEqual([
      "To be accepted and paid",
      "To be delivered",
    ])
    expect(labels(deadlines("PAID", at(40), at(90)))).toEqual(["To be delivered"])

    for (const state of ["RELEASED", "SETTLED", "CANCELLED", "EXPIRED", "DISPUTED"]) {
      expect(deadlines(state, at(-1), at(-1))).toEqual({lines: [], over: false, note: ""})
    }
  })

  it("says nothing of a deadline the order doesn't have", () => {
    expect(deadlines("PROPOSED", null, undefined)).toEqual({lines: [], over: false, note: ""})
  })

  it("shows the day, and the hours when less than a day is left", () => {
    const [pay, deliver] = deadlines("ACCEPTED", at(5.5), at(30)).lines

    expect(pay.text).toMatch(/2026.*\(in 5 hours\)$/)
    expect(pay.urgent).toBe(true)
    expect(deliver.text).toMatch(/2026/)
    expect(deliver.text).not.toContain("(")
    expect(deliver.urgent).toBe(false)

    expect(deadlines("ACCEPTED", at(1.2), null).lines[0].text).toMatch(/\(in 1 hour\)$/)
    expect(deadlines("ACCEPTED", at(0.2), null).lines[0].text).toMatch(/\(in 12 minutes\)$/)
  })

  it("says when an order can't be accepted any more", () => {
    for (const [expiration, deliverBy] of [
      [at(-1), null],
      [at(5), at(-1)],
      [at(0), at(5)],
    ]) {
      for (const role of ["buyer", "maker"] as const) {
        expect(deadlines("PROPOSED", expiration, deliverBy, {role})).toMatchObject({
          over: true,
          note: DEADLINE_WORDS.over[role],
        })
      }
    }

    expect(deadlines("PROPOSED", at(1), at(2))).toMatchObject({over: false, note: ""})
  })

  it("warns after a deadline has passed, and never sends a buyer who paid away", () => {
    expect(deadlines("AWAITING_PAYMENT", at(-1), null).note).toBe(DEADLINE_WORDS.unpaid.buyer)
    expect(deadlines("COMMITTED", at(-1), null, {role: "maker"}).note).toBe(
      DEADLINE_WORDS.unpaid.maker,
    )
    expect(deadlines("PAID", at(-1), at(-1), {role: "maker"}).note).toBe(DEADLINE_WORDS.paid.maker)

    for (const state of ["PROPOSED", "ACCEPTED", "AWAITING_PAYMENT"]) {
      expect(deadlines(state, at(-1), at(5), {paid: true})).toMatchObject({over: false, note: ""})
    }

    expect(deadlines("AWAITING_PAYMENT", at(-1), at(-1), {paid: true}).note).toBe(
      DEADLINE_WORDS.paid.buyer,
    )
  })

  it("takes any number the other person writes", () => {
    expect(deadlines("PROPOSED", "99999999999999999999", null).lines).toHaveLength(1)
  })
})

describe("file type", () => {
  it("names common types in a word or two", () => {
    expect(fileTypeWord("image/jpeg")).toBe("JPEG image")
    expect(fileTypeWord("image/png")).toBe("PNG image")
    expect(fileTypeWord("image/gif")).toBe("GIF image")
    expect(fileTypeWord("image/webp")).toBe("WebP image")
    expect(fileTypeWord("application/pdf")).toBe("PDF")
    expect(fileTypeWord("application/zip")).toBe("ZIP archive")
    expect(fileTypeWord("font/otf")).toBe("OpenType font")
  })

  it("reads a type however it is written", () => {
    expect(fileTypeWord(" Application/PDF; name=x ")).toBe("PDF")
  })

  it("falls back to file", () => {
    for (const value of [...UNKNOWN_VALUES, "application/octet-stream", "text/html"]) {
      expect(fileTypeWord(value)).toBe("file")
    }
  })

  it("is found by the ending of a file's name", () => {
    expect(typeOfEnding("Holiday.JPEG")).toBe("image/jpeg")
    expect(typeOfEnding("book.tar.gz")).toBe("application/gzip")

    for (const ending of ["otf", "ttf", "woff", "woff2", "ai", "eps", "json", "aac"]) {
      const type = typeOfEnding(`work.${ending}`)

      expect(deliveredFile(new Uint8Array(64), type)).toMatchObject({
        type: ending === "aac" ? "audio/aac" : "application/octet-stream",
        ending,
      })
    }

    for (const name of ["setup.exe", "page.html", "letter.doc", "noending", ""]) {
      expect(typeOfEnding(name)).toBe("")
    }
  })
})

describe("a delivered file", () => {
  const bytes = (start: string) => Uint8Array.from(start.padEnd(64, "."), c => c.charCodeAt(0))

  const JPEG = "\xff\xd8\xff\xe0"
  const PNG = "\x89PNG\r\n\x1a\n"
  const UNKNOWN = {kind: "file", type: "application/octet-stream", word: "file", ending: "bin"}

  it("is a picture by its first bytes, whatever the seller says", () => {
    const jpeg = {kind: "image", type: "image/jpeg", word: "JPEG image", ending: "jpg"}

    for (const stated of ["image/jpeg", "image/png", "text/html", "application/x-msdownload", ""]) {
      expect(deliveredFile(bytes(JPEG), stated)).toEqual(jpeg)
    }

    // As the library hands it over.
    expect(deliveredFile(new Int8Array(bytes(JPEG).buffer), "")).toEqual(jpeg)

    expect(deliveredFile(bytes(PNG), "").type).toBe("image/png")
    expect(deliveredFile(bytes("GIF89a"), "").type).toBe("image/gif")
    expect(deliveredFile(bytes("RIFF\0\0\0\0WEBPVP8 "), "").type).toBe("image/webp")
    expect(deliveredFile(bytes("\0\0\0 ftypavif"), "").type).toBe("image/avif")
  })

  it("is no picture when only the seller says so", () => {
    for (const stated of ["image/jpeg", "image/png", "image/webp", "image/anything"]) {
      expect(deliveredFile(bytes("MZ<script>"), stated)).toEqual(UNKNOWN)
    }
  })

  it("never gets an ending that the seller chose", () => {
    for (const stated of [
      "application/exe",
      "application/apk",
      "application/x-msdownload",
      "application/vnd.ms-word.document.macroenabled.12",
      "x/bat",
      "video/scr",
      "constructor",
    ]) {
      expect(deliveredFile(bytes("MZ"), stated)).toEqual(UNKNOWN)
    }
  })

  it("can't run as a page of this app", () => {
    expect(deliveredFile(bytes("<svg>"), "image/svg+xml")).toEqual({
      kind: "file",
      type: "application/octet-stream",
      word: "SVG drawing",
      ending: "svg",
    })
    expect(deliveredFile(bytes("<html>"), "text/html")).toEqual({...UNKNOWN, kind: "text"})
  })

  it("keeps the ending of a type that is known", () => {
    expect(deliveredFile(bytes("ID3"), "audio/mpeg")).toMatchObject({kind: "audio", ending: "mp3"})
    expect(deliveredFile(bytes("ftyp"), "video/quicktime; a=b").ending).toBe("mov")
    expect(deliveredFile(bytes("hi"), "text/plain")).toMatchObject({kind: "text", ending: "txt"})
    expect(deliveredFile(bytes("PK"), "application/epub+zip").ending).toBe("epub")
  })
})
