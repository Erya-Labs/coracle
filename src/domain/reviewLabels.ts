// Every word the review screens show, in one place so a test can read them all. The library names
// its values with codes such as NAMED or SELLER; people see everyday words instead, and a code
// never reaches the screen. Technical words appear only behind a refusal's "Technical details".

type Tally = {count: number; points: number; good: number; okay: number; bad: number}

const reviewCount = (n: number) => (n === 1 ? "1 review" : `${n} reviews`)

// "+7", "0", "-2".
const pointsText = (points: number) => (points > 0 ? `+${points}` : String(points))

// --- the score -------------------------------------------------------------------------------

export const NO_REVIEWS = "No reviews yet"
export const NO_NAMED_REVIEWS = "No reviews with a name yet"

// "+7 from 9 reviews · plus 3 anonymous". Anonymous reviews are never part of the score, so they
// are named after it, never inside it.
export const scoreText = (named: Pick<Tally, "count" | "points">, anonymous = 0) => {
  if (named.count === 0 && anonymous === 0) return NO_REVIEWS

  const main =
    named.count === 0
      ? NO_NAMED_REVIEWS
      : `${pointsText(named.points)} from ${reviewCount(named.count)}`

  return anonymous > 0 ? `${main} · plus ${anonymous} anonymous` : main
}

// Green above 0, red below 0, plain at 0 (tailwind.config.cjs).
export const scoreClasses = (points: number) =>
  points > 0 ? "text-success" : points < 0 ? "text-danger" : "text-neutral-400"

export type ScoreChip = {text: string; classes: string}

export const scoreChip = (named: Pick<Tally, "count" | "points">, anonymous = 0): ScoreChip => ({
  text: scoreText(named, anonymous),
  classes: scoreClasses(named.count > 0 ? named.points : 0),
})

// On an order card: the other person's score, named by their part in the order.
export const orderScoreLine = (role: "seller" | "buyer", chip: ScoreChip) =>
  `${role === "seller" ? "Seller" : "Buyer"}: ${chip.text}`

// "+7 from 9 reviews: 8 good (4-5 stars), 0 okay (3), 1 bad (1-2)".
export const scoreBreakdown = (named: Tally, anonymous = 0) =>
  named.count === 0
    ? anonymous > 0
      ? NO_NAMED_REVIEWS
      : NO_REVIEWS
    : `${pointsText(named.points)} from ${reviewCount(named.count)}: ${named.good} good (4-5 stars), ${named.okay} okay (3), ${named.bad} bad (1-2)`

// --- the reviews popup -------------------------------------------------------------------------

export const reviewsTitle = (name: string) => `Reviews of ${name}`

export const OWN_REVIEWS_TITLE = "Reviews of you"

export const REVIEW_FILTERS: [string, string][] = [
  ["all", "All"],
  ["seller", "As a seller"],
  ["buyer", "As a buyer"],
]

export const starsText = (stars: number) => `${stars} of 5`

// What the reviewer did in the trade: a review of someone as a seller was written by their buyer.
export const tradeLine = (role: unknown, name: string) =>
  role === "seller"
    ? `Bought from ${name}`
    : role === "buyer"
      ? `Sold to ${name}`
      : `Traded with ${name}`

export const anonymousAuthor = (role: unknown) =>
  role === "seller" ? "Anonymous buyer" : role === "buyer" ? "Anonymous seller" : "Anonymous"

export const anonymousFold = (n: number) =>
  n === 1 ? "1 anonymous review, not in the score" : `${n} anonymous reviews, not in the score`

export const SELF_REVIEW_WARNING =
  "Anyone can make extra accounts and review themselves. Reviews from people you know mean more."

export const mutedLine = (n: number) =>
  n === 1
    ? "1 review hidden because you muted its author."
    : `${n} reviews hidden because you muted their authors.`

export const RELAYS_CAN_HIDE =
  "Reviews come from relays, and a relay can leave some out, so a missing review proves nothing."

export const MARKET_OFF =
  'The marketplace is off, and nothing is fetched while it stays off. Turn on "Enable the marketplace" in Settings to see reviews.'

export const reviewDate = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  })

// --- the order card ----------------------------------------------------------------------------

// The full button once the trade ended; before that, the same words as a small link, or a
// question only while the other person holds the trade up.
export const REVIEW_SELLER = "Review the seller"
export const REVIEW_BUYER = "Review the buyer"
export const EARLY_REVIEW_SELLER = "Seller not responding? Review them"
export const EARLY_REVIEW_BUYER = "Buyer not paying? Review them"

// Why an order can't be reviewed, one grey line each.
export const REVIEW_REASONS = {
  pretend: "This is a pretend trade, so it can't be reviewed.",
  sellerNoSetup: "The seller's app didn't set up reviews for this trade, so you can't review it.",
  billNoPermission: "This bill came without review permission, so you can't review this trade.",
  buyerWaiting:
    "The buyer's app hasn't confirmed this order yet. You can review them once it does.",
  buyerUnsupported: "The buyer's app didn't confirm this order, so you can't review this buyer.",
  ownSetupOff:
    "Reviews weren't set up when you accepted this order, so you can't review this buyer.",
  confirming:
    "Confirming this order so the seller can review you. Your login app may ask you to approve.",
  confirmFailed:
    "Your login app didn't approve the confirmation, so this order can't be reviewed yet.",
  confirmUnsent:
    "The confirmation of this order didn't reach any relay, so this order can't be reviewed yet.",
  noSigner: "This login can't approve messages, so reviews can't be set up here.",
  lostKey:
    "This trade was set up on another device, or before this browser's data was cleared, and your login couldn't unlock it here, so you can't post without your name.",
}

export type ReviewReason = keyof typeof REVIEW_REASONS

export const reviewReason = (reason: unknown) =>
  (typeof reason === "string" && REVIEW_REASONS[reason as ReviewReason]) || ""

export const TRY_AGAIN = "Try again"

// The seller's bill.
export const SEND_BILL_ANYWAY = "Send the bill anyway"
export const NO_REVIEW_OF_BUYER = "You won't be able to review this buyer."
export const PRETEND_BILL_WARNING = "A pretend bill removes your review of this buyer."
export const BILL_PERMISSION_FAILED =
  "Your login app didn't approve the review permission for this bill. Try again, or send the bill anyway."
export const ACCEPTED_WITHOUT_REVIEWS =
  "Acceptance sent. Your login app didn't approve the review setup, so this order can't be reviewed."

// --- the form ----------------------------------------------------------------------------------

export const STAR_LOW = "Bad"
export const STAR_HIGH = "Great"
export const starLabel = (n: number) => (n === 1 ? "1 star" : `${n} stars`)
export const TEXT_LABEL = "Your review (optional)"
export const TEXT_PLACEHOLDER = "What went well or badly?"
export const SHOW_NAME = "Show my name"
export const HIDE_NAME = "Don't show my name"
export const POST_REVIEW = "Post review"
export const CANCEL = "Cancel"
export const CHOOSE_STARS = "Choose 1 to 5 stars."
export const CHOOSE_NAME = 'Choose "Show my name" or "Don\'t show my name".'

export const namedLines = (name: string) => [
  `Everyone can see that you and ${name} traded. They can't see what you bought or what you paid.`,
  "They can see when the review was posted.",
  `It counts toward ${name}'s score.`,
  `A new review of ${name} with your name replaces this one.`,
]

export const anonymousLines = (name: string) => [
  `Your name isn't shown, and this review is listed apart from ${name}'s score.`,
  `${name} will still know it was you, because only the two of you were in this trade.`,
  "They can see when the review was posted. It goes out at a random time within two days, so the time gives less away.",
  "The relay you post through can still see your internet address.",
  `If ${name} reviews you with their name, people can see that you two traded, which may give this one away.`,
]

// Lines added to the form when they apply.
export const PAYMENT_PROOF_LINE =
  "Your review includes proof that you paid. Companies that handled the payment, such as your wallet, could match it to that payment."
export const PUBLIC_BIDS_LINE =
  "Bids on requests are public, so people who saw them may guess who wrote this."
export const OFFER_BIDS_LINE =
  "Bids on this offer are public, so people who saw them may guess who wrote this."
export const FEE_LINE =
  "This trade paid a fee, and whoever collected it knows about the trade, so they could guess who wrote this."
export const APPROVE_LINE = "Your login app will ask you to approve this."
// A named review ties its author to the trade's review key, and so to any review without the name
// written with that key (NENYA-1 §19.7).
export const SWITCH_TO_ANONYMOUS =
  "Anyone who kept a copy of the review with your name can tell this one is yours too. Switching can't undo that."
export const SWITCH_TO_NAMED =
  "Showing your name also shows that you wrote the review you posted without it, and copies of that one may stay online."
export const replacesEarlier = (name: string) =>
  `You already reviewed ${name} with your name after another trade. Posting this replaces that review.`

// --- after posting -------------------------------------------------------------------------------

export const CHANGE = "Change"
export const REMOVE = "Remove"

export const doneLine = (name: string, stars: number, named: boolean) =>
  `You gave ${name} ${stars} of 5 stars, ${named ? "with" : "without"} your name`

export const QUEUED_LINE = "It goes out later, at a random time within two days."
export const REMOVING_LINE = "It will be taken down later, at a random time within two days."
export const STUCK_LINE =
  "It hasn't gone out yet, because no relay took it. The app keeps trying while it's open."

export const theyReviewed = (name: string, stars: number) => `${name} reviewed you: ${stars} of 5`

export const REVIEW_POSTED = "Review posted."
export const REVIEW_QUEUED = "Review saved. It goes out at a random time within two days."
export const REVIEW_REMOVED = "Review removed."
export const REVIEW_REMOVE_QUEUED =
  "Your review will be taken down at a random time within two days."
export const notPosted = (words: string) => `Not posted. ${words}`

// --- refusals ------------------------------------------------------------------------------------
// Plain sentences for the library's review codes a person can meet when writing a review.

export const REVIEW_REFUSAL_WORDS: [string, string][] = [
  [
    "CONTENT_CARRIES_FORBIDDEN_VALUE",
    "Your text names the order, the listing or its title, or your own account. Take that out, so the review doesn't give the trade away.",
  ],
  ["CONTENT_CARRIES_INVOICE", "Your text contains a Lightning invoice. Take it out."],
  ["STARS_OUT_OF_RANGE", "Choose 1 to 5 stars."],
  ["AUTHOR_IS_SUBJECT", "You can't review yourself."],
  ["PREIMAGE_MISSING", "This app no longer has your payment proof, so it can't post this review."],
  ["SALT_MISMATCH", "This review doesn't match the trade, so it can't be posted."],
  ["REVIEW_KEY_COLLIDES", "This review doesn't match the trade, so it can't be posted."],
]

// Sentences the review code returns as `words` when nothing more is known.
export const REVIEW_WORDS = {
  notAvailable: "This order can't be reviewed.",
  noRelay: "No relay kept the review. Check your connection and try again.",
  notSigned: "Your login app didn't approve. Try again.",
  notChecked: "The review didn't pass this app's checks, so it wasn't posted.",
  noTitle:
    "The listing couldn't be loaded, so the app can't check that your review doesn't name it. Try again later.",
  // On a cancelled order whose real bill the buyer may have paid first.
  paidBeforeCancel:
    "Paid before this order was cancelled? Paste the payment proof your wallet showed after paying, so you can review the seller.",
}
