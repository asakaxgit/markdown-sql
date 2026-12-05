import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { drizzleMd } from '../src/drizzle/index.js';
import {
  type ChangeEvent,
  type Diagnostic,
  isMarkdownSqlError,
  type MarkdownSql,
  markdownSql,
} from '../src/index.js';
import { copyFixture } from './helpers.js';
import { posts, schema } from './schema.js';

const WATCH = { debounceMs: 30, persistent: false } as const;

/** Polls until `check` passes, so tests don't depend on how fast fs.watch reports events. */
const eventually = async (check: () => Promise<boolean> | boolean, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for the watcher');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const note = (title: string, extra = '') => `---\ntitle: ${title}\n${extra}---\n\nBody.\n`;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

interface Watched {
  readonly md: MarkdownSql;
  readonly root: string;
  readonly diagnostics: Diagnostic[];
  readonly events: ChangeEvent[];
}

const watchedContent = async (options: { readonly declared?: boolean } = {}): Promise<Watched> => {
  const { root, cleanup } = await copyFixture('content');
  const diagnostics: Diagnostic[] = [];
  const events: ChangeEvent[] = [];
  const md = await markdownSql({
    root,
    watch: WATCH,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    ...(options.declared === true ? { tables: { posts: {}, authors: {} } } : {}),
  });
  md.subscribe((batch) => events.push(...batch));
  cleanups.push(cleanup, () => md.close());
  return { md, root, diagnostics, events };
};

const tableNames = (md: MarkdownSql) => md.tables().map((table) => table.table);

describe('watching root for new tables (markdown-sql)', () => {
  it('adds a table for a new folder, with columns inferred from its files', async () => {
    const { md, root, diagnostics, events } = await watchedContent();
    await mkdir(join(root, 'tags'));
    await writeFile(join(root, 'tags/sql.md'), note('SQL', 'weight: 3\n'));
    await eventually(() => tableNames(md).includes('tags'));
    await md.settled();
    expect(md.tables().find((table) => table.table === 'tags')?.columns).toEqual([
      { name: 'id', type: 'text', role: 'key', required: true },
      { name: 'title', type: 'text', role: 'data', required: false },
      { name: 'weight', type: 'integer', role: 'data', required: false },
      { name: 'body', type: 'text', role: 'body', required: true },
    ]);
    expect(await md.sql`select id, title, weight from tags`).toEqual([
      { id: 'sql', title: 'SQL', weight: 3 },
    ]);
    expect(diagnostics).toMatchObject([{ code: 'table-added', table: 'tags', file: 'tags' }]);
    expect(events).toMatchObject([{ type: 'add', table: 'tags', file: 'tags/sql.md' }]);
    expect(md.report().tables.map((table) => table.table)).toContain('tags');
  });

  it('waits for the first file in an empty new folder, then keeps watching it', async () => {
    const { md, root } = await watchedContent();
    await mkdir(join(root, 'drafts'));
    // Give the watcher time to see the empty folder; it must not become a table yet.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await md.settled();
    expect(tableNames(md)).not.toContain('drafts');

    await writeFile(join(root, 'drafts/one.md'), note('One', 'words: 10\n'));
    await eventually(() => tableNames(md).includes('drafts'));
    await md.settled();
    expect(await md.sql`select id, words from drafts`).toEqual([{ id: 'one', words: 10 }]);

    await writeFile(join(root, 'drafts/two.md'), note('Two', 'words: 20\n'));
    await eventually(async () => (await md.sql`select id from drafts`).length === 2);
  });

  it('drops the table when its folder is removed', async () => {
    const { md, root, diagnostics, events } = await watchedContent();
    await rm(join(root, 'authors'), { recursive: true });
    await eventually(() => !tableNames(md).includes('authors'));
    await md.settled();
    expect(tableNames(md)).toEqual(['posts']);
    await expect(md.sql`select * from authors`).rejects.toThrow(/no such table/);
    expect(diagnostics.filter((d) => d.code === 'table-removed')).toMatchObject([
      { table: 'authors', file: 'authors' },
    ]);
    expect(
      events
        .filter((e) => e.table === 'authors')
        .map((e) => `${e.type}:${e.key}`)
        .sort(),
    ).toEqual(['unlink:ada', 'unlink:grace']);
    expect(md.report().tables.map((table) => table.table)).toEqual(['posts']);
  });

  it('adds a folder back after it was removed', async () => {
    const { md, root } = await watchedContent();
    await rm(join(root, 'authors'), { recursive: true });
    await eventually(() => !tableNames(md).includes('authors'));
    await mkdir(join(root, 'authors'));
    await writeFile(join(root, 'authors/linus.md'), '---\nname: Linus\n---\n');
    await eventually(() => tableNames(md).includes('authors'));
    await md.settled();
    expect(await md.sql`select id, name from authors`).toEqual([{ id: 'linus', name: 'Linus' }]);
  });

  it('ignores folders starting with . or _', async () => {
    const { md, root } = await watchedContent();
    await mkdir(join(root, '_partials'));
    await writeFile(join(root, '_partials/a.md'), note('A'));
    await mkdir(join(root, '.cache'));
    await writeFile(join(root, '.cache/b.md'), note('B'));
    // A real table created after them proves the root scan ran.
    await mkdir(join(root, 'zz'));
    await writeFile(join(root, 'zz/c.md'), note('C'));
    await eventually(() => tableNames(md).includes('zz'));
    expect(tableNames(md)).toEqual(['authors', 'posts', 'zz']);
  });

  it('does not add tables when tables are declared', async () => {
    const { md, root, diagnostics } = await watchedContent({ declared: true });
    await mkdir(join(root, 'tags'));
    await writeFile(join(root, 'tags/sql.md'), note('SQL'));
    const marker = join(root, 'posts/marker.md');
    await writeFile(marker, '---\ntitle: Marker\nauthor: ada\n---\n');
    await eventually(
      async () => (await md.sql`select id from posts where id = 'marker'`).length > 0,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    await md.settled();
    expect(tableNames(md)).toEqual(['posts', 'authors']);
    expect(diagnostics.filter((d) => d.code === 'table-added')).toEqual([]);
  });

  it('stops watching root after close()', async () => {
    const { md, root, diagnostics } = await watchedContent();
    await md.close();
    await mkdir(join(root, 'late'));
    await writeFile(join(root, 'late/a.md'), note('Late'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(diagnostics).toEqual([]);
    await expect(md.sql`select 1`).rejects.toSatisfy((error: Error) =>
      isMarkdownSqlError(error, 'CLOSED'),
    );
  });
});

describe('watching root for declared table folders (markdown-sql/drizzle)', () => {
  const post = (title: string) =>
    `---\ntitle: ${title}\nauthor: ada\npublished: 2026-11-23\n---\n\nBody.\n`;

  it('loads a declared table whose folder is created after startup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'markdown-sql-root-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'authors'));
    await writeFile(join(root, 'authors/ada.md'), '---\nname: Ada\n---\n');
    const diagnostics: Diagnostic[] = [];
    const md = await drizzleMd({
      root,
      schema,
      watch: WATCH,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    cleanups.push(() => md.close());
    expect(await md.db.select({ id: posts.id }).from(posts)).toEqual([]);

    await mkdir(join(root, 'posts'));
    await writeFile(join(root, 'posts/first.md'), post('First'));
    await eventually(async () => (await md.db.select({ id: posts.id }).from(posts)).length === 1);
    // Files added later are seen by the new folder watcher.
    await writeFile(join(root, 'posts/second.md'), post('Second'));
    await eventually(async () => (await md.db.select({ id: posts.id }).from(posts)).length === 2);
    expect(diagnostics).toEqual([]);
  });

  it('empties a declared table when its folder is removed, and refills it when it is back', async () => {
    const { root, cleanup } = await copyFixture('content');
    const md = await drizzleMd({ root, schema, watch: WATCH });
    cleanups.push(cleanup, () => md.close());
    await rm(join(root, 'posts'), { recursive: true });
    await eventually(async () => (await md.db.select({ id: posts.id }).from(posts)).length === 0);
    expect(md.report().tables.map((table) => table.table)).toEqual(['authors', 'posts']);

    await mkdir(join(root, 'posts'));
    await writeFile(join(root, 'posts/again.md'), post('Again'));
    await eventually(async () => (await md.db.select({ id: posts.id }).from(posts)).length === 1);
  });
});
