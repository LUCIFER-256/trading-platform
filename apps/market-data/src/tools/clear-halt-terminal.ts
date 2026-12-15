import * as fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import * as tty from "node:tty";

export class TerminalAbort extends Error {
  public constructor() {
    super("Cancelled.");
    this.name = "TerminalAbort";
  }
}

export class TerminalUnavailable extends Error {
  public constructor() {
    super("No controlling terminal.");
    this.name = "TerminalUnavailable";
  }
}

export class TooManyInvalidEntries extends Error {
  public constructor() {
    super("Too many invalid entries.");
    this.name = "TooManyInvalidEntries";
  }
}

export interface EntryOptions {
  readonly maxLength?: number;
}

export interface OperatorTerminal {
  write(text: string): void;
  readLine(prompt: string, options?: EntryOptions): Promise<string>;
  readSecret(prompt: string, options?: EntryOptions): Promise<string>;
  close(): void;
}

export interface TerminalInput {
  setRawMode(mode: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  removeListener(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
  destroy(): unknown;
}

export interface TerminalOutput {
  write(text: string): unknown;
  destroy(): unknown;
}

type EscapeState = "none" | "esc" | "csi" | "ss3";

const DEFAULT_MAX_LENGTH = 2000;

export function createTerminal(input: TerminalInput, output: TerminalOutput): OperatorTerminal {
  let skipLineFeed = false;
  let closed = false;
  const restoreMode = (): void => {
    try {
      input.setRawMode(false);
    } catch {
      return;
    }
  };
  const readEntry = (prompt: string, secret: boolean, maxLength: number): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const decoder = new StringDecoder("utf8");
      let text = "";
      let escape: EscapeState = "none";
      let settled = false;
      output.write(prompt);
      const finish = (error?: Error): void => {
        settled = true;
        input.removeListener("data", onData);
        restoreMode();
        input.pause();
        if (error === undefined) {
          output.write("\n");
          resolve(text);
        } else {
          output.write("\n");
          reject(error);
        }
      };
      const onData = (chunk: Buffer | string): void => {
        const decoded = decoder.write(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        for (const ch of decoded) {
          if (settled) return;
          if (escape === "esc") {
            escape = ch === "[" ? "csi" : ch === "O" ? "ss3" : "none";
            continue;
          }
          if (escape === "csi") {
            if (ch >= "@" && ch <= "~") escape = "none";
            continue;
          }
          if (escape === "ss3") {
            escape = "none";
            continue;
          }
          if (ch === "\u001b") {
            escape = "esc";
            continue;
          }
          if (ch === "\n" && skipLineFeed) {
            skipLineFeed = false;
            continue;
          }
          skipLineFeed = false;
          if (ch === "\r" || ch === "\n") {
            skipLineFeed = ch === "\r";
            finish();
            return;
          }
          if (ch === "\u0003") {
            finish(new TerminalAbort());
            return;
          }
          if (ch === "\u0004") {
            if (text === "") {
              finish(new TerminalAbort());
              return;
            }
            continue;
          }
          if (ch === "\u007f" || ch === "\b") {
            const points = [...text];
            const removed = points.pop();
            text = points.join("");
            if (removed !== undefined && !secret) output.write("\b \b");
            continue;
          }
          if (ch < " ") continue;
          if (text.length <= maxLength) {
            text += ch;
            if (!secret) output.write(ch);
          }
        }
      };
      input.setRawMode(true);
      input.resume();
      input.on("data", onData);
    });
  return {
    write: (text) => {
      output.write(text);
    },
    readLine: (prompt, options) => readEntry(prompt, false, options?.maxLength ?? DEFAULT_MAX_LENGTH),
    readSecret: (prompt, options) => readEntry(prompt, true, options?.maxLength ?? 256),
    close: () => {
      if (closed) return;
      closed = true;
      restoreMode();
      input.destroy();
      output.destroy();
    }
  };
}

export function openControllingTerminal(): OperatorTerminal {
  const opened: number[] = [];
  try {
    const readFd = fs.openSync("/dev/tty", "r");
    opened.push(readFd);
    const writeFd = fs.openSync("/dev/tty", "w");
    opened.push(writeFd);
    if (!tty.isatty(readFd) || !tty.isatty(writeFd)) throw new TerminalUnavailable();
    return createTerminal(new tty.ReadStream(readFd), new tty.WriteStream(writeFd));
  } catch {
    for (const fd of opened) {
      try {
        fs.closeSync(fd);
      } catch {
        continue;
      }
    }
    throw new TerminalUnavailable();
  }
}
