import { Schema } from "effect";
import {
  IdempotencyKey,
  Quantity,
  ReservationId,
  ReservationStatus,
  Sku,
  StockCount,
} from "./ids.ts";

/**
 * The requested quantity exceeds the available stock (`on_hand - reserved`).
 * It is a business outcome, so it is stored and replayed by the idempotency layer.
 *
 * @since 0.1.0
 */
export class InsufficientStock extends Schema.TaggedError<InsufficientStock>()(
  "InsufficientStock",
  { sku: Sku, requested: Quantity, available: StockCount },
) {}

/**
 * The SKU does not exist in the inventory.
 *
 * @since 0.1.0
 */
export class SkuNotFound extends Schema.TaggedError<SkuNotFound>()(
  "SkuNotFound",
  { sku: Sku },
) {}

/**
 * No reservation exists with the given id.
 *
 * @since 0.1.0
 */
export class ReservationNotFound extends Schema.TaggedError<ReservationNotFound>()(
  "ReservationNotFound",
  { id: ReservationId },
) {}

/**
 * The reservation can no longer be confirmed because its TTL elapsed (maps to HTTP 410).
 *
 * @since 0.1.0
 */
export class ReservationExpired extends Schema.TaggedError<ReservationExpired>()(
  "ReservationExpired",
  { id: ReservationId },
) {}

/**
 * The requested state transition is not allowed from the current status.
 *
 * @since 0.1.0
 */
export class InvalidTransition extends Schema.TaggedError<InvalidTransition>()(
  "InvalidTransition",
  { id: ReservationId, from: ReservationStatus, to: ReservationStatus },
) {}

/**
 * An idempotency key was reused with a different request body (maps to HTTP 422).
 *
 * @since 0.1.0
 */
export class IdempotencyKeyReuse extends Schema.TaggedError<IdempotencyKeyReuse>()(
  "IdempotencyKeyReuse",
  { key: IdempotencyKey },
) {}

/**
 * A stock counter update would violate `0 <= reserved <= on_hand`.
 * Reaching this means a bug or data corruption, never a normal business outcome.
 *
 * @since 0.1.0
 */
export class InventoryInvariantViolation extends Schema.TaggedError<InventoryInvariantViolation>()(
  "InventoryInvariantViolation",
  { sku: Sku, detail: Schema.String },
) {}

/**
 * A reservation with the same id already exists. Ids are chosen by the caller,
 * so this signals a caller bug (it maps to a primary key violation in SQL).
 *
 * @since 0.1.0
 */
export class ReservationIdConflict extends Schema.TaggedError<ReservationIdConflict>()(
  "ReservationIdConflict",
  { id: ReservationId },
) {}
