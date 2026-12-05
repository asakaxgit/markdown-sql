import { toSqlParam } from './coerce.js';
import { createMarkdownSqlError, type Diagnostic } from './errors.js';
import { quoteIdentifier } from './model.js';
import type { IndexBackend } from './store.js';

/** Values that can be bound to a SQLite statement. */
export type SqlParam = string | number | bigint | null | Uint8Array;

/** Values SQLite returns for one cell. */
export type SqlValue = string | number | bigint | null | Uint8Array;

export type SqlRow = SqlValue[];

export interface SqlTable {
  readonly columns: readonly string[];
  readonly rows: readonly SqlRow[];
}

export type Driver = 'better-sqlite3' | 'node:sqlite';

/** The small slice of a synchronous SQLite driver that MarkdownSQL needs. */
export interface Engine {
  readonly driver: Driver;
  readonly exec: (sql: string) => void;
  readonly run: (sql: string, params: readonly SqlParam[]) => void;
  /** Runs a statement and returns rows as arrays, so joined columns with the same name survive. */
  readonly rows: (sql: string, params: readonly SqlParam[]) => SqlRow[];
  /** Like `rows`, plus the result column names in order. */
  readonly table: (sql: string, params: readonly SqlParam[]) => SqlTable;
  readonly close: () => void;
}

const messageOf = <T>(error: T): string => (error instanceof Error ? error.message : String(error));

const causeOf = <T>(error: T): { readonly cause?: Error } =>
  error instanceof Error ? { cause: error } : {};

const loadBetterSqlite3 = async () => {
  try {
    return await import('better-sqlite3');
  } catch (error) {
    throw createMarkdownSqlError(
      'CONFIG',
      `The better-sqlite3 driver could not be loaded (${messageOf(error)}). Install it with npm install better-sqlite3 (or rebuild it after a Node.js upgrade), or use the built-in node:sqlite driver.`,
      causeOf(error),
    );
  }
};

const loadNodeSqlite = async () => {
  try {
    return await import('node:sqlite');
  } catch (error) {
    throw createMarkdownSqlError(
      'CONFIG',
      `The node:sqlite driver is not available in Node.js ${process.versions.node} (${messageOf(error)}). It needs Node.js 22.16 or later; or install better-sqlite3 and set driver: 'better-sqlite3'.`,
      causeOf(error),
    );
  }
};

const openBetterSqlite3 = async (): Promise<Engine> => {
  const { default: Database } = await loadBetterSqlite3();
  const db = new Database(':memory:');
  return {
    driver: 'better-sqlite3',
    exec: (sql) => {
      db.exec(sql);
    },
    run: (sql, params) => {
      db.prepare<SqlParam[]>(sql).run(...params);
    },
    rows: (sql, params) => {
      // The generic arguments tell better-sqlite3 what this statement returns in raw mode.
      const statement = db.prepare<SqlParam[], SqlValue[]>(sql);
      if (!statement.reader) {
        statement.run(...params);
        return [];
      }
      return statement.raw(true).all(...params);
    },
    table: (sql, params) => {
      const statement = db.prepare<SqlParam[], SqlValue[]>(sql);
      if (!statement.reader) {
        statement.run(...params);
        return { columns: [], rows: [] };
      }
      return {
        columns: statement.columns().map((column) => column.name),
        rows: statement.raw(true).all(...params),
      };
    },
    close: () => {
      db.close();
    },
  };
};

const openNodeSqlite = async (): Promise<Engine> => {
  const { DatabaseSync } = await loadNodeSqlite();
  const db = new DatabaseSync(':memory:');
  const probe = db.prepare('SELECT 1');
  if (typeof probe.setReturnArrays !== 'function') {
    db.close();
    throw createMarkdownSqlError(
      'CONFIG',
      `The node:sqlite driver needs StatementSync#setReturnArrays (Node.js 22.16 or later); this is Node.js ${process.versions.node}. Upgrade Node.js, or install better-sqlite3 and set driver: 'better-sqlite3'.`,
    );
  }
  return {
    driver: 'node:sqlite',
    exec: (sql) => {
      db.exec(sql);
    },
    run: (sql, params) => {
      db.prepare(sql).run(...params);
    },
    rows: (sql, params) => {
      const statement = db.prepare(sql);
      statement.setReturnArrays(true);
      // With setReturnArrays each row is an array at runtime; Object.values keeps its order.
      return statement.all(...params).map((row) => Object.values(row));
    },
    table: (sql, params) => {
      const statement = db.prepare(sql);
      statement.setReturnArrays(true);
      return {
        columns: statement.columns().map((column) => column.name),
        rows: statement.all(...params).map((row) => Object.values(row)),
      };
    },
    close: () => {
      db.close();
    },
  };
};

/**
 * Opens the in-memory SQLite database. With an explicit `driver`, that driver or a `CONFIG` error.
 * Without one, Node's built-in `node:sqlite`; when this Node.js has no usable `node:sqlite`, falls
 * back to `better-sqlite3` (if installed) and reports a `startup-warning`.
 */
export const openEngine = async (
  driver: Driver | undefined,
  onDiagnostic: (diagnostic: Diagnostic) => void = () => undefined,
): Promise<Engine> => {
  if (driver === 'better-sqlite3') {
    return openBetterSqlite3();
  }
  if (driver === 'node:sqlite') {
    return openNodeSqlite();
  }
  try {
    return await openNodeSqlite();
  } catch (nodeError) {
    let engine: Engine;
    try {
      engine = await openBetterSqlite3();
    } catch (betterError) {
      throw createMarkdownSqlError(
        'CONFIG',
        `No SQLite driver is available. ${messageOf(nodeError)} ${messageOf(betterError)}`,
        causeOf(nodeError),
      );
    }
    onDiagnostic({
      code: 'startup-warning',
      table: '',
      file: '',
      message: `Using better-sqlite3 because node:sqlite is not usable here: ${messageOf(nodeError)} Set driver: 'better-sqlite3' to silence this warning.`,
    });
    return engine;
  }
};

/** Runs `task` with writes allowed, in one transaction. Queries run with `query_only` on. */
const writing = (engine: Engine, task: () => void) => {
  engine.exec('PRAGMA query_only = OFF');
  engine.exec('BEGIN');
  try {
    task();
    engine.exec('COMMIT');
  } catch (error) {
    engine.exec('ROLLBACK');
    throw error;
  } finally {
    engine.exec('PRAGMA query_only = ON');
  }
};

/**
 * The SQLite index behind `markdown-sql` and `markdown-sql/drizzle`. Every write is synchronous inside one call, so
 * turning `query_only` off can never interleave with a user query.
 */
export const createSqliteBackend = (engine: Engine): IndexBackend<SqlParam> => {
  return {
    toParam: toSqlParam,
    evaluate: async (query) => engine.rows(query.sql, query.params)[0]?.[0] ?? null,
    apply: async (model, changes) => {
      const table = quoteIdentifier(model.name);
      const deleteSql = `DELETE FROM ${table} WHERE ${quoteIdentifier(model.keyColumn.name)} = ?`;
      writing(engine, () => {
        for (const key of changes.deleteKeys) {
          engine.run(deleteSql, [key]);
        }
        for (const row of changes.rows) {
          engine.run(
            `INSERT INTO ${table} (${row.columns.map(quoteIdentifier).join(', ')}) VALUES (${row.columns
              .map(() => '?')
              .join(', ')})`,
            row.params,
          );
        }
      });
    },
  };
};
