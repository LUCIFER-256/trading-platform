import * as fs from "node:fs";
import * as https from "node:https";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import {
  createHttpsRequester,
  HttpsLoginSession,
  LoginServiceError,
  parseLoopbackLoginUrl,
  type HttpRequest,
  type HttpRequester,
  type HttpResponse,
  type LoginFailureKind
} from "../../apps/market-data/src/tools/clear-halt-session";
import { TooManyInvalidEntries } from "../../apps/market-data/src/tools/clear-halt-terminal";
import { ABORT, FakeTerminal, SECRET, SESSION_ID } from "./support/clear-halt-fakes";
import { assert, createTestPki } from "./support/market-data-wire-helpers";

const ORIGIN = "https://localhost";
const CSRF_ONE = "A".repeat(43);
const CSRF_TWO = "B".repeat(43);
const PASSWORD = "correct horse battery staple 9";

function passed(name: string): void {
  console.log(name);
}

class ScriptedService {
  public readonly requests: HttpRequest[] = [];
  public loginStatus = 204;
  public logoutStatus = 204;
  public csrfStatus = 204;
  public sessionCookie = `__Host-platform_session=${SESSION_ID}.${SECRET}; HttpOnly; Secure`;
  public readonly send: HttpRequester = async (request): Promise<HttpResponse> => {
    this.requests.push(request);
    if (request.path === "/v1/auth/csrf") {
      return { status: this.csrfStatus, setCookie: [`__Host-platform_csrf=${CSRF_ONE}; Secure; SameSite=Strict`] };
    }
    if (request.path === "/v1/auth/login") {
      return { status: this.loginStatus, setCookie: [this.sessionCookie, `__Host-platform_csrf=${CSRF_TWO}; Secure`] };
    }
    return { status: this.logoutStatus, setCookie: [] };
  };
}

function terminalFor(...answers: string[]): FakeTerminal {
  return new FakeTerminal(answers);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

async function loginSendsTheDocumentedRequestsAndReturnsTheSession(): Promise<void> {
  const service = new ScriptedService();
  const session = new HttpsLoginSession(ORIGIN, service.send);
  await session.check();
  const terminal = terminalFor("admin-1", PASSWORD);
  const credentials = await session.acquire(terminal);
  assert(credentials.sessionId === SESSION_ID && credentials.sessionSecret === SECRET, "The session cookie is split into id and secret.");
  assert(terminal.prompts.length === 1 && terminal.secretPrompts.length === 1, "User code is visible entry, password is secret entry.");
  const paths = service.requests.map((request) => `${request.method} ${request.path}`);
  assert(paths.join(",") === "GET /v1/auth/csrf,GET /v1/auth/csrf,POST /v1/auth/login", `Requests: ${paths.join(",")}`);
  const login = service.requests[2];
  assert(login !== undefined && login.headers.Origin === ORIGIN, "The origin header is sent.");
  assert(login.headers["Content-Type"] === "application/json; charset=utf-8", "The content type matches the API.");
  assert(
    login.headers["X-CSRF-Token"] === CSRF_ONE && login.headers.Cookie === `__Host-platform_csrf=${CSRF_ONE}`,
    "CSRF header equals cookie."
  );
  const body: unknown = JSON.parse(login.body ?? "");
  assert(JSON.stringify(Object.keys(body as object)) === JSON.stringify(["userCode", "password"]), "The body has exactly two keys.");
  assert((body as { userCode: string }).userCode === "admin-1" && (body as { password: string }).password === PASSWORD, "Body values.");
  passed("loginSendsTheDocumentedRequestsAndReturnsTheSession");
}

async function loginIsAttemptedExactlyOnce(): Promise<void> {
  const service = new ScriptedService();
  service.loginStatus = 401;
  const session = new HttpsLoginSession(ORIGIN, service.send);
  const error = await rejection(session.acquire(terminalFor("admin-1", PASSWORD)));
  assert(error instanceof LoginServiceError && error.kind === "REFUSED", "A 401 is REFUSED.");
  assert(service.requests.filter((request) => request.path === "/v1/auth/login").length === 1, "One login request.");
  const second = await rejection(session.acquire(terminalFor("admin-1", PASSWORD)));
  assert(second instanceof LoginServiceError, "A second acquire on the same provider is refused.");
  assert(service.requests.filter((request) => request.path === "/v1/auth/login").length === 1, "Still one login request.");
  assert(
    (await session.release()) === true && service.requests.every((request) => request.path !== "/v1/auth/logout"),
    "No logout without a session."
  );
  passed("loginIsAttemptedExactlyOnce");
}

async function loginMapsStatusesAndTransportFailuresToConstantKinds(): Promise<void> {
  const statuses: Array<[number, LoginFailureKind]> = [
    [401, "REFUSED"],
    [403, "REQUEST_REJECTED"],
    [429, "RATE_LIMITED"],
    [500, "FAILED"],
    [200, "FAILED"]
  ];
  for (const [status, kind] of statuses) {
    const service = new ScriptedService();
    service.loginStatus = status;
    const error = await rejection(new HttpsLoginSession(ORIGIN, service.send).acquire(terminalFor("admin-1", PASSWORD)));
    assert(error instanceof LoginServiceError && error.kind === kind, `Login status ${status} is ${kind}.`);
  }
  const csrf = new ScriptedService();
  csrf.csrfStatus = 429;
  const limited = await rejection(new HttpsLoginSession(ORIGIN, csrf.send).check());
  assert(limited instanceof LoginServiceError && limited.kind === "RATE_LIMITED", "A rate-limited probe.");
  const failures: Array<[string | undefined, LoginFailureKind]> = [
    ["ECONNREFUSED", "UNREACHABLE"],
    ["ETIMEDOUT", "UNREACHABLE"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "TLS"],
    ["CERT_HAS_EXPIRED", "TLS"],
    ["OTHER", "FAILED"],
    [undefined, "FAILED"]
  ];
  for (const [code, kind] of failures) {
    const poisoned = Object.assign(new Error(`leak ${PASSWORD} ${SECRET}`), code === undefined ? {} : { code });
    const send: HttpRequester = async () => Promise.reject(poisoned);
    const error = await rejection(new HttpsLoginSession(ORIGIN, send).check());
    assert(error instanceof LoginServiceError && error.kind === kind, `Transport ${code} is ${kind}.`);
    assert(!error.message.includes(PASSWORD) && !error.message.includes(SECRET) && error.cause === undefined, "The error carries no text.");
  }
  passed("loginMapsStatusesAndTransportFailuresToConstantKinds");
}

async function loginRejectsMalformedCookies(): Promise<void> {
  const cookies = [`__Host-platform_session=not-a-session`, `__Host-platform_session=${SESSION_ID}.short`, `other=${SESSION_ID}.${SECRET}`];
  for (const cookie of cookies) {
    const service = new ScriptedService();
    service.sessionCookie = cookie;
    const error = await rejection(new HttpsLoginSession(ORIGIN, service.send).acquire(terminalFor("admin-1", PASSWORD)));
    assert(error instanceof LoginServiceError && error.kind === "FAILED", `Malformed cookie refused: ${cookie.slice(0, 30)}`);
  }
  passed("loginRejectsMalformedCookies");
}

async function logoutRevokesWithTheSessionAndTheLatestCsrf(): Promise<void> {
  const service = new ScriptedService();
  const session = new HttpsLoginSession(ORIGIN, service.send);
  await session.acquire(terminalFor("admin-1", PASSWORD));
  assert((await session.release()) === true, "A 204 logout reports success.");
  const logout = service.requests[service.requests.length - 1];
  assert(logout !== undefined && logout.path === "/v1/auth/logout" && logout.method === "POST", "A logout request follows.");
  assert(
    logout.headers.Cookie === `__Host-platform_session=${SESSION_ID}.${SECRET}; __Host-platform_csrf=${CSRF_TWO}`,
    "Session and new CSRF cookies."
  );
  assert(logout.headers["X-CSRF-Token"] === CSRF_TWO && logout.headers.Origin === ORIGIN, "CSRF header and origin.");
  assert(
    (await session.release()) === true && service.requests.filter((request) => request.path === "/v1/auth/logout").length === 1,
    "Logout is sent once."
  );
  const bad = new ScriptedService();
  bad.logoutStatus = 500;
  const failing = new HttpsLoginSession(ORIGIN, bad.send);
  await failing.acquire(terminalFor("admin-1", PASSWORD));
  assert((await failing.release()) === false, "A failed logout is reported as false.");
  const throwing = new HttpsLoginSession(ORIGIN, async (request) => {
    if (request.path === "/v1/auth/logout") throw new Error("down");
    return new ScriptedService().send(request);
  });
  await throwing.acquire(terminalFor("admin-1", PASSWORD));
  assert((await throwing.release()) === false, "A throwing logout is reported as false, never thrown.");
  passed("logoutRevokesWithTheSessionAndTheLatestCsrf");
}

async function loginRefusesInvalidEntriesAfterThreeTries(): Promise<void> {
  const service = new ScriptedService();
  const codes = await rejection(new HttpsLoginSession(ORIGIN, service.send).acquire(terminalFor("", "has space", "x".repeat(65))));
  assert(codes instanceof TooManyInvalidEntries, "Three invalid user codes end the login.");
  const passwords = await rejection(new HttpsLoginSession(ORIGIN, service.send).acquire(terminalFor("admin-1", "", "", "")));
  assert(passwords instanceof TooManyInvalidEntries, "Three empty passwords end the login.");
  assert(service.requests.length === 0, "No network request was made.");
  const aborted = await rejection(new HttpsLoginSession(ORIGIN, service.send).acquire(new FakeTerminal([ABORT])));
  assert(aborted instanceof Error && aborted.name === "TerminalAbort", "Abort passes through.");
  passed("loginRefusesInvalidEntriesAfterThreeTries");
}

function loginUrlMustBeHttpsOnLoopback(): void {
  const accepted: Array<[string, string]> = [
    ["https://localhost", "https://localhost"],
    ["https://127.0.0.1:8443/", "https://127.0.0.1:8443"],
    ["https://[::1]", "https://[::1]"]
  ];
  for (const [value, origin] of accepted) assert(parseLoopbackLoginUrl(value) === origin, `Accepted: ${value}`);
  const refused = [
    "http://localhost",
    "https://example.com",
    "https://localhost.evil.com",
    "https://user:pw@localhost",
    "https://localhost/x",
    "https://localhost/?a=1",
    "localhost",
    "",
    undefined,
    "https://0.0.0.0",
    "https://127.0.0.2"
  ];
  for (const value of refused) assert(parseLoopbackLoginUrl(value) === undefined, `Refused: ${String(value)}`);
  passed("loginUrlMustBeHttpsOnLoopback");
}

async function requesterVerifiesCertificatesOverRealTls(): Promise<void> {
  const pki = createTestPki();
  const seen: string[] = [];
  const server = https.createServer({ key: pki.serverKeyPem, cert: pki.serverCertPem }, (request, response) => {
    seen.push(`${request.method} ${request.url} ${request.headers.origin ?? ""} ${request.headers["content-length"] ?? "-"}`);
    response.writeHead(204, { "Set-Cookie": [`__Host-platform_csrf=${CSRF_ONE}; Secure`] });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const trusted = createHttpsRequester({ origin, caPem: pki.caPem });
    const response = await trusted({ method: "GET", path: "/v1/auth/csrf", headers: { Origin: origin } });
    assert(response.status === 204 && response.setCookie[0]?.startsWith("__Host-platform_csrf=") === true, "A trusted certificate works.");
    assert(seen.length === 1 && seen[0] === `GET /v1/auth/csrf ${origin} -`, "The request reached the server.");
    const posted = await trusted({ method: "POST", path: "/v1/auth/login", headers: { Origin: origin }, body: "{\"a\":\"\u00e9\"}" });
    assert(posted.status === 204 && seen[1] === `POST /v1/auth/login ${origin} 10`, `An explicit byte length is sent: ${seen[1]}`);
    const other = createHttpsRequester({ origin, caPem: pki.unknownCaPem });
    const untrustedCa = await rejection(other({ method: "GET", path: "/", headers: {} }));
    assert(untrustedCa instanceof LoginServiceError && untrustedCa.kind === "TLS", "A certificate from another CA is rejected as TLS.");
    const noCa = await rejection(createHttpsRequester({ origin })({ method: "GET", path: "/", headers: {} }));
    assert(noCa instanceof LoginServiceError && noCa.kind === "TLS", "Without the CA file the self-made certificate is rejected.");
    assert(seen.slice().length === 2, "No rejected request reached a handler.");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    pki.cleanup();
  }
  const closed = await rejection(createHttpsRequester({ origin: "https://127.0.0.1:1" })({ method: "GET", path: "/", headers: {} }));
  assert(closed instanceof LoginServiceError && closed.kind === "UNREACHABLE", "A closed port is UNREACHABLE.");
  passed("requesterVerifiesCertificatesOverRealTls");
}

function requesterSourceNeverDisablesVerification(): void {
  const source = fs.readFileSync(path.join(__dirname, "../../../apps/market-data/src/tools/clear-halt-session.ts"), "utf8");
  assert(source.includes("rejectUnauthorized: true") && !/rejectUnauthorized\s*:\s*false/.test(source), "Verification stays on.");
  assert(!source.includes("NODE_TLS_REJECT_UNAUTHORIZED"), "No environment override.");
  passed("requesterSourceNeverDisablesVerification");
}

let finished = false;

process.on("exit", () => {
  if (!finished) {
    console.error("clear-halt-session did not finish.");
    process.exitCode = 1;
  }
});

async function loginSendsThePasswordVerbatim(): Promise<void> {
  const service = new ScriptedService();
  const session = new HttpsLoginSession(ORIGIN, service.send);
  const spaced = "  two spaces around  ";
  await session.acquire(terminalFor("admin-1", spaced));
  const login = service.requests.find((request) => request.path === "/v1/auth/login");
  const body: unknown = JSON.parse(login?.body ?? "null");
  assert(
    typeof body === "object" && body !== null && (body as { password?: string }).password === spaced,
    "The password is sent exactly as typed, with no trimming."
  );
  passed("loginSendsThePasswordVerbatim");
}

async function main(): Promise<void> {
  await loginSendsTheDocumentedRequestsAndReturnsTheSession();
  await loginIsAttemptedExactlyOnce();
  await loginMapsStatusesAndTransportFailuresToConstantKinds();
  await loginRejectsMalformedCookies();
  await logoutRevokesWithTheSessionAndTheLatestCsrf();
  await loginRefusesInvalidEntriesAfterThreeTries();
  await loginSendsThePasswordVerbatim();
  loginUrlMustBeHttpsOnLoopback();
  await requesterVerifiesCertificatesOverRealTls();
  requesterSourceNeverDisablesVerification();
}

main()
  .then(() => {
    finished = true;
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
