import { DateTime, Effect, Layer, Option, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  InsufficientStock,
  InventoryInvariantViolation,
  ReservationIdConflict,
  ReservationNotFound,
  SkuNotFound,
} from "../domain/errors.ts";
import { InventoryItem } from "../domain/Inventory.ts";
import * as R from "../domain/Reservation.ts";
import { Reservation } from "../domain/Reservation.ts";
import {
  Quantity,
  ReservationId,
  ReservationStatus,
  Sku,
  StockCount,
  type StockCount as StockCountType,
} from "../domain/ids.ts";
import {
  ReservationRepository,
  type ReserveInput,
} from "./ReservationRepository.ts";

const ReservationRow = Schema.Struct({
  id: ReservationId,
  sku: Sku,
  quantity: Quantity,
  status: ReservationStatus,
  expiresAt: Schema.DateTimeUtcFromDate,
  createdAt: Schema.DateTimeUtcFromDate,
  updatedAt: Schema.DateTimeUtcFromDate,
});

const InventoryRow = Schema.Struct({
  sku: Sku,
  onHand: StockCount,
  reserved: StockCount,
  version: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
  ),
});

const decodeReservations = Schema.decodeUnknownEffect(
  Schema.Array(ReservationRow),
);
const decodeInventory = Schema.decodeUnknownEffect(Schema.Array(InventoryRow));

const toReservations = (rows: ReadonlyArray<unknown>) =>
  decodeReservations(rows).pipe(
    Effect.map((decoded) => decoded.map((row) => new Reservation(row))),
    Effect.orDie,
  );

const toInventory = (rows: ReadonlyArray<unknown>) =>
  decodeInventory(rows).pipe(
    Effect.map((decoded) => decoded.map((row) => new InventoryItem(row))),
    Effect.orDie,
  );

const iso = (time: DateTime.Utc): string => DateTime.formatIso(time);

const byExpiry = (a: Reservation, b: Reservation): number =>
  DateTime.toEpochMillis(a.expiresAt) - DateTime.toEpochMillis(b.expiresAt) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Postgres-backed {@link ReservationRepository} built on the Effect `SqlClient`.
 *
 * Concurrency strategy (no retry loops, no explicit locks beyond what SQL gives us):
 *
 * - **Reserve**: one conditional `UPDATE ... WHERE on_hand - reserved >= qty`. Postgres takes the
 *   row lock, so concurrent reserves on one SKU serialize there; losers see 0 rows.
 * - **Confirm / release / expire**: `UPDATE ... WHERE status = 'HELD'`. Exactly one concurrent
 *   caller affects the row, and only that caller moves the stock counters.
 * - **Sweeper**: `FOR UPDATE SKIP LOCKED`, so several instances can sweep without blocking each
 *   other. Stock rows are updated per SKU in sorted order to avoid lock-order deadlocks.
 *
 * "Now" comes from the Effect `Clock` and is sent as a parameter, not from the database `now()`.
 * This keeps TTL decisions testable with `TestClock`; the trade-off is that production instances
 * must keep their clocks reasonably in sync (NTP).
 *
 * `SqlError` (connection loss, constraint violations, ...) is surfaced as a defect: the
 * transaction rolls back, nothing is partially applied, and callers may retry safely.
 *
 * @since 0.1.0
 */
export const layerSql: Layer.Layer<
  ReservationRepository,
  never,
  SqlClient.SqlClient
> = Layer.effect(ReservationRepository)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const reservationColumns = sql`id, sku, quantity, status,
        expires_at AS "expiresAt", created_at AS "createdAt", updated_at AS "updatedAt"`;
    const inventoryColumns = sql`sku, on_hand AS "onHand", reserved, version`;

    const findReservation = (id: ReservationId) =>
      sql`SELECT ${reservationColumns} FROM reservations WHERE id = ${id}`.pipe(
        Effect.flatMap(toReservations),
        Effect.map((rows) => Option.fromNullishOr(rows[0])),
      );

    const findStock = (sku: Sku) =>
      sql`SELECT ${inventoryColumns} FROM inventory_items WHERE sku = ${sku}`.pipe(
        Effect.flatMap(toInventory),
        Effect.map((rows) => Option.fromNullishOr(rows[0])),
      );

    /** Moves counters of one SKU; a missing row means the FK was bypassed, so it is a defect. */
    const moveStock = (
      sku: Sku,
      now: DateTime.Utc,
      delta: { readonly onHand: number; readonly reserved: number },
    ) =>
      sql`UPDATE inventory_items
            SET on_hand = on_hand + ${delta.onHand},
                reserved = reserved + ${delta.reserved},
                version = version + 1,
                updated_at = ${iso(now)}::timestamptz
            WHERE sku = ${sku}
            RETURNING sku`.pipe(
        Effect.flatMap((rows) =>
          rows.length === 1
            ? Effect.void
            : Effect.die(new Error(`inventory row missing for SKU ${sku}`)),
        ),
      );

    /**
     * Runs after a conditional UPDATE matched nothing: reads the row and lets the pure domain
     * transition decide the outcome (not found / idempotent replay / expired / invalid).
     */
    const explainNoChange = <E>(
      id: ReservationId,
      now: DateTime.Utc,
      step: (
        reservation: Reservation,
        now: DateTime.Utc,
      ) => Result.Result<Reservation, E>,
    ) =>
      Effect.gen(function* () {
        const current = yield* findReservation(id);
        if (Option.isNone(current)) {
          return yield* Effect.fail(new ReservationNotFound({ id }));
        }
        const outcome = yield* Effect.fromResult(step(current.value, now));
        if (outcome.status !== current.value.status) {
          return yield* Effect.die(
            new Error(
              `reservation ${id} could be transitioned but the conditional UPDATE matched nothing`,
            ),
          );
        }
        return outcome;
      });

    const reserve = (input: ReserveInput) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const expiresAt = DateTime.add(now, { seconds: input.ttl });

            const claimed = yield* sql`
                UPDATE inventory_items
                SET reserved = reserved + ${input.quantity},
                    version = version + 1,
                    updated_at = ${iso(now)}::timestamptz
                WHERE sku = ${input.sku} AND on_hand - reserved >= ${input.quantity}
                RETURNING sku`;

            if (claimed.length === 0) {
              const stock = yield* findStock(input.sku);
              return yield* Option.isNone(stock)
                ? Effect.fail(new SkuNotFound({ sku: input.sku }))
                : Effect.fail(
                    new InsufficientStock({
                      sku: input.sku,
                      requested: input.quantity,
                      available: stock.value.available as StockCountType,
                    }),
                  );
            }

            const inserted = yield* sql`
                INSERT INTO reservations (id, sku, quantity, status, expires_at, created_at, updated_at)
                VALUES (${input.id}, ${input.sku}, ${input.quantity}, 'HELD',
                        ${iso(expiresAt)}::timestamptz, ${iso(now)}::timestamptz, ${iso(now)}::timestamptz)
                ON CONFLICT (id) DO NOTHING
                RETURNING ${reservationColumns}`;

            // Failing here rolls the transaction back, undoing the stock claim above.
            if (inserted.length === 0) {
              return yield* Effect.fail(
                new ReservationIdConflict({ id: input.id }),
              );
            }
            const [reservation] = yield* toReservations(inserted);
            return reservation!;
          }),
        )
        .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));

    const confirm = (id: ReservationId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const updated = yield* sql`
                UPDATE reservations
                SET status = 'CONFIRMED', updated_at = ${iso(now)}::timestamptz
                WHERE id = ${id} AND status = 'HELD' AND expires_at > ${iso(now)}::timestamptz
                RETURNING ${reservationColumns}`;

            if (updated.length === 0) {
              return yield* explainNoChange(id, now, R.confirm);
            }
            const [reservation] = yield* toReservations(updated);
            yield* moveStock(reservation!.sku, now, {
              onHand: -reservation!.quantity,
              reserved: -reservation!.quantity,
            });
            return reservation!;
          }),
        )
        .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));

    const release = (id: ReservationId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const updated = yield* sql`
                UPDATE reservations
                SET status = 'RELEASED', updated_at = ${iso(now)}::timestamptz
                WHERE id = ${id} AND status = 'HELD'
                RETURNING ${reservationColumns}`;

            if (updated.length === 0) {
              return yield* explainNoChange(id, now, R.release);
            }
            const [reservation] = yield* toReservations(updated);
            yield* moveStock(reservation!.sku, now, {
              onHand: 0,
              reserved: -reservation!.quantity,
            });
            return reservation!;
          }),
        )
        .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));

    const expireDue = (limit: number) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const batch = Math.max(0, Math.trunc(limit));
            if (batch === 0) return [] as ReadonlyArray<Reservation>;
            const now = yield* DateTime.now;

            const rows = yield* sql`
                WITH due AS MATERIALIZED (
                  SELECT id FROM reservations
                  WHERE status = 'HELD' AND expires_at <= ${iso(now)}::timestamptz
                  ORDER BY expires_at, id
                  LIMIT ${batch}
                  FOR UPDATE SKIP LOCKED
                )
                UPDATE reservations
                SET status = 'EXPIRED', updated_at = ${iso(now)}::timestamptz
                WHERE id IN (SELECT id FROM due) AND status = 'HELD'
                RETURNING ${reservationColumns}`;

            const expired = (yield* toReservations(rows))
              .slice()
              .sort(byExpiry);

            const freedBySku = new Map<Sku, number>();
            for (const reservation of expired) {
              freedBySku.set(
                reservation.sku,
                (freedBySku.get(reservation.sku) ?? 0) + reservation.quantity,
              );
            }
            // Sorted SKU order gives every sweeper the same lock order on inventory rows.
            const skus = [...freedBySku.keys()].sort();
            yield* Effect.forEach(
              skus,
              (sku) =>
                moveStock(sku, now, {
                  onHand: 0,
                  reserved: -freedBySku.get(sku)!,
                }),
              { discard: true },
            );
            return expired as ReadonlyArray<Reservation>;
          }),
        )
        .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));

    return ReservationRepository.of({
      upsertStock: (sku, onHand) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const rows = yield* sql`
              INSERT INTO inventory_items (sku, on_hand, reserved, version, updated_at)
              VALUES (${sku}, ${onHand}, 0, 0, ${iso(now)}::timestamptz)
              ON CONFLICT (sku) DO UPDATE
                SET on_hand = EXCLUDED.on_hand,
                    version = inventory_items.version + 1,
                    updated_at = EXCLUDED.updated_at
                WHERE inventory_items.reserved <= EXCLUDED.on_hand
              RETURNING ${inventoryColumns}`;
          // No row back means the conflicting row exists but its `reserved` exceeds the new onHand.
          if (rows.length === 0) {
            return yield* Effect.fail(
              new InventoryInvariantViolation({
                sku,
                detail: `onHand=${onHand} would drop below the reserved units`,
              }),
            );
          }
          const [item] = yield* toInventory(rows);
          return item!;
        }).pipe(Effect.catchTag("SqlError", (error) => Effect.die(error))),

      getStock: (sku) =>
        findStock(sku).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(new SkuNotFound({ sku })),
              onSome: Effect.succeed,
            }),
          ),
          Effect.catchTag("SqlError", (error) => Effect.die(error)),
        ),

      reserve,

      get: (id) =>
        findReservation(id).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(new ReservationNotFound({ id })),
              onSome: Effect.succeed,
            }),
          ),
          Effect.catchTag("SqlError", (error) => Effect.die(error)),
        ),

      confirm,
      release,
      expireDue,
    });
  }),
);
