import { Effect, Layer } from "effect";
import { afterAll } from "vitest";
import { makeTestDatabase } from "../testing/Database.ts";
import { reservationRepositoryContract } from "./contract.ts";
import { layerSql } from "./Sql.ts";

const testDatabase = makeTestDatabase();
afterAll(() => testDatabase.dispose());

/** Reuses the shared database but starts every test from empty tables. */
const freshRepository = Layer.unwrap(
  Effect.map(testDatabase.emptyContext, (context) =>
    layerSql.pipe(Layer.provide(Layer.succeedContext(context))),
  ),
);

reservationRepositoryContract("sql (pglite)", () => freshRepository);
