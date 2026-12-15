import * as https from "node:https";
import { TooManyInvalidEntries, type OperatorTerminal } from "./clear-halt-terminal";

export type LoginFailureKind = "UNREACHABLE" | "TLS" | "REFUSED" | "REQUEST_REJECTED" | "RATE_LIMITED" | "FAILED";

export class LoginServiceError extends Error {
  public constructor(public readonly kind: LoginFailureKind) {
    super("Login service failure.");
    this.name = "LoginServiceError";
  }
}

export interface SessionCredentials {
  readonly sessionId: string;
  readonly sessionSecret: string;
}

export interface SessionProvider {
  check(): Promise<void>;
  acquire(terminal: OperatorTerminal): Promise<SessionCredentials>;
  release(): Promise<boolean>;
}

export interface HttpRequest {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface HttpResponse {
  readonly status: number;
  readonly setCookie: readonly string[];
}

export type HttpRequester = (request: HttpRequest) => Promise<HttpResponse>;

const SESSION_COOKIE = "__Host-platform_session";
const CSRF_COOKIE = "__Host-platform_csrf";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TLS_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "HOSTNAME_MISMATCH"
]);
const UNREACHABLE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH"]);
const REQUEST_TIMEOUT_MS = 15_000;

export function parseLoopbackLoginUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    const plain = url.pathname === "/" && url.search === "" && url.hash === "";
    if (url.protocol !== "https:" || !plain || url.username !== "" || url.password !== "") return undefined;
    return LOOPBACK_HOSTS.has(url.hostname) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function codeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function toLoginError(error: unknown): LoginServiceError {
  if (error instanceof LoginServiceError) return error;
  const code = codeOf(error);
  if (code !== undefined && TLS_CODES.has(code)) return new LoginServiceError("TLS");
  if (code !== undefined && UNREACHABLE_CODES.has(code)) return new LoginServiceError("UNREACHABLE");
  return new LoginServiceError("FAILED");
}

export function createHttpsRequester(options: { readonly origin: string; readonly caPem?: string | Buffer }): HttpRequester {
  const url = new URL(options.origin);
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  return (request) =>
    new Promise<HttpResponse>((resolve, reject) => {
      const outgoing = https.request(
        {
          host,
          port: url.port === "" ? 443 : Number(url.port),
          method: request.method,
          path: request.path,
          headers: request.body === undefined
            ? request.headers
            : { ...request.headers, "Content-Length": String(Buffer.byteLength(request.body)) },
          rejectUnauthorized: true,
          timeout: REQUEST_TIMEOUT_MS,
          ...(options.caPem === undefined ? {} : { ca: options.caPem })
        },
        (response) => {
          response.on("error", (error) => reject(toLoginError(error)));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, setCookie: response.headers["set-cookie"] ?? [] }));
          response.resume();
        }
      );
      outgoing.on("timeout", () => outgoing.destroy(new LoginServiceError("UNREACHABLE")));
      outgoing.on("error", (error) => reject(toLoginError(error)));
      if (request.body !== undefined) outgoing.write(request.body);
      outgoing.end();
    });
}

function cookieValue(setCookie: readonly string[], name: string): string | undefined {
  for (const header of setCookie) {
    const pair = header.split(";", 1)[0] ?? "";
    const index = pair.indexOf("=");
    if (index > 0 && pair.slice(0, index).trim() === name) return pair.slice(index + 1).trim();
  }
  return undefined;
}

function failureForStatus(status: number): LoginServiceError {
  if (status === 401) return new LoginServiceError("REFUSED");
  if (status === 403) return new LoginServiceError("REQUEST_REJECTED");
  if (status === 429) return new LoginServiceError("RATE_LIMITED");
  return new LoginServiceError("FAILED");
}

const CSRF_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SESSION_PATTERN = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/i;
const USER_CODE_PATTERN = /^[\u0021-\u007e]{1,64}$/;
const MAX_TRIES = 3;

export class HttpsLoginSession implements SessionProvider {
  private held: { readonly credentials: SessionCredentials; csrf: string } | undefined;
  private attempted = false;

  public constructor(
    private readonly origin: string,
    private readonly send: HttpRequester
  ) {}

  public async check(): Promise<void> {
    await this.fetchCsrf();
  }

  public async acquire(terminal: OperatorTerminal): Promise<SessionCredentials> {
    if (this.attempted) throw new LoginServiceError("FAILED");
    this.attempted = true;
    const userCode = await this.askUserCode(terminal);
    const password = await this.askPassword(terminal);
    const csrf = await this.fetchCsrf();
    const response = await this.call({
      method: "POST",
      path: "/v1/auth/login",
      headers: {
        Origin: this.origin,
        "Content-Type": "application/json; charset=utf-8",
        "X-CSRF-Token": csrf,
        Cookie: `${CSRF_COOKIE}=${csrf}`
      },
      body: JSON.stringify({ userCode, password })
    });
    if (response.status !== 204) throw failureForStatus(response.status);
    const match = SESSION_PATTERN.exec(cookieValue(response.setCookie, SESSION_COOKIE) ?? "");
    if (match === null) throw new LoginServiceError("FAILED");
    const credentials = { sessionId: (match[1] ?? "").toLowerCase(), sessionSecret: match[2] ?? "" };
    const nextCsrf = cookieValue(response.setCookie, CSRF_COOKIE);
    this.held = { credentials, csrf: nextCsrf !== undefined && CSRF_PATTERN.test(nextCsrf) ? nextCsrf : csrf };
    return credentials;
  }

  public async release(): Promise<boolean> {
    const held = this.held;
    if (held === undefined) return true;
    this.held = undefined;
    try {
      const response = await this.call({
        method: "POST",
        path: "/v1/auth/logout",
        headers: {
          Origin: this.origin,
          "Content-Type": "application/json; charset=utf-8",
          "X-CSRF-Token": held.csrf,
          Cookie: `${SESSION_COOKIE}=${held.credentials.sessionId}.${held.credentials.sessionSecret}; ${CSRF_COOKIE}=${held.csrf}`
        },
        body: "{}"
      });
      return response.status === 204;
    } catch {
      return false;
    }
  }

  private async fetchCsrf(): Promise<string> {
    const response = await this.call({ method: "GET", path: "/v1/auth/csrf", headers: { Origin: this.origin } });
    if (response.status !== 204) throw failureForStatus(response.status);
    const token = cookieValue(response.setCookie, CSRF_COOKIE);
    if (token === undefined || !CSRF_PATTERN.test(token)) throw new LoginServiceError("FAILED");
    return token;
  }

  private async call(request: HttpRequest): Promise<HttpResponse> {
    try {
      return await this.send(request);
    } catch (error) {
      throw toLoginError(error);
    }
  }

  private async askUserCode(terminal: OperatorTerminal): Promise<string> {
    for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
      const entry = (await terminal.readLine("SUPER_ADMIN user code: ", { maxLength: 128 })).trim();
      if (USER_CODE_PATTERN.test(entry)) return entry;
    }
    throw new TooManyInvalidEntries();
  }

  private async askPassword(terminal: OperatorTerminal): Promise<string> {
    for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
      const entry = await terminal.readSecret("SUPER_ADMIN password: ", { maxLength: 1024 });
      if (entry.length >= 1 && entry.length <= 1024) return entry;
    }
    throw new TooManyInvalidEntries();
  }
}
