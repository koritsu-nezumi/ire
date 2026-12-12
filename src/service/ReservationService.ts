import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  CreateReservationOutcome,
  DEFAULT_TTL_SECONDS,
  ReservationCreated,
  statusCodeOf,
  type CreateReservationRequest,
} from "../domain/Api.ts";
import type { IdempotencyKeyReuse } from "../domain/errors.ts";
import { StoredResponse } from "../domain/Idempotency.ts";
import { IdempotencyKey, ReservationId } from "../domain/ids.ts";
import { ReservationRepository } from "../repository/ReservationRepository.ts";
import { hashRequest, IdempotencyStore } from "./IdempotencyStore.ts";

/**
 * Result of {@link ReservationService.create}.
 *
 * `replayed` is `true` when `outcome` was read back from a previous execution of the same
 * idempotency key (useful for an `Idempotent-Replayed` response header).
 *
 * @since 0.1.0
 */
export interface CreateResult {
  readonly outcome: CreateReservationOutcome;
  readonly replayed: boolean;
}

/**
 * Application service: idempotent entry points on top of the repository.
 *
 * @since 0.1.0
 */
export class ReservationService extends Context.Service<
  ReservationService,
  {
    /**
     * Creates a reservation exactly once per `key`.
     *
     * - New key: reserves stock and stores the outcome, atomically.
     * - Same key and same request: replays the stored outcome, including business failures
     *   such as `InsufficientStock`, without touching stock again.
     * - Same key and different request: fails with `IdempotencyKeyReuse`.
     * - Transient failures (defects) roll everything back, so the retry runs for real.
     */
    readonly create: (
      key: IdempotencyKey,
      request: CreateReservationRequest,
    ) => Effect.Effect<CreateResult, IdempotencyKeyReuse>;
  }
>()("inventory/ReservationService") {}

const encodeOutcome = Schema.encodeEffect(CreateReservationOutcome);
const decodeOutcome = Schema.decodeUnknownEffect(CreateReservationOutcome);
const decodeReservationId = Schema.decodeUnknownSync(ReservationId);

/**
 * Live {@link ReservationService}.
 *
 * Needs `SqlClient` only to open the transaction that makes the key claim, the stock
 * reservation and the stored response atomic.
 *
 * @since 0.1.0
 */
export const layer: Layer.Layer<
  ReservationService,
  never,
  SqlClient.SqlClient | ReservationRepository | IdempotencyStore
> = Layer.effect(ReservationService)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* ReservationRepository;
    const store = yield* IdempotencyStore;

    return ReservationService.of({
      create: (key, request) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const claim = yield* store.claim({
                key,
                requestHash: hashRequest(request),
              });

              if (claim._tag === "Replay") {
                const outcome = yield* decodeOutcome(claim.response.body);
                return { outcome, replayed: true } satisfies CreateResult;
              }

              const id = decodeReservationId(crypto.randomUUID());
              const outcome: CreateReservationOutcome = yield* repository
                .reserve({
                  id,
                  sku: request.sku,
                  quantity: request.quantity,
                  ttl: request.ttlSeconds ?? DEFAULT_TTL_SECONDS,
                })
                .pipe(
                  Effect.map(
                    (reservation) =>
                      new ReservationCreated({
                        reservationId: reservation.id,
                        status: reservation.status,
                        expiresAt: reservation.expiresAt,
                      }),
                  ),
                  // Business outcomes become values: they are stored and replayed.
                  Effect.catchTags({
                    InsufficientStock: (error) =>
                      Effect.succeed<CreateReservationOutcome>(error),
                    SkuNotFound: (error) =>
                      Effect.succeed<CreateReservationOutcome>(error),
                  }),
                  // Anything else is a bug or corruption: a defect, so the transaction rolls back.
                  Effect.orDie,
                );

              yield* store.complete({
                key,
                response: new StoredResponse({
                  code: statusCodeOf(outcome),
                  body: (yield* encodeOutcome(
                    outcome,
                  )) as StoredResponse["body"],
                }),
                reservationId:
                  outcome._tag === "ReservationCreated"
                    ? outcome.reservationId
                    : null,
              });

              return { outcome, replayed: false } satisfies CreateResult;
            }),
          )
          .pipe(
            // Only IdempotencyKeyReuse is a typed failure; infrastructure and codec errors are defects.
            Effect.catchTag("SqlError", (error) => Effect.die(error)),
            Effect.catchTag("SchemaError", (error) => Effect.die(error)),
          ),
    });
  }),
);
