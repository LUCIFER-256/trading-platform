import type { AdvisoryLock } from "../../apps/market-data/src/advisory-lock";
import type { WireTransport } from "../../apps/market-data/src/coinbase/ws-client";
import { heartbeatLogEntry, MarketDataEngine, type EngineOptions } from "../../apps/market-data/src/engine";
import { GuardedPersistence, StoppableTransport, TrackingScheduler } from "../../apps/market-data/src/engine-guards";
import type { PersistencePort } from "../../apps/market-data/src/ports";
import { QualityAggregator } from "../../apps/market-data/src/quality-aggregator";
import { TermsGateError } from "../../apps/market-data/src/terms-gate";
import { FakeClock, FakeScheduler } from "./support/market-data-fakes";
import { assert } from "./support/market-data-wire-helpers";

function forbidden(name: string): never {
  throw new Error(`${name} must not be touched before the terms gate passes.`);
}

function touching(name: string): never {
  return new Proxy({}, { get: () => forbidden(name), apply: () => forbidden(name) }) as never;
}

async function unitEngineStartRefusesBeforeAnyDatabaseOrLockUse(): Promise<void> {
  const logs: string[] = [];
  for (const acknowledgement of [undefined, "", "cleared", "ra1_risk_accepted"]) {
    const options: EngineOptions = {
      database: touching("database"),
      lockConnection: touching("lock"),
      catalog: {
        providerLabel: "coinbase",
        providerUuid: "00000000-0000-7000-8000-000000000001",
        instruments: [{ label: "btcusd", symbol: "BTC-USD" }],
      },
      termsAcknowledgement: acknowledgement,
      endpoint: "wss://example.invalid",
      transport: touching("transport"),
      products: touching("products"),
      clock: touching("clock"),
      scheduler: touching("scheduler"),
      prng: touching("prng"),
      abort: () => forbidden("abort"),
      log: (record) => logs.push(record.event),
    };
    let refused = false;
    try {
      await MarketDataEngine.start(options);
    } catch (error) {
      refused = error instanceof TermsGateError;
    }
    assert(refused, `Engine start must refuse acknowledgement ${String(acknowledgement)} with the terms error.`);
  }
  assert(logs.length === 0, "A refused start must log nothing.");
  console.log("unitEngineStartRefusesBeforeAnyDatabaseOrLockUse");
}

function unitHeartbeatLogEntryCarriesOnlySafeFields(): void {
  const entry = heartbeatLogEntry({
    providerId: "provider",
    instrumentId: "btc",
    intervals: 59,
    maxIntervalMs: 1234,
    windowMs: 60100,
    timestampMs: 99,
    correlationId: "c1",
  });
  assert(
    JSON.stringify(entry) ===
      JSON.stringify({
        event: "heartbeat",
        fields: {
          instrumentId: "btc",
          intervals: 59,
          maxIntervalMs: 1234,
          windowMs: 60100,
          correlationId: "c1",
        },
      }),
    "Heartbeat log entry must carry exactly the event name and five safe fields.",
  );
  console.log("unitHeartbeatLogEntryCarriesOnlySafeFields");
}

type EngineConstructor = new (...args: unknown[]) => MarketDataEngine;

async function unitShutdownQuiescesTheSessionBeforeTransportAndPersistenceStop(): Promise<void> {
  const order: string[] = [];
  let quiesced = false;
  const inner: PersistencePort = {
    appendObservation: () => Promise.reject(new Error("unused")),
    openHalt: async () => {
      order.push("persistence.openHalt");
      return "halt";
    },
    transitionState: () => Promise.reject(new Error("unused")),
    appendQualityBucket: () => Promise.reject(new Error("unused")),
  };
  const guarded = new GuardedPersistence(inner);
  const wire: WireTransport = {
    open: () => undefined,
    subscribe: () => undefined,
    close: () => {
      order.push(`wire.close:quiesced=${quiesced}`);
    },
  };
  const session = {
    quiesce: (): void => {
      quiesced = true;
      order.push("quiesce");
      guarded
        .openHalt({
          providerId: "coinbase",
          instrumentId: "btc",
          reasonCode: "LOCKED_OR_CROSSED",
          eventAtUs: null,
          tradeId: null,
          providerSequence: null,
          candidatePrice: null,
          candidateSize: null,
          referencePrice: null,
        })
        .catch(() => undefined);
    },
  };
  const clock = new FakeClock();
  const scheduler = new FakeScheduler(clock);
  const lock = {
    release: async (): Promise<void> => {
      order.push("lock.release");
    },
  } as unknown as AdvisoryLock;
  const options = { log: (record: { event: string }) => order.push(`log:${record.event}`), scheduler } as unknown as EngineOptions;
  const summary = { started: [], skipped: {}, humanHalted: [] };
  const engine = new (MarketDataEngine as unknown as EngineConstructor)(
    options,
    lock,
    new TrackingScheduler(scheduler),
    new StoppableTransport(wire),
    guarded,
    new QualityAggregator(clock),
    summary,
    session,
  );
  await engine.stop();
  assert(
    JSON.stringify(order) ===
      JSON.stringify(["quiesce", "persistence.openHalt", "wire.close:quiesced=true", "lock.release", "log:stopped"]),
    `Shutdown must quiesce the session first, then stop the transport and persistence, then release the lock: ${order.join(",")}`,
  );
  console.log("unitShutdownQuiescesTheSessionBeforeTransportAndPersistenceStop");
}

let finished = false;

process.on("exit", () => {
  if (!finished) {
    console.error("unitEngineStartRefusesBeforeAnyDatabaseOrLockUse did not finish.");
    process.exitCode = 1;
  }
});

unitEngineStartRefusesBeforeAnyDatabaseOrLockUse().then(() => {
  unitHeartbeatLogEntryCarriesOnlySafeFields();
  return unitShutdownQuiescesTheSessionBeforeTransportAndPersistenceStop();
}).then(() => {
  finished = true;
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
