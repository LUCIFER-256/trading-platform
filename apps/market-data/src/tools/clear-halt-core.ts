import { resolveRuntimeConfiguration, type RuntimeMode } from "../../../../packages/core/src";
import { canonicalDecimal } from "../../../../packages/market-data/src";
import { LoginServiceError, parseLoopbackLoginUrl, type SessionProvider } from "./clear-halt-session";
import { TerminalAbort, TooManyInvalidEntries, type OperatorTerminal } from "./clear-halt-terminal";

export interface ListedHalt {
  readonly haltId: string;
  readonly instrumentId: string;
  readonly reasonCode: string;
  readonly candidatePrice: string | null;
  readonly referencePrice: string | null;
  readonly openedAt: Date;
}

export interface RoleFacts {
  readonly currentUser: string;
  readonly superuser: boolean;
  readonly memberships: readonly string[];
}

export interface ClearRequest {
  readonly sessionId: string;
  readonly sessionSecret: string;
  readonly haltId: string;
  readonly instrumentId: string;
  readonly resolutionReason: string;
  readonly typedCandidatePrice: string | null;
}

export interface ClearResult {
  readonly resolutionId: string;
  readonly instrumentId: string;
  readonly resetExpiresAt: Date | null;
}

export interface HaltDatabase {
  roleFacts(): Promise<RoleFacts>;
  listOpenHalts(): Promise<readonly ListedHalt[]>;
  clearHalt(request: ClearRequest): Promise<ClearResult>;
  close(): Promise<void>;
}

export interface DatabaseOpenRequest {
  readonly runtimeMode: RuntimeMode;
  readonly environment: Readonly<Record<string, string>>;
}

export interface SessionOpenRequest {
  readonly loginUrl: string;
  readonly caFile: string | undefined;
}

export interface ClearHaltDependencies {
  readonly mode: "clear" | "list";
  readonly argv: readonly string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly openTerminal: () => OperatorTerminal;
  readonly openDatabase: (request: DatabaseOpenRequest) => HaltDatabase;
  readonly createSession: (request: SessionOpenRequest) => SessionProvider;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly now: () => Date;
  readonly setCallInFlight: (inFlight: boolean) => void;
}

export const ENVIRONMENT_NAMES = {
  mode: "PLATFORM_RUNTIME_MODE",
  databaseUrl: "MARKET_DATA_OPERATOR_DATABASE_URL",
  loginUrl: "MARKET_DATA_OPERATOR_LOGIN_URL",
  loginCaFile: "MARKET_DATA_OPERATOR_LOGIN_CA_FILE"
} as const;

const DATABASE_PASSTHROUGH = [
  "DATABASE_SSL_MODE",
  "DATABASE_SSL_CA_PATH",
  "DATABASE_CONNECTION_TIMEOUT_MS",
  "DATABASE_STATEMENT_TIMEOUT_MS"
] as const;

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_PREREQUISITE = 2;
export const EXIT_REFUSED = 3;
export const EXIT_UNKNOWN = 4;
export const EXIT_CANCELLED = 130;

export const REASON_MAX_CODE_POINTS = 500;
export const OLD_HALT_MS = 15 * 60 * 1000;
export const OPERATOR_ROLE = "platform_market_data_operator";

export const OLD_HALT_WARNING =
  "This candidate is old. After a clear the first accepted tick must be within the reset tolerance of it, " +
  "or a new halt opens; expect to clear again.";

export const MESSAGES = {
  noArguments: "This command takes no arguments.",
  noTerminal: "A controlling terminal is required.",
  badMode: "PLATFORM_RUNTIME_MODE is invalid or not allowed.",
  noDatabaseUrl: "MARKET_DATA_OPERATOR_DATABASE_URL is required.",
  badLoginUrl: "MARKET_DATA_OPERATOR_LOGIN_URL must be an https URL on localhost, 127.0.0.1 or [::1].",
  configuration: "The tool configuration is invalid.",
  superuser: "The database login must not be a superuser.",
  owner: "The database login must not be platform_owner.",
  membership: "The database login must belong only to platform_market_data_operator.",
  noHalts: "No open halts.",
  cancelled: "Cancelled. Nothing was changed.",
  tooMany: "Too many invalid entries.",
  invalidHalt: "That is not the ID of a listed open halt.",
  invalidPrice: "The typed price does not match the candidate price.",
  invalidReason: "The reason must be 1 to 500 characters with no control characters.",
  notConfirmed: "Not confirmed.",
  failed: "The operation failed.",
  connectLogin: "The database login was refused.",
  connectMissing: "The database does not exist.",
  connectGrant: "This database login may not call the list function; check it belongs to platform_market_data_operator.",
  connectUnreachable: "The database did not answer.",
  connectTls: "The database certificate was rejected.",
  connectFailed: "The database connection failed.",
  loginUnreachable: "The login service did not answer.",
  loginTls: "The login service certificate was rejected.",
  loginRefused: "Login refused.",
  loginRejected: "The login service rejected the request (origin or CSRF).",
  loginRateLimited: "The login service is rate limiting; wait and run the tool again.",
  loginFailed: "The login service failed.",
  sessionNotAccepted: "The session was not accepted (wrong, expired or revoked, or the user is disabled).",
  notAuthorised:
    "Not authorised: the session user is not an enabled global SUPER_ADMIN, or this database login may not call the function.",
  haltUnavailable: "That halt is not open for that instrument (already resolved or not found).",
  reasonRefused: "The reason was refused.",
  priceRefused: "The typed price does not match the halt's candidate.",
  inputRefused: "An input was refused.",
  invalidFormat: "An input has an invalid format.",
  writeRefused: "The database refused the write.",
  notCompleted: "The database could not complete the call; nothing was changed.",
  unknownOutcome: "Result unknown. Run the list command: if the halt is still listed it was not cleared.",
  logoutFailed: "The session could not be logged out; it stays valid until it idles out. Log it out by hand.",
  startNow: "Start the engine now; the reset expires at "
} as const;

const SERVER_REASON_MESSAGE = "Invalid market-data halt resolution reason.";
const SERVER_PRICE_MESSAGE = "Market-data halt candidate confirmation is invalid.";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const LONE_SURROGATE_PATTERN = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const SQLSTATE_PATTERN = /^(?=.*[0-9])[0-9A-Z]{5}$/;
const DATABASE_UNREACHABLE = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH"]);
const DATABASE_TLS = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID"
]);
const CLEAR_REFUSED_AS_ABSENT = new Set(["23514", "23505"]);
const CLEAR_NOT_COMPLETED = new Set(["40001", "40P01", "55P03", "57014", "25006"]);
const MAX_TRIES = 3;

type Phase = "configuration" | "connect" | "probe" | "login" | "clear";

interface Failure {
  readonly text: string;
  readonly exit: number;
}

function codeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function sqlStateOf(error: unknown): string | undefined {
  const code = codeOf(error);
  return code !== undefined && SQLSTATE_PATTERN.test(code) ? code : undefined;
}

function messageEquals(error: unknown, constant: string): boolean {
  return error instanceof Error && error.message === constant;
}

function isUnknownOutcome(error: unknown): boolean {
  const state = sqlStateOf(error);
  if (state === undefined) return true;
  return state.startsWith("08") || state.startsWith("53") || state === "57P01" || state === "57P02" || state === "57P03";
}

function loginFailure(error: LoginServiceError): Failure {
  switch (error.kind) {
    case "UNREACHABLE":
      return { text: MESSAGES.loginUnreachable, exit: EXIT_PREREQUISITE };
    case "TLS":
      return { text: MESSAGES.loginTls, exit: EXIT_PREREQUISITE };
    case "REFUSED":
      return { text: MESSAGES.loginRefused, exit: EXIT_REFUSED };
    case "REQUEST_REJECTED":
      return { text: MESSAGES.loginRejected, exit: EXIT_REFUSED };
    case "RATE_LIMITED":
      return { text: MESSAGES.loginRateLimited, exit: EXIT_REFUSED };
    default:
      return { text: MESSAGES.loginFailed, exit: EXIT_PREREQUISITE };
  }
}

function connectFailure(error: unknown): Failure {
  const state = sqlStateOf(error);
  const code = codeOf(error);
  if (state === "28P01" || state === "28000") return { text: MESSAGES.connectLogin, exit: EXIT_PREREQUISITE };
  if (state === "3D000") return { text: MESSAGES.connectMissing, exit: EXIT_PREREQUISITE };
  if (state === "42501") return { text: MESSAGES.connectGrant, exit: EXIT_PREREQUISITE };
  if (code !== undefined && DATABASE_UNREACHABLE.has(code)) return { text: MESSAGES.connectUnreachable, exit: EXIT_PREREQUISITE };
  if (code !== undefined && DATABASE_TLS.has(code)) return { text: MESSAGES.connectTls, exit: EXIT_PREREQUISITE };
  return { text: MESSAGES.connectFailed, exit: EXIT_PREREQUISITE };
}

function clearFailure(error: unknown): Failure {
  if (isUnknownOutcome(error)) return { text: MESSAGES.unknownOutcome, exit: EXIT_UNKNOWN };
  const state = sqlStateOf(error) ?? "";
  if (state === "28000") return { text: MESSAGES.sessionNotAccepted, exit: EXIT_REFUSED };
  if (state === "42501") return { text: MESSAGES.notAuthorised, exit: EXIT_REFUSED };
  if (CLEAR_REFUSED_AS_ABSENT.has(state)) return { text: MESSAGES.haltUnavailable, exit: EXIT_REFUSED };
  if (state === "22023") {
    if (messageEquals(error, SERVER_REASON_MESSAGE)) return { text: MESSAGES.reasonRefused, exit: EXIT_REFUSED };
    if (messageEquals(error, SERVER_PRICE_MESSAGE)) return { text: MESSAGES.priceRefused, exit: EXIT_REFUSED };
    return { text: MESSAGES.inputRefused, exit: EXIT_REFUSED };
  }
  if (state === "22P02" || state === "22021") return { text: MESSAGES.invalidFormat, exit: EXIT_REFUSED };
  if (state === "23502" || state === "23503") return { text: MESSAGES.writeRefused, exit: EXIT_REFUSED };
  if (CLEAR_NOT_COMPLETED.has(state)) return { text: MESSAGES.notCompleted, exit: EXIT_REFUSED };
  return { text: `${MESSAGES.failed} (${state})`, exit: EXIT_FAILURE };
}

function describeFailure(error: unknown, phase: Phase): Failure {
  if (error instanceof LoginServiceError) return loginFailure(error);
  if (phase === "configuration") return { text: MESSAGES.configuration, exit: EXIT_PREREQUISITE };
  if (phase === "connect") return connectFailure(error);
  if (phase === "clear") return clearFailure(error);
  return { text: MESSAGES.failed, exit: EXIT_FAILURE };
}

export function formatAge(milliseconds: number): string {
  const totalMinutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  return `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`;
}

export function isOldHalt(openedAt: Date, now: Date): boolean {
  return now.getTime() - openedAt.getTime() > OLD_HALT_MS;
}

type Parsed<Value> = { readonly value: Value } | { readonly error: string };

export function parseReason(raw: string): Parsed<string> {
  const text = raw.trim();
  const length = [...text].length;
  const valid = length >= 1 && length <= REASON_MAX_CODE_POINTS && !LONE_SURROGATE_PATTERN.test(text) && !CONTROL_PATTERN.test(text);
  return valid ? { value: text } : { error: MESSAGES.invalidReason };
}

function parseHaltId(raw: string, halts: readonly ListedHalt[]): Parsed<ListedHalt> {
  const id = raw.trim().toLowerCase();
  const halt = UUID_PATTERN.test(id) ? halts.find((candidate) => candidate.haltId === id) : undefined;
  return halt === undefined ? { error: MESSAGES.invalidHalt } : { value: halt };
}

function parsePrice(raw: string, halt: ListedHalt): Parsed<string> {
  const typed = canonicalDecimal(raw.trim());
  const listed = halt.candidatePrice === null ? undefined : canonicalDecimal(halt.candidatePrice);
  return typed !== undefined && listed !== undefined && typed === listed ? { value: typed } : { error: MESSAGES.invalidPrice };
}

async function ask<Value>(
  terminal: OperatorTerminal,
  prompt: string,
  parse: (raw: string) => Parsed<Value>,
  options?: { readonly maxLength: number }
): Promise<Value> {
  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const parsed = parse(await terminal.readLine(prompt, options));
    if ("value" in parsed) return parsed.value;
    terminal.write(`${parsed.error}\n`);
  }
  throw new TooManyInvalidEntries();
}

function databaseEnvironment(
  mode: RuntimeMode,
  url: string,
  environment: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const key = mode === "test" ? "TEST_DATABASE_URL" : "DATABASE_URL";
  const built: Record<string, string> = {
    [key]: url,
    DATABASE_POOL_MAX: "1",
    DATABASE_APPLICATION_NAME: "market-data-operator-clear"
  };
  for (const name of DATABASE_PASSTHROUGH) {
    const value = environment[name];
    if (value !== undefined) built[name] = value;
  }
  return built;
}

function describeHalts(terminal: OperatorTerminal, halts: readonly ListedHalt[], now: Date, showPrices: boolean): void {
  terminal.write(`Open halts: ${halts.length}\n`);
  halts.forEach((halt, index) => {
    terminal.write(`${index + 1}) halt ${halt.haltId}\n`);
    terminal.write(`   instrument ${halt.instrumentId}  reason ${halt.reasonCode}\n`);
    terminal.write(`   opened ${halt.openedAt.toISOString()}  age ${formatAge(now.getTime() - halt.openedAt.getTime())}\n`);
    if (showPrices && halt.reasonCode === "PRICE_JUMP") {
      terminal.write(`   candidate price ${halt.candidatePrice ?? "none"}  reference price ${halt.referencePrice ?? "none"}\n`);
    }
    if (halt.reasonCode === "PRICE_JUMP" && isOldHalt(halt.openedAt, now)) terminal.write(`   ${OLD_HALT_WARNING}\n`);
  });
}

function roleRefusal(facts: RoleFacts): string | undefined {
  if (facts.superuser) return MESSAGES.superuser;
  if (facts.currentUser === "platform_owner") return MESSAGES.owner;
  const onlyOperator = facts.memberships.length === 1 && facts.memberships[0] === OPERATOR_ROLE;
  return onlyOperator ? undefined : MESSAGES.membership;
}

export async function runClearHalt(deps: ClearHaltDependencies): Promise<number> {
  if (deps.argv.length > 2) {
    deps.stderr(`${MESSAGES.noArguments}\n`);
    return EXIT_PREREQUISITE;
  }
  let terminal: OperatorTerminal;
  try {
    terminal = deps.openTerminal();
  } catch {
    deps.stderr(`${MESSAGES.noTerminal}\n`);
    return EXIT_PREREQUISITE;
  }
  let database: HaltDatabase | undefined;
  let session: SessionProvider | undefined;
  let sessionHeld = false;
  let phase: Phase = "configuration";
  try {
    const runtime = resolveRuntimeConfiguration(deps.environment[ENVIRONMENT_NAMES.mode]);
    if (!runtime.ok || runtime.value.mode === "live") return fail(deps, MESSAGES.badMode, EXIT_PREREQUISITE);
    const databaseUrl = deps.environment[ENVIRONMENT_NAMES.databaseUrl];
    if (databaseUrl === undefined || databaseUrl === "") return fail(deps, MESSAGES.noDatabaseUrl, EXIT_PREREQUISITE);
    const loginUrl = parseLoopbackLoginUrl(deps.environment[ENVIRONMENT_NAMES.loginUrl]);
    if (deps.mode === "clear" && loginUrl === undefined) return fail(deps, MESSAGES.badLoginUrl, EXIT_PREREQUISITE);
    database = deps.openDatabase({
      runtimeMode: runtime.value.mode,
      environment: databaseEnvironment(runtime.value.mode, databaseUrl, deps.environment)
    });
    if (deps.mode === "clear" && loginUrl !== undefined) {
      session = deps.createSession({ loginUrl, caFile: deps.environment[ENVIRONMENT_NAMES.loginCaFile] });
    }
    phase = "connect";
    const refusal = roleRefusal(await database.roleFacts());
    if (refusal !== undefined) return fail(deps, refusal, EXIT_PREREQUISITE);
    const halts = await database.listOpenHalts();
    if (session !== undefined) {
      phase = "probe";
      await session.check();
    }
    if (halts.length === 0) {
      terminal.write(`${MESSAGES.noHalts}\n`);
      return EXIT_OK;
    }
    describeHalts(terminal, halts, deps.now(), deps.mode === "clear");
    if (session === undefined) return EXIT_OK;
    return await clearFlow(deps, terminal, database, session, halts, (held) => {
      sessionHeld = held;
    }, (next) => {
      phase = next;
    });
  } catch (error) {
    if (error instanceof TerminalAbort) return cancelled(deps);
    if (error instanceof TooManyInvalidEntries) return fail(deps, MESSAGES.tooMany, EXIT_FAILURE);
    const failure = describeFailure(error, phase);
    return fail(deps, failure.text, failure.exit);
  } finally {
    if (session !== undefined && sessionHeld) {
      const revoked = await session.release();
      if (!revoked) deps.stderr(`${MESSAGES.logoutFailed}\n`);
    }
    if (database !== undefined) await database.close().catch(() => undefined);
    terminal.close();
  }
}

function fail(deps: ClearHaltDependencies, message: string, exit: number): number {
  deps.stderr(`${message}\n`);
  return exit;
}

function cancelled(deps: ClearHaltDependencies): number {
  deps.stderr(`${MESSAGES.cancelled}\n`);
  return EXIT_CANCELLED;
}

async function clearFlow(
  deps: ClearHaltDependencies,
  terminal: OperatorTerminal,
  database: HaltDatabase,
  session: SessionProvider,
  halts: readonly ListedHalt[],
  setSessionHeld: (held: boolean) => void,
  setPhase: (phase: Phase) => void
): Promise<number> {
  const halt = await ask(terminal, "Halt ID: ", (raw) => parseHaltId(raw, halts), { maxLength: 64 });
  const typedPrice = halt.reasonCode === "PRICE_JUMP"
    ? await ask(terminal, "Type the candidate price to confirm: ", (raw) => parsePrice(raw, halt), { maxLength: 64 })
    : null;
  const reason = await ask(terminal, "Resolution reason (no prices): ", parseReason, { maxLength: 2000 });
  terminal.write(`Clear halt ${halt.haltId}\n`);
  terminal.write(`  instrument ${halt.instrumentId}  reason ${halt.reasonCode}\n`);
  terminal.write(`  age ${formatAge(deps.now().getTime() - halt.openedAt.getTime())}\n`);
  if (halt.reasonCode === "PRICE_JUMP" && isOldHalt(halt.openedAt, deps.now())) terminal.write(`  ${OLD_HALT_WARNING}\n`);
  const confirmation = (await terminal.readLine("Type yes to continue: ", { maxLength: 16 })).trim();
  if (confirmation !== "yes") return cancelled(deps);
  setPhase("login");
  setSessionHeld(true);
  const credentials = await session.acquire(terminal);
  setPhase("clear");
  deps.setCallInFlight(true);
  let result: ClearResult;
  try {
    result = await database.clearHalt({
      sessionId: credentials.sessionId,
      sessionSecret: credentials.sessionSecret,
      haltId: halt.haltId,
      instrumentId: halt.instrumentId,
      resolutionReason: reason,
      typedCandidatePrice: typedPrice
    });
  } finally {
    deps.setCallInFlight(false);
  }
  const expiry = result.resetExpiresAt === null ? null : result.resetExpiresAt.toISOString();
  deps.stdout(
    `${JSON.stringify({
      cleared_halt_id: halt.haltId,
      resolution_id: result.resolutionId,
      instrument_id: result.instrumentId,
      reset_expires_at: expiry
    })}\n`
  );
  if (expiry !== null) terminal.write(`${MESSAGES.startNow}${expiry}.\n`);
  return EXIT_OK;
}
