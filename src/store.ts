import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { buildRow, type RowValues } from './coerce.js';
import type { Diagnostic } from './errors.js';
import { parseMarkdown } from './frontmatter.js';
import type { RowContext, TableModel } from './model.js';

export type ChangeType = 'add' | 'change' | 'unlink' | 'invalid';

/** One file whose row was added, changed, removed, or dropped because it became invalid. */
export interface ChangeEvent {
  readonly type: ChangeType;
  /** Schema key of the table. */
  readonly table: string;
  /** File path relative to `root`, with forward slashes. */
  readonly file: string;
  /** File name without extension, which is the row's key. */
  readonly key: string;
  readonly diagnostics: readonly Diagnostic[];
}

export interface TableReport {
  readonly table: string;
  readonly dir: string;
  /** Files loaded as rows. */
  readonly rows: number;
  /** Files left out because of diagnostics. */
  readonly skipped: number;
  /** Frontmatter keys that match no column, with the number of files that use each. */
  readonly unknownKeys: Readonly<Record<string, number>>;
}

interface FileEntry<TParam> {
  readonly checksum: string;
  /** Key bound in the index, or undefined when the file is invalid and has no row. */
  readonly key: TParam | undefined;
  readonly diagnostics: readonly Diagnostic[];
  readonly unknownKeys: readonly string[];
}

export interface TableState<TParam> {
  /** Replaced, never edited, when the table gets new columns. */
  model: TableModel;
  readonly absoluteDir: string;
  readonly files: Map<string, FileEntry<TParam>>;
}

/** Row changes for one table: delete these keys, then insert these rows. */
export interface TableChanges<TParam> {
  readonly deleteKeys: readonly TParam[];
  readonly rows: readonly RowValues<TParam>[];
}

/** The index database behind a store: SQLite or PGlite. */
export interface IndexBackend<TParam> extends RowContext<TParam> {
  /**
   * Applies `changes` to one table atomically. When it rejects, nothing changed; the store then
   * retries file by file to find the one that failed.
   */
  readonly apply: (model: TableModel, changes: TableChanges<TParam>) => Promise<void>;
}

/** A table model that gained columns, and the names of the new columns. */
export interface ExtendedModel {
  readonly model: TableModel;
  readonly added: readonly string[];
}

export interface StoreOptions<TParam> {
  readonly backend: IndexBackend<TParam>;
  readonly models: readonly TableModel[];
  readonly root: string;
  readonly extensions: readonly string[];
  readonly onDiagnostic: (diagnostic: Diagnostic) => void;
  /**
   * For tables whose columns are inferred: adds a column to the index for every frontmatter key
   * that has none yet, and returns the new model, or `undefined` when there is nothing to add.
   * Called before a batch that holds unknown keys is applied.
   */
  readonly extendTable?: (model: TableModel) => Promise<ExtendedModel | undefined>;
}

export interface Store<TParam> {
  /** Absolute root folder. */
  readonly root: string;
  /** The current tables. Tables added or removed while watching change this array in place. */
  readonly tables: readonly TableState<TParam>[];
  /** Adds an empty table state for a model whose table already exists in the index. */
  readonly addTable: (model: TableModel) => TableState<TParam>;
  /**
   * Forgets a table and returns an `unlink` event for each of its rows. The caller drops the table
   * from the index.
   */
  readonly removeTable: (state: TableState<TParam>) => ChangeEvent[];
  readonly isRowFile: (fileName: string) => boolean;
  /** Re-reads one file. A new frontmatter key can also change other files' rows; see `withNewColumns`. */
  readonly syncFile: (state: TableState<TParam>, fileName: string) => Promise<ChangeEvent[]>;
  readonly syncTable: (state: TableState<TParam>) => Promise<ChangeEvent[]>;
  readonly syncAll: () => Promise<ChangeEvent[]>;
  readonly diagnostics: () => Diagnostic[];
  readonly report: () => TableReport[];
}

/** What reading one file decided. Nothing is applied until `commit`. */
type FilePlan<TParam> =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'remove' }
  | {
      readonly kind: 'invalid';
      readonly checksum: string;
      readonly diagnostics: readonly Diagnostic[];
      readonly unknownKeys: readonly string[];
    }
  | {
      readonly kind: 'row';
      readonly checksum: string;
      readonly row: RowValues<TParam>;
      readonly unknownKeys: readonly string[];
    };

interface PlannedFile<TParam> {
  readonly fileName: string;
  readonly plan: FilePlan<TParam>;
}

const unknownKeysOf = <TParam>(plan: FilePlan<TParam>): readonly string[] =>
  plan.kind === 'row' || plan.kind === 'invalid' ? plan.unknownKeys : [];

const TEMP_SUFFIXES = ['~', '.swp', '.swx', '.tmp', '.bak'];

const errorCode = <T>(error: T): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;

const errorMessage = <T>(error: T): string =>
  error instanceof Error ? error.message : String(error);

export const createStore = <TParam>(options: StoreOptions<TParam>): Store<TParam> => {
  const { backend, onDiagnostic } = options;
  const extensions = options.extensions.map((extension) => extension.toLowerCase());

  const tableState = (model: TableModel): TableState<TParam> => ({
    model,
    absoluteDir: join(options.root, model.dir),
    files: new Map(),
  });

  const tables = options.models.map(tableState);

  const addTable = (model: TableModel): TableState<TParam> => {
    const state = tableState(model);
    tables.push(state);
    return state;
  };

  const isRowFile = (fileName: string): boolean => {
    const lower = fileName.toLowerCase();
    return (
      !fileName.startsWith('.') &&
      !fileName.startsWith('#') &&
      !TEMP_SUFFIXES.some((suffix) => lower.endsWith(suffix)) &&
      extensions.some((extension) => lower.endsWith(extension) && lower.length > extension.length)
    );
  };

  const stemOf = (fileName: string): string => {
    const lower = fileName.toLowerCase();
    const extension = extensions.find((candidate) => lower.endsWith(candidate)) ?? '';
    return fileName.slice(0, fileName.length - extension.length);
  };

  const relativePath = (state: TableState<TParam>, fileName: string): string =>
    relative(options.root, join(state.absoluteDir, fileName)).split(sep).join('/');

  const event = (
    type: ChangeEvent['type'],
    state: TableState<TParam>,
    fileName: string,
    diagnostics: readonly Diagnostic[] = [],
  ): ChangeEvent => ({
    type,
    table: state.model.schemaKey,
    file: relativePath(state, fileName),
    key: stemOf(fileName),
    diagnostics,
  });

  const planFile = async (
    state: TableState<TParam>,
    fileName: string,
    force = false,
  ): Promise<FilePlan<TParam>> => {
    if (!isRowFile(fileName)) {
      return { kind: 'unchanged' };
    }
    const file = relativePath(state, fileName);
    const invalid = (
      checksum: string,
      diagnostics: readonly Diagnostic[],
      unknownKeys: readonly string[] = [],
    ): FilePlan<TParam> => ({ kind: 'invalid', checksum, diagnostics, unknownKeys });
    let source: string;
    try {
      source = await readFile(join(state.absoluteDir, fileName), 'utf8');
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { kind: 'remove' };
      }
      if (code === 'EISDIR') {
        return { kind: 'unchanged' };
      }
      return invalid('', [
        { code: 'read-error', table: state.model.schemaKey, file, message: errorMessage(error) },
      ]);
    }
    const checksum = createHash('sha256').update(source).digest('hex');
    if (!force && state.files.get(fileName)?.checksum === checksum) {
      return { kind: 'unchanged' };
    }
    const parsed = parseMarkdown(source);
    if (!parsed.ok) {
      return invalid(checksum, [
        {
          code: 'invalid-frontmatter',
          table: state.model.schemaKey,
          file,
          message: parsed.message,
        },
      ]);
    }
    const outcome = await buildRow(state.model, parsed.file, stemOf(fileName), file, backend);
    if (!outcome.ok) {
      return invalid(checksum, outcome.diagnostics, outcome.unknownKeys);
    }
    return { kind: 'row', checksum, row: outcome.row, unknownKeys: outcome.unknownKeys };
  };

  /** Updates the file state after its change was applied and returns the event. */
  const record = (
    state: TableState<TParam>,
    item: PlannedFile<TParam>,
  ): ChangeEvent | undefined => {
    const { fileName, plan } = item;
    const entries = state.files;
    const previous = entries.get(fileName);
    switch (plan.kind) {
      case 'unchanged':
        return undefined;
      case 'remove':
        if (previous === undefined) {
          return undefined;
        }
        entries.delete(fileName);
        return event('unlink', state, fileName);
      case 'invalid':
        entries.set(fileName, {
          checksum: plan.checksum,
          key: undefined,
          diagnostics: plan.diagnostics,
          unknownKeys: plan.unknownKeys,
        });
        for (const diagnostic of plan.diagnostics) {
          onDiagnostic(diagnostic);
        }
        return event('invalid', state, fileName, plan.diagnostics);
      case 'row':
        entries.set(fileName, {
          checksum: plan.checksum,
          key: plan.row.key,
          diagnostics: [],
          unknownKeys: plan.unknownKeys,
        });
        return event(previous?.key === undefined ? 'add' : 'change', state, fileName);
    }
  };

  const changesFor = (
    state: TableState<TParam>,
    items: readonly PlannedFile<TParam>[],
  ): TableChanges<TParam> => {
    const entries = state.files;
    const deleteKeys: TParam[] = [];
    const rows: RowValues<TParam>[] = [];
    for (const { fileName, plan } of items) {
      const previousKey = entries.get(fileName)?.key;
      if (previousKey !== undefined) {
        deleteKeys.push(previousKey);
      }
      if (plan.kind === 'row') {
        deleteKeys.push(plan.row.key);
        rows.push(plan.row);
      }
    }
    return { deleteKeys, rows };
  };

  /**
   * Applies planned files for one table in one batch. When the batch fails, each file is applied
   * on its own, and a file whose row the database rejects is reported as a `sql-error`.
   */
  const commit = async (
    state: TableState<TParam>,
    planned: readonly PlannedFile<TParam>[],
  ): Promise<ChangeEvent[]> => {
    const items = planned.filter((item) => item.plan.kind !== 'unchanged');
    const changes = changesFor(state, items);
    try {
      if (changes.deleteKeys.length > 0 || changes.rows.length > 0) {
        await backend.apply(state.model, changes);
      }
    } catch (error) {
      const [only] = items;
      if (items.length > 1) {
        const events: ChangeEvent[] = [];
        for (const item of items) {
          events.push(...(await commit(state, [item])));
        }
        return events;
      }
      if (only === undefined || only.plan.kind !== 'row') {
        throw error;
      }
      const sqlError: PlannedFile<TParam> = {
        fileName: only.fileName,
        plan: {
          kind: 'invalid',
          checksum: only.plan.checksum,
          diagnostics: [
            {
              code: 'sql-error',
              table: state.model.schemaKey,
              file: relativePath(state, only.fileName),
              message: errorMessage(error),
            },
          ],
          unknownKeys: [],
        },
      };
      return commit(state, [sqlError]);
    }
    return items.flatMap((item) => {
      const recorded = record(state, item);
      return recorded === undefined ? [] : [recorded];
    });
  };

  /**
   * When the batch holds frontmatter keys that have no column and the table's columns are
   * inferred, adds the columns, then plans again the files that use the new keys, here and in the
   * rest of the table, so their values land in the new columns. Existing columns keep their types.
   * A failure is reported as a `watch-error` and the batch is applied as it is.
   */
  const withNewColumns = async (
    state: TableState<TParam>,
    planned: readonly PlannedFile<TParam>[],
  ): Promise<readonly PlannedFile<TParam>[]> => {
    if (
      options.extendTable === undefined ||
      !planned.some((item) => unknownKeysOf(item.plan).length > 0)
    ) {
      return planned;
    }
    let extended: ExtendedModel | undefined;
    try {
      extended = await options.extendTable(state.model);
    } catch (error) {
      onDiagnostic({
        code: 'watch-error',
        table: state.model.schemaKey,
        file: state.model.dir,
        message: `cannot add columns for new frontmatter keys: ${errorMessage(error)}`,
      });
      return planned;
    }
    if (extended === undefined) {
      return planned;
    }
    state.model = extended.model;
    onDiagnostic({
      code: 'table-extended',
      table: extended.model.schemaKey,
      file: extended.model.dir,
      message: `table "${extended.model.name}" got new columns for frontmatter keys: ${extended.added.join(', ')}`,
    });
    const added = new Set(extended.added);
    const usesNewKey = (keys: readonly string[]) => keys.some((key) => added.has(key));
    const result: PlannedFile<TParam>[] = [];
    for (const item of planned) {
      result.push(
        usesNewKey(unknownKeysOf(item.plan))
          ? { fileName: item.fileName, plan: await planFile(state, item.fileName, true) }
          : item,
      );
    }
    for (const [fileName, entry] of state.files) {
      if (usesNewKey(entry.unknownKeys) && !planned.some((item) => item.fileName === fileName)) {
        result.push({ fileName, plan: await planFile(state, fileName, true) });
      }
    }
    return result;
  };

  const syncFile = async (state: TableState<TParam>, fileName: string): Promise<ChangeEvent[]> => {
    const planned = await withNewColumns(state, [
      { fileName, plan: await planFile(state, fileName) },
    ]);
    return commit(state, planned);
  };

  const listFiles = async (state: TableState<TParam>): Promise<string[]> => {
    try {
      const entries = await readdir(state.absoluteDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && isRowFile(entry.name))
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return [];
      }
      throw error;
    }
  };

  const syncTable = async (state: TableState<TParam>): Promise<ChangeEvent[]> => {
    const present = await listFiles(state);
    const planned: PlannedFile<TParam>[] = [...state.files.keys()]
      .filter((fileName) => !present.includes(fileName))
      .map((fileName) => ({ fileName, plan: { kind: 'remove' } }));
    for (const fileName of present) {
      planned.push({ fileName, plan: await planFile(state, fileName) });
    }
    return commit(state, await withNewColumns(state, planned));
  };

  const syncAll = async (): Promise<ChangeEvent[]> => {
    const events: ChangeEvent[] = [];
    for (const state of tables) {
      events.push(...(await syncTable(state)));
    }
    return events;
  };

  const diagnostics = (): Diagnostic[] =>
    tables.flatMap((state) => [...state.files.values()].flatMap((entry) => entry.diagnostics));

  const report = (): TableReport[] =>
    tables.map((state) => {
      const entries = [...state.files.values()];
      const counts = new Map<string, number>();
      for (const key of entries.flatMap((entry) => entry.unknownKeys)) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const unknownKeys = Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
      return {
        table: state.model.schemaKey,
        dir: state.model.dir,
        rows: entries.filter((entry) => entry.key !== undefined).length,
        skipped: entries.filter((entry) => entry.key === undefined).length,
        unknownKeys,
      };
    });

  const removeTable = (state: TableState<TParam>): ChangeEvent[] => {
    const position = tables.indexOf(state);
    if (position === -1) {
      return [];
    }
    tables.splice(position, 1);
    const events = [...state.files]
      .filter(([, entry]) => entry.key !== undefined)
      .map(([fileName]) => event('unlink', state, fileName));
    state.files.clear();
    return events;
  };

  return {
    root: options.root,
    tables,
    addTable,
    removeTable,
    isRowFile,
    syncFile,
    syncTable,
    syncAll,
    diagnostics,
    report,
  };
};
