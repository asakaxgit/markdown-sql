import { type FSWatcher, watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Diagnostic } from './errors.js';
import type { TableModel } from './model.js';
import type { ChangeEvent, Store, TableState } from './store.js';

export interface WatchOptions {
  /** Wait this long after the last event for a file before reading it. Defaults to 50 ms. */
  readonly debounceMs?: number;
  /** Keep the process alive while watching. Defaults to true. */
  readonly persistent?: boolean;
}

export interface Watcher {
  readonly close: () => void;
}

/**
 * Tables that follow the folders under `root`: the plain `markdown-sql` entry without `tables`.
 * While watching, a new folder becomes a table and a removed folder drops its table.
 */
export interface DynamicTables {
  /** Whether a folder name under `root` is a table folder. */
  readonly isTableDir: (name: string) => boolean;
  /** Infers the model for a new folder and creates its table in the index. */
  readonly add: (dir: string) => Promise<TableModel>;
  /** Drops a table from the index. */
  readonly drop: (model: TableModel) => Promise<void>;
}

export interface WatcherContext<TParam> {
  readonly store: Store<TParam>;
  readonly enqueue: (task: () => Promise<ChangeEvent[]>) => void;
  readonly onDiagnostic: (diagnostic: Diagnostic) => void;
  readonly dynamic?: DynamicTables;
}

const WHOLE_TABLE = Symbol('whole table');
const ROOT = '\0root';

const messageOf = <T>(error: T): string => (error instanceof Error ? error.message : String(error));

const isDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Watches each table folder with fs.watch. Events are debounced per file, then the file is
 * re-read; its checksum decides whether anything changed. When the platform does not report a
 * file name, the whole folder is re-scanned.
 *
 * `root` is watched too. A table folder that appears is watched and loaded, and one that
 * disappears is unwatched and emptied. With `dynamic`, a new folder becomes a table once it holds
 * a row file (until then it is watched as pending), and a removed folder drops its table.
 */
export const startWatcher = <TParam>(
  context: WatcherContext<TParam>,
  options: WatchOptions = {},
): Watcher => {
  const { store, enqueue, onDiagnostic, dynamic } = context;
  const debounceMs = options.debounceMs ?? 50;
  const persistent = options.persistent ?? true;
  const timers = new Map<string, NodeJS.Timeout>();
  const tableWatchers = new Map<TableState<TParam>, FSWatcher>();
  /** Folders under root that may become tables once they hold a row file, by folder name. */
  const pending = new Map<string, FSWatcher>();
  let rootWatcher: FSWatcher | undefined;
  let closed = false;

  const debounce = (timerKey: string, task: () => Promise<ChangeEvent[]>) => {
    clearTimeout(timers.get(timerKey));
    const timer = setTimeout(() => {
      timers.delete(timerKey);
      enqueue(task);
    }, debounceMs);
    if (!persistent) {
      timer.unref();
    }
    timers.set(timerKey, timer);
  };

  const schedule = (state: TableState<TParam>, fileName: string | typeof WHOLE_TABLE) => {
    const timerKey = `${state.model.schemaKey}\0${typeof fileName === 'string' ? fileName : '*'}`;
    debounce(timerKey, async () => {
      // The table may have been dropped while this update waited.
      if (!store.tables.includes(state)) {
        return [];
      }
      if (typeof fileName !== 'string') {
        return store.syncTable(state);
      }
      const changed = await store.syncFile(state, fileName);
      return changed === undefined ? [] : [changed];
    });
  };

  const watchError = (table: string, file: string, message: string) => {
    onDiagnostic({ code: 'watch-error', table, file, message });
  };

  /** Starts an fs.watch, or returns undefined when the folder does not exist (yet). */
  const watchFolder = (
    path: string,
    listener: (fileName: string | null) => void,
    report: (message: string) => void,
  ): FSWatcher | undefined => {
    try {
      const watcher = watch(path, { persistent }, (_, fileName) => listener(fileName));
      watcher.on('error', (error) => {
        // A folder removed while watched is handled by the root watcher.
        if (!('code' in error && (error.code === 'ENOENT' || error.code === 'EPERM'))) {
          report(error.message);
        }
      });
      return watcher;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        report(`cannot watch folder: ${messageOf(error)}`);
      }
      return undefined;
    }
  };

  const watchTable = (state: TableState<TParam>) => {
    const watcher = watchFolder(
      state.absoluteDir,
      (fileName) => {
        if (fileName === null) {
          schedule(state, WHOLE_TABLE);
        } else if (store.isRowFile(fileName)) {
          schedule(state, fileName);
        }
      },
      (message) => watchError(state.model.schemaKey, state.model.dir, message),
    );
    if (watcher !== undefined) {
      tableWatchers.set(state, watcher);
    }
  };

  const unwatchTable = (state: TableState<TParam>) => {
    tableWatchers.get(state)?.close();
    tableWatchers.delete(state);
    const prefix = `${state.model.schemaKey}\0`;
    for (const [timerKey, timer] of timers) {
      if (timerKey.startsWith(prefix)) {
        clearTimeout(timer);
        timers.delete(timerKey);
      }
    }
  };

  const scheduleRootScan = () => {
    debounce(ROOT, () => scanRoot());
  };

  const hasRowFile = async (path: string): Promise<boolean> => {
    try {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.some((entry) => entry.isFile() && store.isRowFile(entry.name));
    } catch {
      return false;
    }
  };

  const tableAdded = async (dir: string): Promise<ChangeEvent[]> => {
    if (dynamic === undefined) {
      return [];
    }
    const model = await dynamic.add(dir);
    const state = store.addTable(model);
    watchTable(state);
    onDiagnostic({
      code: 'table-added',
      table: model.schemaKey,
      file: dir,
      message: `table "${model.name}" added for the new folder ${dir}`,
    });
    return store.syncTable(state);
  };

  const tableRemoved = async (state: TableState<TParam>): Promise<ChangeEvent[]> => {
    unwatchTable(state);
    if (dynamic === undefined) {
      // A declared table stays, empty, until its folder comes back.
      return store.syncTable(state);
    }
    const events = store.removeTable(state);
    await dynamic.drop(state.model);
    onDiagnostic({
      code: 'table-removed',
      table: state.model.schemaKey,
      file: state.model.dir,
      message: `table "${state.model.name}" dropped because its folder ${state.model.dir} was removed`,
    });
    return events;
  };

  /** Compares the folders under root with the tables and applies the difference. */
  const scanRoot = async (): Promise<ChangeEvent[]> => {
    if (closed) {
      return [];
    }
    const events: ChangeEvent[] = [];
    for (const state of [...store.tables]) {
      const exists = await isDirectory(state.absoluteDir);
      if (exists && !tableWatchers.has(state)) {
        watchTable(state);
        events.push(...(await store.syncTable(state)));
      } else if (!exists && (tableWatchers.has(state) || dynamic !== undefined)) {
        events.push(...(await tableRemoved(state)));
      }
    }
    if (dynamic === undefined) {
      return events;
    }
    let names: string[];
    try {
      names = (await readdir(store.root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && dynamic.isTableDir(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    } catch (error) {
      watchError('', '', `cannot read the root folder: ${messageOf(error)}`);
      return events;
    }
    for (const [name, watcher] of pending) {
      if (!names.includes(name)) {
        watcher.close();
        pending.delete(name);
      }
    }
    const known = new Set(store.tables.map((state) => state.model.dir));
    for (const name of names.filter((candidate) => !known.has(candidate))) {
      const path = join(store.root, name);
      if (!(await hasRowFile(path))) {
        // Wait for the first row file, so columns can be inferred from it.
        if (!pending.has(name)) {
          const watcher = watchFolder(path, scheduleRootScan, (message) =>
            watchError('', name, message),
          );
          if (watcher !== undefined) {
            pending.set(name, watcher);
          }
        }
        continue;
      }
      pending.get(name)?.close();
      pending.delete(name);
      try {
        events.push(...(await tableAdded(name)));
      } catch (error) {
        watchError('', name, `cannot add a table for the folder: ${messageOf(error)}`);
      }
    }
    return events;
  };

  for (const state of store.tables) {
    watchTable(state);
  }
  rootWatcher = watchFolder(store.root, scheduleRootScan, (message) =>
    watchError('', '', `root folder: ${message}`),
  );
  if (dynamic !== undefined) {
    // Picks up folders created between the first load and watch().
    scheduleRootScan();
  }

  return {
    close: () => {
      closed = true;
      rootWatcher?.close();
      rootWatcher = undefined;
      for (const watcher of [...tableWatchers.values(), ...pending.values()]) {
        watcher.close();
      }
      tableWatchers.clear();
      pending.clear();
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    },
  };
};
