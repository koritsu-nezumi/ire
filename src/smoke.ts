import { DateTime, Result, Schema } from "effect";
import { CreateReservationRequest } from "./domain/Api.ts";
import * as Inv from "./domain/Inventory.ts";
import { InventoryItem } from "./domain/Inventory.ts";
import * as R from "./domain/Reservation.ts";
import { Reservation } from "./domain/Reservation.ts";
import { Quantity, ReservationId, Sku, StockCount } from "./domain/ids.ts";

const dec = Schema.decodeUnknownResult(CreateReservationRequest);
console.log("valid   :", Result.isSuccess(dec({ sku: "ABC", quantity: 2 })));
console.log("qty 0   :", Result.isSuccess(dec({ sku: "ABC", quantity: 0 })));
console.log("qty 1.5 :", Result.isSuccess(dec({ sku: "ABC", quantity: 1.5 })));
console.log(
  "ttl 0   :",
  Result.isSuccess(dec({ sku: "ABC", quantity: 1, ttlSeconds: 0 })),
);
console.log(
  "ttl ok  :",
  Result.isSuccess(dec({ sku: "ABC", quantity: 1, ttlSeconds: 60 })),
);

const now = DateTime.makeUnsafe("2026-12-11T10:00:00Z");
const later = DateTime.add(now, { minutes: 20 });
const mk = (status: Reservation["status"], expiresAt: DateTime.Utc) =>
  new Reservation({
    id: Schema.decodeUnknownSync(ReservationId)(crypto.randomUUID()),
    sku: Schema.decodeUnknownSync(Sku)("ABC"),
    quantity: Schema.decodeUnknownSync(Quantity)(3),
    status,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
const tag = (r: Result.Result<Reservation, { _tag: string }>) =>
  Result.isSuccess(r) ? `ok:${r.success.status}` : `err:${r.failure._tag}`;

const held = mk("HELD", DateTime.add(now, { minutes: 15 }));
console.log("confirm held      :", tag(R.confirm(held, now)));
console.log("confirm held late :", tag(R.confirm(held, later)));
console.log("confirm confirmed :", tag(R.confirm(mk("CONFIRMED", now), later)));
console.log("confirm released  :", tag(R.confirm(mk("RELEASED", now), now)));
console.log("release confirmed :", tag(R.release(mk("CONFIRMED", now), now)));
console.log("release expired   :", tag(R.release(mk("EXPIRED", now), now)));
console.log("expire not due    :", tag(R.expire(held, now)));
console.log("expire due        :", tag(R.expire(held, later)));

const item = new InventoryItem({
  sku: Schema.decodeUnknownSync(Sku)("ABC"),
  onHand: 10 as StockCount,
  reserved: 8 as StockCount,
  version: 0,
});
const q = (n: number) => n as Quantity;
console.log("available         :", item.available);
const r1 = Inv.reserve(item, q(2));
console.log(
  "reserve 2         :",
  Result.isSuccess(r1)
    ? `reserved=${r1.success.reserved} v=${r1.success.version}`
    : r1.failure._tag,
);
console.log("reserve 3         :", tag(Inv.reserve(item, q(3)) as any));
const r2 = Inv.commit(item, q(3));
console.log(
  "commit 3          :",
  Result.isSuccess(r2)
    ? `onHand=${r2.success.onHand} reserved=${r2.success.reserved}`
    : r2.failure._tag,
);
console.log("free 9 (invalid)  :", tag(Inv.free(item, q(9)) as any));
