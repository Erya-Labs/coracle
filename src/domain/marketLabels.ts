import {REASONS, sizeWords} from "src/domain/orderSteps"
import {REVIEW_REFUSAL_WORDS} from "src/domain/reviewLabels"

// The words the market screens show for the nenya library's values. The library names each value
// with a code such as WANT_TO_SELL; people see everyday words instead. Every function has a safe
// answer for a value it does not know, so a code never reaches the screen.

export type Badge = {label: string; classes: string}

// Colours from tailwind.config.cjs: success is green and warning is yellow. Dark text reads on
// both in either theme.
const SELLING: Badge = {label: "Selling", classes: "bg-success text-black"}
const BUYING: Badge = {label: "Buying", classes: "bg-warning text-black"}
const OTHER_SIDE: Badge = {label: "Listing", classes: "bg-neutral-800 text-tinted-400"}

const SIDES = new Map<string, Badge>([
  ["WANT_TO_SELL", SELLING],
  ["WANT_TO_BUY", BUYING],
])

// An offer (kind 30402) is WANT_TO_SELL and a request (kind 30404) is WANT_TO_BUY.
export const sideBadge = (side: unknown): Badge => ({...(SIDES.get(side as string) ?? OTHER_SIDE)})

// Whether a listing or bid is still within its time. CANNOT_SAY shows nothing.
const ACTIVITY = new Map<string, string>([
  ["ACTIVE", "Open"],
  ["EXPIRED", "Expired"],
  ["CANNOT_SAY", ""],
])

export const activityLabel = (activity: unknown) => ACTIVITY.get(activity as string) ?? ""

const LISTING_STATUS = new Map<string, string>([
  ["ACTIVE", "Open"],
  ["SOLD", "Sold"],
  ["AWARDED", "Seller chosen"],
  ["FULFILLED", "Completed"],
  ["CANCELLED", "Cancelled"],
  ["UNKNOWN", "Unknown status"],
])

export const listingStatusLabel = (status: unknown) =>
  LISTING_STATUS.get(status as string) ?? "Unknown status"

// Every order state, in the order My Orders lists its filters. COMMITTED means the seller locked
// and uploaded the delivery, and RELEASED that the seller sent the key that unlocks it.
export const ORDER_STATE_LABELS: [string, string][] = [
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
]

const ORDER_STATES = new Map(ORDER_STATE_LABELS)

export const orderStateLabel = (state: unknown) => ORDER_STATES.get(state as string) ?? "Unknown"

// The viewer's part in an order, as a whole phrase.
const ROLES = new Map<string, string>([
  ["maker", "You are the seller"],
  ["buyer", "You are the buyer"],
])

export const roleWords = (role: unknown) =>
  ROLES.get(role as string) ?? "You are not the buyer or the seller"

// --- deadlines -------------------------------------------------------------------------------

const UNPAID = ["PROPOSED", "ACCEPTED", "COMMITTED", "AWAITING_PAYMENT"]

const DATE = new Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "short"})

const DAY = 86_400

const timeLeft = (seconds: number) => {
  const [count, unit] =
    seconds < 3600 ? [Math.ceil(seconds / 60), "minute"] : [Math.floor(seconds / 3600), "hour"]

  return `in ${count} ${unit}${count === 1 ? "" : "s"}`
}

type Terms = {
  state: string
  expirationSeconds?: string | null
  deliverBySeconds?: string | null
}

// Said when a deadline has passed: before the order was accepted, before it was paid, and after that.
export const DEADLINE_WORDS = {
  over: {
    buyer:
      "A deadline has passed, so the order can't be accepted any more. You can cancel it and order again.",
    maker:
      "A deadline has passed, so the order can't be accepted any more. The buyer can order again.",
  },
  unpaid: {
    buyer: "A deadline has passed. The seller may treat the order as ended, so ask before you pay.",
    maker:
      "A deadline has passed. The buyer may treat the order as ended, so ask before you go on.",
  },
  paid: {
    buyer: "The delivery deadline has passed. If the key doesn't come, contact the seller.",
    maker: "The delivery deadline has passed. Send the key as soon as you can.",
  },
}

// The deadlines of an order that still matter, each marked when it is less than a day away or has passed.
// `paid` is a buyer whose device knows of the payment before the order does.
export const orderDeadlines = (
  {state, expirationSeconds, deliverBySeconds}: Terms,
  {role, paid, now}: {role: "buyer" | "maker"; paid: boolean; now: number},
) => {
  const unpaid = UNPAID.includes(state) && !paid
  const dates: [string, number][] = []

  if (expirationSeconds && unpaid) {
    const label = state === "PROPOSED" ? "To be accepted and paid by" : "To be paid by"

    dates.push([label, Number(expirationSeconds)])
  }

  if (deliverBySeconds && (UNPAID.includes(state) || state === "PAID")) {
    dates.push(["To be delivered by", Number(deliverBySeconds)])
  }

  const lines = dates.map(([label, at]) => {
    // The last date there is: the other person's app can write any number.
    const date = DATE.format(Math.min(at, 8.64e12) * 1000)
    const left = at - now
    const soon = left < DAY

    return {
      text: `${label} ${date}${soon && left > 0 ? ` (${timeLeft(left)})` : ""}`,
      urgent: soon,
    }
  })

  const step = !unpaid ? "paid" : state === "PROPOSED" ? "over" : "unpaid"
  const passed = dates.some(([, at]) => at <= now)

  // `over`: nobody can accept the order any more.
  return {lines, over: passed && step === "over", note: passed ? DEADLINE_WORDS[step][role] : ""}
}

// --- refusals ------------------------------------------------------------------------------
// The library explains a refusal twice: with a code such as MISSING_REQUIRED_TAG, and with a
// sentence for developers that quotes the specification's sections and tag names. People see a
// plain sentence chosen by the code. The code and the library's sentence are kept for the
// collapsed "Technical details" (refusalDetails), never for the main text.

export const REFUSAL_FALLBACK = "It did not pass the marketplace's checks."

const MISSING = "It is missing required information."
const MALFORMED = "Some of its information is not written the way the marketplace expects."
const DUPLICATED = "It gives the same information more than once."
const TOO_LARGE = "It is too large."
const NOT_ALLOWED = "It contains information the marketplace does not allow, such as a location."
const WRONG_LISTING = "It does not match the listing it answers."
const APPROVE = "If your signer app is asking for permission, approve it and try again."
const NOT_AN_INVOICE =
  "This is not a usable Lightning invoice. Copy the whole invoice from your wallet again."

export const REFUSAL_WORDS = new Map<string, string>([
  // Listings and bids
  ["MISSING_REQUIRED_TAG", MISSING],
  ["MISSING_REQUIRED", MISSING],
  ["TOO_FEW_OCCURRENCES", MISSING],
  ["CARDINALITY_TOO_FEW", MISSING],
  ["MISSING_TOPIC", "It is not labelled the way the marketplace expects."],
  ["SIDE_MISMATCH", "Its labels disagree about whether it is selling or buying."],
  ["DUPLICATE_TAG", DUPLICATED],
  ["DOUBLE_BINDING", DUPLICATED],
  ["FORBIDDEN_TAG", NOT_ALLOWED],
  ["SELF_REFERENCE", "It refers to itself."],
  ["INVOICE_IN_PUBLIC_EVENT", "It shows a Lightning invoice in public, which is not allowed."],
  ["STATUS_OUTSIDE_VOCABULARY", "It has a status this app does not know."],
  ["UNKNOWN_IS_NOT_EMITTABLE", "It has a status this app does not know."],
  ["UNSUPPORTED", "It uses a feature this app does not support."],
  ["LIMIT_EXCEEDED", TOO_LARGE],
  ["MALFORMED_TAG", MALFORMED],
  ["MALFORMED_EVENT_FIELD", MALFORMED],
  ["ROW_IS_NOT_AN_EXTENSION", MALFORMED],
  ["WRONG_ARITY", MALFORMED],
  ["NOT_A_LISTING_KIND", "It is not a listing."],
  ["NOT_A_BID_KIND", "It is not a bid."],
  ["NOT_A_LISTING_COORDINATE", "It does not point to a listing."],
  ["SCOPED_BY_EVENT_ID", "It does not point to a listing."],
  ["SCOPE_DISAGREEMENT", "It points to two different listings."],
  ["LISTING_KIND_MISMATCH", WRONG_LISTING],
  ["LISTING_AUTHOR_MISMATCH", WRONG_LISTING],
  // Any signed event
  ["ID_MISMATCH", "It was changed after it was signed."],
  ["EMPTY_TAG", MALFORMED],
  ["NULL_TAG_ELEMENT", MALFORMED],
  ["WRONG_LENGTH", MALFORMED],
  ["NOT_HEX", MALFORMED],
  ["NEGATIVE_TIMESTAMP", MALFORMED],
  ["NON_POSITIVE_LIMIT", MALFORMED],
  ["UNPAIRED_SURROGATE", MALFORMED],
  ["TOO_MANY_TAGS", TOO_LARGE],
  ["TAG_VALUE_TOO_LONG", TOO_LARGE],
  ["CONTENT_TOO_LONG", TOO_LARGE],
  ["SERIALISED_EVENT_TOO_LARGE", TOO_LARGE],
  // Deadlines
  ["LISTING_EXPIRED", "The listing has expired."],
  ["BID_EXPIRED", "The bid has expired."],
  ["BID_FOR_ANOTHER_LISTING", "The bid is for another listing."],
  ["PROPOSAL_EXPIRED", "The time to accept this order has passed."],
  ["DELIVERY_PASSED", "The delivery deadline has passed."],
  ["LISTING_CANNOT_SAY", "The app could not tell whether the listing is still open."],
  ["BID_CANNOT_SAY", "The app could not tell whether the bid is still open."],
  ["PROPOSAL_CANNOT_SAY", "The app could not tell whether the order is still open."],
  // Who ordered, and who sent the bill
  ["NOT_FROM_REQUEST_AUTHOR", "This order is not from the person who posted the request."],
  ["NOT_BY_OFFER_AUTHOR", "This offer is not yours, so you can't accept orders for it."],
  ["RELEASE_REQUEST_NOT_OWN", "The payment was for a bill that you didn't send."],
  // Private order messages
  ["ENCRYPTION_UNAVAILABLE", `Your login could not send a private message. ${APPROVE}`],
  ["SIGNATURE_UNAVAILABLE", `Your login did not sign the message. ${APPROVE}`],
  ["SIGNER_PUBLIC_KEY_UNAVAILABLE", `Your login did not sign the message. ${APPROVE}`],
  // A bill pasted from a wallet
  ["INVOICE_MALFORMED", NOT_AN_INVOICE],
  ["INVOICE_UPPERCASE_NOT_PERMITTED", NOT_AN_INVOICE],
  ["CHECKSUM_INVALID", NOT_AN_INVOICE],
  ["HRP_INVALID", NOT_AN_INVOICE],
  ["FIELD_TRUNCATED", NOT_AN_INVOICE],
  // Orders: the same words as the step guide (orderSteps.ts)
  ...REASONS.map(({reason, about}): [string, string] => [reason, about]),
  // Writing a review (reviewLabels.ts)
  ...REVIEW_REFUSAL_WORDS,
])

const CODE = /^[A-Z][A-Z0-9_]+$/

const isCode = (value: unknown): value is string => typeof value === "string" && CODE.test(value)

const wordsFor = (code: unknown) => (isCode(code) && REFUSAL_WORDS.get(code)) || ""

type Refusal = {reason?: unknown; tagReason?: unknown; detail?: unknown} | null | undefined

// The plain sentence for a refusal, or "" when this app has no words for its code.
export const refusalReason = (result: Refusal) =>
  wordsFor(result?.reason) || wordsFor(result?.tagReason)

// The same, for a place that must always say something.
export const refusalText = (result: Refusal) => refusalReason(result) || REFUSAL_FALLBACK

// What a person can quote when asking for help, shown only behind "Technical details": the codes
// and the library's own sentence, as "code: X (Y) — detail".
export const refusalDetails = (result: Refusal) => {
  const codes = [result?.reason, result?.tagReason].filter(isCode)
  const [first, ...rest] = codes.filter((code, i) => codes.indexOf(code) === i)
  const detail = result?.detail
  const code = first ? `code: ${first}${rest.length > 0 ? ` (${rest.join(", ")})` : ""}` : ""

  return [code, typeof detail === "string" ? detail.trim() : ""].filter(Boolean).join(" — ")
}

const asSentence = (text: string) => {
  const sentence = text[0].toUpperCase() + text.slice(1)

  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`
}

// For a toast. `words` is either a refusal the app joined as "CODE — TAG_CODE — detail", which
// becomes the plain sentence for its code (the library's detail is dropped), or one of the app's
// own sentences, which is kept.
export const plainWords = (words: unknown) => {
  if (typeof words !== "string") return REFUSAL_FALLBACK

  const parts = words
    .split(" — ")
    .map(part => part.trim())
    .filter(Boolean)
  const codes = parts.filter(isCode)

  if (codes.length > 0) return codes.map(wordsFor).find(Boolean) || REFUSAL_FALLBACK

  return parts.length > 0 ? asSentence(parts.join(" — ")) : REFUSAL_FALLBACK
}

// --- sending ---------------------------------------------------------------------------------

// Why a step of an order was not sent, and what each card says until it is.
export const NOT_TAKEN =
  "The connection may be down. The app tries again by itself while My Orders is open."
export const TOO_LATE = "It is too late for this step now."
export const BILL_RAN_OUT =
  "This bill has run out, so nobody can pay it any more. Make a new one in your wallet. If it is new, check that this device shows the right time."

export const UNSENT_WORDS = {
  order: "This order was not sent yet, so the seller doesn't know about it.",
  accept: "Your acceptance was not sent yet, so the buyer doesn't know about it.",
  file: "Your message about the locked file was not sent yet, so the buyer doesn't know about it.",
  bill: "Your bill was not sent yet, so the buyer can't pay it.",
  practice: "The pretend payment for your bill was not sent yet, so the buyer can't pay it.",
  proof:
    "Your payment proof was not sent yet, so the seller doesn't know you paid. Don't pay again.",
  key: "The key was not sent yet, so the buyer can't open the file.",
  cancel: "Your cancellation may not have reached the seller yet. Don't pay this order.",
  again: "The app tries again by itself while this screen is open.",
  sending: "Sending…",
  button: "Send again",
  keyAgain: "Send the key again",
  ranOut:
    "Your last bill ran out before the app could tell whether the buyer got it. If your wallet shows that it was paid, don't send another one. The order goes on when the buyer's payment proof arrives.",
}

// --- paying ----------------------------------------------------------------------------------

// Why the buyer's payment proof was not sent.
export const PAY_WORDS = {
  cancelled: "You cancelled this order, so it can't be paid.",
  realBill:
    "This is a real bill. Pay it in your wallet, then paste the payment proof your wallet shows.",
  paidOther:
    "You already paid this order. This is a different bill for it, so don't pay again. If you didn't get your file, contact the seller.",
  paid: "You already paid this bill. Send the payment proof again if the order doesn't move on.",
  waitsForKey:
    "Now the seller sends the key. If the seller says that no payment proof arrived, send it again. That costs nothing.",
  proofAgain: "Send the payment proof again",
  paidFirst:
    "Did you pay before you cancelled? Paste the payment proof. If the seller already got the cancellation, the order stays cancelled there. Then contact the seller.",
  notThisBill:
    "This payment proof doesn't fit the bill. Check that you copied all of it, and that it isn't the payment hash. The payment hash looks the same but is only the number of the bill. Your wallet shows the proof, often called the preimage, in the details of the payment.",
  paidLost:
    "You already paid this order, but some of its messages can't be found any more, so it can't go on here. Don't pay again. If you didn't get your file, contact the seller.",
}

// --- logging out -------------------------------------------------------------------------------

// What logging out removes for good, said before the button. `key`, `paid` and the two about a review are
// each about one order.
export const LOGOUT_WORDS = {
  ask: "Do you want to log out?",
  clears: "This removes everything the app saved on this device, for every account you used here.",
  lost: "These orders need something that is saved only on this device. After you log out, it is gone for good.",
  finished: "Open My Orders first, and this list leaves out the orders that are finished.",
  key: "The key of your locked file. If the buyer doesn't have it yet, nobody can open the file without it.",
  paid: "The note that you paid this order. Without it, the app may ask you for the money again.",
  review: "Your review was not posted yet. If you log out now, it is never posted.",
  reviewRemoval:
    "The message that removes your review was not sent yet. If you log out now, the review stays.",
  logOut: "Log out",
  stay: "Stay logged in",
  clearing: "Clearing your local database...",
}

// --- orders saved in this browser --------------------------------------------------------------

// Why My Orders shows no orders, and what going on without them means.
export const KEPT_WORDS = {
  reading: "Reading your orders. If your signer app is asking for permission, approve it.",
  looking: "Looking for your orders. This takes longer when you have many private messages.",
  unreadable:
    "The orders saved in this browser could not be read, so none are shown. Reload the page to try again. It can't work in a private window that never saves anything.",
  unopened:
    "Your login did not open all the orders saved in this browser, so none are shown. If your signer app is asking for permission, approve it, then reload the page.",
  goOn: "You can also go on without them. The app then knows only what the relays still have: an order can be missing, and one you already paid can ask for money again. Look in your wallet before you pay.",
  goOnButton: "Go on without them",
  without:
    "You are going on without the orders saved in this browser. An order can be missing, and one you already paid can ask for money again. Look in your wallet before you pay.",
  crowded:
    "You got a very large number of private messages at once. A message of an order can be missing here because of that. If a payment proof or a key doesn't arrive, ask the other person to send it again.",
  notSaved:
    "Order messages are not being saved on this device right now. The app keeps trying while this screen is open. If you close it before this notice is gone, an order can be missing later, and one you already paid can ask for money again. Look in your wallet before you pay.",
}

// --- locked files --------------------------------------------------------------------------------

// Why the seller's app sends no bill and no key.
export const LOCKED_FOR_OTHER =
  "The file locked under this order number was for another order, with another item or price. No bill and no key is sent for this one. Ask the buyer to order again."

export const KEY_WORDS = {
  noBill:
    "The file for this order was locked on another device or in another browser, and its key is only there. Send the bill from there. If that key is gone, ask the buyer to cancel and order again.",
  twoFiles:
    "Two different files were locked for this order, for example on two devices. The buyer's app knows only one of them, so no bill is sent. Ask the buyer to cancel and order again.",
  noKey:
    "The buyer paid, but the key of the locked file is not on this device. Send it from the device or the browser where you locked the file. If that key is gone, contact the buyer.",
  changed: "Another window changed the locked file of this order. Reload the page.",
}

// A locked file as its seller knows it: the name it was picked under, its type and its size.
export const lockedFileWords = ({
  name,
  mimeType,
  size,
}: {
  name?: string
  mimeType: string
  size: number
}) => {
  const type = fileTypeWord(mimeType)

  if (name) return `${name} (${type === "file" ? "" : `${type}, `}${sizeWords(size)})`

  return `${type} (${sizeWords(size)})`
}

export const fileNotSentWords = (file: string) =>
  `This file was not sent to the buyer yet: ${file}. Pick it again, or another one, then press Lock and upload.`

// A file for its buyer, by its type's word.
export const typeAndSize = (type: string, size: number) =>
  `${type === "file" ? "unknown type" : type}, ${sizeWords(size)}`

// What can stand in the way of the buyer getting the file, before and after the payment. None of it
// is ever a word of the seller's.
export const FILE_WORDS = {
  stated: "Locked file, as the seller states it:",
  opened: "Type and size:",
  address: {
    unpaid:
      "This app can't open the place where the seller put the file. Don't pay. Cancel the order.",
    paid: "This app can't open the place where the seller put the file, so you can't get it here. Contact the seller.",
  },
  size: {
    unpaid: "The file is larger than this app can open. Don't pay. Cancel the order.",
    paid: "The file is larger than this app can open, so you can't get it here. Contact the seller.",
  },
  missing:
    "The file is not there. The app looked in the place the seller gave and didn't find it. Ask the seller before you pay.",
  otherHost:
    "The file is on a host this app does not use by itself. Downloading it shows that host your internet address.",
  host: "Host:",
  download: "Download the file",
  delivered:
    "This is the file the seller locked before you paid. The app can't tell whether it is safe or good.",
}

export const otherFileLocked = (file: string) =>
  `Another file is already locked for this order: ${file}. If it is the wrong one, ask the buyer to cancel and order again.`

// --- the listing of an order -------------------------------------------------------------------

// Said when the newest version of the listing is not what the user ordered or accepted.
export const LISTING_WORDS = {
  show: "Show it as it was",
  hide: "Hide it",
}

const listingWord = (coordinate: string) => (coordinate.startsWith("30404:") ? "request" : "offer")

export const listingChangedWords = (coordinate: string, role: unknown) =>
  `This ${listingWord(coordinate)} was changed after you ${
    role === "maker" ? "accepted the order" : "ordered"
  }.`

// The seller accepts what the screen showed, not what it was changed to a moment ago.
export const changedBeforeAccept = (coordinate: string) =>
  `This ${listingWord(coordinate)} was changed just now. Read it again in the market before you accept the order.`

// --- fees ------------------------------------------------------------------------------------

// Why an order with a fee goes no further here. `paid` is for a buyer whose order is from before
// this app refused them.
export const FEE_WORDS = {
  offer: "This offer adds a fee this app can't pay yet, so you can't order it here.",
  bid: "This bid adds a fee this app can't pay yet, so you can't order from it here.",
  order: "This order adds a fee this app can't pay yet, so it can't go on here.",
  paid: "Already paid the seller's bill? Send the payment proof.",
}

// --- files ---------------------------------------------------------------------------------

const OFFICE = "application/vnd.openxmlformats-officedocument"

// Every file type this app knows: its name, how it is written, the usual way first, and the endings of
// its files. A type that isn't here is a "file" that is saved as .bin, so the other person's word never
// becomes the ending of a file. Programs, web pages and the older Office files, which can hold programs
// without showing it in the ending, are left out.
const FILE_TYPES = (
  [
    ["JPEG image", "image/jpeg image/jpg", "jpg jpeg"],
    ["PNG image", "image/png", "png"],
    ["GIF image", "image/gif", "gif"],
    ["WebP image", "image/webp", "webp"],
    ["AVIF image", "image/avif", "avif"],
    ["HEIC image", "image/heic image/heif", "heic heif"],
    ["TIFF image", "image/tiff", "tif tiff"],
    ["BMP image", "image/bmp image/x-ms-bmp", "bmp"],
    ["SVG drawing", "image/svg+xml", "svg"],
    ["Photoshop file", "image/vnd.adobe.photoshop application/x-photoshop", "psd"],
    ["Illustrator file", "application/illustrator application/vnd.adobe.illustrator", "ai"],
    ["EPS drawing", "application/postscript application/eps image/x-eps", "eps"],
    ["MP4 video", "video/mp4", "mp4"],
    ["QuickTime video", "video/quicktime", "mov"],
    ["WebM video", "video/webm", "webm"],
    ["Matroska video", "video/x-matroska video/matroska", "mkv"],
    ["AVI video", "video/x-msvideo video/avi", "avi"],
    ["MP3 sound", "audio/mpeg audio/mp3", "mp3"],
    ["M4A sound", "audio/mp4 audio/x-m4a", "m4a"],
    ["WAV sound", "audio/wav audio/x-wav audio/wave audio/vnd.wave", "wav"],
    ["Ogg sound", "audio/ogg", "ogg"],
    ["FLAC sound", "audio/flac audio/x-flac", "flac"],
    ["AAC sound", "audio/aac audio/x-aac", "aac"],
    ["text", "text/plain", "txt"],
    ["Markdown text", "text/markdown", "md"],
    ["CSV table", "text/csv", "csv"],
    ["JSON data", "application/json", "json"],
    ["PDF", "application/pdf", "pdf"],
    ["EPUB book", "application/epub+zip", "epub"],
    ["Word document", `${OFFICE}.wordprocessingml.document`, "docx"],
    ["Excel table", `${OFFICE}.spreadsheetml.sheet`, "xlsx"],
    ["PowerPoint slides", `${OFFICE}.presentationml.presentation`, "pptx"],
    ["OpenDocument text", "application/vnd.oasis.opendocument.text", "odt"],
    ["OpenDocument table", "application/vnd.oasis.opendocument.spreadsheet", "ods"],
    ["OpenDocument slides", "application/vnd.oasis.opendocument.presentation", "odp"],
    ["RTF document", "application/rtf text/rtf", "rtf"],
    ["OpenType font", "font/otf application/x-font-otf", "otf"],
    ["TrueType font", "font/ttf application/x-font-ttf", "ttf"],
    ["WOFF font", "font/woff application/font-woff", "woff"],
    ["WOFF2 font", "font/woff2", "woff2"],
    ["ZIP archive", "application/zip application/x-zip-compressed", "zip"],
    ["7-Zip archive", "application/x-7z-compressed", "7z"],
    ["RAR archive", "application/vnd.rar application/x-rar-compressed", "rar"],
    ["TAR archive", "application/x-tar", "tar"],
    ["GZIP archive", "application/gzip application/x-gzip", "gz"],
  ] as const
).map(([word, types, endings]) => ({
  word,
  types: types.split(" "),
  endings: endings.split(" "),
}))

const bareType = (mime: unknown) =>
  String(mime ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase()

const knownType = (mime: unknown) => FILE_TYPES.find(f => f.types.includes(bareType(mime)))

// A file type in a word or two; never the raw type.
export const fileTypeWord = (mime: unknown) => knownType(mime)?.word ?? "file"

// The type of a file by the ending of its name, or "" when this app doesn't know it.
export const typeOfEnding = (name: string) => {
  const ending = name.split(".").pop()!.toLowerCase()

  return FILE_TYPES.find(f => f.endings.includes(ending))?.types[0] ?? ""
}

// The first bytes of the pictures the app shows.
const PICTURES: [string, RegExp][] = [
  ["image/jpeg", /^\xff\xd8\xff/],
  ["image/png", /^\x89PNG\r\n/],
  ["image/gif", /^GIF8[79]a/],
  ["image/webp", /^RIFF[^]{4}WEBP/],
  ["image/avif", /^[^]{4}ftypavi[fs]/],
]

// What a delivered file is. The seller's word decides nothing that could harm the buyer: a picture is one
// only by its own first bytes, and any other type counts only when it is on the list. `type` is what the
// browser is told. A page or a drawing opened from this app's own address could run as the app, so the
// browser learns only the type of what the app itself shows.
export const deliveredFile = (bytes: Uint8Array | Int8Array, stated: unknown) => {
  const head = String.fromCharCode(...Uint8Array.from(bytes.slice(0, 16)))
  const picture = PICTURES.find(([, start]) => start.test(head))?.[0]
  const named = knownType(stated)
  // One that is said to be such a picture, and isn't, has no known type.
  const known =
    knownType(picture) ??
    (PICTURES.some(([type]) => named?.types.includes(type)) ? undefined : named)
  const [group] = (known?.types[0] ?? bareType(stated)).split("/")
  const kind = picture
    ? "image"
    : group === "text" || (known && ["video", "audio"].includes(group))
      ? group
      : "file"

  return {
    kind,
    type: ["image", "video", "audio"].includes(kind) ? known!.types[0] : "application/octet-stream",
    word: known?.word ?? "file",
    ending: known?.endings[0] ?? "bin",
  }
}
