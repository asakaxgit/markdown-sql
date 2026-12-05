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

describe('starting with an empty root (markdown-sql)', () => {
  const emptyRoot = async () => {
    const root = await mkdtemp(join(tmpdir(), 'markdown-sql-empty-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    return root;
  };

  it('starts with no tables while watching, then adds one when a folder appears', async () => {
    const root = await emptyRoot();
    const diagnostics: Diagnostic[] = [];
    const md = await markdownSql({
      root,
      watch: WATCH,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    cleanups.push(() => md.close());
    expect(md.tables()).toEqual([]);
    expect(md.report().tables).toEqual([]);
    await expect(md.sql`select 1 as one`).resolves.toEqual([{ one: 1 }]);

    await mkdir(join(root, 'notes'));
    await writeFile(join(root, 'notes/first.md'), note('First', 'stars: 3\n'));
    await eventually(() => tableNames(md).includes('notes'));
    await md.settled();
    expect(await md.sql`select id, title, stars from notes`).toEqual([
      { id: 'first', title: 'First', stars: 3 },
    ]);
    expect(diagnostics).toMatchObject([{ code: 'table-added', table: 'notes' }]);
  });

  it('still rejects an empty root when not watching', async () => {
    const root = await emptyRoot();
    await expect(markdownSql({ root })).rejects.toThrow(/no table folders/);
    await expect(markdownSql({ root, watch: false })).rejects.toThrow(/no table folders/);
  });

  it('still rejects a root folder that does not exist while watching', async () => {
    const root = join(await emptyRoot(), 'missing');
    await expect(markdownSql({ root, watch: WATCH })).rejects.toSatisfy((error: Error) =>
      isMarkdownSqlError(error, 'CONFIG'),
    );
  });
});

describe('new frontmatter keys in inferred tables (markdown-sql)', () => {
  const columnsOf = (md: MarkdownSql, table: string) =>
    md
      .tables()
      .find((info) => info.table === table)
      ?.columns.map((column) => `${column.name}:${column.type}`) ?? [];

  it('adds a column for a new key, with its type, and fills it from the file', async () => {
    const { md, root, diagnostics, events } = await watchedContent();
    const before = md.report().schemaHash;
    await writeFile(
      join(root, 'posts/extra.md'),
      '---\ntitle: Extra\nauthor: ada\nsubtitle: More\nlikes: 7\n---\n\nBody.\n',
    );
    await eventually(() => columnsOf(md, 'posts').includes('likes:integer'));
    await md.settled();
    expect(columnsOf(md, 'posts')).toEqual([
      'id:text',
      'author:text',
      'draft:boolean',
      'layout:text',
      'meta:json',
      'published:text',
      'rating:real',
      'status:text',
      'tags:json',
      'title:text',
      'views:integer',
      'body:text',
      'likes:integer',
      'subtitle:text',
    ]);
    expect(await md.sql`select id, subtitle, likes from posts order by id`).toEqual([
      { id: 'extra', subtitle: 'More', likes: 7 },
      { id: 'hello-world', subtitle: null, likes: null },
      { id: 'second-post', subtitle: null, likes: null },
      { id: 'work-in-progress', subtitle: null, likes: null },
    ]);
    expect(md.report().tables.find((table) => table.table === 'posts')?.unknownKeys).toEqual({});
    expect(md.report().schemaHash).not.toBe(before);
    expect(diagnostics).toMatchObject([{ code: 'table-extended', table: 'posts', file: 'posts' }]);
    expect(diagnostics[0]?.message).toContain('likes, subtitle');
    expect(events).toMatchObject([{ type: 'add', table: 'posts', file: 'posts/extra.md' }]);
  });

  it('keeps filling the new column for later files, without another change to the table', async () => {
    const { md, root, diagnostics } = await watchedContent();
    await writeFile(join(root, 'posts/one.md'), '---\ntitle: One\nlikes: 1\n---\n');
    await eventually(() => columnsOf(md, 'posts').includes('likes:integer'));
    await writeFile(join(root, 'posts/two.md'), '---\ntitle: Two\nlikes: 2\n---\n');
    await eventually(
      async () => (await md.sql`select id from posts where likes = ${2}`).length === 1,
    );
    expect(diagnostics.filter((d) => d.code === 'table-extended')).toHaveLength(1);
  });

  it('leaves existing columns as they are: a value that no longer fits is reported', async () => {
    const { md, root, diagnostics } = await watchedContent();
    // views is an integer column; 1.5 doesn't fit it. subtitle is new and does get a column.
    await writeFile(
      join(root, 'posts/odd.md'),
      '---\ntitle: Odd\nauthor: ada\nviews: 1.5\nsubtitle: S\n---\n',
    );
    await eventually(() => diagnostics.some((d) => d.code === 'type-mismatch'));
    await md.settled();
    expect(columnsOf(md, 'posts')).toContain('views:integer');
    expect(columnsOf(md, 'posts')).toContain('subtitle:text');
    expect(await md.sql`select id from posts where id = 'odd'`).toEqual([]);
    expect(diagnostics.find((d) => d.code === 'type-mismatch')).toMatchObject({
      table: 'posts',
      file: 'posts/odd.md',
      column: 'views',
    });
  });

  it('does not change a table whose columns are declared', async () => {
    const { root, cleanup } = await copyFixture('content');
    cleanups.push(cleanup);
    const diagnostics: Diagnostic[] = [];
    const md = await markdownSql({
      root,
      watch: WATCH,
      tables: { posts: { columns: { title: 'text', author: 'text' } } },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    cleanups.push(() => md.close());
    await writeFile(join(root, 'posts/extra.md'), '---\ntitle: Extra\nlikes: 7\n---\n');
    await eventually(
      async () => (await md.sql`select id from posts where id = 'extra'`).length > 0,
    );
    await md.settled();
    expect(columnsOf(md, 'posts')).toEqual(['id:text', 'title:text', 'author:text', 'body:text']);
    expect(md.report().tables[0]?.unknownKeys).toMatchObject({ likes: 1 });
    expect(diagnostics.filter((d) => d.code === 'table-extended')).toEqual([]);
  });

  it('also adds columns on reload(), without a watcher', async () => {
    const { root, cleanup } = await copyFixture('content');
    cleanups.push(cleanup);
    const md = await markdownSql({ root });
    cleanups.push(() => md.close());
    await writeFile(join(root, 'authors/linus.md'), '---\nname: Linus\nlang: C\n---\n');
    await md.reload();
    expect(await md.sql`select id, lang from authors order by id`).toEqual([
      { id: 'ada', lang: null },
      { id: 'grace', lang: null },
      { id: 'linus', lang: 'C' },
    ]);
  });

  it('reports a watch-error and keeps the file when a column cannot be added', async () => {
    const { md, root, diagnostics } = await watchedContent();
    // SQLite column names ignore case, so "Title" collides with the existing "title" column.
    await writeFile(join(root, 'posts/clash.md'), '---\ntitle: Clash\nTitle: Other\n---\n');
    await eventually(() => diagnostics.some((d) => d.code === 'watch-error'));
    await md.settled();
    expect(diagnostics.find((d) => d.code === 'watch-error')?.message).toMatch(
      /cannot add columns for new frontmatter keys/,
    );
    expect(await md.sql`select title from posts where id = 'clash'`).toEqual([{ title: 'Clash' }]);
    expect(md.report().tables.find((table) => table.table === 'posts')?.unknownKeys).toMatchObject({
      Title: 1,
    });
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
