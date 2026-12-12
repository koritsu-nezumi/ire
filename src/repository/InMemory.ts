import { DateTime, Effect, HashMap, Layer, Option, Ref, Result } from "effect";
import {
  InvalidTransition,
  InventoryInvariantViolation,
  ReservationIdConflict,
  ReservationNotFound,
  SkuNotFound,
} from "../domain/errors.ts";
import * as Inv from "../domain/Inventory.ts";
import { InventoryItem } from "../domain/Inventory.ts";
import * as R from "../domain/Reservation.ts";
import { Reservation } from "../domain/Reservation.ts";
import type { ReservationId, Sku, StockCount } from "../domain/ids.ts";
import {
  ReservationRepository,
  type ReserveInput,
} from "./ReservationRepository.ts";

interface State {
  readonly items: HashMap.HashMap<Sku, InventoryItem>;
  readonly reservations: HashMap.HashMap<ReservationId, Reservation>;
}

type Step<A, E> = (state: State) => Result.Result<readonly [A, State], E>;

const lookup = <K, V, E>(
  map: HashMap.HashMap<K, V>,
  key: K,
  onNone: () => E,
): Result.Result<V, E> => Result.fromOption(HashMap.get(map, key), onNone);

const missingItem = (sku: Sku) =>
  new InventoryInvariantViolation({
    sku,
    detail: "reservation points to a missing SKU",
  });

const withItem = (state: State, item: InventoryItem): State => ({
  ...state,
  items: HashMap.set(state.items, item.sku, item),
});

const withReservation = (state: State, reservation: Reservation): State => ({
  ...state,
  reservations: HashMap.set(state.reservations, reservation.id, reservation),
});

const reserveStep =
  (input: ReserveInput, now: DateTime.Utc) => (state: State) =>
    Result.gen(function* () {
      if (HashMap.has(state.reservations, input.id)) {
        return yield* Result.fail(new ReservationIdConflict({ id: input.id }));
      }
      const item = yield* lookup(
        state.items,
        input.sku,
        () => new SkuNotFound({ sku: input.sku }),
      );
      const updated = yield* Inv.reserve(item, input.quantity);
      const reservation = new Reservation({
        id: input.id,
        sku: input.sku,
        quantity: input.quantity,
        status: "HELD",
        expiresAt: DateTime.add(now, { seconds: input.ttl }),
        createdAt: now,
        updatedAt: now,
      });
      return [
        reservation,
        withReservation(withItem(state, updated), reservation),
      ] as const;
    });

/**
 * Shared shape of `confirm` and `release`: apply a pure transition and, only when the status
 * actually changed, move the stock counters accordingly.
 */
const transitionStep =
  <E>(
    id: ReservationId,
    now: DateTime.Utc,
    step: (
      reservation: Reservation,
      now: DateTime.Utc,
    ) => Result.Result<Reservation, E>,
    moveStock: (
      item: InventoryItem,
      quantity: Reservation["quantity"],
    ) => Result.Result<InventoryItem, InventoryInvariantViolation>,
  ) =>
  (state: State) =>
    Result.gen(function* () {
      const current = yield* lookup(
        state.reservations,
        id,
        () => new ReservationNotFound({ id }),
      );
      const updated = yield* step(current, now);
      if (updated.status === current.status) {
        return [updated, state] as const;
      }
      const item = yield* lookup(state.items, current.sku, () =>
        missingItem(current.sku),
      );
      const moved = yield* moveStock(item, current.quantity);
      return [
        updated,
        withReservation(withItem(state, moved), updated),
      ] as const;
    });

const expireDueStep = (limit: number, now: DateTime.Utc) => (state: State) =>
  Result.gen(function* () {
    const due = HashMap.toValues(state.reservations)
      .filter(
        (r) =>
          r.status === "HELD" && DateTime.isLessThanOrEqualTo(r.expiresAt, now),
      )
      .sort(
        (a, b) =>
          DateTime.toEpochMillis(a.expiresAt) -
            DateTime.toEpochMillis(b.expiresAt) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
      .slice(0, Math.max(0, limit));

    let next = state;
    const expired: Array<Reservation> = [];
    for (const reservation of due) {
      const updated = yield* R.expire(reservation, now);
      const item = yield* lookup(next.items, reservation.sku, () =>
        missingItem(reservation.sku),
      );
      const freed = yield* Inv.free(item, reservation.quantity);
      next = withReservation(withItem(next, freed), updated);
      expired.push(updated);
    }
    return [expired as ReadonlyArray<Reservation>, next] as const;
  });

/**
 * In-memory {@link ReservationRepository}, meant for tests and local development.
 *
 * Every operation is a single `Ref.modify`, so it is atomic by construction. Time comes from the
 * Effect `Clock`, which makes TTL behavior testable with `TestClock`.
 *
 * @since 0.1.0
 */
export const layerMemory: Layer.Layer<ReservationRepository> = Layer.effect(
  ReservationRepository,
)(
  Effect.gen(function* () {
    const ref = yield* Ref.make<State>({
      items: HashMap.empty(),
      reservations: HashMap.empty(),
    });

    const atomically = <A, E>(
      make: (now: DateTime.Utc) => Step<A, E>,
    ): Effect.Effect<A, E> =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const outcome = yield* Ref.modify(
          ref,
          (state): readonly [Result.Result<A, E>, State] => {
            const result = make(now)(state);
            return Result.isSuccess(result)
              ? [Result.succeed(result.success[0]), result.success[1]]
              : [Result.fail(result.failure), state];
          },
        );
        return yield* Effect.fromResult(outcome);
      });

    return ReservationRepository.of({
      upsertStock: (sku: Sku, onHand: StockCount) =>
        atomically(
          () => (state) =>
            Result.gen(function* () {
              const existing = HashMap.get(state.items, sku);
              const item = Option.isSome(existing)
                ? yield* Inv.setOnHand(existing.value, onHand)
                : new InventoryItem({
                    sku,
                    onHand,
                    reserved: 0 as StockCount,
                    version: 0,
                  });
              return [item, withItem(state, item)] as const;
            }),
        ),

      getStock: (sku) =>
        Ref.get(ref).pipe(
          Effect.flatMap((state) =>
            Effect.fromResult(
              lookup(state.items, sku, () => new SkuNotFound({ sku })),
            ),
          ),
        ),

      reserve: (input) => atomically((now) => reserveStep(input, now)),

      get: (id) =>
        Ref.get(ref).pipe(
          Effect.flatMap((state) =>
            Effect.fromResult(
              lookup(
                state.reservations,
                id,
                () => new ReservationNotFound({ id }),
              ),
            ),
          ),
        ),

      confirm: (id) =>
        atomically((now) => transitionStep(id, now, R.confirm, Inv.commit)),

      release: (id) =>
        atomically((now) => transitionStep(id, now, R.release, Inv.free)),

      expireDue: (limit) =>
        atomically((now) => expireDueStep(limit, now)).pipe(
          Effect.catchTag("InvalidTransition", (error: InvalidTransition) =>
            Effect.die(error),
          ),
        ),
    });
  }),
);
