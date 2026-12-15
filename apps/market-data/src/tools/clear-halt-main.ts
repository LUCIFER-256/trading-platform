import { readFileSync } from "node:fs";
import { runClearHalt } from "./clear-halt-core";
import { createOperatorDatabase } from "./clear-halt-database";
import { createHttpsRequester, HttpsLoginSession } from "./clear-halt-session";
import { openControllingTerminal, type OperatorTerminal } from "./clear-halt-terminal";

let activeTerminal: OperatorTerminal | undefined;
let callInFlight = false;

function closeTerminal(): void {
  try {
    activeTerminal?.close();
  } catch {
    return;
  }
}

function openTerminal(): OperatorTerminal {
  activeTerminal = openControllingTerminal();
  return activeTerminal;
}

export async function runTool(mode: "clear" | "list"): Promise<void> {
  const interrupt = (): void => {
    if (callInFlight) return;
    closeTerminal();
    process.exit(130);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, interrupt);
  const fatal = (): void => {
    closeTerminal();
    process.stderr.write("The operation failed.\n");
    process.exit(1);
  };
  process.on("uncaughtException", fatal);
  process.on("unhandledRejection", fatal);
  const code = await runClearHalt({
    mode,
    argv: process.argv,
    environment: process.env,
    openTerminal,
    openDatabase: createOperatorDatabase,
    createSession: (request) => {
      const caPem = request.caFile === undefined ? undefined : readFileSync(request.caFile);
      const requester = createHttpsRequester({ origin: request.loginUrl, ...(caPem === undefined ? {} : { caPem }) });
      return new HttpsLoginSession(request.loginUrl, requester);
    },
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    now: () => new Date(),
    setCallInFlight: (inFlight) => {
      callInFlight = inFlight;
    }
  });
  process.exit(code);
}
