import { randomUUID } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { users, customerLoginTokens, merchantApplications } from "@/lib/db/schema";

// An in-memory stand-in for the three tables sign-in touches. It runs the WHERE
// clause drizzle actually built, compiled to SQL, with Postgres's own case
// semantics: `"t"."c" = $1` is exact and `lower("t"."c") = $1` is not.

export type Row = Record<string, unknown> & { id: string };
const tables = new Map<unknown, Row[]>();
export const rowsOf = (table: unknown) => tables.get(table)!;

export function resetTables() {
  for (const table of [users, customerLoginTokens, merchantApplications]) tables.set(table, []);
}

const dialect = new PgDialect();
const camel = (s: string) => s.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());

function matches(row: Row, where: SQL): boolean {
  const { sql, params } = dialect.sqlToQuery(where);
  return sql.replace(/^\((.*)\)$/, "$1").split(" and ").every(term => {
    const m = /^(lower\()?"\w+"\."(\w+)"\)? (?:(=|<>) \$(\d+)|is null)$/.exec(term);
    if (!m) throw new Error(`fake db: unexpected predicate: ${sql}`);
    const [, lower, column, op, param] = m;
    const value = row[camel(column)];
    if (!op) return value == null;
    const equal = (lower ? String(value).toLowerCase() : value) === params[Number(param) - 1];
    return op === "=" ? equal : !equal;
  });
}

const DEFAULTS = new Map<unknown, Record<string, unknown>>([
  [users, { passwordHash: null, disabledAt: null }],
  [customerLoginTokens, { usedAt: null, applicationId: null }],
]);

/** Awaitable like a drizzle query, with the `.returning()`/`.limit()` tails the code uses. */
const query = (rows: Row[]) => Object.assign(Promise.resolve(rows), {
  limit: async (n: number) => rows.slice(0, n),
  returning: async () => rows,
});

export const db = {
  select: () => ({ from: (table: unknown) => ({ where: (where: SQL) => query(rowsOf(table).filter(r => matches(r, where))) }) }),
  insert: (table: unknown) => ({
    values: (values: Record<string, unknown>) => {
      const insert = () => {
        const row = { id: randomUUID(), ...DEFAULTS.get(table), ...values } as Row;
        rowsOf(table).push(row);
        return query([row]);
      };
      return {
        // The unique index on users.email, which is case-sensitive.
        onConflictDoNothing: () => (rowsOf(table).some(r => r.email === values.email) ? query([]) : insert()),
        returning: () => insert(),
        then: (resolve: (v: unknown) => void) => { insert(); resolve(undefined); },
      };
    },
  }),
  update: (table: unknown) => ({
    set: (patch: Record<string, unknown>) => ({
      where: (where: SQL) => {
        const hit = rowsOf(table).filter(r => matches(r, where));
        for (const r of hit) Object.assign(r, patch);
        return query(hit);
      },
    }),
  }),
  delete: (table: unknown) => ({
    where: async (where: SQL) => { tables.set(table, rowsOf(table).filter(r => !matches(r, where))); },
  }),
};
