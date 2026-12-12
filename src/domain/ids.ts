import { Schema } from "effect";

/**
 * Stock keeping unit. Opaque, non-empty, trimmed-length bounded identifier of an inventory item.
 *
 * @since 0.1.0
 */
export const Sku = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
).pipe(Schema.brand("Sku"));
export type Sku = typeof Sku.Type;

/**
 * Identifier of a reservation (UUID).
 *
 * @since 0.1.0
 */
export const ReservationId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("ReservationId"),
);
export type ReservationId = typeof ReservationId.Type;

/**
 * Value of the `Idempotency-Key` HTTP header. Chosen by the caller, so it is
 * length-bounded to protect the storage layer.
 *
 * @since 0.1.0
 */
export const IdempotencyKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(255),
).pipe(Schema.brand("IdempotencyKey"));
export type IdempotencyKey = typeof IdempotencyKey.Type;

/**
 * Strictly positive integer amount of units to reserve.
 *
 * @since 0.1.0
 */
export const Quantity = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThan(0),
).pipe(Schema.brand("Quantity"));
export type Quantity = typeof Quantity.Type;

/**
 * Non-negative integer stock counter (`on_hand` / `reserved`).
 *
 * @since 0.1.0
 */
export const StockCount = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
).pipe(Schema.brand("StockCount"));
export type StockCount = typeof StockCount.Type;

/**
 * Reservation time-to-live in seconds, bounded between 1 second and 24 hours.
 *
 * @since 0.1.0
 */
export const TtlSeconds = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: 86_400 }),
).pipe(Schema.brand("TtlSeconds"));
export type TtlSeconds = typeof TtlSeconds.Type;

/**
 * Lifecycle states of a reservation. `HELD` is the only non-terminal state.
 *
 * @since 0.1.0
 */
export const ReservationStatus = Schema.Literals([
  "HELD",
  "CONFIRMED",
  "RELEASED",
  "EXPIRED",
]);
export type ReservationStatus = typeof ReservationStatus.Type;
