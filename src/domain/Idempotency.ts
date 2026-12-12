import { Schema } from "effect";
import { IdempotencyKey, ReservationId } from "./ids.ts";

/**
 * Stored outcome of a request, replayed verbatim on retries.
 *
 * @since 0.1.0
 */
export class StoredResponse extends Schema.Class<StoredResponse>(
  "StoredResponse",
)({
  code: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 100, maximum: 599 }),
  ),
  body: Schema.Json,
}) {}

/**
 * A committed row of `idempotency_keys`.
 *
 * A key and its response are written in the same transaction as the work they describe, so a
 * committed record always carries its response: there is no visible "in progress" state.
 * Transient failures roll the transaction back, which makes the key disappear and the retry
 * run for real.
 *
 * `requestHash` is the SHA-256 (hex) of the canonical request; it detects a key reused with a
 * different payload.
 *
 * @since 0.1.0
 */
export class IdempotencyRecord extends Schema.Class<IdempotencyRecord>(
  "IdempotencyRecord",
)({
  key: IdempotencyKey,
  requestHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  response: StoredResponse,
  reservationId: Schema.NullOr(ReservationId),
  createdAt: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
}) {}
