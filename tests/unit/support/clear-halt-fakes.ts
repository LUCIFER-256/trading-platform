import {
  runClearHalt,
  type ClearHaltDependencies,
  type ClearRequest,
  type ClearResult,
  type DatabaseOpenRequest,
  type HaltDatabase,
  type ListedHalt,
  type RoleFacts
} from "../../../apps/market-data/src/tools/clear-halt-core";
import type { SessionCredentials, SessionProvider } from "../../../apps/market-data/src/tools/clear-halt-session";
import { TerminalAbort, type OperatorTerminal } from "../../../apps/market-data/src/tools/clear-halt-terminal";

export const ABORT = Symbol("abort");
export const HALT_ID = "01930000-0000-7000-8000-000000000001";
export const OTHER_HALT_ID = "01930000-0000-7000-8000-000000000002";
export const INSTRUMENT_ID = "01930000-0000-7000-8000-0000000000a1";
export const SESSION_ID = "01930000-0000-7000-8000-0000000000b1";
export const CANDIDATE = "125.123456789012345678";
export const REFERENCE = "100.987654321098765432";
export const SECRET = "CANARYsecret".padEnd(43, "Z");
export const NOW = new Date("2026-12-08T10:00:00.000Z");
export const EVENTS: string[] = [];

export function haltOpenedAgo(milliseconds: number, overrides: Partial<ListedHalt> = {}): ListedHalt {
  return {
    haltId: HALT_ID,
    instrumentId: INSTRUMENT_ID,
    reasonCode: "PRICE_JUMP",
    candidatePrice: CANDIDATE,
    referencePrice: REFERENCE,
    openedAt: new Date(NOW.getTime() - milliseconds),
    ...overrides
  };
}

export const OPERATOR_FACTS: RoleFacts = {
  currentUser: "operator_login",
  superuser: false,
  memberships: ["platform_market_data_operator"]
};

export class FakeTerminal implements OperatorTerminal {
  public readonly written: string[] = [];
  public readonly prompts: string[] = [];
  public readonly secretPrompts: string[] = [];
  public closed = 0;
  public constructor(private readonly answers: Array<string | typeof ABORT>) {}
  public write(text: string): void {
    this.written.push(text);
  }
  public async readLine(prompt: string): Promise<string> {
    this.prompts.push(prompt);
    EVENTS.push("prompt");
    return this.next();
  }
  public async readSecret(prompt: string): Promise<string> {
    this.secretPrompts.push(prompt);
    EVENTS.push("secretPrompt");
    return this.next();
  }
  public close(): void {
    this.closed += 1;
  }
  private next(): string {
    const answer = this.answers.shift();
    if (answer === undefined) throw new Error("The fake terminal ran out of answers.");
    if (answer === ABORT) throw new TerminalAbort();
    return answer;
  }
}

export class FakeDatabase implements HaltDatabase {
  public readonly clearRequests: ClearRequest[] = [];
  public closed = 0;
  public constructor(
    public facts: RoleFacts | Error,
    public halts: readonly ListedHalt[] | Error,
    public clear: (request: ClearRequest) => Promise<ClearResult>
  ) {}
  public async roleFacts(): Promise<RoleFacts> {
    EVENTS.push("roleFacts");
    if (this.facts instanceof Error) throw this.facts;
    return this.facts;
  }
  public async listOpenHalts(): Promise<readonly ListedHalt[]> {
    EVENTS.push("list");
    if (this.halts instanceof Error) throw this.halts;
    return this.halts;
  }
  public async clearHalt(request: ClearRequest): Promise<ClearResult> {
    EVENTS.push("clear");
    this.clearRequests.push(request);
    return this.clear(request);
  }
  public async close(): Promise<void> {
    EVENTS.push("dbClose");
    this.closed += 1;
  }
}

export class FakeSession implements SessionProvider {
  public checks = 0;
  public acquired = 0;
  public released = 0;
  public checkError: Error | undefined;
  public acquireError: Error | undefined;
  public releaseResult = true;
  public credentials: SessionCredentials = { sessionId: SESSION_ID, sessionSecret: SECRET };
  public async check(): Promise<void> {
    EVENTS.push("probe");
    this.checks += 1;
    if (this.checkError !== undefined) throw this.checkError;
  }
  public async acquire(): Promise<SessionCredentials> {
    EVENTS.push("acquire");
    this.acquired += 1;
    if (this.acquireError !== undefined) throw this.acquireError;
    return this.credentials;
  }
  public async release(): Promise<boolean> {
    EVENTS.push("release");
    this.released += 1;
    return this.releaseResult;
  }
}

export const DEFAULT_ENVIRONMENT: Readonly<Record<string, string>> = {
  PLATFORM_RUNTIME_MODE: "development",
  MARKET_DATA_OPERATOR_DATABASE_URL: "postgresql://operator_login@127.0.0.1/platform_test",
  MARKET_DATA_OPERATOR_LOGIN_URL: "https://localhost",
  DATABASE_SSL_MODE: "disable"
};

export const HAPPY_ANSWERS = [HALT_ID, "125.123456789012345678", "reviewed against the exchange", "yes"];

export interface HarnessOptions {
  readonly answers?: Array<string | typeof ABORT>;
  readonly halts?: readonly ListedHalt[] | Error;
  readonly facts?: RoleFacts | Error;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly mode?: "clear" | "list";
  readonly argv?: readonly string[];
  readonly clear?: (request: ClearRequest) => Promise<ClearResult>;
  readonly terminalError?: boolean;
  readonly now?: Date;
}

export interface Harness {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly terminal: FakeTerminal;
  readonly database: FakeDatabase;
  readonly session: FakeSession;
  readonly databaseRequests: DatabaseOpenRequest[];
  readonly sessionRequests: number;
  readonly inFlight: boolean[];
  readonly terminalOpens: number;
}

export const OK_RESULT: ClearResult = {
  resolutionId: "01930000-0000-7000-8000-0000000000c1",
  instrumentId: INSTRUMENT_ID,
  resetExpiresAt: new Date("2026-12-08T10:05:00.000Z")
};

export async function harness(options: HarnessOptions = {}, session = new FakeSession()): Promise<Harness> {
  EVENTS.length = 0;
  const terminal = new FakeTerminal(options.answers === undefined ? [...HAPPY_ANSWERS] : options.answers);
  const database = new FakeDatabase(
    options.facts ?? OPERATOR_FACTS,
    options.halts ?? [haltOpenedAgo(60_000)],
    options.clear ?? (async () => OK_RESULT)
  );
  const stdout: string[] = [];
  const stderr: string[] = [];
  const databaseRequests: DatabaseOpenRequest[] = [];
  const inFlight: boolean[] = [];
  let sessionRequests = 0;
  let terminalOpens = 0;
  const dependencies: ClearHaltDependencies = {
    mode: options.mode ?? "clear",
    argv: options.argv ?? ["node", "clear-halt.js"],
    environment: options.environment ?? DEFAULT_ENVIRONMENT,
    openTerminal: () => {
      terminalOpens += 1;
      if (options.terminalError === true) throw new Error("no terminal");
      return terminal;
    },
    openDatabase: (request) => {
      databaseRequests.push(request);
      return database;
    },
    createSession: () => {
      sessionRequests += 1;
      return session;
    },
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    now: () => options.now ?? NOW,
    setCallInFlight: (value) => inFlight.push(value)
  };
  const code = await runClearHalt(dependencies);
  return { code, stdout, stderr, terminal, database, session, databaseRequests, sessionRequests, inFlight, terminalOpens };
}

export function poisoned(code: string | undefined, text = `poison ${SECRET} ${CANDIDATE}`): Error {
  const error = new Error(text) as Error & { code?: string; detail?: string; where?: string; hint?: string };
  if (code !== undefined) error.code = code;
  error.detail = `detail ${SECRET} ${CANDIDATE}`;
  error.where = `where ${SECRET}`;
  error.hint = `hint ${SECRET}`;
  return error;
}
