import {describe, expect, it} from "vitest"
import {readFileSync} from "node:fs"
import {join} from "node:path"
import * as labels from "src/domain/reviewLabels"
import {REFUSAL_WORDS, plainWords} from "src/domain/marketLabels"
import {orderReviewView} from "src/domain/marketReview"

const {
  REVIEW_REASONS,
  REVIEW_REFUSAL_WORDS,
  orderScoreLine,
  scoreBreakdown,
  scoreChip,
  scoreClasses,
  scoreText,
} = labels

const tally = (count: number, points: number, good = 0, okay = 0, bad = 0) => ({
  count,
  points,
  good,
  okay,
  bad,
})

describe("the score chip", () => {
  it("shows the score and the number of reviews, with the anonymous ones after it", () => {
    expect(scoreChip({count: 9, points: 7}, 3)).toEqual({
      text: "+7 from 9 reviews · plus 3 anonymous",
      classes: "text-success",
    })
    expect(scoreText({count: 9, points: 7})).toBe("+7 from 9 reviews")
    expect(scoreText({count: 1, points: 1})).toBe("+1 from 1 review")
    expect(scoreText({count: 4, points: 0}, 1)).toBe("0 from 4 reviews · plus 1 anonymous")
  })

  it("says so when there are no reviews", () => {
    expect(scoreChip({count: 0, points: 0}, 0)).toEqual({
      text: "No reviews yet",
      classes: "text-neutral-400",
    })
    expect(scoreText({count: 0, points: 0}, 2)).toBe(
      "No reviews with a name yet · plus 2 anonymous",
    )
  })

  it("is green above 0, red below 0 and plain at 0", () => {
    expect(scoreChip({count: 3, points: 2}).classes).toBe("text-success")
    expect(scoreChip({count: 3, points: -2})).toEqual({
      text: "-2 from 3 reviews",
      classes: "text-danger",
    })
    expect(scoreChip({count: 3, points: 0}).classes).toBe("text-neutral-400")
    expect(scoreClasses(0)).toBe("text-neutral-400")
  })

  it("names the other person's part on an order card", () => {
    expect(orderScoreLine("seller", scoreChip({count: 9, points: 7}))).toBe(
      "Seller: +7 from 9 reviews",
    )
    expect(orderScoreLine("buyer", scoreChip({count: 0, points: 0}))).toBe("Buyer: No reviews yet")
  })

  it("breaks the score down in the reviews popup", () => {
    expect(scoreBreakdown(tally(9, 7, 8, 0, 1))).toBe(
      "+7 from 9 reviews: 8 good (4-5 stars), 0 okay (3), 1 bad (1-2)",
    )
    expect(scoreBreakdown(tally(0, 0))).toBe("No reviews yet")
    expect(scoreBreakdown(tally(0, 0), 3)).toBe("No reviews with a name yet")
  })
})

describe("the reviews popup", () => {
  it("says what the reviewer did in the trade", () => {
    expect(labels.tradeLine("seller", "Bob")).toBe("Bought from Bob")
    expect(labels.tradeLine("buyer", "Bob")).toBe("Sold to Bob")
    expect(labels.anonymousAuthor("seller")).toBe("Anonymous buyer")
    expect(labels.anonymousAuthor("buyer")).toBe("Anonymous seller")
    expect(labels.anonymousFold(3)).toBe("3 anonymous reviews, not in the score")
    expect(labels.anonymousFold(1)).toBe("1 anonymous review, not in the score")
    expect(labels.mutedLine(1)).toBe("1 review hidden because you muted its author.")
    expect(labels.starsText(4)).toBe("4 of 5")
  })

  it("shows the day a review was dated, in the day it names", () => {
    expect(labels.reviewDate(Date.UTC(2026, 10, 5) / 1000)).toMatch(/5/)
  })
})

describe("the order card", () => {
  const view = (over: any = {}) =>
    orderReviewView({
      me: "me",
      record: null,
      queued: null,
      ofThem: null,
      ofMe: null,
      myKey: "k1",
      theirKey: "k2",
      ...over,
    })

  const summary = (reviews: any[]) => ({reviews}) as any

  it("finds the user's own review of the order by its review key", () => {
    const ofThem = summary([
      {reviewKey: "k1", named: false, stars: 4, author: "k1", content: ""},
      {reviewKey: "k9", named: true, stars: 2, author: "me", content: ""},
    ])

    expect(view({ofThem})).toMatchObject({
      mine: {stars: 4, named: false, state: "posted"},
      earlierNamed: true,
    })
    expect(labels.doneLine("Bob", 4, false)).toBe("You gave Bob 4 of 5 stars, without your name")
    expect(labels.doneLine("Bob", 4, true)).toBe("You gave Bob 4 of 5 stars, with your name")
  })

  it("finds the other person's review of the user by their review key", () => {
    const ofMe = summary([{reviewKey: "k2", named: true, stars: 5, author: "bob", content: ""}])

    expect(view({ofMe}).theirs).toEqual({stars: 5})
    expect(labels.theyReviewed("Bob", 5)).toBe("Bob reviewed you: 5 of 5")
  })

  it("shows a waiting review as waiting, and a removed one as gone", () => {
    const record = {named: false, stars: 3, content: "", reviewKey: "k1", state: "queued"}

    expect(view({record, queued: {action: "post", reviewKey: "k1"}}).mine?.state).toBe("queued")
    expect(view({record, queued: {action: "withdraw", reviewKey: "k1"}}).mine?.state).toBe(
      "removing",
    )
    expect(
      view({
        record: {...record, state: "removed"},
        ofThem: summary([{reviewKey: "k1", named: false, stars: 3, author: "k1", content: ""}]),
      }).mine,
    ).toBeNull()
  })

  it("shows no review on an order whose named review a later order's review replaced", () => {
    const record = {
      named: true,
      stars: 2,
      content: "",
      reviewKey: "k1",
      state: "posted",
      createdAt: "100",
    }
    const later = summary([
      {reviewKey: "k9", named: true, stars: 5, author: "me", content: "", createdAt: 101},
    ])

    expect(view({record}).mine).toMatchObject({stars: 2, named: true, state: "posted"})
    expect(view({record, ofThem: later})).toMatchObject({mine: null, earlierNamed: true})
    expect(view({record: {...record, state: "replaced"}}).mine).toBeNull()
  })

  it("says when a waiting review has found no relay for over a day", () => {
    const record = {named: false, stars: 3, content: "", reviewKey: "k1", state: "queued"}
    const queued = {action: "post", at: 1000, failedAt: 1100, reviewKey: "k1"}

    expect(view({record, queued, now: 2000}).mine?.stuck).toBe(false)
    expect(view({record, queued, now: 1000 + 2 * 86_400}).mine?.stuck).toBe(true)
    expect(
      view({record, queued: {action: "post", at: 1000, reviewKey: "k1"}, now: 1000 + 2 * 86_400})
        .mine?.stuck,
    ).toBe(false)
    expect(labels.STUCK_LINE).toContain("no relay took it")
  })

  it("never takes a review by someone else with the user's review key for the user's own", () => {
    const ofThem = summary([
      {reviewKey: "k1", named: true, stars: 5, author: "puppet", content: ""},
    ])

    expect(view({ofThem}).mine).toBeNull()
  })

  it("shows a named review as posted while the copy without the name waits to be taken down", () => {
    const record = {named: true, stars: 5, content: "", reviewKey: "k1", state: "posted"}
    const queued = {action: "withdraw", at: 1000, failedAt: 1100, reviewKey: "k1"}

    expect(view({record, queued, now: 1000 + 2 * 86_400}).mine).toMatchObject({
      named: true,
      state: "posted",
      stuck: false,
    })
  })

  it("follows a named review changed or removed on another device", () => {
    const record = {
      named: true,
      stars: 5,
      content: "",
      reviewKey: "k1",
      state: "posted",
      createdAt: "100",
    }
    const changed = summary([
      {reviewKey: "k1", named: true, stars: 2, author: "me", content: "Slow", createdAt: 101},
    ])

    expect(view({record, ofThem: changed}).mine).toMatchObject({stars: 2, content: "Slow"})
    expect(view({record, ofThem: summary([]), withdrawnAt: 101}).mine).toBeNull()
    // A withdrawal older than this device's review says nothing about it.
    expect(view({record, ofThem: summary([]), withdrawnAt: 99}).mine).toMatchObject({stars: 5})
  })
})

// --- plain words -------------------------------------------------------------------------------

// Names a person must never see on screen: flags, states, kinds, protocol words and codes.
const RAW_NAMES = [
  /want_to_(sell|buy)/i,
  /\bPAID\b/,
  /\bACCEPTED\b/,
  /\bNAMED\b/,
  /\bANONYMOUS\b/,
  /\bSELLER\b/,
  /\bBUYER\b/,
  /type\s*=\s*\d/i,
  /\bkind\s*:?\s*\d/i,
  /\b\d{4,}\b/,
  /statement/i,
  /preimage/i,
  /\bsalt\b/i,
  /review key/i,
  /nip-?\d/i,
  /commitment/i,
  /nenya/i,
  /§/,
  /`/,
  /[A-Z]{2,}_[A-Z]/,
]

const rawNamesIn = (text: string) => RAW_NAMES.filter(re => re.test(text)).map(String)

// Every string the labels module can produce, from sample values.
const allStrings = (): string[] => {
  const out: string[] = []
  const samples = [
    [],
    ["Bob"],
    [3],
    [1],
    ["seller", "Bob"],
    ["buyer", "Bob"],
    [{count: 9, points: 7, good: 8, okay: 0, bad: 1}, 3],
    [{count: -0, points: -3, good: 0, okay: 0, bad: 3}],
    ["Bob", 4, true],
    ["Bob", 4, false],
    ["seller", {text: "+1 from 1 review", classes: ""}],
    ["unknown"],
    ["confirming"],
  ]

  const collect = (value: unknown) => {
    if (typeof value === "string") out.push(value)
    else if (Array.isArray(value)) value.forEach(collect)
    else if (value && typeof value === "object") Object.values(value).forEach(collect)
  }

  for (const [name, value] of Object.entries(labels)) {
    if (name === "scoreClasses" || name === "scoreChip") continue

    // A refusal's code stays behind "Technical details"; only its sentence is shown.
    if (name === "REVIEW_REFUSAL_WORDS") {
      REVIEW_REFUSAL_WORDS.forEach(([, words]) => out.push(words))
    } else if (typeof value === "function") {
      for (const args of samples) {
        try {
          collect((value as any)(...args))
        } catch {
          // a sample that does not fit this function
        }
      }
    } else {
      collect(value)
    }
  }

  // The chip's words, without its colour classes.
  out.push(scoreChip({count: 2, points: -1}, 1).text)

  return out
}

describe("the form's warnings", () => {
  // NENYA-1 §19.7: a named review ties its author to the review key, and so to any review
  // without the name written with that key.
  it("says that the review with the name gives away the one without it", () => {
    expect(labels.SWITCH_TO_ANONYMOUS).toContain("can tell this one is yours too")
    expect(labels.SWITCH_TO_ANONYMOUS).toContain("Switching can't undo that.")
  })
})

describe("plain words", () => {
  it("never shows a flag, state, kind or protocol name in the review screens' words", () => {
    const strings = allStrings()

    expect(strings.length).toBeGreaterThan(60)

    for (const text of strings) {
      // A date may carry a year.
      const checked = text.replace(/\b(19|20)\d\d\b/g, "")

      expect(rawNamesIn(checked), text).toEqual([])
    }
  })

  it("has a plain sentence for each review code a person can meet", () => {
    for (const [code, words] of REVIEW_REFUSAL_WORDS) {
      expect(REFUSAL_WORDS.get(code)).toBe(words)
      expect(plainWords(`${code} — detail for developers`)).toBe(words)
      expect(rawNamesIn(words), words).toEqual([])
    }

    expect(Object.keys(REVIEW_REASONS).length).toBeGreaterThan(5)
  })

  it("keeps the words of the review screens out of their markup", () => {
    const files = [
      "src/app/shared/OrderReview.svelte",
      "src/app/shared/ReviewScoreChip.svelte",
      "src/app/views/MarketReviews.svelte",
    ]

    for (const file of files) {
      const source = readFileSync(join(process.cwd(), file), "utf8")
      const text = source
        .replace(/<script[\s\S]*?<\/script>/g, " ")
        .replace(/<style[\s\S]*?<\/style>/g, " ")
        .replace(/\{[^{}]*\}/g, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim()

      // Only symbols and separators are written in the markup itself.
      expect(text.replace(/[·★☆—\s-]/g, ""), file).toBe("")
    }
  })
})
