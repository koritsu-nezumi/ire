import { PgliteClient, PgliteMigrator } from "@effect/sql-pglite";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

const Main = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`SELECT * FROM "GREETING";`;
    yield* Effect.logInfo(rows);
  }),
);

const PgliteMigratorLayer = PgliteMigrator.layer({
  loader: PgliteMigrator.fromRecord({
    "0001_CREATE_TABLE_GREETING": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE "GREETING" (
          "id" UUID NOT NULL,
          "message" TEXT NOT NULL,
          CONSTRAINT "GREETING_PK" PRIMARY KEY ("id")
        );
      `;
    }),
    "0002_INSERT_GREETING_FOR_WORLD": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO "GREETING" ("id", "message") VALUES (${crypto.randomUUID()}, 'Hello, World!')`;
    }),
  }),
});
const PgliteClientLayer = PgliteClient.layer({
  dataDir: "memory://",
});

Layer.launch(
  Main.pipe(
    Layer.provide(Layer.provideMerge(PgliteMigratorLayer, PgliteClientLayer)),
  ),
).pipe(Effect.runFork);
/*
[21:29:51.486] INFO (#1): [
  {
    id: "cfa2d354-99c0-48b5-938d-002bc9720f36",
    message: "Hello, World!",
  }
]
*/
