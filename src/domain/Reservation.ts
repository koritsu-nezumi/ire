import { DateTime, Result, Schema } from "effect";
import { InvalidTransition, ReservationExpired } from "./errors.ts";
import { Quantity, ReservationId, ReservationStatus, Sku } from "./ids.ts";

/**
 * A temporary claim over `quantity` units of a SKU, valid until `expiresAt`.
 *
 * @since 0.1.0
 */
export class Reservation extends Schema.Class<Reservation>("Reservation")({
  id: ReservationId,
  sku: Sku,
  quantity: Quantity,
  status: ReservationStatus,
  expiresAt: Schema.DateTimeUtc,
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
}) {}

const transition = (
  reservation: Reservation,
  status: ReservationStatus,
  now: DateTime.Utc,
): Reservation => new Reservation({ ...reservation, status, updatedAt: now });

const isDue = (reservation: Reservation, now: DateTime.Utc): boolean =>
  DateTime.isLessThanOrEqualTo(reservation.expiresAt, now);

/**
 * Confirms a held reservation.
 *
 * - `HELD` and not due: becomes `CONFIRMED`.
 * - `CONFIRMED`: returned unchanged (idempotent by state).
 * - `HELD` but due, or `EXPIRED`: fails with {@link ReservationExpired}, even if
 *   the sweeper has not processed it yet.
 * - `RELEASED`: fails with {@link InvalidTransition}.
 *
 * @since 0.1.0
 */
export const confirm = (
  reservation: Reservation,
  now: DateTime.Utc,
): Result.Result<Reservation, ReservationExpired | InvalidTransition> => {
  switch (reservation.status) {
    case "CONFIRMED":
      return Result.succeed(reservation);
    case "EXPIRED":
      return Result.fail(new ReservationExpired({ id: reservation.id }));
    case "RELEASED":
      return Result.fail(
        new InvalidTransition({
          id: reservation.id,
          from: "RELEASED",
          to: "CONFIRMED",
        }),
      );
    case "HELD":
      return isDue(reservation, now)
        ? Result.fail(new ReservationExpired({ id: reservation.id }))
        : Result.succeed(transition(reservation, "CONFIRMED", now));
  }
};

/**
 * Releases a held reservation.
 *
 * - `HELD`: becomes `RELEASED`, even when already due (the stock goes back either way).
 * - `RELEASED` and `EXPIRED`: returned unchanged, as the stock is already free.
 * - `CONFIRMED`: fails with {@link InvalidTransition}.
 *
 * @since 0.1.0
 */
export const release = (
  reservation: Reservation,
  now: DateTime.Utc,
): Result.Result<Reservation, InvalidTransition> => {
  switch (reservation.status) {
    case "RELEASED":
    case "EXPIRED":
      return Result.succeed(reservation);
    case "CONFIRMED":
      return Result.fail(
        new InvalidTransition({
          id: reservation.id,
          from: "CONFIRMED",
          to: "RELEASED",
        }),
      );
    case "HELD":
      return Result.succeed(transition(reservation, "RELEASED", now));
  }
};

/**
 * Expires a held reservation whose TTL has elapsed. Used by the sweeper.
 *
 * Fails with {@link InvalidTransition} when the reservation is not `HELD`
 * or its `expiresAt` is still in the future.
 *
 * @since 0.1.0
 */
export const expire = (
  reservation: Reservation,
  now: DateTime.Utc,
): Result.Result<Reservation, InvalidTransition> =>
  reservation.status === "HELD" && isDue(reservation, now)
    ? Result.succeed(transition(reservation, "EXPIRED", now))
    : Result.fail(
        new InvalidTransition({
          id: reservation.id,
          from: reservation.status,
          to: "EXPIRED",
        }),
      );
