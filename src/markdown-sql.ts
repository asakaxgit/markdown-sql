import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { toSqlParam } from './coerce.js';
import {
  addColumnStatements,
  buildMarkdownSqlModel,
  type ColumnDefinition,
  type ColumnType,
  extendMarkdownSqlModel,
  inferColumns,
  type MarkdownSqlTableOptions,
} from './columns.js';
import { type BaseOptions, type MarkdownSqlIndex, openIndex } from './core.js';
import {
  createSqliteBackend,
  type Driver,
  type Engine,
  openEngine,
  type SqlParam,
  type SqlValue,
  writing,
} from './engine.js';
import { createMarkdownSqlError, findMarkdownSqlError } from './errors.js';
import { type ColumnRole, quoteIdentifier, type TableModel } from './model.js';
import { closedError, READ_STATEMENT, readOnlyError } from './read-only.js';
import type { ExtendedModel } from './store.js';
import type { DynamicTables } from './watcher.js';

export interface MarkdownSqlOptions extends BaseOptions {
  /**
   * Tables by SQL name. Left out, every sub-folder of `root` (except ones starting with `.` or
   * `_`) is a table named after the folder, with columns inferred from its files.
   */
  readonly tables?: Readonly<Record<string, MarkdownSqlTableOptions>>;
  /**
   * SQLite driver for the in-memory index. Defaults to Node's built-in `node:sqlite`.
   * `better-sqlite3` is an optional peer dependency: install it to use `driver: 'better-sqlite3'`.
   * A driver that can't load is a `CONFIG` error; there is no fallback to the other one.
   */
  readonly driver?: Driver;
}

/** A value bound to a `?` placeholder. Booleans are bound as `1` and `0`. */
export type MarkdownSqlParam = SqlParam | boolean;

/** One result row, keyed by result column name. When two columns share a name, the last wins. */
export interface MarkdownSqlRow {
  readonly [column: string]: SqlValue;
}

export interface ColumnInfo {
  readonly name: string;
  readonly type: ColumnType;
  readonly role: ColumnRole;
  readonly required: boolean;
}

export interface TableInfo {
  readonly table: string;
  readonly dir: string;
  readonly columns: readonly ColumnInfo[];
}

export interface MarkdownSql extends MarkdownSqlIndex {
  /**
   * Runs one read-only SQL statement (`SELECT`, `WITH`, `VALUES` or `EXPLAIN`) with `?`
   * parameters and returns its rows.
   */
  readonly query: (
    sql: string,
    params?: readonly MarkdownSqlParam[],
  ) => Promise<readonly MarkdownSqlRow[]>;
  /**
   * Tagged-template form of `query`: every `${value}` becomes a bound parameter, never SQL text.
   *
   * @example
   * const rows = await md.sql`select title from posts where views > ${100}`;
   */
  readonly sql: (
    strings: TemplateStringsArray,
    ...values: readonly MarkdownSqlParam[]
  ) => Promise<readonly MarkdownSqlRow[]>;
  /**
   * The tables and columns of the index, including inferred ones and, without `tables`, tables
   * added for folders created while watching.
   */
  readonly tables: () => readonly TableInfo[];
}

const isSqliteReadOnlyError = <T>(error: T): error is T & Error =>
  error instanceof Error && /readonly|read-only|query_only/i.test(error.message);

/** Folders starting with `.` or `_` are not tables. */
const isTableDir = (name: string): boolean => !/^[._]/.test(name);

const discoverTables = async (
  root: string,
  allowEmpty: boolean,
): Promise<Readonly<Record<string, MarkdownSqlTableOptions>>> => {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    throw createMarkdownSqlError(
      'CONFIG',
      `Cannot read the root folder ${root}: ${error instanceof Error ? error.message : String(error)}`,
      error instanceof Error ? { cause: error } : {},
    );
  }
  const tables = entries
    .filter((entry) => entry.isDirectory() && isTableDir(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  // While watching, folders that show up later become tables, so an empty root is fine.
  if (tables.length === 0 && !allowEmpty) {
    throw createMarkdownSqlError('CONFIG', `The root folder ${root} has no table folders.`);
  }
  return Object.fromEntries(tables.map((table) => [table, {}]));
};

const buildModel = async (
  options: MarkdownSqlOptions,
  table: string,
  tableOptions: MarkdownSqlTableOptions,
): Promise<TableModel> => {
  const reserved = [tableOptions.key ?? 'id'];
  if (tableOptions.body !== false) {
    reserved.push(tableOptions.body ?? 'body');
  }
  const columns =
    tableOptions.columns ??
    (await inferColumns(
      join(resolve(options.root), tableOptions.dir ?? table),
      options.extensions ?? ['.md'],
      reserved,
    ));
  return buildMarkdownSqlModel(table, tableOptions, columns);
};

const buildModels = async (options: MarkdownSqlOptions): Promise<readonly TableModel[]> => {
  const tables =
    options.tables ??
    (await discoverTables(
      resolve(options.root),
      options.watch !== undefined && options.watch !== false,
    ));
  const entries = Object.entries(tables);
  if (entries.length === 0 && options.tables !== undefined) {
    throw createMarkdownSqlError('CONFIG', 'tables is empty: declare at least one table.');
  }
  const models: TableModel[] = [];
  for (const [table, tableOptions] of entries) {
    models.push(await buildModel(options, table, tableOptions));
  }
  return models;
};

/** Without `tables`, folders created or removed under root while watching add or drop tables. */
const dynamicTables = (options: MarkdownSqlOptions, engine: Engine): DynamicTables => ({
  isTableDir,
  add: async (dir) => {
    const model = await buildModel(options, dir, {});
    writing(engine, () => {
      engine.exec(model.ddl);
    });
    return model;
  },
  drop: async (model) => {
    writing(engine, () => {
      engine.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(model.name)}`);
    });
  },
});

/**
 * Adds a column for every frontmatter key of an inferred table that has none, with the type the
 * files now give it. Existing columns keep their types: SQLite can't change a column's type in
 * place, and rebuilding the table under a running watcher could break a query in between.
 * Tables with declared `columns` never change.
 */
const extendTable =
  (options: MarkdownSqlOptions, engine: Engine) =>
  async (model: TableModel): Promise<ExtendedModel | undefined> => {
    const tableOptions = options.tables === undefined ? {} : options.tables[model.schemaKey];
    if (tableOptions === undefined || tableOptions.columns !== undefined) {
      return undefined;
    }
    const reserved = [model.keyColumn.name];
    if (tableOptions.body !== false) {
      reserved.push(tableOptions.body ?? 'body');
    }
    const inferred = await inferColumns(
      join(resolve(options.root), model.dir),
      options.extensions ?? ['.md'],
      reserved,
    );
    const known = new Set(model.columns.map((column) => column.key));
    const added = Object.fromEntries(Object.entries(inferred).filter(([key]) => !known.has(key)));
    if (Object.keys(added).length === 0) {
      return undefined;
    }
    writing(engine, () => {
      for (const statement of addColumnStatements(model.name, added)) {
        engine.exec(statement);
      }
    });
    return { model: extendMarkdownSqlModel(model, added), added: Object.keys(added) };
  };

const TYPES_BY_SQL: Readonly<Record<string, ColumnType>> = { integer: 'integer', real: 'real' };

const typeOf = (kind: string, sqlType: string): ColumnType => {
  if (kind === 'boolean' || kind === 'date' || kind === 'json') {
    return kind;
  }
  return TYPES_BY_SQL[sqlType] ?? 'text';
};

const tableInfo = (model: TableModel): TableInfo => ({
  table: model.name,
  dir: model.dir,
  columns: model.columns.map((column) => ({
    name: column.name,
    type: typeOf(column.spec.kind, column.spec.sqlType),
    role: column.role,
    required: column.spec.notNull,
  })),
});

const runQuery = (
  engine: Engine,
  statement: string,
  params: readonly MarkdownSqlParam[],
): MarkdownSqlRow[] => {
  if (!READ_STATEMENT.test(statement)) {
    throw readOnlyError(statement);
  }
  try {
    const result = engine.table(statement, params.map(toSqlParam));
    return result.rows.map(
      (row): MarkdownSqlRow =>
        Object.fromEntries(result.columns.map((column, index) => [column, row[index] ?? null])),
    );
  } catch (error) {
    if (isSqliteReadOnlyError(error) && findMarkdownSqlError(error) === undefined) {
      throw readOnlyError(statement, error);
    }
    throw error;
  }
};

/**
 * Loads folders of markdown files into an in-memory SQLite database and queries them with plain,
 * read-only SQL. No ORM needed: tables come from the folders and columns from the frontmatter,
 * inferred or declared in `tables`.
 *
 * For Drizzle, import `drizzleMd` from `markdown-sql/drizzle` (SQLite) or `markdown-sql/pg` (PGlite) instead.
 *
 * @example
 * const md = await markdownSql({ root: 'content' });
 * const posts = await md.sql`select id, title from posts where draft = ${false} order by id`;
 */
export const markdownSql = async (options: MarkdownSqlOptions): Promise<MarkdownSql> => {
  const models = await buildModels(options);
  const engine = await openEngine(options.driver);
  try {
    for (const model of models) {
      engine.exec(model.ddl);
    }
    engine.exec('PRAGMA query_only = ON');
  } catch (error) {
    engine.close();
    throw error;
  }

  const index = await openIndex({
    options,
    models,
    backend: createSqliteBackend(engine),
    closeBackend: async () => {
      engine.close();
    },
    ...(options.tables === undefined ? { dynamic: dynamicTables(options, engine) } : {}),
    extendTable: extendTable(options, engine),
  });

  const query = async (statement: string, params: readonly MarkdownSqlParam[] = []) => {
    if (index.isClosed()) {
      throw closedError();
    }
    return runQuery(engine, statement, params);
  };

  const { isClosed: _, models: currentModels, ...rest } = index;
  return {
    ...rest,
    query,
    sql: (strings, ...values) => query(strings.join('?'), values),
    tables: () => currentModels().map(tableInfo),
  };
};

export type { ColumnDefinition, ColumnType, MarkdownSqlTableOptions };
