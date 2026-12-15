import * as http from "node:http";
import * as path from "node:path";
import { createHttpApiServer } from "../../apps/api/src/http";
import { createTestPasswordHasher } from "../../apps/api/src/auth";
import {
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_REFUSED,
  MESSAGES,
  runClearHalt,
  type ClearRequest,
  type HaltDatabase,
  type ListedHalt
} from "../../apps/market-data/src/tools/clear-halt-core";
import { createOperatorDatabase } from "../../apps/market-data/src/tools/clear-halt-database";
import { HttpsLoginSession, type HttpRequester } from "../../apps/market-data/src/tools/clear-halt-session";
import {
  clearMarketDataHalt,
  createDatabaseClient,
  listOpenMarketDataHalts,
  openMarketDataHalt,
  runPendingMigrations,
  sql,
  type DatabaseClient,
  type DatabaseEnvironment,
  type KyselyDatabase
} from "../../packages/database/src";
import { ABORT, DEFAULT_ENVIRONMENT, FakeSession, FakeTerminal } from "../unit/support/clear-halt-fakes";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function assertDisposableDatabase(url: string | undefined): void {
  const name = url === undefined ? "" : decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  if (!/test/i.test(name)) {
    throw new Error("TEST_DATABASE_URL must name a database whose name contains 'test'; this suite drops schema platform.");
  }
}

function environment(): DatabaseEnvironment {
  if (process.env.TEST_DATABASE_URL === undefined) throw new Error("TEST_DATABASE_URL is required.");
  return { TEST_DATABASE_URL: process.env.TEST_DATABASE_URL, DATABASE_SSL_MODE: process.env.DATABASE_SSL_MODE };
}

const PASSWORD = "integration-password";
const SKIPPED = "theRealAdapterWorksWithADedicatedLoginRole SKIPPED (the real login path was NOT exercised)";

interface Fixture {
  readonly providerId: string;
  readonly instrumentId: string;
  readonly userId: string;
  readonly userCode: string;
  readonly sessionId: string;
  readonly secret: string;
}

async function sessionFor(client: DatabaseClient, label: string, role: "SUPER_ADMIN" | "ADMIN" | null, roleEnabled: boolean) {
  const code = `${label}-${Math.random().toString(36).slice(2, 10)}`;
  const user = await sql<{ id: string }>`insert into platform.users(user_code,enabled) values (${code},true) returning
      id`.execute(client.database);
  const userId = user.rows[0]!.id;
  const hash = await createTestPasswordHasher().hash(PASSWORD);
  await sql`insert into platform.password_credentials(user_id,password_hash,credential_version)
      values (${userId},${hash},1)`.execute(client.database);
  if (role === "ADMIN") {
    const account = await sql<{ id: string }>`insert into platform.accounts(user_id,account_code,enabled)
        values (${userId},${`${code}-account`},true)
        returning id`.execute(client.database);
    await sql`insert into platform.account_role_assignments(user_id,account_id,role,enabled)
        values (${userId},${account.rows[0]!.id},'ADMIN',${roleEnabled})`.execute(client.database);
  }
  if (role === "SUPER_ADMIN" && roleEnabled) {
    await sql`insert into platform.account_role_assignments(user_id,account_id,role,enabled)
        values (${userId},null,'SUPER_ADMIN',true)`.execute(client.database);
  }
  if (role === "SUPER_ADMIN" && !roleEnabled) {
    await sql`insert into platform.account_role_assignments(user_id,account_id,role,enabled,revoked_at,revoked_by_user_id,revocation_reason)
        values (${userId},null,'SUPER_ADMIN',false,clock_timestamp(),${userId},'test disabled role')`.execute(client.database);
  }
  const secret = `${label}-session-secret-sufficiently-long-${code}`.slice(0, 43).padEnd(43, "x").replace(/[^A-Za-z0-9_-]/g, "x");
  const session = await sql<{ id: string }>`select platform.create_auth_session(${userId},${secret},1,clock_timestamp()+interval
      '30 minutes',clock_timestamp()+interval '8 hours') id`.execute(client.database);
  return { userId, userCode: code, sessionId: session.rows[0]!.id, secret };
}

async function fixture(client: DatabaseClient, suffix: string): Promise<Fixture> {
  const market = await sql<{ id: string }>`insert into platform.markets(market_code,enabled) values (${`ct-market-${suffix}`},true)
      returning id`.execute(client.database);
  const provider = await sql<{ id: string }>`insert into platform.providers(provider_code,enabled) values (${`ct-provider-${suffix}`},true)
      returning id`.execute(client.database);
  const instrument = await sql<{ id: string }>`insert into platform.instruments(
      market_id,instrument_code,enabled,price_increment,size_increment)
      values (${market.rows[0]!.id},${`ct-instrument-${suffix}`},true,'0.01','0.00000001') returning id`.execute(client.database);
  await sql`insert into platform.provider_instrument_symbols(provider_id,instrument_id,provider_symbol,enabled) values
      (${provider.rows[0]!.id},${instrument.rows[0]!.id},'SYNTH-USD',true)`.execute(client.database);
  await sql`insert into platform.market_data_policies(instrument_id,enabled,max_ingestion_age_ms,max_event_age_ms,max_future_skew_ms)
      values (${instrument.rows[0]!.id},true,600000,600000,60000)`.execute(client.database);
  const admin = await sessionFor(client, `ct-admin-${suffix}`, "SUPER_ADMIN", true);
  return { providerId: provider.rows[0]!.id, instrumentId: instrument.rows[0]!.id, ...admin };
}

async function openHalt(client: DatabaseClient, data: Fixture, reason: "PRICE_JUMP" | "LOCKED_OR_CROSSED", trade: string): Promise<string> {
  const price = reason === "PRICE_JUMP";
  return openMarketDataHalt(client.database, {
    providerId: data.providerId,
    instrumentId: data.instrumentId,
    reasonCode: reason,
    eventAtUs: "1760698800123456",
    tradeId: trade,
    providerSequence: trade,
    candidatePrice: price ? "125.5" : null,
    candidateSize: price ? "1" : null,
    referencePrice: price ? "100" : null
  });
}

async function inOperatorRole<T>(client: DatabaseClient, role: string, action: (database: KyselyDatabase) => Promise<T>): Promise<T> {
  return client.database.transaction().execute(async (transaction) => {
    await sql`select set_config('role', ${role}, true)`.execute(transaction);
    return action(transaction);
  });
}

function lockedHalt(haltId: string, data: Fixture): ListedHalt {
  return {
    haltId,
    instrumentId: data.instrumentId,
    reasonCode: "LOCKED_OR_CROSSED",
    candidatePrice: null,
    referencePrice: null,
    openedAt: new Date()
  };
}

function roleDatabase(
  client: DatabaseClient,
  data: Fixture,
  role = "platform_market_data_operator",
  stale?: Partial<ListedHalt>
): HaltDatabase {
  return {
    roleFacts: async () => ({ currentUser: "operator_login", superuser: false, memberships: ["platform_market_data_operator"] }),
    listOpenHalts: async () => {
      const halts = await inOperatorRole(client, role, (database) => listOpenMarketDataHalts(database));
      return halts
        .filter((halt) => halt.instrumentId === data.instrumentId)
        .map((halt) => ({ ...halt, ...stale }));
    },
    clearHalt: (request: ClearRequest) =>
      inOperatorRole(client, role, (database) => clearMarketDataHalt(database, request)),
    close: async () => undefined
  };
}

interface Outcome {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly terminal: string;
  readonly session: FakeSession;
}

async function runTool(
  database: HaltDatabase,
  answers: Array<string | typeof ABORT>,
  credentials?: { sessionId: string; secret: string },
  session = new FakeSession()
): Promise<Outcome> {
  if (credentials !== undefined) session.credentials = { sessionId: credentials.sessionId, sessionSecret: credentials.secret };
  const terminal = new FakeTerminal(answers);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runClearHalt({
    mode: "clear",
    argv: ["node", "clear-halt.js"],
    environment: DEFAULT_ENVIRONMENT,
    openTerminal: () => terminal,
    openDatabase: () => database,
    createSession: () => session,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    now: () => new Date(),
    setCallInFlight: () => undefined
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), terminal: terminal.written.join(""), session };
}

async function resolutionCount(client: DatabaseClient, haltId: string): Promise<string | undefined> {
  const row = await sql<{ count: string }>`select count(*)::text count from platform.market_data_halt_resolutions where
      halt_id=${haltId}`.execute(client.database);
  return row.rows[0]?.count;
}

async function priceJumpClearThroughTheTool(client: DatabaseClient, data: Fixture): Promise<void> {
  const haltId = await openHalt(client, data, "PRICE_JUMP", "700");
  const outcome = await runTool(roleDatabase(client, data), [haltId, "125.5", "reviewed against the exchange", "yes"], data);
  assert(outcome.code === EXIT_OK, `The clear must succeed: ${outcome.stderr}`);
  const printed = JSON.parse(outcome.stdout) as Record<string, string | null>;
  assert(
    JSON.stringify(Object.keys(printed)) === JSON.stringify(["cleared_halt_id", "resolution_id", "instrument_id", "reset_expires_at"]),
    "Four keys."
  );
  assert(printed.cleared_halt_id === haltId && printed.instrument_id === data.instrumentId, "IDs are printed.");
  const row = await sql<{ resolutions: string; audit: string; state: string; expires: Date; confirmed: string }>`
    select (select count(*)::text from platform.market_data_halt_resolutions where halt_id=${haltId}) resolutions,
      (select count(*)::text from platform.audit_events
        where event_type='market_data_halt_cleared'
        and metadata->>'halt_id'=${haltId}) audit,
      (select base_availability from platform.market_data_instrument_state where instrument_id=${data.instrumentId}) state,
      (select expires_at from platform.market_data_jump_resets where instrument_id=${data.instrumentId}
        order by created_at desc limit 1) expires,
      (select confirmed_candidate_price::text from platform.market_data_jump_resets where instrument_id=${data.instrumentId}
        order by created_at desc limit 1) confirmed
  `.execute(client.database);
  const facts = row.rows[0];
  assert(
    facts?.resolutions === "1" && facts.audit === "1" && facts.state === "UNAVAILABLE_REBASELINING",
    "Resolution, audit and rebaseline."
  );
  assert(
    new Date(printed.reset_expires_at ?? "").getTime() === new Date(facts.expires).getTime(),
    "The printed expiry equals the stored expiry."
  );
  assert(Number(facts.confirmed) === 125.5, "The reset holds the confirmed candidate.");
  assert(!(outcome.stdout + outcome.stderr).includes(data.secret), "The secret is not in stdout or stderr.");
  assert(
    !outcome.stdout.includes("125.5") && !outcome.stderr.includes("125.5") && outcome.terminal.includes("125.5"),
    "Prices stay on the terminal."
  );
  assert(outcome.session.released === 1, "The session was released.");
}

async function nonPriceJumpHaltClearsWithoutAPrice(client: DatabaseClient, data: Fixture): Promise<void> {
  const haltId = await openHalt(client, data, "LOCKED_OR_CROSSED", "710");
  const outcome = await runTool(roleDatabase(client, data), [haltId, "operator review", "yes"], data);
  assert(outcome.code === EXIT_OK, `A non-price halt clears: ${outcome.stderr}`);
  assert((JSON.parse(outcome.stdout) as { reset_expires_at: unknown }).reset_expires_at === null, "No reset expiry.");
  assert((await resolutionCount(client, haltId)) === "1", "One resolution.");
}

async function aNonSuperAdminSessionIsRefused(client: DatabaseClient, data: Fixture): Promise<void> {
  const haltId = await openHalt(client, data, "PRICE_JUMP", "720");
  const others = [
    ["no-role", null, false],
    ["admin", "ADMIN", true],
    ["disabled-super-admin", "SUPER_ADMIN", false]
  ] as const;
  for (const [label, role, enabled] of others) {
    const other = await sessionFor(client, `ct-${label}`, role, enabled);
    const outcome = await runTool(roleDatabase(client, data), [haltId, "125.5", "not authorised", "yes"], other);
    assert(outcome.code === EXIT_REFUSED && outcome.stderr === `${MESSAGES.notAuthorised}\n`, `${label}: ${outcome.code}
        ${outcome.stderr}`);
    assert((await resolutionCount(client, haltId)) === "0", `${label} wrote no resolution.`);
    assert(!(outcome.stdout + outcome.stderr + outcome.terminal).includes(other.secret), `${label}: no secret in any output.`);
  }
}

async function aWrongTypedPriceIsRefused(client: DatabaseClient, data: Fixture): Promise<void> {
  const haltId = await openHalt(client, data, "PRICE_JUMP", "730");
  const local = await runTool(roleDatabase(client, data), [haltId, "124", "124", "124"], data);
  assert(local.code === EXIT_FAILURE && local.session.acquired === 0, "The local check stops a wrong price before any session.");
  const stale = roleDatabase(client, data, undefined, { candidatePrice: "124.000000000000000000" });
  const viaDatabase = await runTool(stale, [haltId, "124", "r", "yes"], data);
  assert(viaDatabase.code === EXIT_REFUSED && viaDatabase.stderr === `${MESSAGES.priceRefused}\n`, `The function refuses:
      ${viaDatabase.stderr}`);
  assert((await resolutionCount(client, haltId)) === "0", "No resolution after a wrong typed price.");
}

async function badSessionsAreRefused(client: DatabaseClient, data: Fixture): Promise<void> {
  const haltId = await openHalt(client, data, "LOCKED_OR_CROSSED", "740");
  const wrong = await runTool(roleDatabase(client, data), [haltId, "r", "yes"], { sessionId: data.sessionId, secret: "w".repeat(43) });
  assert(wrong.code === EXIT_REFUSED && wrong.stderr === `${MESSAGES.sessionNotAccepted}\n`, "A wrong secret is refused.");
  const expired = await sessionFor(client, "ct-expired", "SUPER_ADMIN", true);
  await sql`update platform.auth_sessions set idle_expires_at = issued_at,
      absolute_expires_at = issued_at where id=${expired.sessionId}`.execute(client.database);
  const late = await runTool(roleDatabase(client, data), [haltId, "r", "yes"], expired);
  assert(late.code === EXIT_REFUSED && late.stderr === `${MESSAGES.sessionNotAccepted}\n`, "An expired session is refused.");
  const revoked = await sessionFor(client, "ct-revoked", "SUPER_ADMIN", true);
  await sql`select platform.revoke_auth_session(${revoked.sessionId},'integration test')`.execute(client.database);
  const gone = await runTool(roleDatabase(client, data), [haltId, "r", "yes"], revoked);
  assert(gone.code === EXIT_REFUSED && gone.stderr === `${MESSAGES.sessionNotAccepted}\n`, "A revoked session is refused.");
  assert((await resolutionCount(client, haltId)) === "0", "No resolution after bad sessions.");
}

async function anAlreadyResolvedHaltIsRefused(client: DatabaseClient, data: Fixture): Promise<void> {
  const haltId = await openHalt(client, data, "LOCKED_OR_CROSSED", "750");
  await clearMarketDataHalt(client.database, {
    sessionId: data.sessionId,
    sessionSecret: data.secret,
    haltId,
    instrumentId: data.instrumentId,
    resolutionReason: "first",
    typedCandidatePrice: null
  });
  const gone = await runTool(roleDatabase(client, data), [haltId, haltId, haltId], data);
  assert(gone.code === EXIT_OK && gone.terminal.includes(MESSAGES.noHalts), "A resolved halt is no longer listed.");
  const stale = roleDatabase(client, data);
  const raced: HaltDatabase = { ...stale, listOpenHalts: async () => [lockedHalt(haltId, data)] };
  const outcome = await runTool(raced, [haltId, "again", "yes"], data);
  assert(outcome.code === EXIT_REFUSED && outcome.stderr === `${MESSAGES.haltUnavailable}\n`, `A second clear is refused:
      ${outcome.stderr}`);
}

async function theWriterRoleCannotClear(client: DatabaseClient, data: Fixture): Promise<void> {
  const haltId = await openHalt(client, data, "LOCKED_OR_CROSSED", "760");
  const writer = roleDatabase(client, data);
  const raced: HaltDatabase = {
    ...writer,
    listOpenHalts: async () => [lockedHalt(haltId, data)],
    clearHalt: (request) => inOperatorRole(client, "platform_market_data", (database) => clearMarketDataHalt(database, request))
  };
  const outcome = await runTool(raced, [haltId, "writer try", "yes"], data);
  assert(outcome.code === EXIT_REFUSED && outcome.stderr === `${MESSAGES.notAuthorised}\n`, `The writer role is refused:
      ${outcome.stderr}`);
  assert((await resolutionCount(client, haltId)) === "0", "No resolution through the writer role.");
}

function loopbackRequester(port: number, counter: { logins: number }): HttpRequester {
  return (request) =>
    new Promise((resolve, reject) => {
      if (request.path === "/v1/auth/login") counter.logins += 1;
      const options = { host: "127.0.0.1", port, method: request.method, path: request.path, headers: request.headers };
      const outgoing = http.request(options, (response) => {
        response.on("end", () => resolve({ status: response.statusCode ?? 0, setCookie: response.headers["set-cookie"] ?? [] }));
        response.resume();
      });
      outgoing.on("error", reject);
      if (request.body !== undefined) outgoing.write(request.body);
      outgoing.end();
    });
}

async function httpLoginClearAndLogoutAgainstTheRealApi(client: DatabaseClient, data: Fixture): Promise<void> {
  const api = createHttpApiServer({
    database: client.database,
    allowedOrigins: new Set(["https://localhost"]),
    passwordHasher: createTestPasswordHasher()
  });
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const port = (api.server.address() as { port: number }).port;
  try {
    const haltId = await openHalt(client, data, "PRICE_JUMP", "770");
    const counter = { logins: 0 };
    const real = new HttpsLoginSession("https://localhost", loopbackRequester(port, counter));
    const typed = [haltId, "125.5", "reviewed", "yes", data.userCode, PASSWORD];
    const outcome = await runTool(roleDatabase(client, data), typed, undefined, real as unknown as FakeSession);
    assert(outcome.code === EXIT_OK, `Login, clear and logout against the real API: ${outcome.stderr}`);
    assert(counter.logins === 1, "Exactly one login request.");
    const revoked = await sql<{ revoked: boolean }>`select exists(select 1 from platform.auth_sessions where user_id=${data.userId}
        and revoked_at is not null and id <> ${data.sessionId}) revoked`.execute(client.database);
    assert(revoked.rows[0]?.revoked === true, "The logout revoked the session the tool created.");
    assert(!(outcome.stdout + outcome.stderr + outcome.terminal).includes(PASSWORD), "The password is not in any output.");
    const otherHalt = await openHalt(client, data, "LOCKED_OR_CROSSED", "771");
    const failing = { logins: 0 };
    const bad = new HttpsLoginSession("https://localhost", loopbackRequester(port, failing));
    const wrong = [otherHalt, "r", "yes", data.userCode, "wrong-password"];
    const refused = await runTool(roleDatabase(client, data), wrong, undefined, bad as unknown as FakeSession);
    assert(
      refused.code === EXIT_REFUSED && refused.stderr === `${MESSAGES.loginRefused}\n` && failing.logins === 1,
      "A wrong password: one attempt, refused."
    );
    assert((await resolutionCount(client, otherHalt)) === "0", "No clear after a refused login.");
  } finally {
    await api.close();
  }
}

async function theRealAdapterWorksWithADedicatedLoginRole(client: DatabaseClient, data: Fixture, nonce: string): Promise<void> {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "");
  const login = `ct_login_${nonce}`.slice(0, 40);
  const password = `pw${nonce}${Date.now()}`;
  try {
    await sql.raw(`create role ${login} login password '${password}'`).execute(client.database);
    await sql.raw(`grant platform_market_data_operator to ${login}`).execute(client.database);
  } catch {
    console.log(`${SKIPPED}: the test role may not create roles.`);
    return;
  }
  try {
    url.username = login;
    url.password = password;
    const database = createOperatorDatabase({
      runtimeMode: "test",
      environment: {
        TEST_DATABASE_URL: url.toString(),
        DATABASE_SSL_MODE: process.env.DATABASE_SSL_MODE ?? "disable",
        DATABASE_POOL_MAX: "1"
      }
    });
    try {
      const facts = await database.roleFacts();
      assert(facts.currentUser === login && !facts.superuser, "The login is not a superuser.");
      assert(
        facts.memberships.length === 1 && facts.memberships[0] === "platform_market_data_operator",
        "It belongs only to the operator role."
      );
      const haltId = await openHalt(client, data, "LOCKED_OR_CROSSED", "780");
      const listed = (await database.listOpenHalts()).filter((halt) => halt.haltId === haltId);
      assert(listed.length === 1, "The real adapter lists the halt.");
      const result = await database.clearHalt({
        sessionId: data.sessionId,
        sessionSecret: data.secret,
        haltId,
        instrumentId: data.instrumentId,
        resolutionReason: "real login",
        typedCandidatePrice: null
      });
      assert(
        result.instrumentId === data.instrumentId && (await resolutionCount(client, haltId)) === "1",
        "The real adapter clears the halt."
      );
    } finally {
      await database.close();
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "28000" || code === "28P01") {
      console.log(`${SKIPPED}: pg_hba does not allow password login for the new role.`);
    } else {
      throw error;
    }
  } finally {
    await sql.raw(`drop owned by ${login}`).execute(client.database).catch(() => undefined);
    await sql.raw(`drop role if exists ${login}`).execute(client.database).catch(() => undefined);
  }
}

async function withFixture(
  client: DatabaseClient,
  suffix: string,
  action: (data: Fixture) => Promise<void>
): Promise<void> {
  await action(await fixture(client, suffix));
}

async function run(name: string, action: () => Promise<void>): Promise<void> {
  await action();
  console.log(`${name} passed.`);
}

async function theRealAdapterDetectsSuperusersAndExtraMemberships(client: DatabaseClient, nonce: string): Promise<void> {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "");
  const roles = [
    { name: `ct_super_${nonce}`.slice(0, 40), options: "superuser", grants: [] as string[], superuser: true, memberships: 0 },
    { name: `ct_extra_${nonce}`.slice(0, 40), options: "", grants: ["platform_market_data_operator", "platform_runtime"], superuser: false, memberships: 2 }
  ];
  for (const role of roles) {
    const password = `pw${nonce}${Date.now()}`;
    try {
      await sql.raw(`create role ${role.name} login ${role.options} password '${password}'`).execute(client.database);
      for (const grant of role.grants) await sql.raw(`grant ${grant} to ${role.name}`).execute(client.database);
    } catch {
      console.log(`theRealAdapterDetectsSuperusersAndExtraMemberships SKIPPED for ${role.name}: the test role may not create it.`);
      await sql.raw(`drop role if exists ${role.name}`).execute(client.database).catch(() => undefined);
      continue;
    }
    try {
      const login = new URL(url.toString());
      login.username = role.name;
      login.password = password;
      const database = createOperatorDatabase({
        runtimeMode: "test",
        environment: { TEST_DATABASE_URL: login.toString(), DATABASE_SSL_MODE: process.env.DATABASE_SSL_MODE ?? "disable", DATABASE_POOL_MAX: "1" }
      });
      try {
        const facts = await database.roleFacts();
        assert(facts.currentUser === role.name, "The adapter reports the connected login.");
        assert(facts.superuser === role.superuser, `The adapter reports superuser=${String(role.superuser)} for ${role.name}.`);
        assert(facts.memberships.length === role.memberships, `The adapter reports ${String(role.memberships)} memberships for ${role.name}.`);
      } finally {
        await database.close();
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "28000" || code === "28P01") {
        console.log(`theRealAdapterDetectsSuperusersAndExtraMemberships SKIPPED for ${role.name}: pg_hba does not allow password login.`);
      } else {
        throw error;
      }
    } finally {
      await sql.raw(`drop owned by ${role.name}`).execute(client.database).catch(() => undefined);
      await sql.raw(`drop role if exists ${role.name}`).execute(client.database).catch(() => undefined);
    }
  }
}

async function main(): Promise<void> {
  assertDisposableDatabase(process.env.TEST_DATABASE_URL);
  const client = createDatabaseClient({ runtimeMode: "test", environment: environment() });
  const nonce = `${process.pid}${Date.now()}`;
  try {
    await sql`drop schema if exists platform cascade`.execute(client.database);
    await runPendingMigrations(client, {
      migrationFolder: path.join(__dirname, "../../packages/database/src/migrations"),
      migrationTableName: `clear_tool_${nonce}`,
      migrationLockTableName: `clear_tool_lock_${nonce}`
    });
    await run("priceJumpClearThroughTheTool", () => withFixture(client, `${nonce}a`, (data) => priceJumpClearThroughTheTool(client, data)));
    await run("nonPriceJumpHaltClearsWithoutAPrice", () =>
      withFixture(client, `${nonce}b`, (data) =>
        nonPriceJumpHaltClearsWithoutAPrice(client, data)
      )
    );
    await run("aNonSuperAdminSessionIsRefused", () =>
      withFixture(client, `${nonce}c`, (data) =>
        aNonSuperAdminSessionIsRefused(client, data)
      )
    );
    await run("aWrongTypedPriceIsRefused", () => withFixture(client, `${nonce}d`, (data) => aWrongTypedPriceIsRefused(client, data)));
    await run("badSessionsAreRefused", () => withFixture(client, `${nonce}e`, (data) => badSessionsAreRefused(client, data)));
    await run("anAlreadyResolvedHaltIsRefused", () =>
      withFixture(client, `${nonce}f`, (data) =>
        anAlreadyResolvedHaltIsRefused(client, data)
      )
    );
    await run("theWriterRoleCannotClear", () => withFixture(client, `${nonce}g`, (data) => theWriterRoleCannotClear(client, data)));
    await run("httpLoginClearAndLogoutAgainstTheRealApi", () =>
      withFixture(client, `${nonce}h`, (data) =>
        httpLoginClearAndLogoutAgainstTheRealApi(client, data)
      )
    );
    await run("theRealAdapterWorksWithADedicatedLoginRole", () =>
      withFixture(client, `${nonce}i`, (data) =>
        theRealAdapterWorksWithADedicatedLoginRole(client, data, nonce)
      )
    );
    await run("theRealAdapterDetectsSuperusersAndExtraMemberships", () => theRealAdapterDetectsSuperusersAndExtraMemberships(client, nonce));
    console.log("Market-data clear-tool integration tests passed.");
  } finally {
    await client.close();
  }
}

void main().catch((error: unknown) => {
  throw error;
});
