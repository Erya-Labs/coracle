type Nullable<T> = T | null | undefined
export declare class JsAsyncSigner {
    constructor(publicKeyHex: (p0: (p0: Nullable<string>) => void) => void, signEvent: (p0: string, p1: (p0: Nullable<string>) => void) => void, nip44Encrypt: (p0: string, p1: string, p2: (p0: Nullable<string>) => void) => void, nip44Decrypt: (p0: string, p1: string, p2: (p0: Nullable<JsDecryption>) => void) => void);
    get publicKeyHex(): (p0: (p0: Nullable<string>) => void) => void;
    get signEvent(): (p0: string, p1: (p0: Nullable<string>) => void) => void;
    get nip44Encrypt(): (p0: string, p1: string, p2: (p0: Nullable<string>) => void) => void;
    get nip44Decrypt(): (p0: string, p1: string, p2: (p0: Nullable<JsDecryption>) => void) => void;
    toString(): string;
}
export declare function sealAsync(rumor: JsWireEvent, recipientPubkey: string, sender: JsAsyncSigner, onResult: (p0: JsSealResult) => void, environment?: JsEnvironment, recipientRelayHint?: Nullable<string>): void;
export declare function openAsync(wrapJson: string, me: JsAsyncSigner, onResult: (p0: JsOpenResult) => void, environment?: JsEnvironment): void;
export declare class JsSeamAnswer {
    private constructor();
    get ok(): boolean;
    get value(): Nullable<string>;
    get capability(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsWireEvent {
    private constructor();
    get kind(): number;
    get pubkey(): string;
    get createdAtSeconds(): string;
    get content(): string;
    get tags(): Array<Array<string>>;
    unsignedJson(): JsText;
    toString(): string;
}
export declare class JsText {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get value(): Nullable<string>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsBuildResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get event(): Nullable<JsWireEvent>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get tagReason(): Nullable<string>;
    get detail(): Nullable<string>;
    get checksNotPerformedHere(): Nullable<Array<string>>;
    toString(): string;
}
export declare function capabilities(): JsCapabilities;
export declare class JsCapabilities {
    private constructor();
    get specification(): string;
    get items(): Array<JsConformanceItem>;
    get notPerformedHere(): Array<string>;
    get openItems(): Array<JsOpenItem>;
    get report(): string;
    toString(): string;
}
export declare class JsConformanceItem {
    private constructor();
    get number(): number;
    get status(): string;
    get specSections(): Array<string>;
    get evidenceClasses(): Array<string>;
    get notPerformed(): Array<string>;
    get note(): string;
    toString(): string;
}
export declare class JsOpenItem {
    private constructor();
    get id(): string;
    get status(): string;
    get specSections(): Array<string>;
    get note(): string;
    toString(): string;
}
export declare class JsRumorEnvelope {
    constructor(authorPubkey: string, createdAtSeconds: string, counterparties?: Array<Array<string>>, content?: string, nenyaVersion?: number, extraTags?: Array<Array<string>>);
    get authorPubkey(): string;
    get createdAtSeconds(): string;
    get counterparties(): Array<Array<string>>;
    get content(): string;
    get nenyaVersion(): number;
    get extraTags(): Array<Array<string>>;
    toString(): string;
}
export declare class JsOrderTerms {
    constructor(priceMsat: string, feeBasisPoints?: Nullable<number>, expirationSeconds?: Nullable<string>, deliverBySeconds?: Nullable<string>);
    get priceMsat(): string;
    get feeBasisPoints(): Nullable<number>;
    get expirationSeconds(): Nullable<string>;
    get deliverBySeconds(): Nullable<string>;
    toString(): string;
}
export declare class JsCommitment {
    constructor(xHex: string, oxHex: string, mimeType: string, sizeBytes: string);
    get xHex(): string;
    get oxHex(): string;
    get mimeType(): string;
    get sizeBytes(): string;
    toString(): string;
}
export declare class JsRelease {
    constructor(xHex: string, oxHex: string, fileType: Nullable<string>, sizeBytes: string);
    get xHex(): string;
    get oxHex(): string;
    get fileType(): Nullable<string>;
    get sizeBytes(): string;
    toString(): string;
}
export declare function buildChat(envelope: JsRumorEnvelope, orderIdHex?: Nullable<string>): JsBuildResult;
export declare function buildProposal(envelope: JsRumorEnvelope, orderIdHex: string, itemCoordinate: string, terms: JsOrderTerms, feeRecipient?: Nullable<string>, amountSat?: Nullable<string>): JsBuildResult;
export declare function buildProposalAgainst(listing: JsListing, environment: JsEnvironment, envelope: JsRumorEnvelope, orderIdHex: string, terms: JsOrderTerms, feeRecipient?: Nullable<string>, amountSat?: Nullable<string>): JsBuildResult;
export declare function buildProposalForBid(listing: JsListing, bid: JsBid, environment: JsEnvironment, envelope: JsRumorEnvelope, orderIdHex: string, acceptBy?: Nullable<string>): JsBuildResult;
export declare function buildAgreementAgainst(listing: JsListing, environment: JsEnvironment, envelope: JsRumorEnvelope, proposalRumor: JsRumor): JsBuildResult;
export declare function buildStatusUpdate(envelope: JsRumorEnvelope, orderIdHex: string, statusToken: string, itemCoordinate?: Nullable<string>, terms?: Nullable<JsOrderTerms>, feeRecipient?: Nullable<string>): JsBuildResult;
export declare function buildCommitment(envelope: JsRumorEnvelope, orderIdHex: string, commitment: JsCommitment, url: string): JsBuildResult;
export declare function buildRelease(envelope: JsRumorEnvelope, orderIdHex: string, release: JsRelease, decryptionKeyHex: string, decryptionNonceHex: string): JsBuildResult;
export declare function buildReleaseAfterPayment(envelope: JsRumorEnvelope, commitmentRumor: JsRumor, settlement: JsSettlement, decryptionKeyHex: string, decryptionNonceHex: string): JsBuildResult;
export declare function buildPrivateBid(envelope: JsRumorEnvelope, itemCoordinate: string, terms: JsOrderTerms, feeRecipient?: Nullable<string>): JsBuildResult;
export declare function buildPaymentRequest(envelope: JsRumorEnvelope, orderIdHex: string, payeeToken: string, invoice: string, feeRecipient?: Nullable<string>, mediumToken?: string, terms?: Nullable<JsOrderTerms>): JsBuildResult;
export declare function buildFeeRequestFromProposal(envelope: JsRumorEnvelope, proposalRumor: JsRumor, invoice: string): JsFeeRequest;
export declare class JsFeeRequest {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get event(): Nullable<JsWireEvent>;
    get buyerPubkey(): Nullable<string>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get tagReason(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare function buildReceipt(envelope: JsRumorEnvelope, orderIdHex: string, payeeToken: string, reference: string, proof: string, feeRecipient?: Nullable<string>, mediumToken?: string, terms?: Nullable<JsOrderTerms>): JsBuildResult;
export declare function seal(rumor: JsWireEvent, recipientPubkey: string, sender: JsSigner, environment?: JsEnvironment, recipientRelayHint?: Nullable<string>): JsSealResult;
export declare function open(wrapJson: string, me: JsSigner, environment?: JsEnvironment): JsOpenResult;
export declare class JsOutgoingWrap {
    private constructor();
    get json(): string;
    get idHex(): string;
    get addressee(): string;
    toString(): string;
}
export declare class JsSealResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get toRecipient(): Nullable<JsOutgoingWrap>;
    get toSelf(): Nullable<JsOutgoingWrap>;
    get notPerformedHere(): Array<string>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsRumor {
    private constructor();
    get author(): string;
    get idHex(): string;
    get createdAtSeconds(): string;
    get content(): string;
    get kind(): string;
    get kindNumber(): number;
    get attribution(): string;
    get notPerformedHere(): Array<string>;
    get nenyaVersion(): Nullable<number>;
    get counterparties(): Array<Array<string>>;
    get unknownTags(): Array<Array<string>>;
    get messageType(): Nullable<string>;
    get orderIdHex(): Nullable<string>;
    get event(): JsWireEvent;
    toString(): string;
}
export declare class JsOpenResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get rumor(): Nullable<JsRumor>;
    get sealSignature(): Nullable<string>;
    get wrapSignature(): Nullable<string>;
    get wrapIdHex(): Nullable<string>;
    get notPerformedHere(): Array<string>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare function decodeListing(eventJson: string): JsListingResult;
export declare function decodeBid(eventJson: string): JsBidResult;
export declare function buildListingRequest(listing: JsAuthoredListing): JsBuildResult;
export declare function buildListingOffer(listing: JsAuthoredListing): JsBuildResult;
export declare function buildListingDraft(listing: JsAuthoredListing): JsBuildResult;
export declare function buildBid(bid: JsAuthoredBid): JsBuildResult;
export declare function listingActivity(listing: JsListing, environment: JsEnvironment): string;
export declare function bidActivity(bid: JsBid, environment: JsEnvironment): string;
export declare function checkDeadlines(listing: JsListing, bid: Nullable<JsBid>, environment: JsEnvironment): JsDeadlineCheck;
export declare function matchesBoard(listing: JsListing, query: JsBoardQuery): boolean;
export declare class JsListing {
    private constructor();
    get idHex(): string;
    get authorPubkey(): string;
    get createdAtSeconds(): string;
    get content(): string;
    get kind(): number;
    get dValue(): string;
    get coordinate(): string;
    get title(): string;
    get priceMsat(): string;
    get totalMsat(): string;
    get status(): string;
    get side(): string;
    get statusToken(): Nullable<string>;
    get summary(): Nullable<string>;
    get publishedAtSeconds(): Nullable<string>;
    get topics(): Array<string>;
    get mimeType(): Nullable<string>;
    get images(): Array<Array<string>>;
    get expirationSeconds(): Nullable<string>;
    get alt(): Nullable<string>;
    get nenyaVersion(): Nullable<number>;
    get pubkeyRefs(): Array<Array<string>>;
    get feeBasisPoints(): Nullable<number>;
    get feeConfirmationRequired(): boolean;
    get feeRecipient(): Nullable<string>;
    get license(): Nullable<string>;
    get deliverBySeconds(): Nullable<string>;
    get unknownTags(): Array<Array<string>>;
    toString(): string;
}
export declare class JsBid {
    private constructor();
    get idHex(): string;
    get bidderPubkey(): string;
    get createdAtSeconds(): string;
    get content(): string;
    get kind(): number;
    get listingCoordinate(): string;
    get listingKind(): number;
    get listingAuthorPubkey(): string;
    get priceMsat(): string;
    get totalMsat(): string;
    get rootRelayHint(): Nullable<string>;
    get parentRelayHint(): Nullable<string>;
    get expirationSeconds(): Nullable<string>;
    get openEnded(): boolean;
    get deliverBySeconds(): Nullable<string>;
    get feeBasisPoints(): Nullable<number>;
    get feeConfirmationRequired(): boolean;
    get feeRecipient(): Nullable<string>;
    get alt(): Nullable<string>;
    get nenyaVersion(): Nullable<number>;
    get topics(): Array<string>;
    get unknownTags(): Array<Array<string>>;
    toString(): string;
}
export declare class JsDeadlineCheck {
    private constructor();
    get kind(): string;
    get permitted(): boolean;
    get side(): Nullable<string>;
    get reason(): Nullable<string>;
    toString(): string;
}
export declare class JsBoardQuery {
    constructor(kinds: Array<number>, topics?: Array<string>, mimeType?: Nullable<string>, directedTo?: Nullable<string>);
    get kinds(): Array<number>;
    get topics(): Array<string>;
    get mimeType(): Nullable<string>;
    get directedTo(): Nullable<string>;
    toString(): string;
}
export declare class JsListingResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get listing(): Nullable<JsListing>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get tagReason(): Nullable<string>;
    get detail(): Nullable<string>;
    get notPerformedHere(): Array<string>;
    toString(): string;
}
export declare class JsBidResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get bid(): Nullable<JsBid>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get tagReason(): Nullable<string>;
    get detail(): Nullable<string>;
    get notPerformedHere(): Array<string>;
    toString(): string;
}
export declare class JsAuthoredListing {
    constructor(authorPubkey: string, createdAtSeconds: string, dValue: string, title: string, priceMsat: string, content?: string, summary?: Nullable<string>, publishedAtSeconds?: Nullable<string>, statusToken?: Nullable<string>, mimeType?: Nullable<string>, topics?: Array<string>, images?: Array<Array<string>>, expirationSeconds?: Nullable<string>, alt?: Nullable<string>, nenyaVersion?: number, pubkeyRefs?: Array<Array<string>>, feeBasisPoints?: Nullable<number>, feeRecipient?: Nullable<string>, license?: Nullable<string>, deliverBySeconds?: Nullable<string>, extraTags?: Array<Array<string>>);
    get authorPubkey(): string;
    get createdAtSeconds(): string;
    get dValue(): string;
    get title(): string;
    get priceMsat(): string;
    get content(): string;
    get summary(): Nullable<string>;
    get publishedAtSeconds(): Nullable<string>;
    get statusToken(): Nullable<string>;
    get mimeType(): Nullable<string>;
    get topics(): Array<string>;
    get images(): Array<Array<string>>;
    get expirationSeconds(): Nullable<string>;
    get alt(): Nullable<string>;
    get nenyaVersion(): number;
    get pubkeyRefs(): Array<Array<string>>;
    get feeBasisPoints(): Nullable<number>;
    get feeRecipient(): Nullable<string>;
    get license(): Nullable<string>;
    get deliverBySeconds(): Nullable<string>;
    get extraTags(): Array<Array<string>>;
    toString(): string;
}
export declare class JsAuthoredBid {
    constructor(bidderPubkey: string, createdAtSeconds: string, listingCoordinate: string, priceMsat: string, content?: string, rootRelayHint?: Nullable<string>, parentRelayHint?: Nullable<string>, feeBasisPoints?: Nullable<number>, feeRecipient?: Nullable<string>, deliverBySeconds?: Nullable<string>, expirationSeconds?: Nullable<string>, topics?: Array<string>, nenyaVersion?: number, alt?: Nullable<string>, dValue?: Nullable<string>, title?: Nullable<string>, summary?: Nullable<string>, publishedAtSeconds?: Nullable<string>, status?: Nullable<string>, mimeType?: Nullable<string>, images?: Array<Array<string>>, license?: Nullable<string>, extraTags?: Array<Array<string>>);
    get bidderPubkey(): string;
    get createdAtSeconds(): string;
    get listingCoordinate(): string;
    get priceMsat(): string;
    get content(): string;
    get rootRelayHint(): Nullable<string>;
    get parentRelayHint(): Nullable<string>;
    get feeBasisPoints(): Nullable<number>;
    get feeRecipient(): Nullable<string>;
    get deliverBySeconds(): Nullable<string>;
    get expirationSeconds(): Nullable<string>;
    get topics(): Array<string>;
    get nenyaVersion(): number;
    get alt(): Nullable<string>;
    get dValue(): Nullable<string>;
    get title(): Nullable<string>;
    get summary(): Nullable<string>;
    get publishedAtSeconds(): Nullable<string>;
    get status(): Nullable<string>;
    get mimeType(): Nullable<string>;
    get images(): Array<Array<string>>;
    get license(): Nullable<string>;
    get extraTags(): Array<Array<string>>;
    toString(): string;
}
export declare function decodeProposal(rumor: JsRumor): JsProposalResult;
export declare function decodeCommitment(rumor: JsRumor): JsCommitmentResult;
export declare function decodeRelease(rumor: JsRumor): JsReleaseResult;
export declare function decodeStatusUpdate(rumor: JsRumor): JsStatusUpdateResult;
export declare function decodePrivateBid(rumor: JsRumor): JsPrivateBidResult;
export declare class JsOrderProposal {
    private constructor();
    get buyer(): string;
    get idHex(): string;
    get createdAtSeconds(): string;
    get orderIdHex(): string;
    get itemCoordinate(): string;
    get itemQuantity(): string;
    get priceMsat(): string;
    get feeMsat(): string;
    get totalMsat(): string;
    get feeBasisPoints(): Nullable<number>;
    get feeConfirmationRequired(): boolean;
    get feePayeeRequired(): boolean;
    get feeRecipient(): Nullable<string>;
    feeRecipientIsProvider(providerPubkey: string): boolean;
    get expirationSeconds(): Nullable<string>;
    get deliverBySeconds(): Nullable<string>;
    get terms(): JsOrderTerms;
    get counterparties(): Array<Array<string>>;
    get event(): JsWireEvent;
    toString(): string;
}
export declare class JsProposalResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get proposal(): Nullable<JsOrderProposal>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsPrivateBid {
    private constructor();
    get bidder(): string;
    get idHex(): string;
    get createdAtSeconds(): string;
    get itemCoordinate(): string;
    get itemQuantity(): string;
    get priceMsat(): string;
    get feeMsat(): string;
    get totalMsat(): string;
    get feeBasisPoints(): Nullable<number>;
    get feeConfirmationRequired(): boolean;
    get feePayeeRequired(): boolean;
    get feeRecipient(): Nullable<string>;
    get expirationSeconds(): Nullable<string>;
    get deliverBySeconds(): Nullable<string>;
    get counterparties(): Array<Array<string>>;
    get event(): JsWireEvent;
    toString(): string;
}
export declare class JsPrivateBidResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get privateBid(): Nullable<JsPrivateBid>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsCommitmentMessage {
    private constructor();
    get sender(): string;
    get idHex(): string;
    get createdAtSeconds(): string;
    get orderIdHex(): string;
    get url(): string;
    get commitment(): JsCommitment;
    get event(): JsWireEvent;
    toString(): string;
}
export declare class JsCommitmentResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get commitment(): Nullable<JsCommitmentMessage>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsReleaseMessage {
    private constructor();
    get sender(): string;
    get idHex(): string;
    get createdAtSeconds(): string;
    get orderIdHex(): string;
    get release(): JsRelease;
    get event(): JsWireEvent;
    toString(): string;
}
export declare class JsReleaseResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get release(): Nullable<JsReleaseMessage>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsStatusUpdate {
    private constructor();
    get sender(): string;
    get idHex(): string;
    get createdAtSeconds(): string;
    get orderIdHex(): string;
    get status(): string;
    get statusToken(): Nullable<string>;
    get event(): JsWireEvent;
    toString(): string;
}
export declare class JsStatusUpdateResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get statusUpdate(): Nullable<JsStatusUpdate>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare function openOrder(machine: JsOrderMachine, orderIdHex: string, terms: JsOrderTerms, createdAtSeconds?: Nullable<string>): JsOrderResult;
export declare function openOrderFromProposal(machine: JsOrderMachine, proposalRumor: JsRumor): JsOrderResult;
export declare function stepOrder(machine: JsOrderMachine, order: JsOrder, event: JsOrderEvent): JsOrderOutcome;
export declare function recordFeeReceipt(order: JsOrder, settlement: JsSettlement): JsOrderOutcome;
export declare function stepOrderWithStatusUpdate(machine: JsOrderMachine, order: JsOrder, proposalRumor: JsRumor, statusRumor: JsRumor, providerPubkey: string): JsOrderOutcome;
export declare function stepOrderWithCommitment(machine: JsOrderMachine, order: JsOrder, proposalRumor: JsRumor, commitmentRumor: JsRumor, providerPubkey: string): JsOrderOutcome;
export declare function stepOrderWithRelease(machine: JsOrderMachine, order: JsOrder, proposalRumor: JsRumor, releaseRumor: JsRumor, providerPubkey: string): JsOrderOutcome;
export declare function verifyServedBytes(commitment: JsCommitment, servedBytesHex: string, maxServedBytes?: Nullable<string>): JsServedBytesResult;
export declare function checkAcceptance(proposalRumor: JsRumor, statusRumor: JsRumor, providerPubkey: string): JsAcceptanceCheck;
export declare function partyOf(proposalRumor: JsRumor, providerPubkey: string, senderPubkey: string): JsPartyResult;
export declare function proposalForFeeRecipient(order: JsOrder, proposalRumor: JsRumor, providerPubkey: string): JsFeeRecipientCopy;
export declare class JsAcceptanceCheck {
    private constructor();
    get kind(): string;
    get accepted(): boolean;
    get orderIdHex(): Nullable<string>;
    get provider(): Nullable<string>;
    get terms(): Nullable<JsOrderTerms>;
    get divergentTerms(): Array<string>;
    get claimedStatus(): Nullable<string>;
    get claimedStatusToken(): Nullable<string>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsPartyResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get party(): Nullable<string>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsFeeRecipientCopy {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get recipientPubkey(): Nullable<string>;
    get event(): Nullable<JsWireEvent>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsServedBytesResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get servedBytesLength(): Nullable<string>;
    get maxServedBytes(): Nullable<string>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    get deliveryFailure(): Nullable<string>;
    toString(): string;
}
export declare class JsOrderMachine {
    constructor(environment?: JsEnvironment, releaseTimeoutSeconds?: Nullable<string>, verificationTimeoutSeconds?: Nullable<string>);
    get environment(): JsEnvironment;
    get releaseTimeoutSeconds(): Nullable<string>;
    get verificationTimeoutSeconds(): Nullable<string>;
    toString(): string;
}
export declare class JsOrder {
    private constructor();
    get idHex(): string;
    get state(): string;
    get stateToken(): Nullable<string>;
    get terminal(): boolean;
    get recognised(): boolean;
    get priceMsat(): string;
    get feeMsat(): string;
    get totalMsat(): string;
    get feeBasisPoints(): Nullable<number>;
    get feeConfirmationRequired(): boolean;
    get feePayeeRequired(): boolean;
    get feeReceiptVerified(): boolean;
    get feeOpen(): boolean;
    get expirationSeconds(): Nullable<string>;
    get deliverBySeconds(): Nullable<string>;
    get provider(): Nullable<string>;
    get feeRecipientIsProvider(): boolean;
    get commitment(): Nullable<JsCommitment>;
    get paidAtSeconds(): Nullable<string>;
    get releasedAtSeconds(): Nullable<string>;
    get disputeGround(): Nullable<string>;
    get paymentChecksPerformed(): Array<string>;
    get paymentChecksNotPerformedHere(): Array<string>;
    get deliveryChecksPerformed(): Array<string>;
    get deliveryChecksNotPerformedHere(): Array<string>;
    toString(): string;
}
export declare class JsOrderResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get order(): Nullable<JsOrder>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsOrderOutcome {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get order(): Nullable<JsOrder>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    get missingChecks(): Array<string>;
    get deliveryFailure(): Nullable<string>;
    toString(): string;
}
export declare class JsOrderEvent {
    constructor(type: string, createdAtSeconds?: Nullable<string>, orderIdHex?: Nullable<string>, terms?: Nullable<JsOrderTerms>, statusToken?: Nullable<string>, fromParty?: Nullable<string>, commitment?: Nullable<JsCommitment>, release?: Nullable<JsRelease>, proposalRumor?: Nullable<JsRumor>, acceptanceRumor?: Nullable<JsRumor>, providerPubkey?: Nullable<string>, requests?: Array<JsAcceptedRequest>, settlements?: Array<JsSettlement>, servedBytesHex?: Nullable<string>, plaintextBytesHex?: Nullable<string>, maxServedBytes?: Nullable<string>, deliveryFailure?: Nullable<string>);
    get type(): string;
    get createdAtSeconds(): Nullable<string>;
    get orderIdHex(): Nullable<string>;
    get terms(): Nullable<JsOrderTerms>;
    get statusToken(): Nullable<string>;
    get fromParty(): Nullable<string>;
    get commitment(): Nullable<JsCommitment>;
    get release(): Nullable<JsRelease>;
    get proposalRumor(): Nullable<JsRumor>;
    get acceptanceRumor(): Nullable<JsRumor>;
    get providerPubkey(): Nullable<string>;
    get requests(): Array<JsAcceptedRequest>;
    get settlements(): Array<JsSettlement>;
    get servedBytesHex(): Nullable<string>;
    get plaintextBytesHex(): Nullable<string>;
    get maxServedBytes(): Nullable<string>;
    get deliveryFailure(): Nullable<string>;
    toString(): string;
}
export declare function verifySignedEvent(eventJson: string, environment?: JsEnvironment): JsSignedEventResult;
export declare function buildBillStatement(providerPubkey: string, invoice: string, buyerReviewKey: string, buyerSalt: string, buyerPubkey: string): JsBuildResult;
export declare function buildOrderStatement(buyerPubkey: string, providerReviewKey: string, providerSalt: string, providerPubkey: string): JsBuildResult;
export declare function checkStatement(statementJson: string, environment?: JsEnvironment): JsStatementCheckResult;
export declare function buildReviewStatementMessage(envelope: JsRumorEnvelope, orderIdHex: string, reviewKey: string, reviewKeyBackup: string, reviewSalt: string, statementJson: string): JsBuildResult;
export declare function decodeReviewStatementMessage(rumor: JsRumor): JsReviewStatementMessageResult;
export declare function checkReviewStatementMessage(rumor: JsRumor, proposalRumor: JsRumor, ownPubkey: string, ownReviewKey: string, ownSalt: string, environment?: JsEnvironment): JsReviewStatementCheck;
export declare function checkBillStatement(request: JsRumor, proposalRumor: JsRumor, acceptanceRumor: JsRumor, providerPubkey: string, ownReviewKey: string, ownSalt: string, environment?: JsEnvironment): JsBillStatementCheck;
export declare function readReviewKeyTags(rumor: JsRumor, providerPubkey: string, buyerPubkey: string): JsReviewKeyTags;
export declare function reviewKeyTags(reviewKey: string, backup: string, salt: string, providerPubkey: string, buyerPubkey: string): JsReviewRows;
export declare function reviewStatementTag(statement: JsReviewStatement): JsReviewRows;
export declare function buildReview(statement: JsReviewStatement, modeToken: string, stars: number, content: string, nowSeconds: string, previousSeconds?: Nullable<string>, preimageHex?: Nullable<string>, authorPubkey?: Nullable<string>, salt?: Nullable<string>, forbidden?: Array<string>): JsBuildResult;
export declare function buildReviewWithdrawal(subjectPubkey: string, authorPubkey: string, nowSeconds: string, previousSeconds: Nullable<string>): JsBuildResult;
export declare function reviewCreatedAt(nowSeconds: string, previousSeconds?: Nullable<string>): JsReviewCreatedAt;
export declare function decodeReview(eventJson: string, environment?: JsEnvironment): JsReviewDecodeResult;
export declare function scoreReviews(subjectPubkey: string, eventsJson: Array<string>, muted?: Array<string>, environment?: JsEnvironment): JsReviewScore;
export declare class JsSignedEventResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get verified(): boolean;
    get event(): Nullable<JsWireEvent>;
    get idHex(): Nullable<string>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsReviewStatement {
    private constructor();
    get type(): string;
    get role(): string;
    get signer(): string;
    get reviewKey(): string;
    get counterparty(): string;
    get paymentHashHex(): Nullable<string>;
    get idHex(): string;
    get json(): string;
    toString(): string;
}
export declare class JsStatementCheckResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get verified(): boolean;
    get statement(): Nullable<JsReviewStatement>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsReviewStatementMessage {
    private constructor();
    get sender(): string;
    get idHex(): string;
    get createdAtSeconds(): string;
    get orderIdHex(): string;
    get reviewKey(): string;
    get reviewKeyBackup(): Nullable<string>;
    get salt(): string;
    get statementJson(): string;
    get event(): JsWireEvent;
    toString(): string;
}
export declare class JsReviewStatementMessageResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get reviewStatement(): Nullable<JsReviewStatementMessage>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsReviewStatementCheck {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get valid(): boolean;
    get buyerReviewKey(): Nullable<string>;
    get buyerSalt(): Nullable<string>;
    get statement(): Nullable<JsReviewStatement>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsBillStatementCheck {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get valid(): boolean;
    get statement(): Nullable<JsReviewStatement>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsReviewKeyTags {
    private constructor();
    get kind(): string;
    get reviewKey(): Nullable<string>;
    get backup(): Nullable<string>;
    get salt(): Nullable<string>;
    get ok(): boolean;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsReviewRows {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get rows(): Nullable<Array<Array<string>>>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsReviewCreatedAt {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get createdAtSeconds(): Nullable<string>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsReview {
    private constructor();
    get idHex(): string;
    get subject(): string;
    get author(): string;
    get mode(): string;
    get role(): string;
    get stars(): number;
    get reviewKey(): string;
    get createdAtSeconds(): string;
    get content(): string;
    toString(): string;
}
export declare class JsReviewWithdrawal {
    private constructor();
    get idHex(): string;
    get subject(): string;
    get author(): string;
    get createdAtSeconds(): string;
    toString(): string;
}
export declare class JsReviewDecodeResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get verified(): boolean;
    get review(): Nullable<JsReview>;
    get withdrawal(): Nullable<JsReviewWithdrawal>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsScoreTally {
    private constructor();
    get count(): number;
    get points(): number;
    get good(): number;
    get okay(): number;
    get bad(): number;
    toString(): string;
}
export declare class JsScoreSummary {
    private constructor();
    get total(): JsScoreTally;
    get asSeller(): JsScoreTally;
    get asBuyer(): JsScoreTally;
    toString(): string;
}
export declare class JsReviewScore {
    private constructor();
    get named(): JsScoreSummary;
    get anonymous(): JsScoreSummary;
    get counted(): Array<JsReview>;
    get notChecked(): number;
    toString(): string;
}
export declare class JsDecryption {
    constructor(ok: boolean, plaintext?: Nullable<string>);
    get ok(): boolean;
    get plaintext(): Nullable<string>;
    toString(): string;
}
export declare class JsSigner {
    constructor(publicKeyHex: () => Nullable<string>, signEvent: (p0: string) => Nullable<string>, nip44Encrypt: (p0: string, p1: string) => Nullable<string>, nip44Decrypt: (p0: string, p1: string) => Nullable<JsDecryption>);
    get publicKeyHex(): () => Nullable<string>;
    get signEvent(): (p0: string) => Nullable<string>;
    get nip44Encrypt(): (p0: string, p1: string) => Nullable<string>;
    get nip44Decrypt(): (p0: string, p1: string) => Nullable<JsDecryption>;
    toString(): string;
}
export declare class JsEnvironment {
    constructor(nowSeconds?: Nullable<() => Nullable<string>>, randomBytesHex?: Nullable<(p0: number) => Nullable<string>>, verifySchnorr?: Nullable<(p0: string, p1: string, p2: string) => Nullable<string>>, freshSigner?: Nullable<() => Nullable<JsSigner>>);
    get nowSeconds(): Nullable<() => Nullable<string>>;
    get randomBytesHex(): Nullable<(p0: number) => Nullable<string>>;
    get verifySchnorr(): Nullable<(p0: string, p1: string, p2: string) => Nullable<string>>;
    get freshSigner(): Nullable<() => Nullable<JsSigner>>;
    toString(): string;
}
export declare function verifySettlement(receipt: JsRumor, store: JsPaymentRequestStore, terms: JsOrderTerms, buyerPubkey?: Nullable<string>): JsSettlementResult;
export declare function verifyFeeReceipt(receipt: JsRumor, store: JsPaymentRequestStore, order: JsOrder, earlierPoints?: Array<JsFeeTermSighting>, buyerPubkey?: Nullable<string>): JsSettlementResult;
export declare function acceptPaymentRequest(request: JsRumor, proposalRumor: JsRumor, acceptanceRumor: JsRumor, providerPubkey: string, store: JsPaymentRequestStore, environment?: JsEnvironment, earlierPoints?: Array<JsFeeTermSighting>, order?: Nullable<JsOrder>): JsAcceptedRequestResult;
export declare function bidFeeSighting(bid: JsBid): JsFeeTermSighting;
export declare function privateBidFeeSighting(rumor: JsRumor): JsFeeTermSightingResult;
export declare function proposalFeeSighting(proposalRumor: JsRumor): JsFeeTermSightingResult;
export declare function acceptanceFeeSighting(statusRumor: JsRumor): JsFeeTermSightingResult;
export declare function paymentRequestFeeSighting(request: JsRumor, proposalRumor: JsRumor, acceptanceRumor: JsRumor, providerPubkey: string): JsFeeTermSightingResult;
export declare class JsSettlement {
    private constructor();
    get orderIdHex(): string;
    get payee(): string;
    get medium(): string;
    get evidenced(): boolean;
    get buyerChecked(): boolean;
    get paymentHashHex(): Nullable<string>;
    get checksPerformed(): Array<string>;
    get checksNotPerformedHere(): Array<string>;
    toString(): string;
}
export declare class JsSettlementResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get settlement(): Nullable<JsSettlement>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsAcceptedRequest {
    private constructor();
    get orderIdHex(): string;
    get payee(): string;
    get invoice(): string;
    get acceptedAtSeconds(): string;
    get sealedBy(): string;
    toString(): string;
}
export declare class JsAcceptedRequestResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get request(): Nullable<JsAcceptedRequest>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}
export declare class JsPaymentRequestStore {
    constructor(find?: Nullable<(p0: string, p1: string) => Nullable<JsAcceptedRequest>>, store?: Nullable<(p0: JsAcceptedRequest) => void>, remove?: Nullable<(p0: string, p1: string) => void>);
    get find(): Nullable<(p0: string, p1: string) => Nullable<JsAcceptedRequest>>;
    get store(): Nullable<(p0: JsAcceptedRequest) => void>;
    get remove(): Nullable<(p0: string, p1: string) => void>;
    toString(): string;
}
export declare class JsFeeTermSighting {
    constructor(point: string, feeTag?: Nullable<Array<string>>);
    get point(): string;
    get feeTag(): Nullable<Array<string>>;
    toString(): string;
}
export declare class JsFeeTermSightingResult {
    private constructor();
    get kind(): string;
    get ok(): boolean;
    get sighting(): Nullable<JsFeeTermSighting>;
    get reason(): Nullable<string>;
    get reasonVocabulary(): Nullable<string>;
    get tag(): Nullable<string>;
    get detail(): Nullable<string>;
    toString(): string;
}