import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { runClearHalt } from "../../apps/market-data/src/tools/clear-halt-core";
import { HttpsLoginSession, type HttpRequester } from "../../apps/market-data/src/tools/clear-halt-session";
import { createTerminal, type TerminalInput, type TerminalOutput } from "../../apps/market-data/src/tools/clear-halt-terminal";
import {
  CANDIDATE,
  DEFAULT_ENVIRONMENT,
  FakeDatabase,
  HALT_ID,
  INSTRUMENT_ID,
  NOW,
  OK_RESULT,
  OPERATOR_FACTS,
  REFERENCE,
  SECRET,
  SESSION_ID,
  haltOpenedAgo,
  harness,
  poisoned
} from "./support/clear-halt-fakes";
import { assert } from "./support/market-data-wire-helpers";

const PASSWORD = "Pw-canary-Correct-Horse-9";
const TOOLS = path.join(__dirname, "../../../apps/market-data/src/tools");

function passed(name: string): void {
  console.log(name);
}

class TypingInput extends EventEmitter implements TerminalInput {
  public constructor(private readonly lines: string[]) {
    super();
  }
  public setRawMode(): void {
    return;
  }
  public resume(): void {
    return;
  }
  public pause(): void {
    return;
  }
  public destroy(): void {
    return;
  }
  public override on(event: string | symbol, listener: (...args: any[]) => void): this {
    super.on(event, listener);
    const next = this.lines.shift();
    if (next !== undefined) setImmediate(() => this.emit("data", `${next}\r`));
    return this;
  }
}

interface FullRun {
  readonly code: number;
  readonly sinks: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly terminal: string;
  readonly requests: string[];
}

async function fullStack(clear: (() => Promise<never>) | undefined, loginStatus = 204): Promise<FullRun> {
  const requests: string[] = [];
  const send: HttpRequester = async (request) => {
    requests.push(`${request.method} ${request.path} ${request.body ?? ""}`);
    if (request.path === "/v1/auth/csrf") return { status: 204, setCookie: [`__Host-platform_csrf=${"C".repeat(43)}; Secure`] };
    if (request.path === "/v1/auth/login") {
      return { status: loginStatus, setCookie: [`__Host-platform_session=${SESSION_ID}.${SECRET}; HttpOnly; Secure`] };
    }
    return { status: 204, setCookie: [] };
  };
  const typed = [HALT_ID, CANDIDATE, "checked against the exchange", "yes", "admin-1", PASSWORD];
  const output: string[] = [];
  const terminalOutput: TerminalOutput = {
    write: (text) => {
      output.push(text);
    },
    destroy: () => undefined
  };
  const database = new FakeDatabase(OPERATOR_FACTS, [haltOpenedAgo(26 * 3_600_000)], clear ?? (async () => OK_RESULT));
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runClearHalt({
    mode: "clear",
    argv: ["node", "clear-halt.js"],
    environment: DEFAULT_ENVIRONMENT,
    openTerminal: () => createTerminal(new TypingInput(typed), terminalOutput),
    openDatabase: () => database,
    createSession: () => new HttpsLoginSession("https://localhost", send),
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    now: () => NOW,
    setCallInFlight: () => undefined
  });
  return {
    code,
    sinks: [...output, ...stdout, ...stderr].join(""),
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    terminal: output.join(""),
    requests
  };
}

function leaks(text: string, secrets: readonly string[]): string[] {
  return secrets.filter((secret) => text.includes(secret) || text.includes(secret.slice(0, 12)));
}

async function s1NoSinkEverHoldsASecret(): Promise<void> {
  const secrets = [SECRET, PASSWORD];
  const happy = await fullStack(undefined);
  assert(happy.code === 0 && happy.stdout.includes(HALT_ID), "The full stack works with the real terminal and the real login client.");
  assert(leaks(happy.sinks, secrets).length === 0, `Happy path leaks: ${leaks(happy.sinks, secrets).join(",")}`);
  assert(happy.requests.some((line) => line.includes(PASSWORD)), "The password did reach the login request body, and only there.");
  const codes = ["28000", "42501", "23514", "22023", "22P02", "23502", "40001", "08006", "57P01", undefined, "ECONNRESET", "99999"];
  for (const code of codes) {
    const run = await fullStack(async () => Promise.reject(poisoned(code, `${SECRET} ${PASSWORD} ${CANDIDATE}`)));
    assert(leaks(run.sinks, secrets).length === 0, `Failure ${code} leaks: ${leaks(run.sinks, secrets).join(",")}`);
    assert(!run.sinks.includes("poison") && run.stdout === "", `Failure ${code} prints constant text only.`);
  }
  const refused = await fullStack(undefined, 401);
  assert(refused.code === 3 && leaks(refused.sinks, secrets).length === 0, "A refused login leaks nothing.");
  assert(refused.requests.filter((line) => line.startsWith("POST /v1/auth/login")).length === 1, "One login attempt.");
  assert(
    happy.terminal.includes(CANDIDATE) && !happy.stdout.includes(CANDIDATE) && !happy.stderr.includes(CANDIDATE),
    "Prices stay on the terminal."
  );
  assert(happy.terminal.includes(REFERENCE) && happy.terminal.includes("age 26h 0m"), "The listing shows prices and age.");
  assert(!happy.sinks.includes(PASSWORD), "The password is not echoed by the terminal.");
  passed("s1NoSinkEverHoldsASecret");
}

async function s2PoisonedErrorsNeverReachOutput(): Promise<void> {
  const states = [
    "28000", "42501", "23514", "23505", "22023", "22P02", "22021", "23502",
    "23503", "40001", "55P03", "57014", "25006", "08006", "53300"
  ];
  for (const state of states) {
    const error = poisoned(state, `${SECRET} ${PASSWORD} ${CANDIDATE}`);
    Object.assign(error, { cause: new Error(SECRET), stack: `stack ${SECRET}`, severity: SECRET, query: SECRET, parameters: [SECRET] });
    const run = await harness({ clear: async () => Promise.reject(error) });
    assert(run.code !== 0 && run.stderr.length === 1 && run.stdout.length === 0, `State ${state} fails with one constant line.`);
    const all = [...run.stdout, ...run.stderr, ...run.terminal.written].join("");
    assert(leaks(all, [SECRET, PASSWORD, "poison"]).length === 0, `State ${state} leaks: ${all.slice(0, 80)}`);
    assert(
      !all.includes(CANDIDATE) || run.terminal.written.join("").includes(CANDIDATE),
      "A price may appear only through the listing on the terminal."
    );
    assert(!run.stderr.join("").includes(CANDIDATE), "The price is not in stderr.");
  }
  passed("s2PoisonedErrorsNeverReachOutput");
}

async function s3ArgvAndEnvironmentAreNotUsedAndNotChanged(): Promise<void> {
  const argvBefore = JSON.stringify(process.argv);
  const envBefore = JSON.stringify(process.env);
  const canaryEnvironment = { ...DEFAULT_ENVIRONMENT, MARKET_DATA_SESSION_SECRET: SECRET, SESSION_SECRET: SECRET, SESSION_ID: SESSION_ID };
  const run = await harness({ environment: canaryEnvironment });
  assert(run.code === 0 && run.database.clearRequests[0]?.sessionSecret === SECRET, "The secret comes from the provider...");
  const other = new (await import("./support/clear-halt-fakes")).FakeSession();
  other.credentials = { sessionId: SESSION_ID, sessionSecret: "Other".padEnd(43, "Y") };
  const ignored = await harness({ environment: canaryEnvironment }, other);
  assert(ignored.database.clearRequests[0]?.sessionSecret === "Other".padEnd(43, "Y"), "...never from the environment.");
  const argv = await harness({ argv: ["node", "clear-halt.js", SECRET, `--session=${SECRET}`] });
  assert(
    argv.code === 2 && leaks([...argv.stdout, ...argv.stderr].join(""), [SECRET]).length === 0,
    "A secret in argv is refused and not echoed."
  );
  assert(
    JSON.stringify(process.argv) === argvBefore && JSON.stringify(process.env) === envBefore,
    "The process argv and environment are unchanged."
  );
  passed("s3ArgvAndEnvironmentAreNotUsedAndNotChanged");
}

function toolSources(): Array<{ readonly name: string; readonly text: string }> {
  return fs
    .readdirSync(TOOLS)
    .filter((name) => (name.startsWith("clear-halt") || name === "list-halts.ts") && name.endsWith(".ts"))
    .map((name) => ({ name, text: fs.readFileSync(path.join(TOOLS, name), "utf8") }));
}

function s4SourceScan(): void {
  const sources = toolSources();
  assert(sources.length === 7, `Seven tool files: ${sources.map((source) => source.name).join(",")}`);
  const allowed = new Set([
    "PLATFORM_RUNTIME_MODE",
    "MARKET_DATA_OPERATOR_DATABASE_URL",
    "MARKET_DATA_OPERATOR_LOGIN_URL",
    "MARKET_DATA_OPERATOR_LOGIN_CA_FILE",
    "DATABASE_SSL_MODE",
    "DATABASE_SSL_CA_PATH",
    "DATABASE_CONNECTION_TIMEOUT_MS",
    "DATABASE_STATEMENT_TIMEOUT_MS",
    "DATABASE_POOL_MAX",
    "DATABASE_APPLICATION_NAME",
    "DATABASE_URL",
    "TEST_DATABASE_URL"
  ]);
  let messageUses = 0;
  for (const { name, text } of sources) {
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      const where = `${name}:${index + 1}`;
      assert(!/console\./.test(line), `No console use: ${where}`);
      assert(!/process\.stdin|\/dev\/stdin|readline/.test(line), `Stdin is never read: ${where}`);
      assert(
        !/String\(error|\.stack\b|util\.inspect|inspect\(|JSON\.stringify\(error|\bcause\s*:/.test(line), `No error formatting: ${where}`
      );
      assert(!/rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/.test(line), `Verification stays on: ${where}`);
      if (/\.message\b/.test(line)) {
        messageUses += 1;
        assert(line.includes("error.message === constant"), `Only the equality helper reads a message: ${where}`);
      }
      if (/process\.env/.test(line)) {
        assert(name === "clear-halt-main.ts" && line.trim() === "environment: process.env,", `process.env: ${where}`);
      }
      if (/process\.argv/.test(line)) {
        assert(name === "clear-halt-main.ts" && line.trim() === "argv: process.argv,", `process.argv: ${where}`);
      }
      for (const match of line.matchAll(/["']((?:MARKET_DATA_|PLATFORM_|DATABASE_|TEST_DATABASE_)[A-Z0-9_]*)["']/g)) {
        assert(allowed.has(match[1] ?? ""), `Environment name not on the allow-list: ${match[1]} at ${where}`);
      }
    });
    if (name === "clear-halt-core.ts") assert(!/process\./.test(text), "The core never touches process.");
  }
  assert(messageUses === 1, `Exactly one message read: ${messageUses}`);
  passed("s4SourceScan");
}

async function runChild(script: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    PLATFORM_RUNTIME_MODE: "development",
    MARKET_DATA_OPERATOR_DATABASE_URL: "postgresql://operator@127.0.0.1:1/platform_test",
    MARKET_DATA_OPERATOR_LOGIN_URL: "https://localhost",
    DATABASE_SSL_MODE: "disable",
    MARKET_DATA_SESSION_SECRET: SECRET
  };
  const child = spawn(process.execPath, [path.join(__dirname, "../../apps/market-data/src/tools", script), ...args], {
    detached: true,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdin.on("error", () => undefined);
  child.stdin.write(`${SECRET}\n${PASSWORD}\n`);
  child.stdin.end();
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  return { code, stdout, stderr };
}

async function s5ProcessLevelWithoutAControllingTerminal(): Promise<void> {
  for (const script of ["clear-halt.js", "list-halts.js"]) {
    const run = await runChild(script, []);
    assert(run.code === 2, `${script} exits 2 without a terminal, got ${run.code}.`);
    assert(
      run.stdout === "" && run.stderr === "A controlling terminal is required.\n",
      `Constant message only: ${JSON.stringify(run.stderr)}`
    );
    assert(leaks(run.stdout + run.stderr, [SECRET, PASSWORD]).length === 0, "Piped canaries are not echoed.");
    const withArgs = await runChild(script, [`--secret=${SECRET}`]);
    assert(withArgs.code === 2 && withArgs.stderr === "This command takes no arguments.\n", "Arguments are refused.");
    assert(leaks(withArgs.stdout + withArgs.stderr, [SECRET]).length === 0, "Arguments are not echoed.");
  }
  passed("s5ProcessLevelWithoutAControllingTerminal");
}

let finished = false;

process.on("exit", () => {
  if (!finished) {
    console.error("clear-halt-secrecy did not finish.");
    process.exitCode = 1;
  }
});

async function main(): Promise<void> {
  await s1NoSinkEverHoldsASecret();
  await s2PoisonedErrorsNeverReachOutput();
  await s3ArgvAndEnvironmentAreNotUsedAndNotChanged();
  s4SourceScan();
  await s5ProcessLevelWithoutAControllingTerminal();
}

main()
  .then(() => {
    finished = true;
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
