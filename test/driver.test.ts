import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Diagnostic } from '../src/index.js';
import { fixture } from './helpers.js';

const unavailable = (name: string) => () => {
  throw new Error(`Cannot find module '${name}'`);
};

/** Imports a fresh copy of the main entry point, so `vi.doMock` applies to its driver imports. */
const loadEntry = async () => {
  vi.resetModules();
  return import('../src/index.js');
};

afterEach(() => {
  vi.doUnmock('node:sqlite');
  vi.doUnmock('better-sqlite3');
  vi.resetModules();
});

describe('SQLite driver selection', () => {
  it('uses node:sqlite by default, without a startup warning', async () => {
    const { markdownSql } = await loadEntry();
    const diagnostics: Diagnostic[] = [];
    const md = await markdownSql({
      root: fixture('content'),
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    try {
      expect(await md.sql`select count(*) as n from authors`).toEqual([{ n: 2 }]);
      expect(diagnostics).toEqual([]);
    } finally {
      await md.close();
    }
  });

  it('works without better-sqlite3 installed by default', async () => {
    vi.doMock('better-sqlite3', unavailable('better-sqlite3'));
    const { markdownSql } = await loadEntry();
    const md = await markdownSql({ root: fixture('content') });
    try {
      expect(await md.sql`select count(*) as n from posts`).toEqual([{ n: 3 }]);
    } finally {
      await md.close();
    }
  });

  it('falls back to better-sqlite3 with a startup-warning when node:sqlite is missing', async () => {
    vi.doMock('node:sqlite', unavailable('node:sqlite'));
    const { markdownSql } = await loadEntry();
    const diagnostics: Diagnostic[] = [];
    const md = await markdownSql({
      root: fixture('content'),
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    try {
      expect(await md.sql`select count(*) as n from authors`).toEqual([{ n: 2 }]);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.code).toBe('startup-warning');
      expect(diagnostics[0]?.message).toMatch(/Using better-sqlite3 because node:sqlite/);
    } finally {
      await md.close();
    }
  });

  it('rejects with a CONFIG error when no driver is available', async () => {
    vi.doMock('node:sqlite', unavailable('node:sqlite'));
    vi.doMock('better-sqlite3', unavailable('better-sqlite3'));
    const { markdownSql, findMarkdownSqlError } = await loadEntry();
    const error = await markdownSql({ root: fixture('content') }).catch((caught: Error) => caught);
    const found = findMarkdownSqlError(error);
    expect(found?.code).toBe('CONFIG');
    expect(found?.message).toMatch(/No SQLite driver is available/);
    expect(found?.message).toMatch(/node:sqlite driver is not available/);
    expect(found?.message).toMatch(/better-sqlite3 driver could not be loaded/);
  });

  it('does not fall back when node:sqlite is chosen explicitly', async () => {
    vi.doMock('node:sqlite', unavailable('node:sqlite'));
    const { markdownSql, findMarkdownSqlError } = await loadEntry();
    const error = await markdownSql({ root: fixture('content'), driver: 'node:sqlite' }).catch(
      (caught: Error) => caught,
    );
    expect(findMarkdownSqlError(error)?.message).toMatch(/node:sqlite driver is not available/);
  });

  it('explains how to install better-sqlite3 when it is chosen but missing', async () => {
    vi.doMock('better-sqlite3', unavailable('better-sqlite3'));
    const { markdownSql, findMarkdownSqlError } = await loadEntry();
    const error = await markdownSql({ root: fixture('content'), driver: 'better-sqlite3' }).catch(
      (caught: Error) => caught,
    );
    const found = findMarkdownSqlError(error);
    expect(found?.code).toBe('CONFIG');
    expect(found?.message).toMatch(/better-sqlite3 driver could not be loaded/);
  });

  it('still supports better-sqlite3 when chosen', async () => {
    const { markdownSql } = await loadEntry();
    const md = await markdownSql({ root: fixture('content'), driver: 'better-sqlite3' });
    try {
      expect(await md.sql`select name from authors where email is ${null}`).toEqual([
        { name: 'Grace Hopper' },
      ]);
    } finally {
      await md.close();
    }
  });
});

describe('drizzleMd driver selection', () => {
  it('falls back to better-sqlite3 when node:sqlite is missing', async () => {
    vi.doMock('node:sqlite', unavailable('node:sqlite'));
    vi.resetModules();
    const { drizzleMd } = await import('../src/drizzle/index.js');
    const { schema } = await import('./schema.js');
    const diagnostics: Diagnostic[] = [];
    const md = await drizzleMd({
      root: fixture('content'),
      schema,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    try {
      expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['startup-warning']);
    } finally {
      await md.close();
    }
  });
});
