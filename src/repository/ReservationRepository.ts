import { Context, Effect } from "effect";
import type {
  InsufficientStock,
  InvalidTransition,
  InventoryInvariantViolation,
  ReservationExpired,
  ReservationIdConflict,
  ReservationNotFound,
  SkuNotFound,
} from "../domain/errors.ts";
import type { InventoryItem } from "../domain/Inventory.ts";
import type { Reservation } from "../domain/Reservation.ts";
import type {
  Quantity,
  ReservationId,
  Sku,
  StockCount,
  TtlSeconds,
} from "../domain/ids.ts";

/**
 * Input of {@link ReservationRepository.reserve}.
 *
 * The id is chosen by the caller so that tests (and, later, the idempotency
 * layer) stay deterministic.
 *
 * @since 0.1.0
 */
export interface ReserveInput {
  readonly id: ReservationId;
  readonly sku: Sku;
  readonly quantity: Quantity;
  readonly ttl: TtlSeconds;
}

/**
 * Persistence port for inventory and reservations.
 *
 * Contract shared by every implementation:
 *
 * - Each method is **atomic**: stock counters and reservation status change together or not at all.
 * - "Now" is read **inside** the repository from the Effect `Clock` (never from the caller), so
 *   expiration is decided at the same point where the write happens and stays testable with
 *   `TestClock`. SQL implementations send it as a query parameter instead of using `now()`.
 * - State transitions are conditional (`WHERE status = 'HELD'` in SQL), so concurrent
 *   `confirm`, `release` and `expireDue` calls on one reservation never double-apply stock changes.
 * - There is no retry loop on contention: a reserve either finds stock or fails with `InsufficientStock`.
 *
 * @since 0.1.0
 */
export class ReservationRepository extends Context.Service<
  ReservationRepository,
  {
    /**
     * Creates the SKU or sets its `onHand`, keeping `reserved` untouched.
     * Fails when the new `onHand` is below the current `reserved`.
     */
    readonly upsertStock: (
      sku: Sku,
      onHand: StockCount,
    ) => Effect.Effect<InventoryItem, InventoryInvariantViolation>;

    /** Reads the current stock counters of a SKU. */
    readonly getStock: (sku: Sku) => Effect.Effect<InventoryItem, SkuNotFound>;

    /**
     * Atomically claims `quantity` units and creates a `HELD` reservation that
     * expires `ttl` seconds from now.
     */
    readonly reserve: (
      input: ReserveInput,
    ) => Effect.Effect<
      Reservation,
      | SkuNotFound
      | InsufficientStock
      | ReservationIdConflict
      | InventoryInvariantViolation
    >;

    /** Reads a reservation. */
    readonly get: (
      id: ReservationId,
    ) => Effect.Effect<Reservation, ReservationNotFound>;

    /**
     * Confirms a reservation (stock leaves the warehouse). Idempotent on `CONFIRMED`.
     * Fails with `ReservationExpired` once the TTL elapsed, even if the sweeper has not run yet.
     */
    readonly confirm: (
      id: ReservationId,
    ) => Effect.Effect<
      Reservation,
      | ReservationNotFound
      | ReservationExpired
      | InvalidTransition
      | InventoryInvariantViolation
    >;

    /** Releases a reservation (stock goes back). Idempotent on `RELEASED` and `EXPIRED`. */
    readonly release: (
      id: ReservationId,
    ) => Effect.Effect<
      Reservation,
      ReservationNotFound | InvalidTransition | InventoryInvariantViolation
    >;

    /**
     * Expires up to `limit` due `HELD` reservations (oldest `expiresAt` first) and gives their
     * stock back. Returns the reservations it expired; an empty array means nothing was due.
     */
    readonly expireDue: (
      limit: number,
    ) => Effect.Effect<ReadonlyArray<Reservation>, InventoryInvariantViolation>;
  }
>()("inventory/ReservationRepository") {}
