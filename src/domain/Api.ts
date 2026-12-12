import { Schema } from "effect";
import { InsufficientStock, SkuNotFound } from "./errors.ts";
import {
  Quantity,
  ReservationId,
  ReservationStatus,
  Sku,
  TtlSeconds,
} from "./ids.ts";

/**
 * Default reservation TTL when the caller does not provide `ttlSeconds`.
 *
 * @since 0.1.0
 */
export const DEFAULT_TTL_SECONDS = 900 as TtlSeconds;

/**
 * Body of `POST /reservations`.
 *
 * @since 0.1.0
 */
export class CreateReservationRequest extends Schema.Class<CreateReservationRequest>(
  "CreateReservationRequest",
)({
  sku: Sku,
  quantity: Quantity,
  ttlSeconds: Schema.optional(TtlSeconds),
}) {}

/**
 * Body of the 201 response of `POST /reservations`, also returned by `GET /reservations/:id`.
 *
 * @since 0.1.0
 */
export class ReservationResponse extends Schema.Class<ReservationResponse>(
  "ReservationResponse",
)({
  reservationId: ReservationId,
  status: ReservationStatus,
  expiresAt: Schema.DateTimeUtcFromString,
}) {}

/**
 * Successful outcome of creating a reservation.
 *
 * @since 0.1.0
 */
export class ReservationCreated extends Schema.TaggedClass<ReservationCreated>()(
  "ReservationCreated",
  {
    reservationId: ReservationId,
    status: ReservationStatus,
    expiresAt: Schema.DateTimeUtcFromString,
  },
) {}

/**
 * Every business outcome of `POST /reservations`. These (and only these) are stored by the
 * idempotency layer and replayed; transient failures are not outcomes.
 *
 * @since 0.1.0
 */
export const CreateReservationOutcome = Schema.Union([
  ReservationCreated,
  InsufficientStock,
  SkuNotFound,
]);
export type CreateReservationOutcome = typeof CreateReservationOutcome.Type;

/**
 * HTTP status code that represents a {@link CreateReservationOutcome}.
 *
 * @since 0.1.0
 */
export const statusCodeOf = (
  outcome: CreateReservationOutcome,
): 201 | 404 | 409 => {
  switch (outcome._tag) {
    case "ReservationCreated":
      return 201;
    case "SkuNotFound":
      return 404;
    case "InsufficientStock":
      return 409;
  }
};
