import { it } from "@effect/vitest";
import { Duration, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { afterAll, describe, expect } from "vitest";
import { CreateReservationRequest } from "../domain/Api.ts";
import {
  IdempotencyKey,
  Quantity,
  Sku,
  StockCount,
  TtlSeconds,
} from "../domain/ids.ts";
import { ReservationRepository } from "../repository/ReservationRepository.ts";
import { layerSql } from "../repository/Sql.ts";
import { makeTestDatabase } from "../testing/Database.ts";
import {
  IdempotencyStore,
  layer as idempotencyLayer,
} from "./IdempotencyStore.ts";
import {
  layer as serviceLayer,
  ReservationService,
} from "./ReservationService.ts";

const sku = Schema.decodeUnknownSync(Sku);
const qty = Schema.decodeUnknownSync(Quantity);
const stock = Schema.decodeUnknownSync(StockCount);
const ttl = Schema.decodeUnknownSync(TtlSeconds);
const key = (n: number | string) =>
  Schema.decodeUnknownSync(IdempotencyKey)(`key-${n}`);

const SKU = sku("SKU-1");
const request = (quantity: number, ttlSeconds?: number) =>
  new CreateReservationRequest({
    sku: SKU,
    quantity: qty(quantity),
    ...(ttlSeconds === undefined ? {} : { ttlSeconds: ttl(ttlSeconds) }),
  });

const testDatabase = makeTestDatabase();
afterAll(() => testDatabase.dispose());

/** When true, the next successful `reserve` crashes right after committing its own work. */
let crashAfterReserve = false;

/**
 * Full stack on a fresh database. The repository is wrapped so a test can simulate a crash that
 * happens after stock was claimed but before the idempotency response is stored.
 */
const stack = Layer.unwrap(
  Effect.gen(function* () {
    const context = yield* testDatabase.emptyContext;
    const sqlLayer = Layer.succeedContext(context);
    const realRepository = layerSql.pipe(Layer.provide(sqlLayer));
    const flakyRepository = Layer.effect(ReservationRepository)(
      Effect.gen(function* () {
        const real = yield* ReservationRepository;
        return ReservationRepository.of({
          ...real,
          reserve: (input) =>
            real
              .reserve(input)
              .pipe(
                Effect.tap(() =>
                  crashAfterReserve
                    ? Effect.sync(() => (crashAfterReserve = false)).pipe(
                        Effect.andThen(
                          Effect.die(
                            new Error("simulated crash after reserve"),
                          ),
                        ),
                      )
                    : Effect.void,
                ),
              ),
        });
      }),
    ).pipe(Layer.provide(realRepository));
    const store = idempotencyLayer({ retention: Duration.hours(1) }).pipe(
      Layer.provide(sqlLayer),
    );
    return Layer.mergeAll(
      serviceLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlLayer, flakyRepository, store)),
      ),
      flakyRepository,
      store,
      sqlLayer,
    );
  }),
);

const test = (
  label: string,
  body: (env: {
    readonly service: ReservationService["Service"];
    readonly repo: ReservationRepository["Service"];
    readonly store: IdempotencyStore["Service"];
    readonly sql: SqlClient.SqlClient;
  }) => Effect.Effect<void, unknown>,
) =>
  it.effect(label, () =>
    Effect.gen(function* () {
      crashAfterReserve = false;
      const service = yield* ReservationService;
      const repo = yield* ReservationRepository;
      const store = yield* IdempotencyStore;
      const sql = yield* SqlClient.SqlClient;
      yield* repo.upsertStock(SKU, stock(10));
      yield* body({ service, repo, store, sql });
    }).pipe(Effect.provide(stack)),
  );

const countRows = (
  sql: SqlClient.SqlClient,
  table: "idempotency_keys" | "reservations",
) =>
  sql
    .unsafe(`SELECT count(*)::int AS n FROM ${table}`)
    .pipe(Effect.map((rows) => (rows[0] as { n: number }).n));

describe("ReservationService.create (idempotency)", () => {
  test("a new key reserves stock and applies the default TTL", ({
    service,
    repo,
  }) =>
    Effect.gen(function* () {
      const { outcome, replayed } = yield* service.create(key(1), request(3));
      expect(replayed).toBe(false);
      expect(outcome._tag).toBe("ReservationCreated");
      const item = yield* repo.getStock(SKU);
      expect(item.reserved).toBe(3);
      if (outcome._tag === "ReservationCreated") {
        const reservation = yield* repo.get(outcome.reservationId);
        expect(
          reservation.expiresAt.epochMilliseconds -
            reservation.createdAt.epochMilliseconds,
        ).toBe(900_000);
      }
    }));

  test("the same key and request replays the same reservation without reserving again", ({
    service,
    repo,
    sql,
  }) =>
    Effect.gen(function* () {
      const first = yield* service.create(key(1), request(3));
      const second = yield* service.create(key(1), request(3));
      const third = yield* service.create(key(1), request(3));
      expect([first.replayed, second.replayed, third.replayed]).toEqual([
        false,
        true,
        true,
      ]);
      expect(second.outcome).toEqual(first.outcome);
      expect(third.outcome).toEqual(first.outcome);
      expect((yield* repo.getStock(SKU)).reserved).toBe(3);
      expect(yield* countRows(sql, "reservations")).toBe(1);
    }));

  test("omitting ttlSeconds and sending the default explicitly are the same request", ({
    service,
  }) =>
    Effect.gen(function* () {
      const first = yield* service.create(key(1), request(2));
      const second = yield* service.create(key(1), request(2, 900));
      expect(second.replayed).toBe(true);
      expect(second.outcome).toEqual(first.outcome);
    }));

  test("the same key with a different request fails with IdempotencyKeyReuse and changes nothing", ({
    service,
    repo,
  }) =>
    Effect.gen(function* () {
      yield* service.create(key(1), request(3));
      const error = yield* Effect.flip(service.create(key(1), request(4)));
      expect(error._tag).toBe("IdempotencyKeyReuse");
      expect((yield* repo.getStock(SKU)).reserved).toBe(3);
    }));

  test("business failures are stored and replayed, even after stock becomes available", ({
    service,
    repo,
    sql,
  }) =>
    Effect.gen(function* () {
      const first = yield* service.create(key(1), request(11));
      expect(first.outcome).toMatchObject({
        _tag: "InsufficientStock",
        requested: 11,
        available: 10,
      });

      yield* repo.upsertStock(SKU, stock(100));
      const retry = yield* service.create(key(1), request(11));
      expect(retry.replayed).toBe(true);
      expect(retry.outcome._tag).toBe("InsufficientStock");
      expect((yield* repo.getStock(SKU)).reserved).toBe(0);
      expect(yield* countRows(sql, "reservations")).toBe(0);

      // A fresh key is a new decision and now succeeds.
      const fresh = yield* service.create(key(2), request(11));
      expect(fresh.outcome._tag).toBe("ReservationCreated");
    }));

  test("an unknown SKU is a stored business outcome too", ({ service }) =>
    Effect.gen(function* () {
      const unknown = new CreateReservationRequest({
        sku: sku("NOPE"),
        quantity: qty(1),
      });
      const first = yield* service.create(key(1), unknown);
      const second = yield* service.create(key(1), unknown);
      expect(first.outcome._tag).toBe("SkuNotFound");
      expect(second).toMatchObject({
        replayed: true,
        outcome: { _tag: "SkuNotFound" },
      });
    }));

  test("a crash after reserve rolls back stock, reservation AND key, so the retry runs for real", ({
    service,
    repo,
    sql,
  }) =>
    Effect.gen(function* () {
      crashAfterReserve = true;
      const crashed = yield* Effect.exit(service.create(key(1), request(4)));
      expect(crashed._tag).toBe("Failure");

      expect((yield* repo.getStock(SKU)).reserved).toBe(0);
      expect(yield* countRows(sql, "reservations")).toBe(0);
      expect(yield* countRows(sql, "idempotency_keys")).toBe(0);

      const retry = yield* service.create(key(1), request(4));
      expect(retry.replayed).toBe(false);
      expect(retry.outcome._tag).toBe("ReservationCreated");
      expect((yield* repo.getStock(SKU)).reserved).toBe(4);
    }));

  test("10 concurrent requests with one key create exactly one reservation", ({
    service,
    repo,
    sql,
  }) =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(
        Array.from({ length: 10 }, () => 0),
        () => service.create(key("same"), request(2)),
        { concurrency: "unbounded" },
      );
      const ids = new Set(
        results.map((r) =>
          r.outcome._tag === "ReservationCreated"
            ? r.outcome.reservationId
            : "other",
        ),
      );
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      expect(ids.size).toBe(1);
      expect((yield* repo.getStock(SKU)).reserved).toBe(2);
      expect(yield* countRows(sql, "reservations")).toBe(1);
    }));

  test("an expired key is forgotten: it can be reused with a different request", ({
    service,
  }) =>
    Effect.gen(function* () {
      yield* service.create(key(1), request(3));
      yield* TestClock.adjust(Duration.minutes(61));
      const reused = yield* service.create(key(1), request(4));
      expect(reused.replayed).toBe(false);
      expect(reused.outcome._tag).toBe("ReservationCreated");
    }));

  test("purgeExpired removes only expired keys", ({ service, store, sql }) =>
    Effect.gen(function* () {
      yield* service.create(key(1), request(1));
      expect(yield* store.purgeExpired(100)).toBe(0);
      yield* TestClock.adjust(Duration.minutes(30));
      yield* service.create(key(2), request(1));
      yield* TestClock.adjust(Duration.minutes(31));
      expect(yield* store.purgeExpired(100)).toBe(1);
      expect(yield* countRows(sql, "idempotency_keys")).toBe(1);
    }));
});
