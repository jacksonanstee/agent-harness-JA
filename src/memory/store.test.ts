import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MEMORY_DELETE_IDS_MAX, createMemoryStore, openMemoryDatabase } from './index.js';
import type { MemoryDeleteFilter, MemoryFilter, MemoryInput, MemoryStore, MemoryType } from './index.js';

let openDbs: BetterSqlite3.Database[] = [];

function freshStore(): { store: MemoryStore; db: BetterSqlite3.Database } {
  const db = openMemoryDatabase({ path: ':memory:' });
  openDbs.push(db);
  return { store: createMemoryStore(db), db };
}

function writeOk(store: MemoryStore, entry: MemoryInput) {
  const result = store.write(entry);
  if (!result.ok) throw new Error(`expected write ok, got ${result.error.message}`);
  return result.value;
}

afterEach(() => {
  for (const db of openDbs) {
    try {
      db.close();
    } catch {
      /* already closed by a test */
    }
  }
  openDbs = [];
});

describe('memory: write/read round-trip per type', () => {
  const types: MemoryType[] = ['user', 'feedback', 'project', 'reference'];
  for (const type of types) {
    it(`round-trips a ${type} entry`, () => {
      const { store } = freshStore();
      const written = writeOk(store, { type, content: `a ${type} memory` });
      expect(written.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(written.type).toBe(type);
      expect(written.key).toBeNull();
      expect(written.tags).toEqual([]);
      expect(written.staleAfter).toBeNull();
      expect(written.createdAt).toBe(written.updatedAt);

      const read = store.read({ type });
      expect(read).toHaveLength(1);
      expect(read[0]).toEqual(written);
    });
  }
});

describe('memory: retrieval-by-type', () => {
  it('returns only entries of the requested type', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'u1' });
    writeOk(store, { type: 'user', content: 'u2' });
    writeOk(store, { type: 'project', content: 'p1' });

    expect(store.read({ type: 'user' }).map((e) => e.content).sort()).toEqual(['u1', 'u2']);
    expect(store.read({ type: 'project' }).map((e) => e.content)).toEqual(['p1']);
    expect(store.read({ type: 'reference' })).toEqual([]);
  });

  it('empty filter returns all entries, newest first', () => {
    const { store } = freshStore();
    const a = writeOk(store, { type: 'user', content: 'a' });
    const b = writeOk(store, { type: 'feedback', content: 'b' });
    const all = store.read();
    expect(all).toHaveLength(2);
    // createdAt desc; if equal ms, both present regardless of order.
    expect(all.map((e) => e.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('read on an empty table returns []', () => {
    const { store } = freshStore();
    expect(store.read()).toEqual([]);
  });
});

describe('memory: filters', () => {
  it('key exact match', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'x', key: 'tone' });
    writeOk(store, { type: 'user', content: 'y', key: 'other' });
    expect(store.read({ key: 'tone' }).map((e) => e.content)).toEqual(['x']);
  });

  it('tag includes-match', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'x', tags: ['a', 'b'] });
    writeOk(store, { type: 'user', content: 'y', tags: ['c'] });
    expect(store.read({ tag: 'b' }).map((e) => e.content)).toEqual(['x']);
  });

  it('limit caps the row count', () => {
    const { store } = freshStore();
    for (let i = 0; i < 5; i++) writeOk(store, { type: 'user', content: `c${i}` });
    expect(store.read({ limit: 2 })).toHaveLength(2);
  });

  it('limit applies AFTER the tag post-filter (does not under-return)', () => {
    const { store } = freshStore();
    // 3 non-matching rows first, then 3 tagged rows — a SQL LIMIT before the
    // tag filter would return 0 matches. The limit must cap matches, not scan.
    for (let i = 0; i < 3; i++) writeOk(store, { type: 'user', content: `no${i}`, tags: ['other'] });
    for (let i = 0; i < 3; i++) writeOk(store, { type: 'user', content: `yes${i}`, tags: ['want'] });
    const result = store.read({ tag: 'want', limit: 2 });
    expect(result).toHaveLength(2);
    expect(result.every((e) => e.tags.includes('want'))).toBe(true);
  });

  it('order asc reverses the default', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'first', staleAfter: null });
    writeOk(store, { type: 'user', content: 'second' });
    const asc = store.read({ order: 'asc' });
    const desc = store.read({ order: 'desc' });
    expect(asc.map((e) => e.id)).toEqual([...desc].reverse().map((e) => e.id));
  });

  it('combined type + key', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'x', key: 'k' });
    writeOk(store, { type: 'project', content: 'y', key: 'k' });
    expect(store.read({ type: 'user', key: 'k' }).map((e) => e.content)).toEqual(['x']);
  });
});

describe('memory: upsert / update', () => {
  it('writing with an existing id updates in place, preserving createdAt', () => {
    const { store } = freshStore();
    const first = writeOk(store, { type: 'user', content: 'v1' });
    const second = writeOk(store, { id: first.id, type: 'user', content: 'v2' });

    expect(second.id).toBe(first.id);
    expect(second.content).toBe('v2');
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.updatedAt).toBeGreaterThanOrEqual(first.createdAt);
    expect(store.read()).toHaveLength(1);
    expect(store.read()[0]?.content).toBe('v2');
  });

  it('update has full-replace semantics: omitted key/tags reset to defaults', () => {
    const { store } = freshStore();
    const first = writeOk(store, {
      type: 'user',
      content: 'v1',
      key: 'k',
      tags: ['a', 'b'],
      staleAfter: 123,
    });
    // Re-write the same id without key/tags/staleAfter → they reset, not persist.
    const updated = writeOk(store, { id: first.id, type: 'user', content: 'v2' });
    expect(updated.key).toBeNull();
    expect(updated.tags).toEqual([]);
    expect(updated.staleAfter).toBeNull();
    expect(updated.createdAt).toBe(first.createdAt);
  });
});

describe('memory: staleness', () => {
  it('round-trips staleAfter and filters on includeStale', () => {
    const { store } = freshStore();
    const past = writeOk(store, { type: 'user', content: 'old', staleAfter: 1 });
    const future = writeOk(store, {
      type: 'user',
      content: 'fresh',
      staleAfter: Number.MAX_SAFE_INTEGER,
    });
    expect(past.staleAfter).toBe(1);
    expect(future.staleAfter).toBe(Number.MAX_SAFE_INTEGER);

    expect(store.read().map((e) => e.content).sort()).toEqual(['fresh', 'old']);
    expect(store.read({ includeStale: false }).map((e) => e.content)).toEqual(['fresh']);
  });
});

describe('memory: tagged results on failure', () => {
  it('write to a closed db returns {ok:false, kind:db} without throwing', () => {
    const { store, db } = freshStore();
    db.close();
    const result = store.write({ type: 'user', content: 'x' });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.error.kind).toBe('db');
    expect(result.error.message.length).toBeGreaterThan(0);
  });

  it('delete on a closed db returns {ok:false}', () => {
    const { store, db } = freshStore();
    db.close();
    const result = store.delete({ type: 'user' });
    expect(result.ok).toBe(false);
  });
});

describe('memory: delete', () => {
  it('deletes matching rows and reports the count', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    writeOk(store, { type: 'user', content: 'b' });
    writeOk(store, { type: 'project', content: 'c' });
    const result = store.delete({ type: 'user' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.deleted).toBe(2);
    expect(store.read({ type: 'user' })).toEqual([]);
    expect(store.read({ type: 'project' })).toHaveLength(1);
  });

  it('deletes by key', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a', key: 'k1' });
    writeOk(store, { type: 'user', content: 'b', key: 'k2' });
    const result = store.delete({ key: 'k1' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.deleted).toBe(1);
    expect(store.read().map((e) => e.content)).toEqual(['b']);
  });

  it('empty-filter delete throws TypeError (table-wipe guard)', () => {
    const { store } = freshStore();
    expect(() => store.delete({})).toThrow(TypeError);
  });

  it('deletes by tag only the entries carrying that tag', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a', tags: ['alpha'] });
    writeOk(store, { type: 'user', content: 'b', tags: ['beta'] });
    writeOk(store, { type: 'project', content: 'c' });
    const result = store.delete({ tag: 'alpha' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.deleted).toBe(1);
    expect(store.read().map((e) => e.content).sort()).toEqual(['b', 'c']);
  });

  it('combines tag with type so only rows matching both are deleted', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a', tags: ['alpha'] });
    writeOk(store, { type: 'user', content: 'b', tags: ['beta'] });
    writeOk(store, { type: 'project', content: 'c', tags: ['alpha'] });
    const result = store.delete({ type: 'user', tag: 'alpha' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.deleted).toBe(1);
    expect(store.read().map((e) => e.content).sort()).toEqual(['b', 'c']);
  });

  it('tag-only delete matching nothing deletes nothing', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a', tags: ['alpha'] });
    const result = store.delete({ tag: 'no-such-tag' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.deleted).toBe(0);
    expect(store.read()).toHaveLength(1);
  });
});

describe('memory: programmer errors throw TypeError', () => {
  it('rejects a non-object entry', () => {
    const { store } = freshStore();
    expect(() => store.write(null as unknown as MemoryInput)).toThrow(TypeError);
  });

  it('rejects non-string content', () => {
    const { store } = freshStore();
    expect(() => store.write({ type: 'user', content: 42 as unknown as string })).toThrow(TypeError);
  });

  it('rejects an unknown type', () => {
    const { store } = freshStore();
    expect(() =>
      store.write({ type: 'bogus' as unknown as MemoryType, content: 'x' }),
    ).toThrow(TypeError);
  });

  it('rejects non-array tags', () => {
    const { store } = freshStore();
    expect(() =>
      store.write({ type: 'user', content: 'x', tags: 'a' as unknown as string[] }),
    ).toThrow(TypeError);
  });

  it('rejects a negative limit', () => {
    const { store } = freshStore();
    expect(() => store.read({ limit: -1 })).toThrow(TypeError);
  });

  it('rejects a non-object filter', () => {
    const { store } = freshStore();
    expect(() => store.read(42 as unknown as MemoryFilter)).toThrow(TypeError);
  });

  it('rejects a non-string id', () => {
    const { store } = freshStore();
    expect(() =>
      store.write({ id: 7 as unknown as string, type: 'user', content: 'x' }),
    ).toThrow(TypeError);
  });

  it('rejects a negative staleAfter', () => {
    const { store } = freshStore();
    expect(() => store.write({ type: 'user', content: 'x', staleAfter: -5 })).toThrow(TypeError);
  });

  it('rejects an invalid order', () => {
    const { store } = freshStore();
    expect(() =>
      store.read({ order: 'sideways' as unknown as 'asc' }),
    ).toThrow(TypeError);
  });

  it('rejects a non-string entry.key', () => {
    const { store } = freshStore();
    expect(() =>
      store.write({ type: 'user', content: 'x', key: 5 as unknown as string }),
    ).toThrow(TypeError);
  });

  it('rejects a non-string filter.key or filter.tag', () => {
    const { store } = freshStore();
    expect(() => store.read({ key: 5 as unknown as string })).toThrow(TypeError);
    expect(() => store.read({ tag: 5 as unknown as string })).toThrow(TypeError);
  });
});

describe('memory: robustness', () => {
  it('rowToEntry degrades malformed tags JSON to []', () => {
    const { store, db } = freshStore();
    db.prepare(
      `INSERT INTO memory_entries (id, type, key, content, tags, created_at, updated_at, stale_after)
       VALUES (?, 'user', NULL, 'x', ?, 1, 1, NULL)`,
    ).run('11111111-1111-1111-1111-111111111111', 'not json{');
    const rows = store.read();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tags).toEqual([]);
  });

  it('constructing the store twice on one db does not throw (idempotent schema)', () => {
    const { db } = freshStore();
    expect(() => createMemoryStore(db)).not.toThrow();
  });

  it('the store does not close the injected db', () => {
    const { store, db } = freshStore();
    writeOk(store, { type: 'user', content: 'x' });
    const second = createMemoryStore(db);
    expect(second.read()).toHaveLength(1);
  });

  it('persists to a real file across separate connections (creates parent dir)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-persist-'));
    const path = join(dir, 'nested', 'telemetry.db'); // nested dir must be created
    try {
      const db1 = openMemoryDatabase({ path });
      const written = writeOk(createMemoryStore(db1), { type: 'project', content: 'durable' });
      db1.close();

      // A fresh connection to the same file sees the persisted entry.
      const db2 = openMemoryDatabase({ path });
      const read = createMemoryStore(db2).read({ type: 'project' });
      db2.close();

      expect(read).toHaveLength(1);
      expect(read[0]?.id).toBe(written.id);
      expect(read[0]?.content).toBe('durable');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('memory: delete refuses the filter fields it does not honour (#87)', () => {
  // `read` applies limit/order/includeStale; `delete` never did, so accepting
  // them removed rows the same filter would not have returned: a caller who
  // previewed with `read` then deleted with the same object deleted rows they
  // never saw. `MemoryDeleteFilter` refuses that assignment at compile time
  // (pinned below by a @ts-expect-error); these pin the runtime guard, which
  // catches JavaScript callers, `as` casts, and the smuggled-field shapes no
  // type can see.
  function deleteUnchecked(store: MemoryStore, filter: Record<string, unknown>): unknown {
    return (store.delete as unknown as (f: Record<string, unknown>) => unknown)(filter);
  }

  it('refuses limit: 0 instead of reading nothing and deleting everything', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    writeOk(store, { type: 'user', content: 'b' });
    writeOk(store, { type: 'user', content: 'c' });
    // The exact disagreement from #87: read returns 0 rows for this filter.
    expect(store.read({ type: 'user', limit: 0 })).toEqual([]);
    expect(() => deleteUnchecked(store, { type: 'user', limit: 0 })).toThrow(TypeError);
    // Refusal must also be safe: nothing was removed on the way out.
    expect(store.read({ type: 'user' })).toHaveLength(3);
  });

  it('refuses a non-zero limit rather than silently widening it', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    writeOk(store, { type: 'user', content: 'b' });
    writeOk(store, { type: 'user', content: 'c' });
    expect(store.read({ type: 'user', limit: 1 })).toHaveLength(1);
    expect(() => deleteUnchecked(store, { type: 'user', limit: 1 })).toThrow(TypeError);
    expect(store.read({ type: 'user' })).toHaveLength(3);
  });

  it('refuses order, which delete cannot honour without a limit to pair it with', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    expect(() => deleteUnchecked(store, { type: 'user', order: 'asc' })).toThrow(TypeError);
    expect(store.read({ type: 'user' })).toHaveLength(1);
  });

  it('refuses includeStale rather than deleting fresh rows a stale-only read excluded', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'fresh', staleAfter: Date.now() + 60_000 });
    writeOk(store, { type: 'user', content: 'stale', staleAfter: Date.now() - 60_000 });
    expect(store.read({ type: 'user', includeStale: false })).toHaveLength(1);
    expect(() => deleteUnchecked(store, { type: 'user', includeStale: false })).toThrow(TypeError);
    expect(store.read({ type: 'user' })).toHaveLength(2);
  });

  it('refuses an unhonoured field on the tag path too, not just the SQL path', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a', tags: ['alpha'] });
    writeOk(store, { type: 'user', content: 'b', tags: ['alpha'] });
    expect(() => deleteUnchecked(store, { tag: 'alpha', limit: 1 })).toThrow(TypeError);
    expect(store.read()).toHaveLength(2);
  });

  it('refuses an unknown field so a typo cannot fail open', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    // `limitt` is ignored by read, and before #87 delete ignored it too; on the
    // destructive path an ignored field reads as "the cap I asked for was applied".
    expect(() => deleteUnchecked(store, { type: 'user', limitt: 1 })).toThrow(TypeError);
    expect(store.read({ type: 'user' })).toHaveLength(1);
  });

  it('names every offending field in the message, not just the first', () => {
    const { store } = freshStore();
    let message = '';
    try {
      deleteUnchecked(store, { type: 'user', limit: 0, order: 'asc', nonsense: true });
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('limit');
    expect(message).toContain('order');
    expect(message).toContain('nonsense');
  });

  it('reports the unhonoured field ahead of the table-wipe guard, as the more specific fault', () => {
    const { store } = freshStore();
    // Neither guard would let this through; the message should say which
    // mistake the caller actually made.
    let message = '';
    try {
      deleteUnchecked(store, { limit: 0 });
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('limit');
  });

  it('still deletes when every field is one delete honours', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a', key: 'k1', tags: ['alpha'] });
    writeOk(store, { type: 'user', content: 'b', key: 'k1', tags: ['beta'] });
    const result = store.delete({ type: 'user', key: 'k1', tag: 'alpha' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.deleted).toBe(1);
    expect(store.read().map((e) => e.content)).toEqual(['b']);
  });

  // Object.keys sees own enumerable string keys only. Each shape below hides a
  // refused field from it while leaving the field readable by property access,
  // which is how read would have seen it. Before the review fold all three
  // deleted every matching row, which is #87 itself, reopened.
  it('refuses a refused field arriving on the prototype chain', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    writeOk(store, { type: 'user', content: 'b' });
    const smuggled = Object.assign(Object.create({ limit: 0 }), { type: 'user' }) as Record<string, unknown>;
    expect(Object.keys(smuggled)).toEqual(['type']);
    expect(() => deleteUnchecked(store, smuggled)).toThrow(TypeError);
    expect(store.read({ type: 'user' })).toHaveLength(2);
  });

  it('refuses a refused field defined non-enumerable', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    writeOk(store, { type: 'user', content: 'b' });
    const smuggled = Object.defineProperty({ type: 'user' }, 'limit', {
      value: 0,
      enumerable: false,
    }) as Record<string, unknown>;
    expect(Object.keys(smuggled)).toEqual(['type']);
    expect(() => deleteUnchecked(store, smuggled)).toThrow(TypeError);
    expect(store.read({ type: 'user' })).toHaveLength(2);
  });

  it('refuses a refused field hidden behind a lying Proxy ownKeys trap', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    writeOk(store, { type: 'user', content: 'b' });
    const smuggled = new Proxy({ type: 'user', limit: 0 }, {
      ownKeys: () => ['type'],
      getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: 'user' }),
    }) as Record<string, unknown>;
    expect(Object.keys(smuggled)).toEqual(['type']);
    expect(() => deleteUnchecked(store, smuggled)).toThrow(TypeError);
    expect(store.read({ type: 'user' })).toHaveLength(2);
  });

  it('deletes nothing when reading a refused field throws', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    const hostile = { type: 'user' } as Record<string, unknown>;
    Object.defineProperty(hostile, 'limit', {
      get() {
        throw new Error('getter blew up');
      },
      enumerable: false,
    });
    // Fail-closed is the requirement, not the error's identity.
    expect(() => deleteUnchecked(store, hostile)).toThrow();
    expect(store.read({ type: 'user' })).toHaveLength(1);
  });

  it('sanitises key names before echoing them, since a caller chooses them', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    // ANSI escape, newline and a Trojan-Source bidi override, all caller-chosen.
    const hostileKey = '\u001b[2J\u001b[1;31mPWNED\n\u202Egnp.exe';
    let message = '';
    try {
      deleteUnchecked(store, { type: 'user', [hostileKey]: 1 });
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('refusing');
    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('\u202E');
    expect(message).not.toContain('\n');
    expect(store.read({ type: 'user' })).toHaveLength(1);
  });

  it('quotes echoed keys, so a key that sanitises to nothing still shows as empty quotes', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    // Every character of this key is stripped outright by boundEcho (a control
    // character would be replaced with a space instead, so use an invisible).
    const vanishing = String.fromCharCode(0x200b) + String.fromCharCode(0x200b);
    let message = '';
    try {
      deleteUnchecked(store, { type: 'user', [vanishing]: 1 });
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("honour: ''.");
    expect(store.read({ type: 'user' })).toHaveLength(1);
  });

  it('bounds the echo so a filter of many keys cannot produce a vast message', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    const many: Record<string, unknown> = { type: 'user' };
    for (let i = 0; i < 20_000; i += 1) many[`junk${String(i)}`] = i;
    let message = '';
    try {
      deleteUnchecked(store, many);
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    // Unbounded, the message grew linearly with the key count (the review's
    // proof of concept rendered 529,076 characters from 20,000 keys of 25 to 29
    // characters). The bound is the invariant ADR-0009 section 9 states: fixed
    // prose plus five keys of at most 65 code units plus the elision digits.
    expect(message).toContain('refusing');
    expect(message.length).toBeLessThan(560);
    expect(store.read({ type: 'user' })).toHaveLength(1);
  });

  it('rejects a MemoryFilter-typed value at compile time, not just an inline literal', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    const previewFilter: MemoryFilter = { type: 'user', limit: 0 };
    // The preview-then-delete caller of #87 holds a MemoryFilter-typed VALUE,
    // and excess-property checking does not fire on one. This @ts-expect-error
    // is the pin: if MemoryDeleteFilter ever stops refusing the assignment,
    // the directive goes unused and `npm run typecheck` fails.
    // The directive is line-scoped, so the assignment sits alone on its line:
    // any other expression there could raise an unrelated error that consumes
    // the directive and silently un-pins the assignability check.
    // @ts-expect-error MemoryFilter is not assignable to MemoryDeleteFilter.
    const narrowed: MemoryDeleteFilter = previewFilter;
    expect(() => store.delete(narrowed)).toThrow(TypeError);
    expect(store.read({ type: 'user' })).toHaveLength(1);
  });

  it('leaves read free to apply the fields delete refuses', () => {
    const { store } = freshStore();
    writeOk(store, { type: 'user', content: 'a' });
    writeOk(store, { type: 'user', content: 'b' });
    // The fix must narrow delete, not break read's filter.
    expect(store.read({ type: 'user', limit: 1 })).toHaveLength(1);
    expect(store.read({ type: 'user', limit: 0 })).toEqual([]);
    expect(store.read({ type: 'user', order: 'asc' }).map((e) => e.content)).toEqual(['a', 'b']);
  });
});

describe('memory: delete treats an undefined-valued filter key as absent, as read does (#118)', () => {
  // `MemoryDeleteFilter` types the refused fields `never`, and without
  // exactOptionalPropertyTypes `never | undefined` accepts `undefined`, so these
  // compile. `read` ignores an undefined value; `delete` used to refuse the key
  // by name alone. The rule is now on DEFINED values.
  function deleteUnchecked(store: MemoryStore, filter: Record<string, unknown>): unknown {
    return (store.delete as unknown as (f: Record<string, unknown>) => unknown)(filter);
  }

  function seed(store: MemoryStore): { userIds: string[]; projectId: string } {
    const a = writeOk(store, { type: 'user', content: 'a' });
    const b = writeOk(store, { type: 'user', content: 'b' });
    const c = writeOk(store, { type: 'project', content: 'c' });
    return { userIds: [a.id, b.id], projectId: c.id };
  }

  it('deletes exactly the rows read returns for the same object', () => {
    const { store } = freshStore();
    const { userIds, projectId } = seed(store);
    const filter = { type: 'user', limit: undefined };
    const seen = store.read(filter as MemoryFilter).map((e) => e.id);
    expect([...seen].sort()).toEqual([...userIds].sort());
    expect(deleteUnchecked(store, filter)).toEqual({ ok: true, value: { deleted: 2 } });
    expect(store.read().map((e) => e.id)).toEqual([projectId]);
  });

  it('accepts the spread-from-read-filter shape', () => {
    const { store } = freshStore();
    const { userIds, projectId } = seed(store);
    const readFilter: MemoryFilter = { type: 'user' };
    const seen = store.read(readFilter).map((e) => e.id);
    const filter = { ...readFilter, limit: undefined, order: undefined, includeStale: undefined };
    expect(store.delete(filter)).toEqual({ ok: true, value: { deleted: seen.length } });
    expect(seen.sort()).toEqual([...userIds].sort());
    expect(store.read().map((e) => e.id)).toEqual([projectId]);
  });

  it('accepts undefined-valued refused keys on the tag path too', () => {
    const { store } = freshStore();
    const a = writeOk(store, { type: 'user', content: 'a', tags: ['alpha'] });
    const b = writeOk(store, { type: 'user', content: 'b', tags: ['beta'] });
    expect(deleteUnchecked(store, { tag: 'alpha', order: undefined })).toEqual({ ok: true, value: { deleted: 1 } });
    expect(store.read().map((e) => e.id)).toEqual([b.id]);
    expect(a.id).not.toBe(b.id);
  });

  it.each([
    ['limit', 1],
    ['order', 'asc'],
    ['includeStale', true],
  ])('still refuses %s with a defined value, naming ids among the honoured fields', (field, value) => {
    const { store } = freshStore();
    seed(store);
    let message = '';
    try {
      deleteUnchecked(store, { type: 'user', [field]: value });
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(`refusing filter field(s) it does not honour: '${field}'.`);
    expect(message).toContain('delete matches rows on type, key, tag, ids only; ');
    expect(store.read()).toHaveLength(3);
  });

  it('names only the defined-valued keys when a refused key is mixed with undefined ones', () => {
    const { store } = freshStore();
    seed(store);
    let message = '';
    try {
      deleteUnchecked(store, { type: 'user', limit: undefined, order: 'asc', includeStale: undefined });
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("honour: 'order'.");
    expect(store.read()).toHaveLength(3);
  });

  it('still refuses an unknown key with a defined value', () => {
    const { store } = freshStore();
    seed(store);
    expect(() => deleteUnchecked(store, { type: 'user', limitt: 1 })).toThrow(/'limitt'/);
    expect(store.read()).toHaveLength(3);
  });

  it('ignores an unknown key whose value is undefined, as read does', () => {
    const { store } = freshStore();
    const { projectId } = seed(store);
    expect(deleteUnchecked(store, { type: 'user', limitt: undefined })).toEqual({ ok: true, value: { deleted: 2 } });
    expect(store.read().map((e) => e.id)).toEqual([projectId]);
  });

  it('treats a filter that becomes empty after dropping undefined keys exactly as delete({})', () => {
    const { store } = freshStore();
    seed(store);
    const messageOf = (filter: Record<string, unknown>): string => {
      try {
        deleteUnchecked(store, filter);
      } catch (error: unknown) {
        if (error instanceof TypeError) return error.message;
      }
      return 'did not throw TypeError';
    };
    const baseline = messageOf({});
    expect(baseline).toContain('delete requires a non-empty filter');
    expect(messageOf({ limit: undefined })).toBe(baseline);
    expect(messageOf({ limit: undefined, order: undefined, includeStale: undefined })).toBe(baseline);
    expect(messageOf({ type: undefined, key: undefined, tag: undefined, limit: undefined })).toBe(baseline);
    expect(store.read()).toHaveLength(3);
  });
});

describe('memory: delete by ids (#116)', () => {
  function deleteUnchecked(store: MemoryStore, filter: Record<string, unknown>): unknown {
    return (store.delete as unknown as (f: Record<string, unknown>) => unknown)(filter);
  }

  function seed(store: MemoryStore) {
    const a = writeOk(store, { type: 'user', content: 'a', key: 'k', tags: ['t'] });
    const b = writeOk(store, { type: 'user', content: 'b', key: 'k', tags: ['t'] });
    const c = writeOk(store, { type: 'project', content: 'c', key: 'other', tags: ['u'] });
    return { a, b, c };
  }

  it('deletes exactly the listed rows, even when key is shared (the preview-then-delete case)', () => {
    const { store } = freshStore();
    const { a, b, c } = seed(store);
    expect(store.delete({ ids: [a.id] })).toEqual({ ok: true, value: { deleted: 1 } });
    expect(
      store
        .read()
        .map((e) => e.id)
        .sort(),
    ).toEqual([b.id, c.id].sort());
  });

  it('accepts a readonly array', () => {
    const { store } = freshStore();
    const { a } = seed(store);
    const ids: readonly string[] = [a.id];
    expect(store.delete({ ids })).toEqual({ ok: true, value: { deleted: 1 } });
  });

  it('AND-combines with type: an id whose row has another type is not deleted', () => {
    const { store } = freshStore();
    const { a, c } = seed(store);
    expect(store.delete({ type: 'user', ids: [a.id, c.id] })).toEqual({ ok: true, value: { deleted: 1 } });
    expect(store.read({ type: 'project' }).map((e) => e.id)).toEqual([c.id]);
  });

  it('AND-combines with key', () => {
    const { store } = freshStore();
    const { a, c } = seed(store);
    expect(store.delete({ key: 'k', ids: [a.id, c.id] })).toEqual({ ok: true, value: { deleted: 1 } });
    expect(store.read({ key: 'other' }).map((e) => e.id)).toEqual([c.id]);
  });

  it('AND-combines with tag', () => {
    const { store } = freshStore();
    const { a, c } = seed(store);
    expect(store.delete({ tag: 't', ids: [a.id, c.id] })).toEqual({ ok: true, value: { deleted: 1 } });
    expect(store.read().map((e) => e.id)).not.toContain(a.id);
    expect(store.read().map((e) => e.id)).toContain(c.id);
  });

  it('AND-combines with type, key and tag together', () => {
    const { store } = freshStore();
    const { a, b } = seed(store);
    expect(store.delete({ type: 'user', key: 'k', tag: 't', ids: [a.id] })).toEqual({ ok: true, value: { deleted: 1 } });
    expect(store.read().map((e) => e.id)).toContain(b.id);
    expect(store.read().map((e) => e.id)).not.toContain(a.id);
  });

  it('ids: [] deletes nothing, alone or combined (never "no filter means everything")', () => {
    const { store } = freshStore();
    seed(store);
    expect(store.delete({ ids: [] })).toEqual({ ok: true, value: { deleted: 0 } });
    expect(store.delete({ type: 'user', ids: [] })).toEqual({ ok: true, value: { deleted: 0 } });
    expect(store.delete({ tag: 't', ids: [] })).toEqual({ ok: true, value: { deleted: 0 } });
    expect(store.read()).toHaveLength(3);
  });

  it('counts a duplicated id once', () => {
    const { store } = freshStore();
    const { a } = seed(store);
    expect(store.delete({ ids: [a.id, a.id, a.id] })).toEqual({ ok: true, value: { deleted: 1 } });
    expect(store.read()).toHaveLength(2);
  });

  it('counts only rows actually deleted: unknown ids add nothing', () => {
    const { store } = freshStore();
    const { a } = seed(store);
    expect(store.delete({ ids: [a.id, 'no-such-id'] })).toEqual({ ok: true, value: { deleted: 1 } });
    expect(store.delete({ ids: ['no-such-id'] })).toEqual({ ok: true, value: { deleted: 0 } });
    expect(store.read()).toHaveLength(2);
  });

  it('refuses a non-string or empty-string element and deletes nothing', () => {
    const { store } = freshStore();
    const { a } = seed(store);
    for (const bad of [1, null, undefined, {}, ['x'], '']) {
      expect(() => deleteUnchecked(store, { ids: [a.id, bad] })).toThrow(TypeError);
    }
    expect(store.read()).toHaveLength(3);
  });

  it('counts and copies the same elements: an iterator that yields others is not used', () => {
    const { store } = freshStore();
    const { a, b, c } = seed(store);
    const ids = [a.id];
    ids[Symbol.iterator] = () => [b.id, c.id].values();
    expect(store.delete({ ids })).toEqual({ ok: true, value: { deleted: 1 } });
    expect(store.read().map((e) => e.id).sort()).toEqual([b.id, c.id].sort());
  });

  it('write refuses an empty id, which delete could never name', () => {
    const { store } = freshStore();
    expect(() => store.write({ id: '', type: 'user', content: 'x' })).toThrow(/entry\.id must be a non-empty string/);
    expect(store.read()).toEqual([]);
  });

  it('refuses ids that is not an array', () => {
    const { store } = freshStore();
    const { a } = seed(store);
    for (const bad of [a.id, 1, null, {}, new Set([a.id])]) {
      expect(() => deleteUnchecked(store, { ids: bad })).toThrow(TypeError);
    }
    expect(store.read()).toHaveLength(3);
  });

  it('does not echo id values in a refusal', () => {
    const { store } = freshStore();
    const hostile = 'SECRET-ID-\u001b[31mred';
    let message = '';
    try {
      deleteUnchecked(store, { ids: ['ok', { toString: () => hostile }] });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('SECRET-ID');
    const over = Array.from({ length: MEMORY_DELETE_IDS_MAX + 1 }, () => 'SECRET-ID-x');
    try {
      store.delete({ ids: over });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(String(MEMORY_DELETE_IDS_MAX));
    expect(message).not.toContain('SECRET-ID');
  });

  it('accepts exactly the cap and refuses one more, without truncating', () => {
    const { store } = freshStore();
    const rows = Array.from({ length: MEMORY_DELETE_IDS_MAX + 1 }, (_, i) =>
      writeOk(store, { type: 'user', content: `row-${String(i)}` }),
    );
    const over = rows.map((r) => r.id);
    expect(() => store.delete({ ids: over })).toThrow(TypeError);
    expect(store.read()).toHaveLength(MEMORY_DELETE_IDS_MAX + 1);
    expect(store.delete({ ids: over.slice(0, MEMORY_DELETE_IDS_MAX) })).toEqual({
      ok: true,
      value: { deleted: MEMORY_DELETE_IDS_MAX },
    });
    expect(store.read()).toHaveLength(1);
  });

  it('a full cap of ids binds alongside type and key (the worst-case statement) and deletes them all', () => {
    const { store } = freshStore();
    const ids = Array.from({ length: MEMORY_DELETE_IDS_MAX }, (_, i) =>
      writeOk(store, { type: 'user', key: 'k', content: `row-${String(i)}` }).id,
    );
    expect(store.delete({ type: 'user', key: 'k', ids })).toEqual({
      ok: true,
      value: { deleted: MEMORY_DELETE_IDS_MAX },
    });
    expect(store.read()).toEqual([]);
  });

  it('PIN: the cap plus the two other bound params (type, key) stays within the legacy 999 limit', () => {
    // Derivation: ids bind one placeholder each, plus type and key. SQLite before
    // 3.32.0 allows 999 host parameters. Raising the cap past 997 must fail here.
    expect(MEMORY_DELETE_IDS_MAX + 2).toBeLessThanOrEqual(999);
  });

  it('exports MEMORY_DELETE_IDS_MAX from the memory index as a positive integer', () => {
    expect(Number.isInteger(MEMORY_DELETE_IDS_MAX)).toBe(true);
    expect(MEMORY_DELETE_IDS_MAX).toBeGreaterThan(0);
  });

  it('treats ids: undefined as absent: alone it hits the empty-filter guard, with type it is ignored', () => {
    const { store } = freshStore();
    seed(store);
    expect(() => deleteUnchecked(store, { ids: undefined })).toThrow(/non-empty filter/);
    expect(deleteUnchecked(store, { type: 'user', ids: undefined })).toEqual({ ok: true, value: { deleted: 2 } });
  });

  it('still refuses limit and order alongside ids', () => {
    const { store } = freshStore();
    const { a } = seed(store);
    expect(() => deleteUnchecked(store, { ids: [a.id], limit: 1 })).toThrow(/limit/);
    expect(() => deleteUnchecked(store, { ids: [a.id], order: 'asc' })).toThrow(/order/);
    expect(store.read()).toHaveLength(3);
  });

  it('does not let read apply ids: read ignores an ids field', () => {
    const { store } = freshStore();
    const { a } = seed(store);
    expect(store.read({ ids: [a.id] } as unknown as MemoryFilter)).toHaveLength(3);
  });

  it('returns ok:false on a closed db rather than throwing', () => {
    const { store, db } = freshStore();
    const { a } = seed(store);
    db.close();
    const r = store.delete({ ids: [a.id] });
    expect(r.ok).toBe(false);
  });
});

describe('memory: tag and ids deletes read and delete in ONE transaction (#116 review)', () => {
  // A second connection tries to retag the row AFTER the store's SELECT and BEFORE its DELETE. The store takes the
  // write lock before it reads, so that write is refused and the delete runs on what it read. If the read sat outside
  // the transaction the write would land and the store would delete a row that no longer matches.
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'memory-txn-'));
    const path = join(dir, 'telemetry.db');
    const dbA = openMemoryDatabase({ path });
    const dbB = openMemoryDatabase({ path });
    const store = createMemoryStore(dbA);
    const row = writeOk(store, { type: 'user', content: 'a', tags: ['t'] });
    dbB.pragma('busy_timeout = 0');
    let otherWrite = 'not tried';
    const realPrepare = dbA.prepare.bind(dbA) as (sql: string) => BetterSqlite3.Statement;
    (dbA as unknown as { prepare: (sql: string) => BetterSqlite3.Statement }).prepare = (sql: string) => {
      const stmt = realPrepare(sql);
      if (!sql.startsWith('SELECT * FROM memory_entries WHERE')) return stmt;
      const realAll = stmt.all.bind(stmt) as (...a: unknown[]) => unknown[];
      (stmt as unknown as { all: (...a: unknown[]) => unknown[] }).all = (...a: unknown[]) => {
        const rows = realAll(...a);
        if (otherWrite === 'not tried') {
          try {
            dbB.prepare(`UPDATE memory_entries SET tags = '["moved"]' WHERE id = ?`).run(row.id);
            otherWrite = 'landed';
          } catch (error: unknown) {
            otherWrite = (error as { code: string }).code;
          }
        }
        return rows;
      };
      return stmt;
    };
    const cleanup = () => {
      dbA.close();
      dbB.close();
      rmSync(dir, { recursive: true, force: true });
    };
    return { store, dbB, row, cleanup, otherWrite: () => otherWrite };
  }

  it('an empty ids list deletes nothing and does not wait for the write lock', () => {
    const { store, dbB, cleanup } = setup();
    try {
      dbB.exec('BEGIN IMMEDIATE');
      expect(store.delete({ ids: [] })).toEqual({ ok: true, value: { deleted: 0 } });
      dbB.exec('ROLLBACK');
    } finally {
      cleanup();
    }
  });

  it.each([
    ['tag', () => ({ tag: 't' })],
    ['ids', (id: string) => ({ ids: [id] })],
    ['ids + tag', (id: string) => ({ tag: 't', ids: [id] })],
  ] as [string, (id: string) => MemoryDeleteFilter][])('%s delete: another connection cannot write between the read and the delete', (_name, filterFor) => {
    const { store, dbB, row, cleanup, otherWrite } = setup();
    try {
      expect(store.delete(filterFor(row.id))).toEqual({ ok: true, value: { deleted: 1 } });
      expect(otherWrite()).toBe('SQLITE_BUSY');
      expect(dbB.prepare('SELECT 1 FROM memory_entries WHERE id = ?').get(row.id)).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});
