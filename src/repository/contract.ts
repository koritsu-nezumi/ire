import { it } from "@effect/vitest";
import { Effect, Layer, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import {
  Quantity,
  ReservationId,
  Sku,
  StockCount,
  TtlSeconds,
} from "../domain/ids.ts";
import { ReservationRepository } from "./ReservationRepository.ts";

const sku = Schema.decodeUnknownSync(Sku);
const qty = Schema.decodeUnknownSync(Quantity);
const stock = Schema.decodeUnknownSync(StockCount);
const ttl = Schema.decodeUnknownSync(TtlSeconds);
const rid = (n: number) =>
  Schema.decodeUnknownSync(ReservationId)(
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  );

const SKU = sku("SKU-1");

/**
 * Behavioral contract every {@link ReservationRepository} implementation must satisfy.
 *
 * @param name - Suite label, usually the implementation name.
 * @param makeLayer - Builds a repository with empty state; called once per test.
 */
export const reservationRepositoryContract = (
  name: string,
  makeLayer: () => Layer.Layer<ReservationRepository, unknown>,
) => {
  const test = (
    label: string,
    body: (
      repo: ReservationRepository["Service"],
    ) => Effect.Effect<void, unknown>,
  ) =>
    it.effect(label, () =>
      Effect.gen(function* () {
        const repo = yield* ReservationRepository;
        yield* body(repo);
      }).pipe(Effect.provide(makeLayer())),
    );

  const withStock = (repo: ReservationRepository["Service"], onHand: number) =>
    repo.upsertStock(SKU, stock(onHand));

  const flipResult = <A, E>(effect: Effect.Effect<A, E>) => Effect.flip(effect);

  it.describe(`ReservationRepository contract: ${name}`, () => {
    test("reserve claims stock and creates a HELD reservation expiring at now + ttl", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        const reservation = yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(3),
          ttl: ttl(60),
        });
        const item = yield* repo.getStock(SKU);
        expect(reservation.status).toBe("HELD");
        expect(
          reservation.expiresAt.epochMilliseconds -
            reservation.createdAt.epochMilliseconds,
        ).toBe(60_000);
        expect([item.onHand, item.reserved, item.available]).toEqual([
          10, 3, 7,
        ]);
      }));

    test("reserve on an unknown SKU fails with SkuNotFound", (repo) =>
      Effect.gen(function* () {
        const error = yield* flipResult(
          repo.reserve({
            id: rid(1),
            sku: SKU,
            quantity: qty(1),
            ttl: ttl(60),
          }),
        );
        expect(error._tag).toBe("SkuNotFound");
      }));

    test("reserve beyond availability fails with InsufficientStock and changes nothing", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 2);
        const error = yield* flipResult(
          repo.reserve({
            id: rid(1),
            sku: SKU,
            quantity: qty(3),
            ttl: ttl(60),
          }),
        );
        const item = yield* repo.getStock(SKU);
        expect(error).toMatchObject({
          _tag: "InsufficientStock",
          requested: 3,
          available: 2,
        });
        expect(item.reserved).toBe(0);
        expect(yield* flipResult(repo.get(rid(1)))).toMatchObject({
          _tag: "ReservationNotFound",
        });
      }));

    test("reserve with an existing id fails with ReservationIdConflict and does not claim stock twice", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(3),
          ttl: ttl(60),
        });
        const error = yield* flipResult(
          repo.reserve({
            id: rid(1),
            sku: SKU,
            quantity: qty(3),
            ttl: ttl(60),
          }),
        );
        expect(error._tag).toBe("ReservationIdConflict");
        expect((yield* repo.getStock(SKU)).reserved).toBe(3);
      }));

    test("50 concurrent reserves on 10 units: exactly 10 succeed, 40 get InsufficientStock", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        const results = yield* Effect.forEach(
          Array.from({ length: 50 }, (_, i) => i + 1),
          (n) =>
            Effect.result(
              repo.reserve({
                id: rid(n),
                sku: SKU,
                quantity: qty(1),
                ttl: ttl(60),
              }),
            ),
          { concurrency: "unbounded" },
        );
        const ok = results.filter(Result.isSuccess);
        const failed = results.filter(Result.isFailure);
        const item = yield* repo.getStock(SKU);
        expect(ok).toHaveLength(10);
        expect(failed).toHaveLength(40);
        expect(
          failed.every((r) => r.failure._tag === "InsufficientStock"),
        ).toBe(true);
        expect([item.onHand, item.reserved, item.available]).toEqual([
          10, 10, 0,
        ]);
      }));

    test("confirm moves stock out once and is idempotent", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(3),
          ttl: ttl(60),
        });
        const first = yield* repo.confirm(rid(1));
        const second = yield* repo.confirm(rid(1));
        const item = yield* repo.getStock(SKU);
        expect([first.status, second.status]).toEqual([
          "CONFIRMED",
          "CONFIRMED",
        ]);
        expect([item.onHand, item.reserved]).toEqual([7, 0]);
      }));

    test("release gives stock back once and is idempotent; confirm after release is invalid", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(3),
          ttl: ttl(60),
        });
        yield* repo.release(rid(1));
        yield* repo.release(rid(1));
        const item = yield* repo.getStock(SKU);
        const error = yield* flipResult(repo.confirm(rid(1)));
        expect([item.onHand, item.reserved]).toEqual([10, 0]);
        expect(error._tag).toBe("InvalidTransition");
      }));

    test("release after confirm is invalid and does not touch stock", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(3),
          ttl: ttl(60),
        });
        yield* repo.confirm(rid(1));
        const error = yield* flipResult(repo.release(rid(1)));
        expect(error._tag).toBe("InvalidTransition");
        expect((yield* repo.getStock(SKU)).onHand).toBe(7);
      }));

    test("confirm after the TTL fails with ReservationExpired even before the sweeper runs", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(3),
          ttl: ttl(60),
        });
        yield* TestClock.adjust("61 seconds");
        const error = yield* flipResult(repo.confirm(rid(1)));
        expect(error._tag).toBe("ReservationExpired");
        expect((yield* repo.get(rid(1))).status).toBe("HELD");
        expect((yield* repo.getStock(SKU)).reserved).toBe(3);
      }));

    test("expireDue frees only due reservations and is idempotent", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(2),
          ttl: ttl(60),
        });
        yield* repo.reserve({
          id: rid(2),
          sku: SKU,
          quantity: qty(3),
          ttl: ttl(600),
        });
        expect(yield* repo.expireDue(100)).toHaveLength(0);

        yield* TestClock.adjust("61 seconds");
        const expired = yield* repo.expireDue(100);
        const again = yield* repo.expireDue(100);
        const item = yield* repo.getStock(SKU);

        expect(expired.map((r) => r.id)).toEqual([rid(1)]);
        expect(again).toHaveLength(0);
        expect((yield* repo.get(rid(1))).status).toBe("EXPIRED");
        expect((yield* repo.get(rid(2))).status).toBe("HELD");
        expect([item.onHand, item.reserved]).toEqual([10, 3]);
      }));

    test("expireDue respects the batch limit and takes the oldest first", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(1),
          ttl: ttl(30),
        });
        yield* repo.reserve({
          id: rid(2),
          sku: SKU,
          quantity: qty(1),
          ttl: ttl(10),
        });
        yield* repo.reserve({
          id: rid(3),
          sku: SKU,
          quantity: qty(1),
          ttl: ttl(20),
        });
        yield* TestClock.adjust("60 seconds");
        const firstBatch = yield* repo.expireDue(2);
        const secondBatch = yield* repo.expireDue(2);
        expect(firstBatch.map((r) => r.id)).toEqual([rid(2), rid(3)]);
        expect(secondBatch.map((r) => r.id)).toEqual([rid(1)]);
        expect((yield* repo.getStock(SKU)).reserved).toBe(0);
      }));

    test("a reservation released before the sweeper runs is not freed twice", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(4),
          ttl: ttl(60),
        });
        yield* TestClock.adjust("61 seconds");
        yield* repo.release(rid(1));
        expect(yield* repo.expireDue(100)).toHaveLength(0);
        expect((yield* repo.getStock(SKU)).reserved).toBe(0);
      }));

    test("concurrent confirm and sweeper on a due reservation never corrupt the counters", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(4),
          ttl: ttl(60),
        });
        yield* TestClock.adjust("61 seconds");
        yield* Effect.all(
          [
            Effect.result(repo.confirm(rid(1))),
            Effect.result(repo.expireDue(100)),
          ],
          { concurrency: "unbounded" },
        );
        const item = yield* repo.getStock(SKU);
        expect((yield* repo.get(rid(1))).status).toBe("EXPIRED");
        expect([item.onHand, item.reserved]).toEqual([10, 0]);
      }));

    test("upsertStock cannot lower onHand below reserved", (repo) =>
      Effect.gen(function* () {
        yield* withStock(repo, 10);
        yield* repo.reserve({
          id: rid(1),
          sku: SKU,
          quantity: qty(6),
          ttl: ttl(60),
        });
        const error = yield* flipResult(withStock(repo, 5));
        expect(error._tag).toBe("InventoryInvariantViolation");
        expect((yield* repo.getStock(SKU)).onHand).toBe(10);
      }));
  });
};
