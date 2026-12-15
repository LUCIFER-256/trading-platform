import { EventEmitter } from "node:events";
import {
  createTerminal,
  TerminalAbort,
  type TerminalInput,
  type TerminalOutput
} from "../../apps/market-data/src/tools/clear-halt-terminal";
import { assert } from "./support/market-data-wire-helpers";

class FakeInput extends EventEmitter implements TerminalInput {
  public readonly modes: boolean[] = [];
  public resumed = 0;
  public paused = 0;
  public destroyed = 0;
  public setRawMode(mode: boolean): void {
    this.modes.push(mode);
  }
  public resume(): void {
    this.resumed += 1;
  }
  public pause(): void {
    this.paused += 1;
  }
  public destroy(): void {
    this.destroyed += 1;
  }
  public type(...chunks: Array<string | Buffer>): void {
    for (const chunk of chunks) this.emit("data", chunk);
  }
}

class FakeOutput implements TerminalOutput {
  public readonly writes: string[] = [];
  public destroyed = 0;
  public write(text: string): void {
    this.writes.push(text);
  }
  public destroy(): void {
    this.destroyed += 1;
  }
  public text(): string {
    return this.writes.join("");
  }
}

function setup(): { input: FakeInput; output: FakeOutput; terminal: ReturnType<typeof createTerminal> } {
  const input = new FakeInput();
  const output = new FakeOutput();
  return { input, output, terminal: createTerminal(input, output) };
}

function passed(name: string): void {
  console.log(name);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

async function terminalReadsALineAndEchoesIt(): Promise<void> {
  const { input, output, terminal } = setup();
  const pending = terminal.readLine("Halt ID: ");
  input.type("abc\x7fd\r");
  assert((await pending) === "abd", "Backspace edits the line.");
  assert(output.text() === "Halt ID: abc\b \bd\n", `Echo: ${JSON.stringify(output.text())}`);
  assert(input.modes.join(",") === "true,false" && input.resumed === 1 && input.paused === 1, "Raw mode on, then off.");
  assert(input.listenerCount("data") === 0, "The listener is removed.");
  passed("terminalReadsALineAndEchoesIt");
}

async function terminalSecretEntryEchoesNothing(): Promise<void> {
  const { input, output, terminal } = setup();
  const pending = terminal.readSecret("Password: ");
  input.type("hunter2", "\x7f", "x\r");
  assert((await pending) === "hunterx", "The secret is returned without the deleted character.");
  assert(output.text() === "Password: \n", `Nothing but the prompt and the newline is written: ${JSON.stringify(output.text())}`);
  passed("terminalSecretEntryEchoesNothing");
}

async function terminalSwallowsEscapeSequencesAndHandlesSplitUtf8(): Promise<void> {
  const { input, terminal } = setup();
  const pending = terminal.readLine("> ");
  input.type("a\x1b[A", "\x1b", "[", "B", "b\x1b[200~c\x1b[201~", "\x1bOPd");
  const emoji = Buffer.from("\u{1F600}", "utf8");
  input.type(emoji.subarray(0, 2), emoji.subarray(2), "\r");
  assert((await pending) === "abcd\u{1F600}", "Escape sequences are dropped; a split code point is rebuilt.");
  passed("terminalSwallowsEscapeSequencesAndHandlesSplitUtf8");
}

async function terminalCtrlCAbortsAndRestoresTheMode(): Promise<void> {
  const { input, terminal } = setup();
  const pending = terminal.readSecret("> ");
  input.type("abc\x03def\r");
  assert((await rejection(pending)) instanceof TerminalAbort, "Ctrl-C aborts.");
  assert(input.modes.join(",") === "true,false" && input.listenerCount("data") === 0, "Mode restored, listener removed.");
  passed("terminalCtrlCAbortsAndRestoresTheMode");
}

async function terminalCtrlDAbortsOnlyOnAnEmptyLine(): Promise<void> {
  const empty = setup();
  const first = empty.terminal.readLine("> ");
  empty.input.type("\x04");
  assert((await rejection(first)) instanceof TerminalAbort, "Ctrl-D on an empty line aborts.");
  assert(empty.input.modes.join(",") === "true,false", "Mode restored.");
  const filled = setup();
  const second = filled.terminal.readLine("> ");
  filled.input.type("ab\x04c\r");
  assert((await second) === "abc", "Ctrl-D inside a line is ignored.");
  passed("terminalCtrlDAbortsOnlyOnAnEmptyLine");
}

async function terminalCapsTheLineAndSkipsALineFeedAfterCarriageReturn(): Promise<void> {
  const { input, terminal } = setup();
  const capped = terminal.readLine("> ", { maxLength: 5 });
  input.type("abcdefghij\r");
  assert((await capped) === "abcdef", "At most maxLength + 1 characters are kept, so validation can refuse.");
  const next = terminal.readLine("> ");
  input.type("\n", "xy\r");
  assert((await next) === "xy", "A line feed that follows a carriage return is skipped.");
  const plain = terminal.readLine("> ");
  input.type("\r");
  assert((await plain) === "", "An empty line is returned as empty.");
  const fresh = setup();
  const afterLf = fresh.terminal.readLine("> ");
  fresh.input.type("\n");
  assert((await afterLf) === "", "A bare line feed submits when no carriage return came before it.");
  passed("terminalCapsTheLineAndSkipsALineFeedAfterCarriageReturn");
}

async function terminalIgnoresOtherControlCharacters(): Promise<void> {
  const { input, terminal } = setup();
  const pending = terminal.readLine("> ");
  input.type("a\tb\x01c\x00d\r");
  assert((await pending) === "abcd", "Control characters are ignored.");
  passed("terminalIgnoresOtherControlCharacters");
}

async function terminalCloseIsIdempotentAndRestoresTheMode(): Promise<void> {
  const { input, output, terminal } = setup();
  terminal.close();
  terminal.close();
  assert(input.destroyed === 1 && output.destroyed === 1, "Both streams are destroyed once.");
  assert(input.modes.join(",") === "false", "Raw mode is switched off once.");
  terminal.write("hello");
  assert(output.text() === "hello", "write passes text through.");
  passed("terminalCloseIsIdempotentAndRestoresTheMode");
}

let finished = false;

process.on("exit", () => {
  if (!finished) {
    console.error("clear-halt-terminal did not finish.");
    process.exitCode = 1;
  }
});

async function main(): Promise<void> {
  await terminalReadsALineAndEchoesIt();
  await terminalSecretEntryEchoesNothing();
  await terminalSwallowsEscapeSequencesAndHandlesSplitUtf8();
  await terminalCtrlCAbortsAndRestoresTheMode();
  await terminalCtrlDAbortsOnlyOnAnEmptyLine();
  await terminalCapsTheLineAndSkipsALineFeedAfterCarriageReturn();
  await terminalIgnoresOtherControlCharacters();
  await terminalCloseIsIdempotentAndRestoresTheMode();
}

main()
  .then(() => {
    finished = true;
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
