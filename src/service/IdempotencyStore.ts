import { createHash } from "node:crypto";
import {
  DateTime,
  Duration,
  Effect,
  Layer,
  Context,
  Option,
  Schema,
} from "effect";
import { SqlClient } from "effect/sql";
import {
  DEFAULT_TTL_SECONDS,
  type CreateReservationRequest,
} from "../domain/Api.ts";
import { IdempotencyKeyReuse } from "../domain/errors.ts";
import { StoredResponse } from "../domain/Idempotency.ts";
import { IdempotencyKey, ReservationId } from "../domain/ids.ts";

/**
 * Computes the SHA-256 (hex) fingerprint of a create-reservation request.
 *
 * The request is normalized first, so omitting `ttlSeconds` and sending the default explicitly
 * count as the same request.
 *
 * @since 0.1.0
 */
export const hashRequest = (request: CreateReservationRequest): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        request.sku,
        request.quantity,
        request.ttlSeconds ?? DEFAULT_TTL_SECONDS,
      ]),
    )
    .digest("hex");

/**
 * Result of {@link IdempotencyStore.claim}.
 *
 * - `Claimed`: the key is ours; the caller must do the work and call `complete`.
 * - `Replay`: the key already completed with the same request; return `response` as is.
 *
 * @since 0.1.0
 */
export type Claim =
  | { readonly _tag: "Claimed" }
  | { readonly _tag: "Replay"; readonly response: StoredResponse };

const StoredRow = Schema.Struct({
  requestHash: Schema.String,
  code: Schema.NullOr(Schema.Number),
  body: Schema.NullOr(Schema.Json),
});

/**
 * Storage of idempotency keys and their responses.
 *
 * Every method must run inside the SAME database transaction as the work it protects (the
 * transaction itself is opened by the caller). That is what makes the guarantees hold:
 *
 * - `claim` inserts the key first. A concurrent request with the same key blocks on the unique
 *   index until this transaction ends, then replays our response (commit) or runs for real
 *   (rollback).
 * - A transient failure rolls everything back, key included, so retrying is always safe.
 *
 * @since 0.1.0
 */
export class IdempotencyStore extends Context.Service<
  IdempotencyStore,
  {
    /**
     * Takes ownership of `key`, or reports the stored response.
     * Fails with `IdempotencyKeyReuse` when the key exists with a different `requestHash`.
     * An expired key is treated as if it did not exist.
     */
    readonly claim: (input: {
      readonly key: IdempotencyKey;
      readonly requestHash: string;
    }) => Effect.Effect<Claim, IdempotencyKeyReuse>;

    /** Stores the response of a key previously claimed in the same transaction. */
    readonly complete: (input: {
      readonly key: IdempotencyKey;
      readonly response: StoredResponse;
      readonly reservationId: ReservationId | null;
    }) => Effect.Effect<void>;

    /** Deletes up to `limit` expired keys and returns how many were removed. */
    readonly purgeExpired: (limit: number) => Effect.Effect<number>;
  }
>()("inventory/IdempotencyStore") {}

/**
 * Postgres-backed {@link IdempotencyStore}.
 *
 * @param options.retention - How long a key (and its response) is kept. Defaults to 24 hours.
 *
 * @since 0.1.0
 */
export const layer = (
  options: { readonly retention?: Duration.Duration } = {},
): Layer.Layer<IdempotencyStore, never, SqlClient.SqlClient> =>
  Layer.effect(IdempotencyStore)(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const retention = options.retention ?? Duration.hours(24);
      const decodeRows = Schema.decodeUnknownEffect(Schema.Array(StoredRow));

      return IdempotencyStore.of({
        claim: ({ key, requestHash }) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const expiresAt = DateTime.addDuration(now, retention);

            // Inserts the key, or takes over a row that already expired. Any other existing row
            // makes this return nothing (after waiting for a concurrent owner to finish).
            const claimed = yield* sql`
              INSERT INTO idempotency_keys (key, request_hash, created_at, expires_at)
              VALUES (${key}, ${requestHash}, ${DateTime.formatIso(now)}::timestamptz,
                      ${DateTime.formatIso(expiresAt)}::timestamptz)
              ON CONFLICT (key) DO UPDATE
                SET request_hash = EXCLUDED.request_hash,
                    response_code = NULL,
                    response_body = NULL,
                    reservation_id = NULL,
                    created_at = EXCLUDED.created_at,
                    expires_at = EXCLUDED.expires_at
                WHERE idempotency_keys.expires_at <= EXCLUDED.created_at
              RETURNING key`;
            if (claimed.length === 1) return { _tag: "Claimed" } as const;

            const rows = yield* sql`
              SELECT request_hash AS "requestHash", response_code AS "code",
                     response_body AS "body"
              FROM idempotency_keys WHERE key = ${key}`.pipe(
              Effect.flatMap(decodeRows),
            );
            const existing = Option.fromNullishOr(rows[0]);
            if (Option.isNone(existing)) {
              return yield* Effect.die(
                new Error(`idempotency key ${key} vanished mid-claim`),
              );
            }
            if (existing.value.requestHash !== requestHash) {
              return yield* Effect.fail(new IdempotencyKeyReuse({ key }));
            }
            if (existing.value.code === null || existing.value.body === null) {
              return yield* Effect.die(
                new Error(`committed idempotency key ${key} has no response`),
              );
            }
            const replay: Claim = {
              _tag: "Replay",
              response: new StoredResponse({
                code: existing.value.code,
                body: existing.value.body,
              }),
            };
            return replay;
          }).pipe(
            Effect.catchTag("SqlError", (error) => Effect.die(error)),
            Effect.catchTag("SchemaError", (error) => Effect.die(error)),
          ),

        complete: ({ key, response, reservationId }) =>
          sql`
            UPDATE idempotency_keys
            SET response_code = ${response.code},
                response_body = ${JSON.stringify(response.body)}::jsonb,
                reservation_id = ${reservationId}
            WHERE key = ${key}
            RETURNING key`.pipe(
            Effect.flatMap((rows) =>
              rows.length === 1
                ? Effect.void
                : Effect.die(
                    new Error(
                      `idempotency key ${key} was not claimed before complete`,
                    ),
                  ),
            ),
            Effect.catchTag("SqlError", (error) => Effect.die(error)),
          ),

        purgeExpired: (limit) =>
          Effect.gen(function* () {
            const batch = Math.max(0, Math.trunc(limit));
            if (batch === 0) return 0;
            const now = yield* DateTime.now;
            const deleted = yield* sql`
              DELETE FROM idempotency_keys
              WHERE key IN (
                SELECT key FROM idempotency_keys
                WHERE expires_at <= ${DateTime.formatIso(now)}::timestamptz
                ORDER BY expires_at
                LIMIT ${batch}
                FOR UPDATE SKIP LOCKED
              )
              RETURNING key`;
            return deleted.length;
          }).pipe(Effect.catchTag("SqlError", (error) => Effect.die(error))),
      });
    }),
  );
