import {
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_PREREQUISITE,
  EXIT_REFUSED,
  EXIT_UNKNOWN,
  MESSAGES,
  OLD_HALT_WARNING,
  formatAge,
  isOldHalt,
  parseReason
} from "../../apps/market-data/src/tools/clear-halt-core";
import { LoginServiceError, type LoginFailureKind } from "../../apps/market-data/src/tools/clear-halt-session";
import {
  ABORT,
  CANDIDATE,
  EVENTS,
  FakeSession,
  HALT_ID,
  HAPPY_ANSWERS,
  INSTRUMENT_ID,
  NOW,
  OK_RESULT,
  OTHER_HALT_ID,
  SECRET,
  SESSION_ID,
  haltOpenedAgo,
  harness,
  poisoned
} from "./support/clear-halt-fakes";
import { assert } from "./support/market-data-wire-helpers";

const MINUTE = 60_000;
const LOCKED = { reasonCode: "LOCKED_OR_CROSSED", candidatePrice: null, referencePrice: null } as const;

function passed(name: string): void {
  console.log(name);
}

async function clearHappyPathPriceJump(): Promise<void> {
  const run = await harness();
  assert(run.code === EXIT_OK, "A confirmed clear exits 0.");
  assert(run.stdout.length === 1, "Exactly one stdout write on success.");
  const printed: unknown = JSON.parse(run.stdout[0] ?? "");
  const expected = {
    cleared_halt_id: HALT_ID,
    resolution_id: OK_RESULT.resolutionId,
    instrument_id: INSTRUMENT_ID,
    reset_expires_at: "2026-12-08T10:05:00.000Z"
  };
  assert(JSON.stringify(printed) === JSON.stringify(expected), "Stdout is exactly the four fields in order.");
  const request = run.database.clearRequests[0];
  assert(request !== undefined && run.database.clearRequests.length === 1, "One clear call.");
  assert(request.sessionId === SESSION_ID && request.sessionSecret === SECRET, "The session comes from the provider.");
  assert(request.haltId === HALT_ID && request.instrumentId === INSTRUMENT_ID, "Halt and instrument come from the listing.");
  assert(request.typedCandidatePrice === CANDIDATE, "The canonical typed price is sent.");
  assert(request.resolutionReason === "reviewed against the exchange", "The reason is sent.");
  assert(run.stdout.join("").includes(CANDIDATE) === false, "No price on stdout.");
  assert(run.terminal.written.join("").includes(CANDIDATE), "The candidate price is shown on the terminal.");
  assert(run.terminal.written.join("").includes(MESSAGES.startNow + "2026-12-08T10:05:00.000Z."), "The engine start hint is shown.");
  passed("clearHappyPathPriceJump");
}

async function clearPromptOrderAndSessionLast(): Promise<void> {
  const run = await harness();
  assert(run.code === EXIT_OK, "Happy path.");
  const expected = ["roleFacts", "list", "probe", "prompt", "prompt", "prompt", "prompt", "acquire", "clear", "release", "dbClose"];
  assert(JSON.stringify(EVENTS) === JSON.stringify(expected), `Order of events: ${EVENTS.join(",")}`);
  assert(run.terminal.prompts[0] === "Halt ID: " && run.terminal.prompts[3] === "Type yes to continue: ", "Prompt order.");
  assert(run.inFlight.join(",") === "true,false", "The in-flight flag brackets the clear call.");
  assert(run.terminal.closed === 1 && run.database.closed === 1, "Terminal and database closed once.");
  passed("clearPromptOrderAndSessionLast");
}

async function clearNonPriceJumpTakesNoPrice(): Promise<void> {
  const run = await harness({ halts: [haltOpenedAgo(MINUTE, LOCKED)], answers: [HALT_ID, "operator reviewed it", "yes"] });
  assert(run.code === EXIT_OK, "A non-price halt clears with three prompts.");
  assert(run.database.clearRequests[0]?.typedCandidatePrice === null, "No typed price is sent.");
  assert(JSON.parse(run.stdout[0] ?? "").reset_expires_at !== undefined, "The key is present.");
  const none = await harness(
    { halts: [haltOpenedAgo(MINUTE, LOCKED)], answers: [HALT_ID, "r", "yes"], clear: async () => ({ ...OK_RESULT, resetExpiresAt: null }) }
  );
  assert(JSON.parse(none.stdout[0] ?? "").reset_expires_at === null, "reset_expires_at is null when no reset exists.");
  assert(none.terminal.written.join("").includes(MESSAGES.startNow) === false, "No start hint without a reset.");
  passed("clearNonPriceJumpTakesNoPrice");
}

async function clearSessionComesFromTheProvider(): Promise<void> {
  const first = new FakeSession();
  const second = new FakeSession();
  second.credentials = { sessionId: "01930000-0000-7000-8000-0000000000b2", sessionSecret: "Other".padEnd(43, "Q") };
  const a = await harness({}, first);
  const b = await harness({}, second);
  assert(a.database.clearRequests[0]?.sessionSecret === SECRET, "First provider secret is used.");
  assert(b.database.clearRequests[0]?.sessionSecret === second.credentials.sessionSecret, "Second provider secret is used.");
  assert(b.database.clearRequests[0]?.sessionId === second.credentials.sessionId, "Second provider id is used.");
  passed("clearSessionComesFromTheProvider");
}

async function clearHaltIdIsValidatedBeforeAnyCall(): Promise<void> {
  const bad = ["not-a-uuid", "", OTHER_HALT_ID];
  const run = await harness({ answers: [...bad] });
  assert(run.code === EXIT_FAILURE && run.stderr.join("") === `${MESSAGES.tooMany}\n`, "Three bad IDs end the run.");
  assert(run.database.clearRequests.length === 0 && run.session.acquired === 0, "No session and no clear call.");
  assert(run.terminal.written.join("").split(MESSAGES.invalidHalt).length === 4, "Three refusals are shown.");
  assert(run.terminal.written.join("").includes("not-a-uuid") === false, "An invalid entry is never echoed back.");
  const upper = await harness({ answers: [HALT_ID.toUpperCase(), CANDIDATE, "r", "yes"] });
  assert(upper.code === EXIT_OK && upper.database.clearRequests[0]?.haltId === HALT_ID, "An upper-case ID is lowered and accepted.");
  passed("clearHaltIdIsValidatedBeforeAnyCall");
}

async function clearTypedPriceIsRequiredAndExact(): Promise<void> {
  const wrong = ["125", "125.123456789012345679", "-125.123456789012345678", "1.2e2", "", "125.123456789012345678 abc"];
  for (const entry of wrong) {
    const run = await harness({ answers: [HALT_ID, entry, entry, entry] });
    assert(run.code === EXIT_FAILURE, `A wrong price is refused locally: ${JSON.stringify(entry)}`);
    assert(run.session.acquired === 0 && run.database.clearRequests.length === 0, "No session and no clear call.");
  }
  const padded = await harness({ answers: [HALT_ID, "125.1234567890123456780", "r", "yes"] });
  assert(padded.code === EXIT_FAILURE, "More than 18 decimals is refused.");
  const good = await harness({ answers: [HALT_ID, `  ${CANDIDATE}  `, "r", "yes"] });
  assert(good.code === EXIT_OK && good.database.clearRequests[0]?.typedCandidatePrice === CANDIDATE, "The exact price passes.");
  const retry = await harness({ answers: [HALT_ID, "1", CANDIDATE, "r", "yes"] });
  assert(retry.code === EXIT_OK, "A second try may succeed.");
  passed("clearTypedPriceIsRequiredAndExact");
}

async function clearReasonBoundaries(): Promise<void> {
  const ok = (text: string): boolean => "value" in parseReason(text);
  assert(!ok("") && !ok("   ") && ok("a") && ok("a".repeat(500)) && !ok("a".repeat(501)), "0, 1, 500 and 501 characters.");
  assert(ok("\u{1F600}".repeat(300)), "300 astral characters are 300 code points and pass.");
  assert(!ok("\u{1F600}".repeat(501)), "501 astral characters fail.");
  assert(!ok("a\u0000b") && !ok("a\nb") && !ok("a\u001bb") && !ok("a\u2028b") && !ok("a\u0085b"), "Control characters fail.");
  assert(!ok("a\ud800b") && !ok("a\udc00b"), "Lone surrogates fail.");
  const trimmed = parseReason("  spaced  ");
  assert("value" in trimmed && trimmed.value === "spaced", "The reason is trimmed.");
  const run = await harness({ answers: [HALT_ID, CANDIDATE, "", "x".repeat(501), "fine", "yes"] });
  assert(run.code === EXIT_OK && run.database.clearRequests[0]?.resolutionReason === "fine", "Empty input is not accepted.");
  assert(run.terminal.prompts.filter((prompt) => prompt.startsWith("Resolution reason")).length === 3, "Three reason prompts.");
  passed("clearReasonBoundaries");
}

async function clearConfirmationIsRequired(): Promise<void> {
  for (const answer of ["no", "", "y", "YES"]) {
    const run = await harness({ answers: [HALT_ID, CANDIDATE, "r", answer] });
    assert(run.code === EXIT_CANCELLED && run.stderr.join("") === `${MESSAGES.cancelled}\n`, `"${answer}" cancels.`);
    assert(run.session.acquired === 0 && run.database.clearRequests.length === 0, "Nothing is called.");
  }
  passed("clearConfirmationIsRequired");
}

async function clearCtrlCAbortsAtEveryPrompt(): Promise<void> {
  for (let position = 0; position < 4; position += 1) {
    const answers: Array<string | typeof ABORT> = [...HAPPY_ANSWERS];
    answers[position] = ABORT;
    const run = await harness({ answers });
    assert(run.code === EXIT_CANCELLED, `Abort at prompt ${position} exits 130.`);
    assert(run.database.clearRequests.length === 0 && run.session.acquired === 0, "No clear call.");
    assert(run.terminal.closed === 1 && run.database.closed === 1 && run.stdout.length === 0, "Resources closed, stdout empty.");
  }
  passed("clearCtrlCAbortsAtEveryPrompt");
}

async function clearRefusesEarlyWithoutTerminalOrArguments(): Promise<void> {
  const noTerminal = await harness({ terminalError: true });
  assert(noTerminal.code === EXIT_PREREQUISITE && noTerminal.stderr.join("") === `${MESSAGES.noTerminal}\n`, "No terminal: exit 2.");
  assert(noTerminal.databaseRequests.length === 0, "No database is opened without a terminal.");
  const args = await harness({ argv: ["node", "clear-halt.js", `--secret=${SECRET}`] });
  assert(args.code === EXIT_PREREQUISITE && args.stderr.join("") === `${MESSAGES.noArguments}\n`, "Arguments are refused.");
  assert(args.stderr.join("").includes(SECRET) === false && args.terminalOpens === 0, "Arguments are not echoed; no terminal opened.");
  passed("clearRefusesEarlyWithoutTerminalOrArguments");
}

async function clearEnvironmentIsValidated(): Promise<void> {
  const base = {
    PLATFORM_RUNTIME_MODE: "development",
    MARKET_DATA_OPERATOR_DATABASE_URL: "postgresql://x/y",
    MARKET_DATA_OPERATOR_LOGIN_URL: "https://localhost",
    DATABASE_SSL_MODE: "disable"
  };
  const cases: Array<[Record<string, string | undefined>, string]> = [
    [{ ...base, PLATFORM_RUNTIME_MODE: "live" }, MESSAGES.badMode],
    [{ ...base, PLATFORM_RUNTIME_MODE: "nonsense" }, MESSAGES.badMode],
    [{ ...base, MARKET_DATA_OPERATOR_DATABASE_URL: undefined }, MESSAGES.noDatabaseUrl],
    [{ ...base, MARKET_DATA_OPERATOR_DATABASE_URL: "" }, MESSAGES.noDatabaseUrl],
    [{ ...base, MARKET_DATA_OPERATOR_LOGIN_URL: undefined }, MESSAGES.badLoginUrl],
    [{ ...base, MARKET_DATA_OPERATOR_LOGIN_URL: "http://localhost" }, MESSAGES.badLoginUrl],
    [{ ...base, MARKET_DATA_OPERATOR_LOGIN_URL: "https://example.com" }, MESSAGES.badLoginUrl],
    [{ ...base, MARKET_DATA_OPERATOR_LOGIN_URL: "https://user:pw@localhost" }, MESSAGES.badLoginUrl]
  ];
  for (const [environment, message] of cases) {
    const run = await harness({ environment });
    assert(run.code === EXIT_PREREQUISITE && run.stderr.join("") === `${message}\n`, `Refused: ${message}`);
    assert(run.databaseRequests.length === 0 && run.terminal.prompts.length === 0, "No database call, no prompt.");
  }
  const list = await harness({ mode: "list", environment: { ...base, MARKET_DATA_OPERATOR_LOGIN_URL: undefined } });
  assert(list.code === EXIT_OK, "List mode needs no login URL.");
  passed("clearEnvironmentIsValidated");
}

async function clearDatabaseEnvironmentIsAnAllowList(): Promise<void> {
  const environment = {
    PLATFORM_RUNTIME_MODE: "development",
    MARKET_DATA_OPERATOR_DATABASE_URL: "postgresql://operator/db",
    MARKET_DATA_OPERATOR_LOGIN_URL: "https://localhost",
    DATABASE_URL: "postgresql://writer-login/db",
    DATABASE_SSL_MODE: "require",
    DATABASE_SSL_CA_PATH: "/tmp/ca.pem",
    DATABASE_STATEMENT_TIMEOUT_MS: "5000",
    SOME_OTHER_SECRET: SECRET,
    TEST_DATABASE_URL: "postgresql://test-url/db"
  };
  const run = await harness({ environment });
  const built = run.databaseRequests[0]?.environment ?? {};
  assert(
    JSON.stringify(Object.keys(built).sort()) ===
      JSON.stringify([
        "DATABASE_APPLICATION_NAME",
        "DATABASE_POOL_MAX",
        "DATABASE_SSL_CA_PATH",
        "DATABASE_SSL_MODE",
        "DATABASE_STATEMENT_TIMEOUT_MS",
        "DATABASE_URL"
      ]),
    `Only allow-listed keys: ${Object.keys(built).join(",")}`
  );
  assert(built.DATABASE_URL === "postgresql://operator/db", "The operator URL replaces the writer URL.");
  const test = await harness({ environment: { ...environment, PLATFORM_RUNTIME_MODE: "test" } });
  const testEnv = test.databaseRequests[0]?.environment ?? {};
  assert(
    testEnv.TEST_DATABASE_URL === "postgresql://operator/db" && testEnv.DATABASE_URL === undefined,
    "Test mode uses TEST_DATABASE_URL."
  );
  passed("clearDatabaseEnvironmentIsAnAllowList");
}

async function clearRefusesAnOverPrivilegedLogin(): Promise<void> {
  const cases = [
    { currentUser: "postgres", superuser: true, memberships: ["platform_market_data_operator"] },
    { currentUser: "platform_owner", superuser: false, memberships: ["platform_market_data_operator"] },
    { currentUser: "x", superuser: false, memberships: ["platform_market_data_operator", "platform_runtime"] },
    { currentUser: "x", superuser: false, memberships: ["platform_runtime"] },
    { currentUser: "x", superuser: false, memberships: [] }
  ];
  for (const facts of cases) {
    const run = await harness({ facts });
    assert(run.code === EXIT_PREREQUISITE, `Refused: ${JSON.stringify(facts)}`);
    assert(!EVENTS.includes("list") && run.terminal.prompts.length === 0, "Nothing is listed or asked after the refusal.");
    assert(run.database.closed === 1 && run.terminal.closed === 1, "Resources closed.");
  }
  passed("clearRefusesAnOverPrivilegedLogin");
}

async function clearNoOpenHalts(): Promise<void> {
  const run = await harness({ halts: [] });
  assert(run.code === EXIT_OK && run.terminal.written.join("").includes(MESSAGES.noHalts), "No open halts: message, exit 0.");
  assert(run.terminal.prompts.length === 0 && run.session.acquired === 0, "No prompts.");
  passed("clearNoOpenHalts");
}

async function listModeShowsNoPricesAndTakesNoSession(): Promise<void> {
  const run = await harness({ mode: "list", answers: [] });
  const shown = run.terminal.written.join("");
  assert(run.code === EXIT_OK && run.stdout.length === 0, "List exits 0 with empty stdout.");
  assert(!shown.includes("125") && !shown.includes("100.98") && !shown.includes("candidate price"), "No price in list-only output.");
  assert(shown.includes(HALT_ID) && shown.includes(INSTRUMENT_ID) && shown.includes("PRICE_JUMP"), "IDs and reason are shown.");
  assert(run.sessionRequests === 0 && run.session.checks === 0 && run.terminal.prompts.length === 0, "No session, no prompt.");
  passed("listModeShowsNoPricesAndTakesNoSession");
}

async function clearShowsAgeAndWarnsOnlyAboveFifteenMinutes(): Promise<void> {
  assert(formatAge(0) === "0h 0m" && formatAge(75 * MINUTE) === "1h 15m" && formatAge(-5) === "0h 0m", "Age format.");
  assert(formatAge(60 * 60 * MINUTE + 30 * MINUTE) === "60h 30m", "Hours are not wrapped into days.");
  assert(!isOldHalt(new Date(NOW.getTime() - 14 * MINUTE - 59_000), NOW), "14:59 is not old.");
  assert(!isOldHalt(new Date(NOW.getTime() - 15 * MINUTE), NOW), "Exactly 15:00 is not old.");
  assert(isOldHalt(new Date(NOW.getTime() - 15 * MINUTE - 1), NOW), "15:00.001 is old.");
  const fresh = await harness({ halts: [haltOpenedAgo(14 * MINUTE + 59_000)] });
  assert(
    !fresh.terminal.written.join("").includes(OLD_HALT_WARNING) && fresh.terminal.written.join("").includes("age 0h 14m"),
    "Fresh: age, no warning."
  );
  const old = await harness({ halts: [haltOpenedAgo(15 * MINUTE + 1000)] });
  const shown = old.terminal.written.join("");
  assert(shown.split(OLD_HALT_WARNING).length === 3, "Old: the warning is shown in the listing and in the summary.");
  assert(shown.includes("age 0h 15m"), "Old: age shown.");
  const days = await harness({ halts: [haltOpenedAgo(26 * 60 * MINUTE)] });
  assert(days.terminal.written.join("").includes("age 26h 0m"), "A day-old halt shows 26h 0m.");
  const locked = await harness({ halts: [haltOpenedAgo(26 * 60 * MINUTE, LOCKED)], answers: [HALT_ID, "r", "yes"] });
  assert(!locked.terminal.written.join("").includes(OLD_HALT_WARNING), "No candidate, no candidate warning.");
  assert(OLD_HALT_WARNING.startsWith("This candidate is old.") && OLD_HALT_WARNING.endsWith("expect to clear again."), "Warning text.");
  passed("clearShowsAgeAndWarnsOnlyAboveFifteenMinutes");
}

async function clearMapsEveryFunctionErrorToASafeMessage(): Promise<void> {
  const reasonText = "Invalid market-data halt resolution reason.";
  const priceText = "Market-data halt candidate confirmation is invalid.";
  const table: Array<[Error, string, number]> = [
    [poisoned("28000"), MESSAGES.sessionNotAccepted, EXIT_REFUSED],
    [poisoned("42501"), MESSAGES.notAuthorised, EXIT_REFUSED],
    [poisoned("23514"), MESSAGES.haltUnavailable, EXIT_REFUSED],
    [poisoned("23505"), MESSAGES.haltUnavailable, EXIT_REFUSED],
    [poisoned("22023", reasonText), MESSAGES.reasonRefused, EXIT_REFUSED],
    [poisoned("22023", priceText), MESSAGES.priceRefused, EXIT_REFUSED],
    [poisoned("22023"), MESSAGES.inputRefused, EXIT_REFUSED],
    [poisoned("22P02"), MESSAGES.invalidFormat, EXIT_REFUSED],
    [poisoned("22021"), MESSAGES.invalidFormat, EXIT_REFUSED],
    [poisoned("23502"), MESSAGES.writeRefused, EXIT_REFUSED],
    [poisoned("23503"), MESSAGES.writeRefused, EXIT_REFUSED],
    [poisoned("40001"), MESSAGES.notCompleted, EXIT_REFUSED],
    [poisoned("40P01"), MESSAGES.notCompleted, EXIT_REFUSED],
    [poisoned("55P03"), MESSAGES.notCompleted, EXIT_REFUSED],
    [poisoned("57014"), MESSAGES.notCompleted, EXIT_REFUSED],
    [poisoned("25006"), MESSAGES.notCompleted, EXIT_REFUSED],
    [poisoned("08006"), MESSAGES.unknownOutcome, EXIT_UNKNOWN],
    [poisoned("57P01"), MESSAGES.unknownOutcome, EXIT_UNKNOWN],
    [poisoned("53300"), MESSAGES.unknownOutcome, EXIT_UNKNOWN],
    [poisoned(undefined), MESSAGES.unknownOutcome, EXIT_UNKNOWN],
    [poisoned("ECONNRESET"), MESSAGES.unknownOutcome, EXIT_UNKNOWN],
    [poisoned("EPIPE"), MESSAGES.unknownOutcome, EXIT_UNKNOWN],
    [poisoned("99999"), `${MESSAGES.failed} (99999)`, EXIT_FAILURE]
  ];
  for (const [error, message, exit] of table) {
    const run = await harness({ clear: async () => Promise.reject(error) });
    assert(
      run.stderr.join("") === `${message}\n` && run.code === exit,
      `Mapping for ${(error as { code?: string }).code}: ${run.stderr.join("")}`
    );
    assert(run.stdout.length === 0, "No stdout on failure.");
    assert(run.session.released === 1 && run.database.closed === 1 && run.terminal.closed === 1, "Everything is released.");
    assert(run.inFlight.join(",") === "true,false", "The in-flight flag is reset after a failure.");
    const all = [...run.stdout, ...run.stderr, ...run.terminal.written].join("");
    assert(!all.includes(SECRET) && !all.includes("poison") && !all.includes("detail") && !all.includes("hint"), "No raw error text.");
  }
  passed("clearMapsEveryFunctionErrorToASafeMessage");
}

async function clearUnknownOutcomeGivesExitFourAndTheReconcileMessage(): Promise<void> {
  const run = await harness({ clear: async () => Promise.reject(poisoned("ECONNRESET")) });
  assert(run.code === EXIT_UNKNOWN, "A lost connection is not reported as a refusal.");
  assert(run.stderr.join("").includes("Run the list command") && run.stdout.length === 0, "The reconcile message, no stdout.");
  passed("clearUnknownOutcomeGivesExitFourAndTheReconcileMessage");
}

async function clearMapsConnectPhaseErrors(): Promise<void> {
  const table: Array<[string | undefined, string]> = [
    ["28P01", MESSAGES.connectLogin],
    ["28000", MESSAGES.connectLogin],
    ["3D000", MESSAGES.connectMissing],
    ["42501", MESSAGES.connectGrant],
    ["ECONNREFUSED", MESSAGES.connectUnreachable],
    ["ENOTFOUND", MESSAGES.connectUnreachable],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", MESSAGES.connectTls],
    ["XX000", MESSAGES.connectFailed],
    [undefined, MESSAGES.connectFailed]
  ];
  for (const [code, message] of table) {
    const viaRole = await harness({ facts: poisoned(code) });
    assert(viaRole.code === EXIT_PREREQUISITE && viaRole.stderr.join("") === `${message}\n`, `Role phase ${code}`);
    const viaList = await harness({ halts: poisoned(code) });
    assert(viaList.code === EXIT_PREREQUISITE && viaList.stderr.join("") === `${message}\n`, `List phase ${code}`);
    assert(!viaList.stderr.join("").includes("poison") && viaList.terminal.prompts.length === 0, "No raw text, no prompt.");
  }
  passed("clearMapsConnectPhaseErrors");
}

async function clearMapsLoginErrorsAndEarlyProbe(): Promise<void> {
  const table: Array<[LoginFailureKind, string, number]> = [
    ["UNREACHABLE", MESSAGES.loginUnreachable, EXIT_PREREQUISITE],
    ["TLS", MESSAGES.loginTls, EXIT_PREREQUISITE],
    ["REFUSED", MESSAGES.loginRefused, EXIT_REFUSED],
    ["REQUEST_REJECTED", MESSAGES.loginRejected, EXIT_REFUSED],
    ["RATE_LIMITED", MESSAGES.loginRateLimited, EXIT_REFUSED],
    ["FAILED", MESSAGES.loginFailed, EXIT_PREREQUISITE]
  ];
  for (const [kind, message, exit] of table) {
    const probe = new FakeSession();
    probe.checkError = new LoginServiceError(kind);
    const early = await harness({}, probe);
    assert(early.code === exit && early.stderr.join("") === `${message}\n`, `Probe ${kind}`);
    assert(early.terminal.prompts.length === 0, "The probe fails before any prompt.");
    const session = new FakeSession();
    session.acquireError = new LoginServiceError(kind);
    const late = await harness({}, session);
    assert(late.code === exit && late.stderr.join("") === `${message}\n`, `Login ${kind}`);
    assert(late.database.clearRequests.length === 0 && late.session.released === 1, "No clear call; release attempted.");
  }
  passed("clearMapsLoginErrorsAndEarlyProbe");
}

async function clearReleasesTheSessionOnEveryPath(): Promise<void> {
  const ok = await harness();
  assert(ok.session.released === 1, "Released after success.");
  const refused = await harness({ clear: async () => Promise.reject(poisoned("28000")) });
  assert(refused.session.released === 1, "Released after refusal.");
  const failedRelease = new FakeSession();
  failedRelease.releaseResult = false;
  const warned = await harness({}, failedRelease);
  assert(
    warned.code === EXIT_OK && warned.stderr.join("") === `${MESSAGES.logoutFailed}\n`,
    "A failed logout is reported; exit unchanged."
  );
  const cancelled = await harness({ answers: [HALT_ID, CANDIDATE, "r", "no"] });
  assert(cancelled.session.acquired === 0, "Nothing acquired when cancelled before login.");
  passed("clearReleasesTheSessionOnEveryPath");
}

async function clearNeverPrintsTheSecretOrTheListedPricesElsewhere(): Promise<void> {
  const run = await harness();
  assert(run.code === EXIT_OK && run.stdout.length === 1, "The run did clear the halt.");
  const outside = [...run.stdout, ...run.stderr].join("");
  assert(!outside.includes(SECRET) && !outside.includes(CANDIDATE), "Neither secret nor price on stdout or stderr.");
  assert(!run.terminal.written.join("").includes(SECRET), "The secret is not on the terminal.");
  passed("clearNeverPrintsTheSecretOrTheListedPricesElsewhere");
}

async function clearUnexpectedErrorsAreConstant(): Promise<void> {
  const run = await harness({ clear: async () => Promise.reject(new TypeError(`boom ${SECRET}`)) });
  assert(run.code === EXIT_UNKNOWN && !run.stderr.join("").includes("boom"), "An unexpected clear-phase error is unknown, constant text.");
  const early = await harness({ facts: new TypeError(`boom ${SECRET}`) });
  assert(early.stderr.join("") === `${MESSAGES.connectFailed}\n`, "An unexpected connect-phase error is constant text.");
  passed("clearUnexpectedErrorsAreConstant");
}

let finished = false;

process.on("exit", () => {
  if (!finished) {
    console.error("clear-halt-core did not finish.");
    process.exitCode = 1;
  }
});

async function clearUsesTheChosenHaltsInstrument(): Promise<void> {
  const secondInstrument = "01930000-0000-7000-8000-0000000000a2";
  const run = await harness({
    halts: [haltOpenedAgo(60_000), haltOpenedAgo(60_000, { haltId: OTHER_HALT_ID, instrumentId: secondInstrument })],
    answers: [OTHER_HALT_ID, "125.123456789012345678", "reviewed against the exchange", "yes"]
  });
  const request = run.database.clearRequests[0];
  assert(run.code === EXIT_OK && request !== undefined, "The second halt is cleared.");
  assert(request.haltId === OTHER_HALT_ID, "The chosen halt is sent.");
  assert(request.instrumentId === secondInstrument, "The instrument of the chosen halt is sent, not the first halt's.");
  passed("clearUsesTheChosenHaltsInstrument");
}

async function main(): Promise<void> {
  await clearHappyPathPriceJump();
  await clearPromptOrderAndSessionLast();
  await clearNonPriceJumpTakesNoPrice();
  await clearSessionComesFromTheProvider();
  await clearHaltIdIsValidatedBeforeAnyCall();
  await clearTypedPriceIsRequiredAndExact();
  await clearReasonBoundaries();
  await clearConfirmationIsRequired();
  await clearCtrlCAbortsAtEveryPrompt();
  await clearRefusesEarlyWithoutTerminalOrArguments();
  await clearEnvironmentIsValidated();
  await clearDatabaseEnvironmentIsAnAllowList();
  await clearRefusesAnOverPrivilegedLogin();
  await clearNoOpenHalts();
  await listModeShowsNoPricesAndTakesNoSession();
  await clearShowsAgeAndWarnsOnlyAboveFifteenMinutes();
  await clearMapsEveryFunctionErrorToASafeMessage();
  await clearUnknownOutcomeGivesExitFourAndTheReconcileMessage();
  await clearMapsConnectPhaseErrors();
  await clearMapsLoginErrorsAndEarlyProbe();
  await clearReleasesTheSessionOnEveryPath();
  await clearNeverPrintsTheSecretOrTheListedPricesElsewhere();
  await clearUnexpectedErrorsAreConstant();
  await clearUsesTheChosenHaltsInstrument();
}

main()
  .then(() => {
    finished = true;
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
