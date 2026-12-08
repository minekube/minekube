/** `bun:sqlite` as the `Database` the engine's SQLite storage takes, as a Durable Object's `ctx.storage` is. */
import { Database as BunSqlite } from "bun:sqlite";
import type { Database, SqlValue } from "../src/Sqlite.ts";

/** A database of its own in memory. */
export const bunDatabase = (): Database => {
  const database = new BunSqlite(":memory:");
  return {
    sql: {
      exec: <Row extends Record<string, SqlValue>>(query: string, ...bindings: ReadonlyArray<SqlValue>) => {
        const rows = database.query<Row, Array<SqlValue>>(query).all(...bindings);
        return {
          toArray: () => rows,
          one: () => {
            const [row] = rows;
            if (rows.length !== 1 || row === undefined) throw new Error(`expected one row, got ${rows.length}`);
            return row;
          },
        };
      },
    },
    transactionSync: (callback) => database.transaction(callback)(),
  };
};
