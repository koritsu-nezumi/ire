import { Effect } from "effect";
import { Migrator, SqlClient } from "effect/sql";

/**
 * Schema migrations as a record, so they run unchanged on any Effect SQL
 * Postgres driver (PGlite in tests, `sql-pg` in production).
 *
 * Keys follow the `NNNN_name` convention required by the Effect migrator.
 * Never edit a migration that already ran anywhere: add a new one instead.
 *
 * @since 0.1.0
 */
export const migrations = {
  "0001_create_inventory_and_reservations": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      CREATE TABLE inventory_items (
        sku        TEXT        NOT NULL,
        on_hand    INTEGER     NOT NULL,
        reserved   INTEGER     NOT NULL DEFAULT 0,
        version    BIGINT      NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL,
        CONSTRAINT inventory_items_pk PRIMARY KEY (sku),
        CONSTRAINT inventory_items_on_hand_non_negative CHECK (on_hand >= 0),
        CONSTRAINT inventory_items_reserved_non_negative CHECK (reserved >= 0),
        CONSTRAINT inventory_items_reserved_within_on_hand CHECK (reserved <= on_hand)
      )
    `;

    yield* sql`
      CREATE TABLE reservations (
        id         UUID        NOT NULL,
        sku        TEXT        NOT NULL,
        quantity   INTEGER     NOT NULL,
        status     TEXT        NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        CONSTRAINT reservations_pk PRIMARY KEY (id),
        CONSTRAINT reservations_sku_fk FOREIGN KEY (sku) REFERENCES inventory_items (sku),
        CONSTRAINT reservations_quantity_positive CHECK (quantity > 0),
        CONSTRAINT reservations_status_valid
          CHECK (status IN ('HELD', 'CONFIRMED', 'RELEASED', 'EXPIRED'))
      )
    `;

    // Partial index: the sweeper only ever looks at HELD rows ordered by expiry.
    yield* sql`
      CREATE INDEX reservations_held_expires_at_idx
        ON reservations (expires_at, id)
        WHERE status = 'HELD'
    `;
  }),

  "0002_create_idempotency_keys": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Response columns are nullable only because the row is inserted first, to take the unique
    // index lock, and completed later in the SAME transaction. No committed row may lack them.
    yield* sql`
      CREATE TABLE idempotency_keys (
        key            TEXT        NOT NULL,
        request_hash   TEXT        NOT NULL,
        response_code  INTEGER,
        response_body  JSONB,
        reservation_id UUID,
        created_at     TIMESTAMPTZ NOT NULL,
        expires_at     TIMESTAMPTZ NOT NULL,
        CONSTRAINT idempotency_keys_pk PRIMARY KEY (key),
        CONSTRAINT idempotency_keys_reservation_fk
          FOREIGN KEY (reservation_id) REFERENCES reservations (id),
        CONSTRAINT idempotency_keys_response_complete
          CHECK ((response_code IS NULL) = (response_body IS NULL))
      )
    `;

    yield* sql`CREATE INDEX idempotency_keys_expires_at_idx ON idempotency_keys (expires_at)`;
  }),
};

/**
 * Loader for {@link migrations}, ready to be given to a driver's `Migrator.layer`.
 *
 * @since 0.1.0
 */
export const loader = Migrator.fromRecord(migrations);
