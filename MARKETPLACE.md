# Running a real trade

This fork adds a [nenya](https://github.com/Erya-Labs/nenya) marketplace to Coracle: listings,
bids, and a full private order flow — bills, payment proofs, and a delivery the buyer's app
verifies before it will decrypt. This guide sets up a **real trade between two people**: real
keys, real relays, a real Lightning payment, a real file.

Read the honesty box first.

> **What is real and what is not.**
> Everything cryptographic is real: the sealed order channel, the fingerprint commitment, the
> payment-proof check, the verified delivery. Two notes:
> **(1) The signer.** Any login whose signer supports nip44 drives the whole trade — an
> extension, a signer app or a key: the library's async entry points sign and decrypt
> through it, so an extension or signer app will prompt — grant it lasting permission or the
> order polling gets noisy. The dev server (`pnpm run dev`) instead injects a
> throwaway-key test signer so one person can rehearse both sides in two browser windows;
> that key is a real nostr key, but treat it as hot and disposable.
> **(2) The default bill is pretend.** If the seller doesn't paste a real invoice, the app
> writes a valid-format Lightning bill nobody can actually pay, and "paying" it is simulated.
> For a real trade, use the real-invoice path below — then the money is real and so is the proof.

## Setup (both people)

1. Clone this fork, then:

   ```
   pnpm install
   pnpm run dev
   ```

2. Open the printed address. The dev signer is already wired in; click **Log In →
   Use Browser Extension**, then **skip** the profile search (the key is new).

   If a real signer extension (nos2x, Alby, …) is installed, disable it for this site
   first. Both it and the dev signer claim `window.nostr`, and whatever one key encrypts
   the other cannot read — which shows up as settings and messages silently resetting.

3. Turn the marketplace on: **Settings → Enable the marketplace**. It is off by default, and
   while it is off the app fetches no marketplace data. A build can turn it on by default with
   `VITE_ENABLE_MARKET=true` in `.env`.

4. Pick relays. By default `.env.template` points at public relays; both people must share at
   least one **write-enabled relay that accepts kinds 1059, 30402, 30404, 1111 and 9876**
   (and kind 30078 for portfolios, kind 31555 for reviews)
   (Relays → Add Relay). For a private trade, run your own —
   [`nak serve`](https://github.com/fiatjaf/nak) gives you one in one command — and have both
   sides join it. The encrypted file also travels as a relay event, so the deliverable can be
   at most 40 KB; the app refuses a bigger file, and refuses to commit to a file no relay kept.

## The trade

**Seller:** Market → **Create** → _Offer_ → describe the work and price it in sats → publish.

**Buyer:** open the offer → **Order this**. Both sides now work from **Market → My Orders**; each
window refreshes itself every few seconds.

1. **Seller — Accept the order.** The acceptance repeats every term; the buyer's app verifies
   that, not the buyer.
2. **Seller — Lock and upload.** Pick the finished file, or write a message to deliver instead.
   It is encrypted in your browser, uploaded as ciphertext, and its fingerprints are sent to the
   buyer. From this moment the file cannot be swapped. Your card names it, with its type and its
   size. The key stays in this browser, saved with the item and the price of the order it was made
   for (see [The key of a locked file](#the-key-of-a-locked-file)).
3. **Seller — the bill.** In your own Lightning wallet, create an invoice for **exactly** the
   listed price (the library refuses any other amount), paste it into the invoice field, and
   send. Leave the field empty only if you want a pretend run. The bill goes out only from the
   browser that has the key of the locked file.
4. **Buyer — pay and prove.** Look at the card first: it names the seller, the title you ordered, and
   the type and size of the locked file (see [What an order card
   shows](#what-an-order-card-shows)). Pay the invoice in your wallet, copy the **payment preimage**
   (wallets show it on the payment detail screen, sometimes as "secret" or "proof of payment"),
   paste it, and send. Your app first checks it against the bill's payment hash. A secret that does
   not fit is neither saved nor sent, and the card says so. The usual mistake is to paste the payment
   hash, which looks the same. The seller's app checks the proof again. Both apps count only a proof
   that the buyer sent: the seller's wallet made the bill, so the seller knows the secret too.
5. **Seller — Release the key.** Enabled once the payment proof verified. If the buyer says that the key
   did not arrive, use **Send the key again** (see [A step that was not sent
   yet](#a-step-that-was-not-sent-yet)).
6. **Buyer — nothing.** Your app downloads the ciphertext, checks its fingerprint against the
   commitment **before decrypting**, decrypts, checks the content fingerprint too, and only
   then shows the file. The order ends **Settled**. The check proves that it is the file the seller
   locked. It cannot tell whether the file is safe to open or what you wanted.

Every step marked **Nenya** in an order's details is a check made by the library; the app never
judges anything itself. [Order steps and codes](#order-steps-and-codes) explains each step and
each problem code.

## Finding listings and orders

- **Market** shows open listings only. Search matches every word typed against a listing's
  title, summary, description and topics. **Sort by date** shows the newest first, **Sort by
  price** the cheapest first, and **Reverse order** flips either.
- **My Orders** has a search box (the title on the card, order number, state, role or amount) and
  filters: **All**, **Open**, **Closed**, **Updates**, and one filter for each order state that
  has orders. **Closed** covers settled, cancelled, expired and disputed orders, and a seller's
  orders once the key is released.
- **Updates** lists the orders that a message from the other person changed since their details
  were last opened. Opening an order's details, or **Mark all as seen**, clears its update. The
  app looks for messages only while **My Orders** is open; it sends no phone notifications.

## What an order card shows

**Title.** An order goes by the title its listing had when the user ordered from it, or accepted the order
as its seller. Before the seller accepts, and on a device that did not take that step, the card shows the
newest title. The listing's title, text and price at that moment are kept on the device with the order. When
the newest version of the listing has another title, text or price, the card says that the offer or the
request was changed, and **Show it as it was** shows the earlier version. Of an order made with an older
version of the app only the title is known. When the title, the text or the price changes while the seller
looks at an order, the app does not send the acceptance at the first press and asks the seller to read the
offer or the request again.

**The other person.** The card names the seller or the buyer, with a short form of the public key next to the
name. The same line stands above the code to pay. Anyone can use any name, so the key tells two people with
the same name apart.

**Deadlines.** An order can have a time by which it has to be accepted and paid, and a time by which the file
has to be delivered. The card shows both until the order is paid, and then the delivery time until the key is
sent. A deadline less than a day away has a warning sign. When a deadline has passed, the card says what to do:

- An order that nobody accepted in time can no longer be accepted, also when only its delivery time has
  passed. The seller's card has no **Accept the order** button any more.
- An accepted order stays at its state and can go on. The other person's app may treat it as ended, so the
  card says to ask first.
- A paid order stays paid. The seller's card says to send the key as soon as possible.

**The locked file, before paying.** From **Delivery locked** on, the buyer's card shows the type and the size
of the file as the seller states them. Nobody can check them before the file is unlocked.

- When the seller put the file at an address this app cannot open, or the file is larger than 25 MB, the card
  says so, shows no code to pay and tells the buyer to cancel. The state of the order does not change. A buyer
  who paid already can still send the payment proof, but cannot get the file in this app.
- When the file is on a file host this app does not use by itself, the card says so and names the host. The
  app asks that host for nothing before the buyer presses **Download the file** after the key arrived.
- When the file is on the app's own file host or on its relays, the app asks once whether it is there. The
  card warns the buyer when the file host answers that it has no such file, or when every relay answered and
  none of them has it. A file host or a relay that is slow or cannot be reached leads to no warning. The
  warning does not stop the buyer from paying.

**The delivery.** What the app does with the file depends on the file and on a fixed list of types, not on what
the seller says:

- A picture is shown, and can be saved with **Save picture**, only when its first bytes are those of a JPEG,
  PNG, GIF, WebP or AVIF picture.
- A saved file gets its ending from the list, which has common types of pictures, drawings, video, sound,
  text, data, documents, fonts and archives. A file of any other type is saved with the ending `.bin`. This
  includes the older Office types (`.doc`, `.xls`, `.ppt`), because such a file can contain a program.
- An SVG drawing can be saved but is not shown, because it can contain a program. A web page is shown as
  plain text and saved as `.bin`.

## Fees

An offer or a bid can add a fee, paid to a third person on top of the price. This app cannot show
or pay a fee yet, so it takes part in no order that has one, however small (NENYA-1 §8.1 allows
such a limit). It reads the fee from the order itself, not only from the listing:

- An offer or a bid with a fee shows a sentence that says so in place of its order button. An offer
  with a fee can still be ordered from a bid that has none.
- A seller cannot accept an order that arrives with a fee, and its card says so. The seller sends no
  bill for such an order.
- An order with a fee from before the app had this rule shows no code to pay. The buyer can cancel
  it. A buyer who already paid the seller's bill can still send the payment proof while the order is at
  **Awaiting payment**, and the seller's card then offers **Release the key**. A seller whose buyer has
  not paid such an order is not asked to review the buyer.
- The bill for the fee goes to the buyer alone. The seller's order therefore stays at **Delivery
  locked** until the buyer's payment proof arrives, and then becomes **Paid**. It never shows the step
  `BILLS`. The same happens on a device of the buyer that no longer gets the bill for the fee from the
  relays.
- In such an order the fee's bill may settle with the same payment proof as the seller's. The app then
  drops the fee's bill, whichever of the two came first, and shows code `303`. The buyer's order stays
  at **Delivery locked**, and becomes **Paid** when the buyer already sent the payment proof.

A proven payment to the seller makes an order paid, also when a fee is still open or the bill for it
never came (NENYA-1 §9.2 and §11.2). A fee therefore never holds back the file or the review, and a
cancellation that arrives after the payment proof changes nothing, as in an order without a fee.

## A step that was not sent yet

A step of an order counts once a relay took the message for the other person. The app saves the message
before it sends it. This applies to the order itself, the acceptance, the message about the locked file,
the bill, the payment proof, the key and a cancellation. When no relay takes the message, for example
because the connection broke:

- The order stays at the state before that step, for both sides. The card says that the step was not sent
  yet. An order whose first message waits has a card of its own above the others.
- The app sends the same message again about every 30 seconds while **My Orders** is open, also after a
  reload. **Send again** does so at once.
- No other bill and no other file can be sent in place of one that waits, so the buyer never gets two
  different ones.
- A relay can take a message and the answer to the app can get lost. When the other person then sends the
  next step, the app counts the user's own step first.
- A step that makes no sense any more is not sent, for example a bill after the buyer cancelled.
- An order and its acceptance are sent only as long as the seller can still accept the order, which is at
  most two days. A bill is sent only until it runs out. The app keeps a message that is too late to send. If
  the next step of the other person shows that the message arrived after all, it counts as of the time it
  was made.
- When a bill ran out in this way, the seller's card offers the form for another bill. It tells the seller
  to look in the wallet first. A payment proof fits only the bill that was paid, so a seller whose bill was
  paid waits for the proof and sends no other bill.

A bill that has already run out when the seller pastes it is not sent, and the app says so.

While a **payment proof** waits, the card shows no code to pay and offers no cancellation. A proof that
fits the bill also goes out when the seller cancelled meanwhile.

While a **cancellation** waits, the card shows no code to pay either. A buyer who paid before cancelling
can still paste the payment proof. When it fits the bill, the app sends it and stops sending the
cancellation. The seller may already have the cancellation, because a relay can take it while its answer
gets lost. The order then stays cancelled for the seller and is paid for the buyer, who has to contact the
seller.

A seller's order at **Key sent** offers **Send the key again** as long as this browser has the key. The
seller's app cannot see whether the buyer opened the file. The message is the same as the first one, so
the app of a buyer who already has it ignores it.

A buyer's order at **Paid** offers **Send the payment proof again** until the key arrives, because a relay can
lose the proof, or other messages can hide it from the seller's app. It is the same payment proof in a new
private message, so the app of a seller who already has it ignores it.

## An order that was already paid

When a payment proof fits the bill it was sent for, this browser remembers which bill the buyer paid.
From then on **My Orders** never shows a code to pay for that order again:

- If the order later has another bill, its card says that the order was already paid and that this is a
  different bill. It offers no code, no proof box and no cancellation. This can happen to an order begun
  in an older version of the app, whose first bill was lost.
- If this browser kept two bills of the order, which can happen in two tabs, the paid one counts when the
  app opens, whichever of them came first.
- If the bill was lost and no other one came, the card says that the order was already paid and that the
  buyer can contact the seller. It offers no cancellation.
- If the order has the same bill but the proof was lost, the card offers only the box for the proof, so
  that the buyer can send it again.

Another device, or this one after logging out, has no note of the payment. When the relays still have the
payment proof that the user sent, and it fits the bill it names, the device notes that bill as paid as soon
as the order has another bill. The card then says that the order was already paid, and shows no code.

A proof that does not fit the bill, such as a mistyped one, is neither sent nor remembered, and the buyer
can still pay. An older version of the app sent such a proof. It pays nothing, so the buyer can cancel
the order after it too. A practice payment, which the app makes itself, is not a payment and is not
remembered either. A proof that the buyer typed in is remembered, also when the seller sent the same proof
as a practice payment.

## The key of a locked file

The key that opens a locked file is for one order only. The app saves the item and the price of the
order with the key. If the messages of that order are lost and another order arrives under the same
number, with another item or price, the seller's app sends no bill and no key for it and locks no file
for it. The card says so, and the buyer has to order again. The price is the one in the order: for an
order from a bid it is the bid's price, and editing the listing afterwards changes nothing.

A key saved by an older version of the app has no item and price with it. It works as before, with one
exception: when an order has no bill yet, and was accepted after the file was locked or is not accepted at
all, the key is taken to be for another order.

The key is only in the browser that locked the file. It is not stored on the relays, so another device or
another browser of the same seller does not have it:

- A device without the key of the file that the order promises sends no bill, also no pretend one, and no
  key. The card says so in place of the form. The seller sends the bill from the browser that locked the
  file. If that key is gone, the buyer has to cancel and order again.
- When the order is paid and the key is on another device, the card says that too. A device that has the
  right key always offers **Release the key** for a paid order.
- Two windows of one browser lock one file for an order. The first one counts, and the other window says
  that another file is already locked.
- Two devices of one account can each lock a file before they know of each other. The buyer's app takes the
  one it sees first, and the other device cannot tell which. A device that sees both sends no bill. The buyer
  has to cancel and order again.

The card of the seller names the locked file from the moment it is locked. When a file was locked but the
message for the buyer was never made, for example because the seller declined it in the signer app, the card
says that the file was not sent, and another file can be picked and takes its place. Once the message was
made, another file is refused, and the app names the one that is locked. An order whose file was locked by an
older version of the app is treated as if the message was made.

## Where orders are kept

The messages of an order are private messages on the relays. The app reads them again each time it
opens and works out the state of every order from them. Relays and the app's own event store lose
messages over time, and the sender of a message can ask for its deletion. Each message that
changed an order is therefore also kept in this browser, in a database of its own (IndexedDB,
`coracle-orders-<public key>`, table `orderMessages`). It then counts for good, as NENYA-1 §7.1
requires, whatever the relays or the event store do with it. The messages are kept sealed, as they
arrived, each with the time this device first saw it and a running number, and nothing removes a single
one. A finished order takes about 20 kilobytes. A message that changed nothing, such as a refused bill,
is not kept. The table `orderListings` of the same database holds the title, the text and the price of the
listing of each order, as they were when the user ordered or accepted it on this device.

A relay cannot tell the messages of an order from other private messages, and it gives only its newest few
hundred at once. When **My Orders** opens, the app therefore asks each relay for them page by page until no
more come, at most 20 pages of 500 messages at a time, and goes on from there at the next look. While the
screen stays open, the app asks for the newest messages every 3 seconds. Every 30 seconds it asks page by
page for all that can have arrived since the last look; the date on a private message can lie up to two days
before it was sent. The first of these pages has no earliest date. A step that waited for days and goes out
late, with the date it was made, is therefore found too, as long as the user has no more than a few hundred
newer private messages. A large number of other private messages can delay a message of an order, but the app
still finds it.

There is one exception. When a relay holds more messages with exactly the same date than it gives at once, it
gives the same ones each time, and a message of an order with that date can stay hidden. The app asks such a
relay once more for a larger number. Because it cannot tell whether it then has all of them, **My Orders** says
that a message can be missing while an order is open. The other person can send the payment proof or the key
again, in a message with a new date.

The time at which the device first saw a message is saved only for orders the user takes part in. Messages
under other order numbers take no room on the device.

When the app opens, the kept messages run first, in the order of their numbers, which is the order in
which they counted. The messages from the relays follow. A clock that was set back, or a message that
arrives late, therefore does not change what an order has already reached.

- An order's messages are kept from the moment the user sends one in it: the order itself, its
  acceptance or a cancellation. An order from someone else that the user has not answered is not kept,
  so nobody can fill the device with orders. If its sender has it deleted, it leaves the list.
- No order is shown until all kept messages were read and opened. When the browser's database cannot
  be read or does not answer within 10 seconds, or the login does not open every kept message in three
  attempts, **My Orders** shows no orders and says why. An order worked out from the relays alone could
  ask for a payment that was already made. Reloading the page tries again.
- In some private windows the database never works. **Go on without them** continues with what the
  relays still hold, until the page is reloaded. An order can then be missing, and one that was already
  paid can ask for money again. A warning stays on the screen.
- When the browser closes the database while **My Orders** is open, for example because the disk is full,
  the app opens it again and writes what it could not write before. As long as that fails, or a write does
  not answer within 10 seconds, **My Orders** says that order messages are not being saved on this device.
- A message that its sender set to expire is refused and never counts.
- Each account on a device has its own such database.
- Opening the logout page deletes nothing. The page asks first, and only its button **Log out** clears the
  device. Before the button it names each order that would lose something for good: a locked file whose key
  the buyer may not have yet, an order the user paid, a step that was not sent yet, and a review that still
  waits to go out. It reads this from what is saved on the device for all accounts, so **My Orders** does not
  have to be open. It leaves out the orders that **My Orders** showed as finished and, for the seller, those
  whose key a relay took. A paid order in dispute stays in the list. An order from an older version of the app
  is named until **My Orders** was opened once after the update.
- Logging out deletes the databases of all accounts on the device, together with the order secrets,
  the first-seen times and the review records. After that, and on a new device, an order comes back
  only as far as the relays still hold its messages. An order whose bill has expired since then comes
  back only up to the step before the bill, also when it was paid.

## Deleting a listing

The author of a listing can delete it from the listing's page with **Delete**. The app publishes
the listing again marked `sold` (an offer) or `cancelled` (a request), then a NIP-09 deletion
request naming its coordinate, as NENYA-1 §5.6 requires. The market hides closed and deleted
listings. A deletion request is advisory: relays may keep a copy, and a client that already
fetched the listing may still show it. Orders already started from the listing stay in My
Orders, but an order not yet accepted can no longer be accepted.

## Portfolio

A portfolio is a set of images a seller picked to show their work before anyone orders. It opens
in a popup over the current screen and is available only while the marketplace is on.

**Viewing a portfolio.** An offer's page has a **See the seller's portfolio (N)** button, and
each bid on a request has a **See portfolio (N)** button, so a buyer can judge a bid before
ordering from it. N is the number of images in the person's portfolio. A button appears only when
that number is at least one. To show it, the app fetches only the person's portfolio event; no
image is fetched until the portfolio is opened.

**Managing your portfolio.** Open **Market → My portfolio**, or **Add pictures to your
portfolio** in **Create** when _Offer_ is selected or under the bid form on a request. These are
shown only when your login can sign, so not when you use **Login as**. All three open the same
popup, where the editor is shown only to the portfolio's owner, and only after at least one relay
answered the first load. Choose a JPEG or PNG (up to 10 MB, at most 60 images), give it a title
and, if you like, a description, then **Add to portfolio**. The app removes hidden details such as
where a photo was taken; an image it cannot clean is refused, and so is an image already in the
portfolio. The title and description are public. Before uploading, the app checks that the image
can be added; it then uploads the image to a Blossom file host and publishes the whole portfolio
again as one event:

- kind 30078 (NIP-78 application data), `d` = `market-portfolio`, a `title` tag "Portfolio",
  and empty content;
- one `imeta` tag per image, oldest first, with the fields `url`, `m` (`image/jpeg` or
  `image/png`), `x` (the SHA-256 of the file), `size`, `dim` (when known), `summary` (the title)
  and `alt` (the description, when given).

**Where a portfolio appears.** The portfolio event is public: anyone can read it from the relays.
Application data is not shown as a post, so the images do not appear on your profile, in your
notes or in your followers' feeds, in this app or in picture apps. This app shows a portfolio only
in the marketplace, from your offers and bids. The upload itself is not signed with your key, but
your portfolio names the file, so the host and anyone else can see it is yours, and the host sees
your internet address when you upload. Because the upload key is thrown away, the file cannot be
deleted from the host later. **Remove** (after a confirmation) takes an image out of the
portfolio; the file stays online at the file host.

**Editing rules.** Each change first fetches the newest copy of the portfolio from the relays,
waiting for every relay to answer or time out (three seconds), and is not made when no relay
answered. Only one change runs at a time. The new event is dated at least one second after the
one it replaces. Tags and entries this version of the app does not recognize are kept, and a list
longer than 60 images made elsewhere is never shortened; adding is refused while the portfolio
holds 60 or more. Because many relays refuse events over 64 KB, adding is also refused when the
event, as sent, would pass 60,000 bytes. Long titles and descriptions can reach that before 60
images, more quickly in scripts that take several bytes a character, such as Japanese. A change
counts as saved only when at least one relay accepted it; when none did, the app also drops its
own copy of the new event.

**What a viewer sees.** Only the owner's own portfolio event is read. An entry without an `https`
address, an image type and a 64-character lowercase hexadecimal `x` is skipped, and the newest
images are shown first. Nothing is shown for people you muted or while the marketplace is off. A
portfolio with a `content-warning` tag is hidden as a whole while **hide sensitive content** is
on. Pictures on the app's own file hosts, or through your image proxy, load by themselves; a
picture on any other host loads only after you tap it, because that host then sees your internet
address. The **Show media** setting applies.

## Reviews

After a trade, the buyer and the seller can each review the other with one to five stars and an
optional text, as NENYA-1 §19 defines. The Nenya library builds, checks, verifies and counts every
review; the app makes the keys, signs, publishes, fetches and shows. Reviews appear only in the
marketplace, never on a profile page, and nothing about them is fetched while the marketplace is
off.

### The score

A score reads **+7 from 9 reviews · plus 3 anonymous**, or **No reviews yet**. Each review that
shows its author's name counts +1 for four or five stars, 0 for three stars and −1 for one or two
stars. Anonymous reviews are listed after the score and are never added to it. The score is green
above zero, red below zero and plain at zero.

A score appears beside the seller of an offer, the author of a request, each bidder on a request,
each listing in the market list, and the other person on each order card, so a seller sees a new
buyer's score before accepting. Tapping a score opens
**Reviews of …**: the score broken down into good, okay and bad, filters **All**, **As a seller**
and **As a buyer**, each review with its author, stars, whether the author bought or sold, its
day and its text, and a folded list of the anonymous reviews, which shows no author. The list
says how many reviews were hidden because the user muted their authors. No score shows, and none
is fetched, for a person the user muted, as with the portfolio button.

Reviews are fetched from the app's default relays and the read relays (NIP-65) of the people
shown, with the filter `{"kinds": [31555], "#p": [...], "#t": ["nenya"]}`, at most 100 people per
request. Each request reaches up to 5 read relays per person and at most 60 in all, beside the
default relays. My Orders is the exception: the people on it are the ones the user trades with, so
each of them is asked for in a request of their own, sent to the default relays and that person's
own read relays only, and the user's own reviews to the default relays and the user's own read
relays. Requests made at the same moment still go out together, one per relay, so this keeps a
trading partner apart only at a relay that partner alone lists: a relay that several partners list
(or the user and one partner) sees all of them, and the default relays see everyone asked for.
Each round reaches at most 60 of these people's own relays in all, beside the default relays: up
to 5 of each person's, the user's first, and once 60 are in use, only those a person shares with
someone asked for before. My Orders asks for everyone once when it opens, then every minute for
the user and the people in orders still open; a review of the user, on any order, comes with the
user's own. Every event a person has is passed to `scoreReviews` with the user's muted list; only
the reviews it counts are shown. A review counts as the user's own for an order only when the
user or that order's review key wrote it. Each signature is checked once and its verdict kept.

### Who can review, and when

- **The seller** can review the buyer once the buyer's app has confirmed the order, which it does
  right after the acceptance, and in every later state, cancelled included.
- **The buyer** can review the seller once the order is paid, including after a dispute, when the
  seller's bill carried the seller's permission. A free order has no bill, so its seller cannot be
  reviewed. When the seller cancelled after the buyer paid, before the payment proof reached it,
  the buyer's card shows a box for the proof (**Paid before this order was cancelled?**); once the
  library verifies that proof against the bill, the buyer can review the seller (NENYA-1 §19.8).
  The box does not show after the buyer's own cancellation from this device, or for a pretend bill.
  A cancellation that comes after the payment was proven changes nothing, also on a new
  device that reads all of an order's messages at once: there any status other than the
  acceptance, a cancellation from either side included, is handled after the payment proofs that
  arrived with it, so once money has moved the payment counts. The time on a message is never
  used to order them (NENYA-1 §4.6 forbids it). Once a cancellation went out, the buyer's device
  hides the pay form and sends no payment proof, just as it sends no cancellation once the buyer sent
  a proof. One split remains, and only the buyer can cause it: a buyer who cancels and whose payment
  proof goes out after the seller's device applied the cancellation. It takes another device of the
  buyer's, or a cancellation that a relay took while its answer got lost (see
  [A step that was not sent yet](#a-step-that-was-not-sent-yet)). The seller's device stays cancelled;
  a device that reads both at once shows the order paid.
- Before the trade ends, the order card shows a small link. It asks about the other person only
  while they hold the trade up: **Buyer not paying? Review them** while the seller's bill waits to
  be paid, and **Seller not responding? Review them** while the paid buyer waits for the key.
  Otherwise the link reads **Review the buyer** or **Review the seller**. Once the trade ends
  (settled or disputed for the buyer; key sent or cancelled for the seller) the card shows the
  full **Review the seller** or **Review the buyer** button.
- **Pretend trades cannot be reviewed.** How the buyer paid decides, as this device recorded it
  when the proof was sent: a payment made with a pretend payment's proof is pretend, and a real
  payment stays real whatever pretend payment arrives later (the seller knows the real proof too,
  so a late pretend payment carrying it must not block the review). Before paying, a pretend
  payment for the bill already rules the review out, except for a bill that carries the seller's
  permission: its QR code stays, and a proof the buyer types in counts as a real payment even when a
  pretend payment carried the same proof first. Such a bill is a real one, so it offers no pretend
  payment: the button reads **Send the payment proof**, and an empty proof box sends nothing. A pretend
  payment counts only when it fits the bill. One for another bill, or with a secret that does not fit,
  changes nothing: the bill keeps its QR code. The proof box is there for every bill that waits for
  payment. On another device, where that record is missing, the trade counts as pretend when
  any pretend payment for the bill carries the proof the buyer's own receipt holds. Every pretend
  payment is kept, so a later one naming another bill hides none. A pretend bill never carries the
  seller's permission. Before the seller sends one after the buyer confirmed, the bill form warns
  that it removes the seller's review of the buyer, and a review the seller already posted is
  withdrawn once the bill went out, whether or not its pretend payment did. A review still waiting
  on a device that later sees a pretend trade is dropped.
- A login that cannot sign or encrypt, such as **Login as**, sets up no reviews and offers none.

When an order cannot be reviewed, its card says why in one line: for example, that the seller's
app did not set up reviews for the trade, that the bill came without review permission, or that
the buyer's app has not confirmed the order yet. A reason that applies before payment shows right
above the bill's QR code, also while the buyer's own confirmation is not sent yet.

### How a trade is set up for reviews

Each party makes, for each order, a review key (a fresh secp256k1 key pair) and a 32-byte salt.

1. **Acceptance.** The seller's acceptance (`type=3`) carries `["review_key", Q, backup]` and
   `["review_salt", salt]`, built with `reviewKeyTags`. The rows are not terms. When the seller's
   login does not make the backup, the order is accepted without them.
2. **Confirmation.** Once the library has accepted an acceptance that carried these values, the
   buyer's app sends one `type=7`: its own review key R, its backup, its salt and an order statement
   (`kind:20404`) signed by the buyer. The app decides only after a whole load of messages was
   processed, and only when no other load is still opening messages, which may hold its own copy.
   It sends at most one per order (it records the send, and skips the order when it finds its own
   copy), and never sends one for a cancelled order, including one the buyer cancelled while the
   login app was asking, or one whose sealed copies were still waiting for a relay. A cancellation
   that still waits for a relay counts here too. A message of the first full load that the login did not
   open is tried again before the app decides. One that came later holds nothing back, since anyone can
   send messages that never open. A device with no record of the order waits one
   more full load after it first sees the acceptance, since its own copy of a confirmation sent
   from another device may come only then; this narrows that gap but can't close it. The order
   card first says **Confirming this order so the seller can review you. Your login app may ask you
   to approve.** If the login does not approve, the card offers **Try again**, also after switching
   accounts and back. The sealed copies are kept until relays took them: when none did, the card
   says so. The app publishes the same copies again about every 30 seconds while **My Orders** is
   open, and **Try again** does so at once, so it is still one confirmation. A bill whose permission
   checks out shows that the seller got the confirmation, so the copies still waiting no longer hold
   the review up. They are still published again, since another device of the buyer needs the buyer's
   own copy to find the review key; without it, that device would send a second confirmation and
   could not review.
3. **Bill.** The seller checks the confirmation with `checkReviewStatementMessage`. A real bill
   then carries a `review_statement` row: a bill statement signed by the seller, naming the
   bill's payment hash. When no valid confirmation has arrived, the bill form says so and offers
   **Send the bill anyway**; the bill is never held back. When the seller's login does not sign
   the statement, the seller can try again or send the bill without it.
4. **Check before paying.** Before the pay form shows its QR code, the buyer checks the bill with
   `checkBillStatement`. When the check fails, the card says, before payment, that this trade
   cannot be reviewed.

Extra signer prompts per trade: for the buyer, one encryption and one signature for the
confirmation (plus its sealing); for the seller, one encryption at the acceptance and one
signature for each real bill. A login with a local key is not prompted.

### Named and anonymous reviews

The form takes one to five stars (**Bad** to **Great**), an optional text, and a required choice
with no default between **Show my name** and **Don't show my name**. **Post review** stays off
until stars and a choice are picked. The form explains each choice and adds a line when it
applies: that a review of a seller carries proof of payment, that bids on requests are public (or,
on an offer, that a public bid by either person is on it), that the fee collector knows the trade,
and that a login app will ask for approval.

- **Show my name** publishes a review signed by the user's own key, with the user's salt, to the
  user's write relays, the subject's read relays and the default relays. It counts as posted only
  when one of the user's write relays or a default relay kept it. Everyone can see that the
  two people traded, but not what was bought or paid. A user has one named review of each person:
  a named review after a later trade replaces the earlier one, and the form says so first.
- **Don't show my name** keeps the review's inputs on this device for a random 1 to 48 hours. Then,
  the next time the app is open, the app builds the review, signs it with the order's review key,
  checks it with `decodeReview` and sends it over a new relay connection for each relay, which
  never logs in (NIP-42) and carries nothing else, to the subject's read relays and the default
  relays. It never goes through the user's own relays or the app's event store, and carries no
  `client` tag. Its date is the day it went out. It counts as sent only when a default relay kept
  it: a relay the subject chose could keep it and still leave it out of what it hands others, so
  until a default relay keeps it, the review waits and is sent again later. The subject's relays
  are looked up when the review is queued, so nothing is fetched about the subject over the user's
  own connections just before it goes out. The queue runs a random 1 to 15 minutes after the app
  opens, then again a random 10 to 15 minutes after each run ends, and sends only the logged-in
  account's reviews, at most one each run, so two reviews never go out back to back; the one tried
  least recently goes first, so a review no relay takes doesn't hold the others up. It reads each
  waiting review again just before building it. When no relay has taken a review for more than a
  day past its time, the order card says so; the app keeps trying.

The review's text may not contain the order number, the listing's address, the bill or any title
the listing is known to have had, and an anonymous review's text may not contain the user's own
key. The titles are the one the order card shows, the ones this device saw when the order was
proposed or accepted (kept with the order), and those of every version of the listing the relays
still hold, so renaming the listing after the trade doesn't let its old title through. When no
title is known at all, the review is not posted and the app says why.

**Changing and removing.** **Change** publishes a new version from the same trade; **Remove**
publishes a withdrawal, signed the same way as the review and, for an anonymous review, sent the
same delayed way. A review still waiting to go out is simply dropped. Changing a named review to an
anonymous one withdraws the named one first, with the warning that anyone who kept a copy of the
named review can tell the new one is the user's too (the named review carries the trade's review
key, which signs the new one; NENYA-1 §19.7). Changing an anonymous review to a named one warns
that the name then shows who wrote the anonymous one, and takes the anonymous one down. Each new
version is dated after the last one this device sent with the same key, kept per key under
`nenya-review-versions`, so switching back and forth never loses an edit. A version without the
name, or its take-down, is also dated after the newest version of the same key among the relays'
reviews of that person, a take-down included, so a review posted again from another device still
counts. Those are read from the reviews of the person, never asked for by the review key. A review
removed, or switched to the name, while it was going out is taken down again afterwards, signed
with the same key and sent the same delayed way. A review that another tab of the same account
sent at the same moment stays up: that tab's record says it is posted, and nothing was taken back.

The order card follows the relays for a named review: a newer version changed on another device
shows its stars and text, and a newer withdrawal by the user shows the review as removed. While
the copy without the name waits to be taken down after a switch to the name, the card shows the
named review as posted.

A named review after a later trade with the same person replaces the earlier one on the relays. The
earlier order's card then shows no review, and **Remove** there takes nothing down: the app checks
which order the user's named review belongs to before withdrawing it.

### Keys and recovery

The review keys and salts are kept in this browser under `nenya-order-secrets`, apart for the buyer
(`buyerReview`) and the seller (`sellerReview`), so one browser holding both accounts of a trade
keeps both. Each key's secret is also carried, encrypted with NIP-44 to the user's own key, in the
user's own copy of the acceptance or confirmation. On a new device, or after this browser's data
was cleared, the replayed messages bring back the statements and salts, the buyer's payment proof
comes back from its own payment receipt, and the user's login opens the backup when the key is
needed. Anonymous reviews waiting to go out are kept under `nenya-review-queue`, and the app's own
record of posted reviews under `nenya-my-reviews`.

### What reviews leave exposed

No check removes these:

- Anyone can make extra accounts and review themselves, named or anonymous; only a named review
  lets a reader weigh who wrote it. The reviews list says so.
- The person reviewed knows who wrote a review of them, an anonymous one included, and could prove
  it.
- A review of a seller publishes the payment hash and payment proof of the buyer's payment. Wallet
  providers and the Lightning nodes that carried the payment can match the review to it, and the
  payer's wallet provider can learn which node belongs to the seller.
- People who saw the public bids on a listing may guess who wrote a review and what the trade was.
- A review's day is public, and relays see when it arrives and from which internet address.
- A named review shows that its author and the person reviewed traded, and on which day, which
  narrows down who wrote an anonymous review of its author.
- A fee recipient holds the order of each trade it takes a fee on and can match an anonymous
  review's subject and day to those orders.
- Relays can leave reviews out: a missing review proves nothing.

### Older apps

A buyer's app without reviews never confirms an order. Its seller sees that the buyer's app has not
confirmed it and, once that buyer has paid without confirming, that the buyer's app didn't confirm
the order, so the buyer can't be reviewed. The same line covers a buyer whose login declined. A seller's app without reviews offers no review values, and its buyer is told that the
seller's app did not set up reviews for the trade. An older app ignores a confirmation as an
unknown message type.

## Order steps and codes

Each order card on the **My Orders** screen lists the steps of its handshake under **Show details**.
A step that passed shows its name. A step that failed shows a three-digit code instead, followed by
the Nenya library's reason when there is one. The same guide is in the app under **My Orders → Step
guide**.

**Nenya** marks a check made by the Nenya library; **App** marks something this app did. Hovering
over a line in a desktop browser shows its full account.

### Steps

| Step       | By    | Meaning                                                                                                                                                                         |
| ---------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPEN`     | Nenya | The buyer's order was read and checked, and the order was opened at the agreed price.                                                                                           |
| `ACCEPT`   | Nenya | The seller accepted the order. The acceptance repeats every term of the order exactly.                                                                                          |
| `STRIP`    | App   | Before locking a JPEG or PNG picture, the seller's app removed details such as place, time and camera. Other pictures, video and audio are sent unchanged.                      |
| `COMMIT`   | Nenya | The seller locked the file, uploaded it and sent its fingerprints. From this point the file cannot be swapped.                                                                  |
| `BILL`     | Nenya | The seller's Lightning bill was checked against the agreed price and stored. Only this bill can settle the order.                                                               |
| `BILLS`    | Nenya | Every bill the order needs has arrived. The order now waits for payment. The bill for a fee goes to the buyer alone, so the seller's order skips this step when there is a fee. |
| `VOUCHER`  | App   | A practice payment arrived. No money moved.                                                                                                                                     |
| `PROOF`    | Nenya | The buyer's payment secret (the preimage) matches the bill. This proves the bill was paid.                                                                                      |
| `PAID`     | Nenya | The payment to the seller is proven. The order is paid, also when a fee has not been paid yet.                                                                                  |
| `KEY`      | Nenya | The seller released the key that unlocks the file, and it matches the commitment.                                                                                               |
| `HOST`     | App   | The file is on a file host this app does not use by default. Downloading it shows that host your internet address, so the app asks first.                                       |
| `DOWNLOAD` | App   | The locked file was downloaded.                                                                                                                                                 |
| `CHECK`    | Nenya | The downloaded file matches the fingerprint the seller committed to. Only then is it unlocked.                                                                                  |
| `DELIVER`  | Nenya | The unlocked file matches what the seller committed to. The order is complete.                                                                                                  |
| `STATUS`   | Nenya | Another status message arrived, such as a cancellation.                                                                                                                         |

### Problem codes

Codes are grouped like HTTP status codes: the first digit names the stage.

| Codes | Stage                |
| ----- | -------------------- |
| 1xx   | Order and acceptance |
| 2xx   | Commitment           |
| 3xx   | Bill                 |
| 4xx   | Payment              |
| 5xx   | Key                  |
| 6xx   | Delivery             |
| 9xx   | Waiting              |

| Code  | Name               | What happened                                                                                                                           | What to do                                                                                                                                                                             |
| ----- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `101` | Order refused      | The buyer's order could not be opened, for example because it does not match the listing.                                               | The buyer orders again from the listing.                                                                                                                                               |
| `102` | Acceptance refused | The seller's acceptance was refused: it changed a term of the order, or it came after the order's deadline. The reason code says which. | The buyer cancels the order and orders again.                                                                                                                                          |
| `103` | Status ignored     | A status message cannot move the order by itself; only the matching step can. The order is unchanged.                                   | Nothing to do.                                                                                                                                                                         |
| `201` | Commitment refused | The seller's commitment does not match the order.                                                                                       | Take a screenshot and contact the other person.                                                                                                                                        |
| `301` | Bill refused       | The seller's bill does not meet the agreed terms. The reason code says why.                                                             | If the seller's order still shows the bill form, the seller sends a new bill for exactly the price, with the amount filled in. Otherwise the buyer cancels the order and orders again. |
| `302` | Bills incomplete   | The order could not move on to payment with the bills it has.                                                                           | Take a screenshot and contact the other person.                                                                                                                                        |
| `303` | Fee bill refused   | The fee bill does not meet the agreed fee. The reason code says why.                                                                    | Take a screenshot and contact the other person.                                                                                                                                        |
| `401` | Proof refused      | The payment secret does not prove that the bill was paid.                                                                               | The buyer copies the preimage again from the wallet's payment details and sends it. The payment hash is not the preimage.                                                              |
| `402` | Fee proof refused  | The payment secret does not prove that the fee bill was paid.                                                                           | The buyer copies the fee payment's preimage again and sends it.                                                                                                                        |
| `403` | Payment incomplete | The order could not be marked paid with the proofs it has.                                                                              | Take a screenshot and contact the other person.                                                                                                                                        |
| `501` | Key refused        | The seller's key message was refused, or it does not match the commitment. When it does not match, the order moves to DISPUTED.         | Take a screenshot and contact the other person.                                                                                                                                        |
| `601` | Download failed    | The locked file could not be downloaded from the file host. After five failures the app stops trying until the page is reloaded.        | Check the internet connection, then reload the page. If it still fails, the file host may be down.                                                                                     |
| `602` | File mismatch      | The downloaded file does not match the committed fingerprint. It was not unlocked, and the order moves to DISPUTED.                     | Take a screenshot and contact the other person.                                                                                                                                        |
| `603` | Unlock failed      | The released key did not unlock the file. The order moves to DISPUTED.                                                                  | Take a screenshot and contact the other person.                                                                                                                                        |
| `604` | Delivery refused   | The unlocked file does not match what the seller committed to. The order can move to DISPUTED.                                          | Take a screenshot and contact the other person.                                                                                                                                        |
| `900` | On hold            | A message arrived before the order was ready for it. It is kept and tried again each time the order moves on, up to two more times.     | Nothing to do. If the order does not move on, take a screenshot and contact the other person.                                                                                          |

### Reason codes

A code in capitals after a problem code is the Nenya library's own reason. The most common ones are
below; the full set is defined in the [Nenya library](https://github.com/Erya-Labs/Nenya).

| Reason                              | Meaning                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `INVOICE_AMOUNT_MISMATCH`           | The bill is not for exactly the agreed price.                                                                                   |
| `INVOICE_AMOUNT_MISSING`            | The bill has no amount. Make one with the amount filled in.                                                                     |
| `INVOICE_EXPIRED`                   | The bill had expired when it was checked.                                                                                       |
| `INVOICE_STATIC_ADDRESS`            | A Lightning address was sent instead of a one-time invoice.                                                                     |
| `REQUEST_ALREADY_STORED`            | This order already has a bill. The first bill still stands; pay that one.                                                       |
| `INVOICE_STORED_FOR_OTHER_PAYEE`    | One payment would settle the fee's bill together with the seller's, so the fee's bill does not count. The seller's bill stands. |
| `PREIMAGE_MISMATCH`                 | The secret does not match the bill. Often the payment hash was pasted instead.                                                  |
| `PREIMAGE_MALFORMED`                | The secret is not 64 lowercase hexadecimal characters.                                                                          |
| `RECEIPT_NOT_FROM_BUYER`            | Someone other than the buyer sent the payment proof, so it does not count. The buyer can still send one.                        |
| `ACCEPTANCE_DEADLINE_PASSED`        | The seller accepted after the order's deadline.                                                                                 |
| `RELEASE_DOES_NOT_MATCH_COMMITMENT` | The key message does not match the file the seller committed to.                                                                |
| `WRONG_STATE_FOR_EVENT`             | The message came before the order was ready for it.                                                                             |

## If something goes wrong

- A refused bill, proof, or delivery is not a bug — it is the library catching a mismatch.
  Look up its code and reason in [Order steps and codes](#order-steps-and-codes).
- A buyer can end an order with **Cancel the order**
  until a payment proof that fits the bill is sent. A cancellation does not get back a payment already
  made.
- The card says that the payment proof does not fit the bill → copy the **preimage** from the payment's
  details in your wallet, not the payment hash. Nothing was sent, so you can try again.
- A card says that a step was not sent yet → check the connection and keep **My Orders** open. The app
  sends it again by itself. See [A step that was not sent yet](#a-step-that-was-not-sent-yet).
- **My Orders** says that the saved orders could not be read or opened → approve the request in the
  signer app if there is one, then reload the page. [Where orders are kept](#where-orders-are-kept)
  explains what **Go on without them** means.
- Settings or messages reset after a reload → a signer extension is fighting the dev signer
  over `window.nostr`. Disable the extension for this site and log in again.
- Both sides hold signed, timestamped evidence of every step (the proposal, the acceptance,
  the commitment, the proof). A trade that stops leaves no ambiguity about who stopped it.
- Nenya never holds funds and there is no operator: a Lightning payment, once made, is final.
  Trade small amounts with people you have some reason to trust, and treat disputes as a
  reputational matter — the evidence is built for exactly that.
