import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc } from 'drizzle-orm';
import { pgTable, text as pgText, timestamp } from 'drizzle-orm/pg-core';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { afterEach, describe, expect, it } from 'vitest';
import { type Diagnostic, drizzleMd, findMarkdownSqlError } from '../src/drizzle/index.js';
import { drizzleMd as drizzleMdPg } from '../src/pg/index.js';

const roots: string[] = [];

const tree = async (files: Readonly<Record<string, string>>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'markdown-sql-names-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const posts = sqliteTable('posts', {
  id: text().primaryKey(),
  title: text().notNull(),
  authorId: text('author_id').notNull(),
  readingTime: integer('reading_time'),
});

describe('SQL column names in frontmatter', () => {
  it('fills a column from its property name or its SQL column name', async () => {
    const root = await tree({
      'posts/a.md': '---\ntitle: A\nauthorId: ada\nreadingTime: 3\n---\n',
      'posts/b.md': '---\ntitle: B\nauthor_id: grace\nreading_time: 5\n---\n',
      'posts/c.md': '---\ntitle: C\nauthorId: ada\nreading_time: 7\n---\n',
    });
    const md = await drizzleMd({ root, schema: { posts } });
    try {
      expect(await md.db.select().from(posts).orderBy(asc(posts.id))).toEqual([
        { id: 'a', title: 'A', authorId: 'ada', readingTime: 3 },
        { id: 'b', title: 'B', authorId: 'grace', readingTime: 5 },
        { id: 'c', title: 'C', authorId: 'ada', readingTime: 7 },
      ]);
      expect(md.report().tables[0]?.unknownKeys).toEqual({});
    } finally {
      await md.close();
    }
  });

  it('reports a duplicate-key diagnostic when both names are set', async () => {
    const root = await tree({
      'posts/ok.md': '---\ntitle: OK\nauthor_id: ada\n---\n',
      'posts/both.md': '---\ntitle: Both\nauthorId: ada\nauthor_id: grace\n---\n',
    });
    const reported: Diagnostic[] = [];
    const md = await drizzleMd({
      root,
      schema: { posts },
      onInvalid: 'skip',
      onDiagnostic: (diagnostic) => reported.push(diagnostic),
    });
    try {
      expect(await md.db.select({ id: posts.id }).from(posts)).toEqual([{ id: 'ok' }]);
      expect(reported).toEqual([
        {
          code: 'duplicate-key',
          table: 'posts',
          file: 'posts/both.md',
          column: 'authorId',
          message: 'both "authorId" and its SQL column name "author_id" are set; keep one',
        },
      ]);
    } finally {
      await md.close();
    }
  });

  it('rejects the first load on a duplicate key by default', async () => {
    const root = await tree({
      'posts/both.md': '---\ntitle: Both\nauthorId: ada\nauthor_id: ada\n---\n',
    });
    const error = await drizzleMd({ root, schema: { posts } }).catch((caught: Error) => caught);
    expect(findMarkdownSqlError(error)?.diagnostics.map((d) => d.code)).toEqual(['duplicate-key']);
  });

  it('lets an exact property name win over another column with that SQL name', async () => {
    // `label` is stored in SQL column "title", and `title` in SQL column "heading".
    const cards = sqliteTable('cards', {
      id: text().primaryKey(),
      label: text('title'),
      title: text('heading'),
    });
    const root = await tree({ 'cards/x.md': '---\ntitle: T\n---\n' });
    const md = await drizzleMd({ root, schema: { cards }, onInvalid: 'skip' });
    try {
      expect(await md.db.select().from(cards)).toEqual([{ id: 'x', label: null, title: 'T' }]);
      expect(md.diagnostics()).toEqual([]);
      expect(md.report().tables[0]?.unknownKeys).toEqual({});
    } finally {
      await md.close();
    }
  });

  it('never fills the key or body column from frontmatter, even by SQL name', async () => {
    const notes = sqliteTable('notes', {
      slug: text('id').primaryKey(),
      content: text('text').notNull(),
    });
    const root = await tree({
      'notes/n.md': '---\nid: other\ntext: from frontmatter\n---\nthe body',
    });
    const md = await drizzleMd({
      root,
      schema: { notes },
      tables: { notes: { key: 'slug', body: 'content' } },
    });
    try {
      expect(await md.db.select().from(notes)).toEqual([{ slug: 'n', content: 'the body' }]);
      expect(md.report().tables[0]?.unknownKeys).toEqual({ id: 1, text: 1 });
    } finally {
      await md.close();
    }
  });

  it('accepts SQL column names in markdown-sql/pg', async () => {
    const events = pgTable('events', {
      id: pgText().primaryKey(),
      startsAt: timestamp('starts_at', { mode: 'string' }).notNull(),
    });
    const root = await tree({
      'events/a.md': '---\nstarts_at: 2026-12-05T10:00:00Z\n---\n',
      'events/b.md': '---\nstartsAt: 2026-12-06T10:00:00Z\n---\n',
    });
    const md = await drizzleMdPg({ root, schema: { events } });
    try {
      const rows = await md.db.select({ id: events.id }).from(events).orderBy(events.id);
      expect(rows).toEqual([{ id: 'a' }, { id: 'b' }]);
    } finally {
      await md.close();
    }
  });
});
