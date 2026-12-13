import { applyD1Migrations, env } from 'cloudflare:test';
import { describe, expect, inject, it } from 'vitest';

type Column = {
  readonly type: string;
  readonly notNull: number;
  readonly defaultValue: string | null;
  readonly primaryKeyPosition: number;
};

type Index = {
  readonly unique: number;
  readonly definition: string | null;
};

type Shape = {
  readonly tables: Record<string, Record<string, Column>>;
  readonly indexes: Record<string, Record<string, Index>>;
};

type ColumnRow = {
  tbl: string;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
};

type IndexRow = {
  tbl: string;
  name: string;
  is_unique: number;
  sql: string | null;
};

const ignoredNames = new Set(['d1_migrations']);
const isUserObject = (name: string) =>
  !ignoredNames.has(name) && !name.startsWith('sqlite_') && !name.startsWith('_cf_');

const normalise = (sql: string | null) =>
  sql === null ? null : sql.replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1').trim().toLowerCase();

async function readShape(): Promise<Shape> {
  const columns = await env.DB.prepare(
    `SELECT m.name AS tbl, p.name AS name, p.type AS type, p."notnull" AS "notnull",
            p.dflt_value AS dflt_value, p.pk AS pk
       FROM sqlite_master m, pragma_table_info(m.name) p
      WHERE m.type = 'table'`,
  ).all<ColumnRow>();
  const indexes = await env.DB.prepare(
    `SELECT m.tbl_name AS tbl, m.name AS name,
            (SELECT "unique" FROM pragma_index_list(m.tbl_name) l WHERE l.name = m.name) AS is_unique,
            m.sql AS sql
       FROM sqlite_master m
      WHERE m.type = 'index'`,
  ).all<IndexRow>();

  const tables: Record<string, Record<string, Column>> = {};
  columns.results.filter(({ tbl }) => isUserObject(tbl)).forEach((row) => {
    tables[row.tbl] = {
      ...tables[row.tbl],
      [row.name]: {
        type: row.type,
        notNull: row.notnull,
        defaultValue: normalise(row.dflt_value),
        primaryKeyPosition: row.pk,
      },
    };
  });

  const indexesByTable: Record<string, Record<string, Index>> = {};
  indexes.results.filter(({ name }) => isUserObject(name)).forEach((row) => {
    indexesByTable[row.tbl] = {
      ...indexesByTable[row.tbl],
      [row.name]: { unique: row.is_unique, definition: normalise(row.sql) },
    };
  });

  return { tables, indexes: indexesByTable };
}

const statementsOf = (sql: string) =>
  sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);

async function dropEveryUserObject() {
  const objects = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).all<{ name: string }>();
  await env.DB.batch(
    objects.results
      .filter(({ name }) => isUserObject(name))
      .map(({ name }) => env.DB.prepare(`DROP TABLE "${name}"`)),
  );
}

describe('schema.sql', () => {
  it('describes the same tables, columns and indexes as the migration chain', async () => {
    await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
    const fromMigrations = await readShape();

    await dropEveryUserObject();
    await env.DB.batch(statementsOf(inject('schemaSql')).map((statement) => env.DB.prepare(statement)));
    const fromSchemaFile = await readShape();

    expect(fromSchemaFile).toEqual(fromMigrations);
  });
});
