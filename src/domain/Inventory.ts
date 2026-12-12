import { Result, Schema } from "effect";
import { InsufficientStock, InventoryInvariantViolation } from "./errors.ts";
import { Quantity, Sku, StockCount } from "./ids.ts";

/**
 * Stock counters of a SKU.
 *
 * - `onHand`: units physically in the warehouse.
 * - `reserved`: units claimed by `HELD` reservations.
 * - `version`: bumped on every change; kept for auditing and admin adjustments,
 *   not used as the concurrency control mechanism.
 *
 * Invariant: `0 <= reserved <= onHand`.
 *
 * @since 0.1.0
 */
export class InventoryItem extends Schema.Class<InventoryItem>("InventoryItem")(
  {
    sku: Sku,
    onHand: StockCount,
    reserved: StockCount,
    version: Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
    ),
  },
) {
  /**
   * Units that can still be reserved (`onHand - reserved`).
   */
  get available(): number {
    return this.onHand - this.reserved;
  }
}

const next = (
  item: InventoryItem,
  onHand: number,
  reserved: number,
): Result.Result<InventoryItem, InventoryInvariantViolation> =>
  onHand >= 0 && reserved >= 0 && reserved <= onHand
    ? Result.succeed(
        new InventoryItem({
          sku: item.sku,
          onHand: onHand as StockCount,
          reserved: reserved as StockCount,
          version: item.version + 1,
        }),
      )
    : Result.fail(
        new InventoryInvariantViolation({
          sku: item.sku,
          detail: `onHand=${onHand}, reserved=${reserved}`,
        }),
      );

/**
 * Claims `quantity` units: `reserved += quantity`.
 * Fails with {@link InsufficientStock} when `quantity > available`.
 *
 * @since 0.1.0
 */
export const reserve = (
  item: InventoryItem,
  quantity: Quantity,
): Result.Result<
  InventoryItem,
  InsufficientStock | InventoryInvariantViolation
> =>
  quantity > item.available
    ? Result.fail(
        new InsufficientStock({
          sku: item.sku,
          requested: quantity,
          available: item.available as StockCount,
        }),
      )
    : next(item, item.onHand, item.reserved + quantity);

/**
 * Turns a held claim into a physical outflow: `onHand -= quantity` and `reserved -= quantity`.
 *
 * @since 0.1.0
 */
export const commit = (
  item: InventoryItem,
  quantity: Quantity,
): Result.Result<InventoryItem, InventoryInvariantViolation> =>
  next(item, item.onHand - quantity, item.reserved - quantity);

/**
 * Gives a held claim back (release or expiration): `reserved -= quantity`.
 *
 * @since 0.1.0
 */
export const free = (
  item: InventoryItem,
  quantity: Quantity,
): Result.Result<InventoryItem, InventoryInvariantViolation> =>
  next(item, item.onHand, item.reserved - quantity);

/**
 * Sets the physical stock (admin adjustment or restock), leaving `reserved` untouched.
 * Fails with {@link InventoryInvariantViolation} when the new `onHand` would drop below `reserved`.
 *
 * @since 0.1.0
 */
export const setOnHand = (
  item: InventoryItem,
  onHand: StockCount,
): Result.Result<InventoryItem, InventoryInvariantViolation> =>
  next(item, onHand, item.reserved);
