import { PgliteClient, PgliteMigrator } from "@effect/sql-pglite";
import { Effect, Layer, ManagedRuntime, type Context } from "effect";
import { SqlClient } from "effect/sql";
import { loader } from "../db/migrations.ts";

/** One in-memory Postgres (PGlite) with all migrations applied. */
export const DatabaseLayer = Layer.provideMerge(
  PgliteMigrator.layer({ loader }),
  PgliteClient.layer({ dataDir: "memory://" }),
);

/**
 * Creates a shared test database. Call `dispose` in `afterAll` and use `emptyContext`
 * to get the `SqlClient` context with every table truncated (fresh state per test).
 */
export const makeTestDatabase = () => {
  const runtime = ManagedRuntime.make(DatabaseLayer);

  const emptyContext: Effect.Effect<
    Context.Context<SqlClient.SqlClient>,
    unknown
  > = Effect.gen(function* () {
    const context = yield* runtime.contextEffect;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`TRUNCATE idempotency_keys, reservations, inventory_items`;
    }).pipe(Effect.provideContext(context));
    return context;
  });

  return { emptyContext, dispose: () => runtime.dispose() };
};
