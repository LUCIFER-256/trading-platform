import { parseCoinbaseFrame } from "../../apps/market-data/src/coinbase/adapter";
import { canonicalizeDecimalString, eventAtUsFromRfc3339, isEnabledExactSymbol, validateMatch, validateProductAssertion, validateTicker } from "../../packages/market-data/src";
import type { NormalizedTicker } from "../../packages/market-data/src/normalization";
import type { TickerValidationContext } from "../../packages/market-data/src/validation";

function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
function passed(name: string): void { console.log(name); }

const baseFrame = JSON.stringify({ type: "ticker", product_id: "BTC-USD", sequence: "9", trade_id: "10", time: "2026-01-01T00:00:00.000000Z", best_bid: "100.00", best_bid_size: "2.00", best_ask: "101.00", best_ask_size: "3.00", price: "100.50", last_size: "1.00", volume_24h: "0" });
const parsedBase = parseCoinbaseFrame(baseFrame);
assert(parsedBase.ok && parsedBase.value.kind === "ticker", "Base ticker fixture must parse.");
const ticker = parsedBase.value as NormalizedTicker;
const context: TickerValidationContext = { enabled: true, priceIncrement: "0.010000000000000000" as TickerValidationContext["priceIncrement"], sizeIncrement: "0.010000000000000000" as TickerValidationContext["sizeIncrement"], receivedAtUs: ticker.eventAtUs, maxInitialEventDelayMs: 5000, maxFutureSkewMs: 2000, maxPriceJumpBps: 2000 };

function replacement(values: Record<string, unknown>): string { return JSON.stringify({ ...JSON.parse(baseFrame) as Record<string, unknown>, ...values }); }
function parsedTicker(values: Record<string, unknown>): NormalizedTicker { const result = parseCoinbaseFrame(replacement(values)); assert(result.ok && result.value.kind === "ticker", "Fixture must parse."); return result.value; }
function matchFrame(values: Record<string, unknown> = {}): string { return JSON.stringify({ type: "match", sequence: 987654321, product_id: "BTC-USD", time: "2026-01-01T00:00:00.000000Z", trade_id: 123456789, maker_order_id: "maker", taker_order_id: "taker", price: "100.50", size: "1.00", side: "buy", ...values }); }
function heartbeatFrame(values: Record<string, unknown> = {}): string { return JSON.stringify({ type: "heartbeat", sequence: 987654321, product_id: "BTC-USD", time: "2026-01-01T00:00:00.000000Z", last_trade_id: 123456789, ...values }); }

function rejectsDecimalNumberTokensWithJsonParseContextSource(): void { for (const key of ["price", "size", "last_size", "best_bid", "best_bid_size", "best_ask", "best_ask_size", "volume_24h"]) { const frame = key === "size" ? matchFrame({ size: 1.25 }) : replacement({ [key]: 1.25 }); const result = parseCoinbaseFrame(frame); assert(!result.ok && result.reason === "MALFORMED" && result.source === "1.25", `${key} number token must report its JSON source.`); } passed("rejectsDecimalNumberTokensWithJsonParseContextSource"); }
function rejectsUnsafeSequenceAndTradeIdNumber(): void { const unsafe = 9007199254740992; for (const result of [parseCoinbaseFrame(replacement({ sequence: unsafe })), parseCoinbaseFrame(replacement({ trade_id: unsafe })), parseCoinbaseFrame(heartbeatFrame({ last_trade_id: unsafe }))]) assert(!result.ok && result.reason === "MALFORMED", "Unsafe numeric ID must be malformed."); const tickerResult = parseCoinbaseFrame(replacement({ sequence: 987654321, trade_id: 987654321 })); const heartbeatResult = parseCoinbaseFrame(heartbeatFrame({ sequence: 987654321, last_trade_id: 987654321 })); assert(tickerResult.ok && tickerResult.value.kind === "ticker" && tickerResult.value.sequence === "987654321" && tickerResult.value.tradeId === "987654321" && heartbeatResult.ok && heartbeatResult.value.kind === "heartbeat" && heartbeatResult.value.sequence === "987654321" && heartbeatResult.value.lastTradeId === "987654321", "Safe numeric IDs must preserve their source text."); passed("rejectsUnsafeSequenceAndTradeIdNumber"); }
function realShapedFramesWithNumericIdsParse(): void { const tickerResult = parseCoinbaseFrame(JSON.stringify({ type: "ticker", sequence: 987654321, product_id: "BTC-USD", price: "100.50", open_24h: "99.00", volume_24h: "1.00", low_24h: "90.00", high_24h: "110.00", volume_30d: "2.00", best_bid: "100.00", best_bid_size: "2.00", best_ask: "101.00", best_ask_size: "3.00", side: "buy", time: "2026-01-01T00:00:00.000000Z", trade_id: 123456789, last_size: "1.00" })); const matchResult = parseCoinbaseFrame(matchFrame()); const heartbeatResult = parseCoinbaseFrame(heartbeatFrame()); assert(tickerResult.ok && tickerResult.value.kind === "ticker" && tickerResult.value.sequence === "987654321" && tickerResult.value.tradeId === "123456789" && tickerResult.value.lastPrice === "100.500000000000000000" && matchResult.ok && matchResult.value.kind === "match" && matchResult.value.sequence === "987654321" && matchResult.value.tradeId === "123456789" && heartbeatResult.ok && heartbeatResult.value.kind === "heartbeat" && heartbeatResult.value.sequence === "987654321" && heartbeatResult.value.lastTradeId === "123456789", "Real-shaped numeric-ID frames must normalize exactly."); passed("realShapedFramesWithNumericIdsParse"); }
function acceptsStringIdsBeyondNumberMaxSafeInteger(): void { const value = parsedTicker({ sequence: "9007199254740993", trade_id: "9007199254740993" }); assert(value.sequence === "9007199254740993" && value.tradeId === "9007199254740993", "Large string IDs must remain exact."); passed("acceptsStringIdsBeyondNumberMaxSafeInteger"); }
function rejectsTimestampWithoutExactlySixFractionDigits(): void { const result = parseCoinbaseFrame(replacement({ time: "2026-01-01T00:00:00.000Z" })); assert(!result.ok && result.reason === "MALFORMED", "Timestamp without six fractional digits must be malformed."); passed("rejectsTimestampWithoutExactlySixFractionDigits"); }
function maxPayloadRejectsOversizeFrame(): void { const result = parseCoinbaseFrame(`${baseFrame}${" ".repeat(65_537)}`); assert(!result.ok && result.reason === "PAYLOAD_TOO_LARGE", "Payload over 65,536 bytes must be rejected."); passed("maxPayloadRejectsOversizeFrame"); }

function rejectsMissingFields(): void { for (const field of ["product_id", "sequence", "trade_id", "time", "best_bid", "best_bid_size", "best_ask", "best_ask_size", "price", "last_size"]) { const result = parseCoinbaseFrame(replacement({ [field]: undefined })); assert(!result.ok && result.reason === "MALFORMED", `Missing ${field} must be malformed.`); } passed("rejectsMissingFields"); }
function rejectsNonFinite(): void { const result = parseCoinbaseFrame(replacement({ price: "NaN" })); assert(!result.ok && result.reason === "NONFINITE", "NaN string must be nonfinite."); passed("rejectsNonFinite"); }
function rejectsNonPositive(): void { const result = validateTicker(parsedTicker({ price: "0" }), context); assert(result.outcome === "REJECTED" && result.reason === "NONPOSITIVE", "Zero price must be nonpositive."); passed("rejectsNonPositive"); }
function rejectsOffGrid(): void { const result = validateTicker(ticker, { ...context, priceIncrement: "0.300000000000000000" as TickerValidationContext["priceIncrement"] }); assert(result.outcome === "REJECTED" && result.reason === "OFF_GRID", "Off-grid price must reject."); passed("rejectsOffGrid"); }
function rejectsFutureTimestamp(): void { const atBoundary = validateTicker(ticker, { ...context, receivedAtUs: (BigInt(ticker.eventAtUs) - 2_000_000n).toString() }); const result = validateTicker(ticker, { ...context, receivedAtUs: (BigInt(ticker.eventAtUs) - 2_000_001n).toString() }); assert(atBoundary.outcome === "ACCEPTED" && result.outcome === "REJECTED" && result.reason === "FUTURE_TIME", "Future-time boundary must be inclusive to the microsecond."); passed("rejectsFutureTimestamp"); }
function rejectsExcessiveEventDelay(): void { const atBoundary = validateTicker(ticker, { ...context, receivedAtUs: (BigInt(ticker.eventAtUs) + 5_000_000n).toString() }); const result = validateTicker(ticker, { ...context, receivedAtUs: (BigInt(ticker.eventAtUs) + 5_000_001n).toString() }); assert(atBoundary.outcome === "ACCEPTED" && result.outcome === "REJECTED" && result.reason === "EXCESSIVE_EVENT_DELAY", "Delay boundary must be inclusive to the microsecond."); passed("rejectsExcessiveEventDelay"); }
function rejectsEventRegression(): void { const result = validateTicker(ticker, { ...context, lastAcceptedEventAtUs: (BigInt(ticker.eventAtUs) + 1n).toString() }); assert(result.outcome === "REJECTED" && result.reason === "EVENT_TIME_REGRESSION", "Regressed event must reject."); passed("rejectsEventRegression"); }
function rejectsDuplicateTradeId(): void { const result = validateTicker(ticker, { ...context, lastAcceptedTradeId: ticker.tradeId }); assert(result.outcome === "REJECTED" && result.reason === "DUPLICATE", "Duplicate ticker trade ID must reject."); passed("rejectsDuplicateTradeId"); }
function exactSymbolMatchesAndCaseVariantRejects(): void { assert(isEnabledExactSymbol("BTC-USD", { symbol: "BTC-USD", enabled: true }) && !isEnabledExactSymbol("btc-usd", { symbol: "BTC-USD", enabled: true }), "Symbol lookup must be exact and case-sensitive."); passed("exactSymbolMatchesAndCaseVariantRejects"); }
function volume24hNullAndZeroAreAccepted(): void { const nullVolume = parseCoinbaseFrame(replacement({ volume_24h: null })); const zeroVolume = parseCoinbaseFrame(replacement({ volume_24h: "0" })); assert(nullVolume.ok && zeroVolume.ok, "Null and zero volume must parse."); passed("volume24hNullAndZeroAreAccepted"); }
function numeric3818Boundaries(): void { assert(canonicalizeDecimalString("99999999999999999999.999999999999999999").ok && !canonicalizeDecimalString("100000000000000000000").ok && !canonicalizeDecimalString("0.0000000000000000001").ok, "38,18 decimal bounds must be exact."); passed("numeric3818Boundaries"); }
function eventAtMicrosecondRegression(): void { const values = [0n, 1n, 999999n, 1000000n, 1767225600123456n, 9007199254740993n, 253402300799999998n, 253402300799999999n]; for (const value of values) { const milliseconds = value / 1000n; const microseconds = (value % 1000000n).toString().padStart(6, "0"); const timestamp = `${new Date(Number(milliseconds)).toISOString().slice(0, 19)}.${microseconds}Z`; assert(eventAtUsFromRfc3339(timestamp) === value.toString(), `Timestamp ${value} must round-trip.`); } passed("eventAtMicrosecondRegression"); }
function doesNotTreatTickerSequenceAsContiguous(): void { assert(validateTicker(parsedTicker({ sequence: "999" }), context).outcome === "ACCEPTED", "Ticker sequence jump must not reject."); passed("doesNotTreatTickerSequenceAsContiguous"); }
function doesNotPrevalidateTickerAgainstMatches(): void { assert(validateTicker(ticker, context).outcome === "ACCEPTED", "Ticker validation must not need match state."); passed("doesNotPrevalidateTickerAgainstMatches"); }
function unmappedSymbolRejected(): void { const result = validateTicker(ticker, { ...context, enabled: false }); assert(result.outcome === "REJECTED" && result.reason === "DISABLED_OR_UNMAPPED", "Unmapped symbol must reject into disabled/unmapped."); passed("unmappedSymbolRejected"); }
function disabledProviderMarketInstrumentOrMappingRejected(): void { for (const enabled of [false]) { const result = validateTicker(ticker, { ...context, enabled }); assert(result.outcome === "REJECTED" && result.reason === "DISABLED_OR_UNMAPPED", "Disabled scope must reject."); } passed("disabledProviderMarketInstrumentOrMappingRejected"); }

const product = { id: "BTC-USD", status: "online", trading_disabled: false, cancel_only: false, limit_only: false, post_only: false, auction_mode: false, quote_increment: "0.010000000000000000" as TickerValidationContext["priceIncrement"], base_increment: "0.010000000000000000" as TickerValidationContext["sizeIncrement"] };
const expected = { symbol: "BTC-USD", priceIncrement: context.priceIncrement, sizeIncrement: context.sizeIncrement };
function productAssertionRejectsTradingDisabled(): void { assert(validateProductAssertion({ ...product, trading_disabled: true }, expected).outcome === "HALT", "Trading-disabled product must halt."); passed("productAssertionRejectsTradingDisabled"); }
function productAssertionAcceptsAbsentNullOrEmptyStatusMessage(): void { assert(validateProductAssertion(product, expected).outcome === "ACCEPTED" && validateProductAssertion({ ...product, status_message: null }, expected).outcome === "ACCEPTED" && validateProductAssertion({ ...product, status_message: "" }, expected).outcome === "ACCEPTED", "Allowed status messages must pass."); passed("productAssertionAcceptsAbsentNullOrEmptyStatusMessage"); }
function productAssertionRejectsNonEmptyOrNonStringStatusMessage(): void { assert(validateProductAssertion({ ...product, status_message: "paused" }, expected).outcome === "HALT" && validateProductAssertion({ ...product, status_message: 1 }, expected).outcome === "HALT", "Invalid status messages must halt."); passed("productAssertionRejectsNonEmptyOrNonStringStatusMessage"); }
function productAssertionChecksIncrements(): void { assert(validateProductAssertion({ ...product, quote_increment: "0.1" }, expected).outcome === "HALT" && validateProductAssertion({ ...product, quote_increment: "0.01", base_increment: "0.01" }, expected).outcome === "ACCEPTED", "Increment mismatch must halt and real-shaped increments must normalize."); passed("productAssertionChecksIncrements"); }

function haltsOutOfOrderMatchTradeId(): void { const result = validateMatch({ kind: "match", symbol: "BTC-USD", sequence: "1", tradeId: "9", eventAtUs: ticker.eventAtUs, price: ticker.lastPrice, size: ticker.lastSize }, { connected: true, lastMatchedTradeId: "10" }); assert(result.outcome === "HALT" && result.reason === "OUT_OF_ORDER_MATCH_ID", "Out-of-order match must halt."); passed("haltsOutOfOrderMatchTradeId"); }
function haltsInSessionMatchGap(): void { const result = validateMatch({ kind: "match", symbol: "BTC-USD", sequence: "1", tradeId: "12", eventAtUs: ticker.eventAtUs, price: ticker.lastPrice, size: ticker.lastSize }, { connected: true, lastMatchedTradeId: "10" }); assert(result.outcome === "HALT" && result.reason === "IN_SESSION_MATCH_GAP", "Match gap must halt."); passed("haltsInSessionMatchGap"); }
function haltsLockedOrCrossedQuote(): void { const result = validateTicker(parsedTicker({ best_bid: "101", best_ask: "101" }), context); assert(result.outcome === "HALT" && result.reason === "LOCKED_OR_CROSSED", "Locked quote must halt."); passed("haltsLockedOrCrossedQuote"); }
function quarantinesPriceJump(): void { const jumpContext = { ...context, priceIncrement: "0.000000000000000001" as TickerValidationContext["priceIncrement"], referencePrice: "100.000000000000000000" as NonNullable<TickerValidationContext["referencePrice"]> }; const positiveBoundary = validateTicker(parsedTicker({ price: "120" }), jumpContext); const positiveOver = validateTicker(parsedTicker({ price: "120.000000000000000001" }), jumpContext); const negativeBoundary = validateTicker(parsedTicker({ price: "80" }), jumpContext); const negativeOver = validateTicker(parsedTicker({ price: "79.999999999999999999" }), jumpContext); assert(positiveBoundary.outcome === "ACCEPTED" && positiveOver.outcome === "HALT" && positiveOver.reason === "PRICE_JUMP" && negativeBoundary.outcome === "ACCEPTED" && negativeOver.outcome === "HALT" && negativeOver.reason === "PRICE_JUMP", "Price-jump threshold must be strict in both directions."); passed("quarantinesPriceJump"); }
function quarantineStoresCandidatePriceSizeTradeAndEvent(): void { const candidate = parsedTicker({ price: "130", last_size: "4", trade_id: "77" }); const result = validateTicker(candidate, { ...context, referencePrice: "100.000000000000000000" as NonNullable<TickerValidationContext["referencePrice"]> }); assert(result.outcome === "HALT" && result.reason === "PRICE_JUMP" && result.candidatePrice === candidate.lastPrice && result.candidateSize === candidate.lastSize && candidate.tradeId === "77" && candidate.eventAtUs === ticker.eventAtUs, "Quarantine must retain candidate facts."); passed("quarantineStoresCandidatePriceSizeTradeAndEvent"); }
function productAssertionFailureHalts(): void { const result = validateProductAssertion({ ...product, status: "offline" }, expected); assert(result.outcome === "HALT" && result.reason === "PRODUCT_ASSERTION_FAILURE", "Product assertion failure must halt."); passed("productAssertionFailureHalts"); }
function nestedKeyCannotChangeTopLevelIdentifier(): void { const heartbeat = parseCoinbaseFrame(heartbeatFrame({ last_trade_id: 5, x: { last_trade_id: 7 } })); const tickerWithNestedSequence = parseCoinbaseFrame(replacement({ sequence: 5, x: { sequence: 7 } })); assert(heartbeat.ok && heartbeat.value.kind === "heartbeat" && heartbeat.value.lastTradeId === "5" && tickerWithNestedSequence.ok && tickerWithNestedSequence.value.kind === "ticker" && tickerWithNestedSequence.value.sequence === "5", "Nested numeric identifiers must not replace top-level sources."); passed("nestedKeyCannotChangeTopLevelIdentifier"); }

const lastMatchFrame = {
  type: "last_match", product_id: "BTC-USD", sequence: 3, trade_id: 7, time: "1970-01-01T00:00:00.000000Z",
  price: "1.00", size: "1.00", side: "buy", maker_order_id: "invented-maker", taker_order_id: "invented-taker",
};
function adapterLastMatchParsesAsIgnoredWithSymbolOnly(): void {
  const numericDecimals = { ...lastMatchFrame, price: 1.5, size: 2, last_size: 3, best_bid: 4, volume_24h: 5 };
  for (const frame of [lastMatchFrame, { type: "last_match", product_id: "BTC-USD" }, numericDecimals]) {
    const result = parseCoinbaseFrame(JSON.stringify(frame));
    assert(result.ok && result.value.kind === "last_match", "A last_match frame parses as the ignored variant.");
    assert(
      JSON.stringify(Object.keys(result.value).sort()) === JSON.stringify(["kind", "symbol"]) && result.value.symbol === "BTC-USD",
      "The ignored variant carries exactly kind and symbol, nothing from the payload.",
    );
  }
  passed("adapterLastMatchParsesAsIgnoredWithSymbolOnly");
}
function adapterLastMatchWithoutStringProductIdIsMalformed(): void {
  const withoutProduct: Record<string, unknown> = { ...lastMatchFrame };
  delete withoutProduct.product_id;
  const badProductIds: Record<string, unknown>[] = [{ ...lastMatchFrame, product_id: 7 }, { ...lastMatchFrame, product_id: null }];
  badProductIds.push({ ...lastMatchFrame, product_id: ["BTC-USD"] }, { ...lastMatchFrame, product_id: {} });
  for (const frame of [withoutProduct, ...badProductIds]) {
    const result = parseCoinbaseFrame(JSON.stringify(frame));
    assert(!result.ok && result.reason === "MALFORMED", "A last_match frame without a string product_id stays MALFORMED.");
  }
  passed("adapterLastMatchWithoutStringProductIdIsMalformed");
}
function adapterOtherUnsupportedTypesAndInvalidJsonStayMalformed(): void {
  const types: unknown[] = [
    "snapshot", "l2update", "error", "LAST_MATCH", "Last_Match", "last_match ", " last_match",
    "lastmatch", "last-match", "last_matches", "last", "", 5, null,
  ];
  for (const type of types) {
    const result = parseCoinbaseFrame(JSON.stringify({ ...lastMatchFrame, type }));
    assert(!result.ok && result.reason === "MALFORMED", "Any other type, even with otherwise complete fields, stays MALFORMED.");
  }
  for (const raw of ["[]", "7", "null", "\"last_match\"", "{\"type\":\"last_match\"", "not json", ""]) {
    const result = parseCoinbaseFrame(raw);
    assert(!result.ok && result.reason === "MALFORMED", "Non-object and invalid JSON frames stay MALFORMED.");
  }
  passed("adapterOtherUnsupportedTypesAndInvalidJsonStayMalformed");
}

rejectsDecimalNumberTokensWithJsonParseContextSource(); rejectsUnsafeSequenceAndTradeIdNumber(); realShapedFramesWithNumericIdsParse(); acceptsStringIdsBeyondNumberMaxSafeInteger(); rejectsTimestampWithoutExactlySixFractionDigits(); maxPayloadRejectsOversizeFrame();
rejectsMissingFields(); rejectsNonFinite(); rejectsNonPositive(); rejectsOffGrid(); rejectsFutureTimestamp(); rejectsExcessiveEventDelay(); rejectsEventRegression(); rejectsDuplicateTradeId(); exactSymbolMatchesAndCaseVariantRejects(); volume24hNullAndZeroAreAccepted(); numeric3818Boundaries(); eventAtMicrosecondRegression(); doesNotTreatTickerSequenceAsContiguous(); doesNotPrevalidateTickerAgainstMatches(); unmappedSymbolRejected(); disabledProviderMarketInstrumentOrMappingRejected();
productAssertionRejectsTradingDisabled(); productAssertionAcceptsAbsentNullOrEmptyStatusMessage(); productAssertionRejectsNonEmptyOrNonStringStatusMessage(); productAssertionChecksIncrements();
haltsOutOfOrderMatchTradeId(); haltsInSessionMatchGap(); haltsLockedOrCrossedQuote(); quarantinesPriceJump(); quarantineStoresCandidatePriceSizeTradeAndEvent(); productAssertionFailureHalts();
nestedKeyCannotChangeTopLevelIdentifier();
adapterLastMatchParsesAsIgnoredWithSymbolOnly();
adapterLastMatchWithoutStringProductIdIsMalformed();
adapterOtherUnsupportedTypesAndInvalidJsonStayMalformed();
