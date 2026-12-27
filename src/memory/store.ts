import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { refuseLinkedStore } from '../internal/guarded-read.js';
import { boundEcho } from '../internal/settings.js';
import type {
  DeleteResult,
  MemoryDeleteFilter,
  MemoryDeleteMatchField,
  MemoryEntry,
  MemoryError,
  MemoryFilter,
  MemoryInput,
  MemoryStore,
  MemoryType,
  WriteResult,
} from './types.js';

export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const satisfies readonly MemoryType[];
export const DEFAULT_DB_PATH = './.harness/telemetry.db';

const MEMORY_TYPE_SET: ReadonlySet<string> = new Set(MEMORY_TYPES);

/**
 * Exported for the drift test in src/telemetry/migrations: this DDL is
 * dual-owned — telemetry's migration 001 adopts it verbatim (ADR-0011 §3) and
 * the two copies must stay byte-identical. Schema changes go through a new
 * telemetry migration AND this constant.
 */
export const MEMORY_BASELINE_DDL = `
CREATE TABLE IF NOT EXISTS memory_entries (
  id          TEXT PRIMARY KEY NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('user','feedback','project','reference')),
  key         TEXT,
  content     TEXT NOT NULL,
  tags        TEXT NOT NULL DEFAULT '[]',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  stale_after INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memory_entries_type ON memory_entries(type);
`;

const UPSERT_SQL = `
INSERT INTO memory_entries (id, type, key, content, tags, created_at, updated_at, stale_after)
VALUES (@id, @type, @key, @content, @tags, @createdAt, @updatedAt, @staleAfter)
ON CONFLICT(id) DO UPDATE SET
  type = excluded.type,
  key = excluded.key,
  content = excluded.content,
  tags = excluded.tags,
  updated_at = excluded.updated_at,
  stale_after = excluded.stale_after;
`;

const SELECT_BY_ID = `SELECT * FROM memory_entries WHERE id = @id;`;

export interface OpenMemoryDatabaseOptions {
  path?: string;
}

export function ensureSchema(db: Database.Database): void {
  db.exec(MEMORY_BASELINE_DDL);
}

export function openMemoryDatabase(opts: OpenMemoryDatabaseOptions = {}): Database.Database {
  const path = opts.path ?? DEFAULT_DB_PATH;
  if (path !== ':memory:') {
    refuseLinkedStore(path);
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  ensureSchema(db);
  return db;
}

interface EntryRow {
  id: string;
  type: string;
  key: string | null;
  content: string;
  tags: string;
  created_at: number;
  updated_at: number;
  stale_after: number | null;
}

function parseTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((t) => typeof t === 'string')) {
      return parsed;
    }
    return [];
  } catch {
    return [];
  }
}

function rowToEntry(row: unknown): MemoryEntry {
  const r = row as EntryRow;
  // Total structural validation (ADR-0009 §7 — never trust the DB blindly). The
  // schema's NOT NULL/CHECK constraints make most of this unreachable today, but
  // a shared DB file (telemetry, later) or a relaxed migration could produce a
  // malformed row; fail loud rather than emit a mistyped MemoryEntry.
  if (
    typeof r.id !== 'string' ||
    typeof r.content !== 'string' ||
    !MEMORY_TYPE_SET.has(r.type) ||
    (r.key !== null && typeof r.key !== 'string') ||
    typeof r.created_at !== 'number' ||
    typeof r.updated_at !== 'number' ||
    (r.stale_after !== null && typeof r.stale_after !== 'number')
  ) {
    throw new Error('memory_entries row failed structural validation');
  }
  return {
    id: r.id,
    type: r.type as MemoryType,
    key: r.key,
    content: r.content,
    tags: parseTags(r.tags),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    staleAfter: r.stale_after,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function assertValidInput(entry: MemoryInput): void {
  if (typeof entry !== 'object' || entry === null) {
    throw new TypeError(`entry must be an object, got ${String(entry)}`);
  }
  if (!MEMORY_TYPE_SET.has(entry.type)) {
    throw new TypeError(`entry.type must be one of ${MEMORY_TYPES.join('|')}, got ${String(entry.type)}`);
  }
  if (typeof entry.content !== 'string') {
    throw new TypeError(`entry.content must be a string, got ${String(entry.content)}`);
  }
  // Not empty: `delete({ ids })` refuses an empty id, so such a row could not be deleted by id.
  if (entry.id !== undefined && (typeof entry.id !== 'string' || entry.id === '')) {
    throw new TypeError(`entry.id must be a non-empty string when provided, got ${entry.id === '' ? "''" : String(entry.id)}`);
  }
  if (entry.key !== undefined && entry.key !== null && typeof entry.key !== 'string') {
    throw new TypeError(`entry.key must be a string or null when provided, got ${String(entry.key)}`);
  }
  if (entry.tags !== undefined && (!Array.isArray(entry.tags) || !entry.tags.every((t) => typeof t === 'string'))) {
    throw new TypeError('entry.tags must be a string[] when provided');
  }
  if (
    entry.staleAfter !== undefined &&
    entry.staleAfter !== null &&
    (!Number.isFinite(entry.staleAfter) || entry.staleAfter < 0)
  ) {
    throw new TypeError(`entry.staleAfter must be a non-negative finite number or null, got ${String(entry.staleAfter)}`);
  }
}

/** The only fields `delete` matches rows on; every other key is refused (#87). */
const DELETE_FILTER_KEYS = ['type', 'key', 'tag', 'ids'] as const satisfies readonly MemoryDeleteMatchField[];
const DELETE_FILTER_KEY_SET: ReadonlySet<string> = new Set(DELETE_FILTER_KEYS);

/** `read` applies these; `delete` does not, so `delete` refuses them (#87). */
const REFUSED_READ_FIELDS = ['includeStale', 'limit', 'order'] as const satisfies readonly (keyof MemoryFilter)[];

// Drift pin: every MemoryFilter field is either matched on or refused. A field
// added to MemoryFilter and listed in neither would be invisible to the
// property-access check in assertValidDeleteFilter, which is exactly how #87
// reopens (executed in review: `foo?: number` on MemoryFilter, `foo` smuggled on
// a prototype, 3/3 rows deleted). Same idiom as the red-team baseline's ROW_FIELDS.
type UnlistedFilterField = Exclude<
  keyof MemoryFilter,
  (typeof DELETE_FILTER_KEYS)[number] | (typeof REFUSED_READ_FIELDS)[number]
>;
const _filterExhaustive: UnlistedFilterField extends never
  ? true
  : ['MemoryFilter field in neither DELETE_FILTER_KEYS nor REFUSED_READ_FIELDS', UnlistedFilterField] = true;
void _filterExhaustive;

/**
 * How many offending key names the refusal message spells out. Key names are
 * chosen by the caller, so the echo is bounded in count here and in width by
 * boundEcho, the same discipline the settings parser applies to unknown keys.
 */
const REFUSAL_ECHO_MAX_KEYS = 5;

/**
 * Most ids one `delete({ ids })` accepts (#116). The ids are bound one
 * placeholder each in an `id IN (...)` clause, next to at most two other bound
 * parameters (`type`, `key`). SQLite's bound-parameter limit is 32766 in the
 * bundled build (MAX_VARIABLE_NUMBER) but 999 in builds before 3.32.0 (sqlite.org/limits.html, item 9), and the
 * store accepts a connection the caller opened. 500 sits under the legacy 999
 * with roughly half of it spare, so the cap, not a SQLite error, is what a
 * caller meets. Over-cap lists are refused, never truncated.
 */
export const MEMORY_DELETE_IDS_MAX = 500;

/**
 * Validates `delete`'s `ids` and returns a private copy, or undefined when the
 * field is absent. Messages carry the element index and the list length, never
 * an id value: ids are caller input and the refusal is a log-adjacent sink
 * (#87).
 */
function validatedDeleteIds(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new TypeError('filter.ids must be an array of non-empty strings when provided');
  }
  if (raw.length > MEMORY_DELETE_IDS_MAX) {
    throw new TypeError(
      `filter.ids has ${String(raw.length)} entries; delete accepts at most ${String(MEMORY_DELETE_IDS_MAX)} ` +
        `(refused, not truncated, so no subset is deleted)`,
    );
  }
  // By index, not by the iterator: a caller's array can yield more than the length checked above.
  const copy = Array.from({ length: raw.length }, (_, i): unknown => raw[i]);
  const bad = copy.findIndex((id) => typeof id !== 'string' || id === '');
  if (bad !== -1) {
    throw new TypeError(`filter.ids[${String(bad)}] must be a non-empty string`);
  }
  return copy as string[];
}

function assertFilterObject(filter: unknown): void {
  if (typeof filter !== 'object' || filter === null) {
    throw new TypeError(`filter must be an object, got ${String(filter)}`);
  }
}

function assertValidFilter(filter: MemoryFilter): void {
  assertFilterObject(filter);
  if (filter.type !== undefined && !MEMORY_TYPE_SET.has(filter.type)) {
    throw new TypeError(`filter.type must be one of ${MEMORY_TYPES.join('|')}, got ${String(filter.type)}`);
  }
  if (filter.key !== undefined && typeof filter.key !== 'string') {
    throw new TypeError(`filter.key must be a string when provided, got ${String(filter.key)}`);
  }
  if (filter.tag !== undefined && typeof filter.tag !== 'string') {
    throw new TypeError(`filter.tag must be a string when provided, got ${String(filter.tag)}`);
  }
  if (filter.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit < 0)) {
    throw new TypeError(`filter.limit must be a non-negative integer, got ${String(filter.limit)}`);
  }
  if (filter.order !== undefined && filter.order !== 'asc' && filter.order !== 'desc') {
    throw new TypeError(`filter.order must be 'asc' or 'desc', got ${String(filter.order)}`);
  }
}

/**
 * `delete` accepts a strict subset of `MemoryFilter` (#87). `read` applies
 * `limit`, `order` and `includeStale`; `delete` does not, so accepting one
 * deleted rows the same filter's `read` would not have returned.
 *
 * `MemoryDeleteFilter` types the three refused fields `never`, which stops a
 * TypeScript caller even when they hold a `MemoryFilter`-typed value. This
 * catches what no type can see: JavaScript callers, `as` casts, and a field
 * reaching the object by a route `Object.keys` does not report.
 */
function assertValidDeleteFilter(filter: MemoryDeleteFilter): string[] | undefined {
  assertFilterObject(filter);
  // Runs before the field validators and the non-empty guard: an unhonoured
  // field is the more specific fault, so reporting it names the mistake the
  // caller actually made rather than a downstream symptom of it. An unknown
  // key is refused on the same footing, because on the destructive path a
  // silently ignored field reads as a cap that was applied.
  //
  // An own key whose value is undefined is absent, exactly as `read` treats it
  // (#118): `MemoryDeleteFilter` types the refused fields `never`, and without
  // exactOptionalPropertyTypes `never | undefined` compiles, so a caller
  // migrating a MemoryFilter writes `{ ...f, limit: undefined }`. The rule is on
  // DEFINED values. A filter left with no type, key or tag still reaches the
  // non-empty guard below, so dropping undefined keys never widens a delete.
  const view = filter as unknown as Readonly<Record<string, unknown>>;
  const named = Object.keys(filter).filter((k) => !DELETE_FILTER_KEY_SET.has(k) && view[k] !== undefined);
  // Object.keys reports own enumerable string keys, so it catches a typo but
  // misses a field that arrives on the prototype chain, is defined
  // non-enumerable, or is hidden by a Proxy ownKeys trap. `read` would still
  // apply such a field, because it reads by property access, so the fields
  // delete refuses are checked that way too. Without this the whole #87
  // disagreement reopens behind a slightly unusual filter object, which is not
  // hypothetical: Object.create(defaults) and class accessors both produce one.
  // Any defined value is refused, `includeStale: true` included, which read
  // would have ignored: stricter than read, in the safe direction.
  const smuggled = REFUSED_READ_FIELDS.filter((f) => !named.includes(f) && view[f] !== undefined);
  const offending = [...named, ...smuggled];
  if (offending.length > 0) {
    // Quoted, as the settings parser quotes its unknown keys: a key that
    // sanitises to nothing still renders as '' rather than vanishing.
    const shown = offending
      .slice(0, REFUSAL_ECHO_MAX_KEYS)
      .map((k) => `'${boundEcho(k)}'`)
      .join(', ');
    const elided = offending.length - REFUSAL_ECHO_MAX_KEYS;
    throw new TypeError(
      `delete matches rows on ${DELETE_FILTER_KEYS.join(', ')} only; ` +
        `refusing filter field(s) it does not honour: ${shown}` +
        `${elided > 0 ? ` (+${String(elided)} more)` : ''}. ` +
        `read applies the rest, delete does not, so accepting them could delete ` +
        `rows the same filter's read would not return.`,
    );
  }
  assertValidFilter(filter);
  const ids = validatedDeleteIds(filter.ids);
  // `ids: []` counts as a filter: it selects nothing, so it never widens a delete.
  if (filter.type === undefined && filter.key === undefined && filter.tag === undefined && ids === undefined) {
    throw new TypeError('delete requires a non-empty filter (type, key, tag, or ids) to avoid wiping the table');
  }
  return ids;
}

function memoryError(cause: unknown): MemoryError {
  const code = isObject(cause) && typeof cause.code === 'string' ? cause.code : '';
  const kind: MemoryError['kind'] = code.startsWith('SQLITE_CONSTRAINT') ? 'constraint' : 'db';
  const message = cause instanceof Error ? cause.message : String(cause);
  return { kind, message };
}

interface ReadQuery {
  sql: string;
  params: Record<string, unknown>;
  postFilterTag?: string;
  /** Applied in JS after the tag post-filter; undefined when SQL already limited. */
  postFilterLimit?: number;
}

function buildReadQuery(filter: MemoryFilter, ids?: readonly string[]): ReadQuery {
  const clauses: string[] = ['1 = 1'];
  const params: Record<string, unknown> = {};
  if (filter.type !== undefined) {
    clauses.push('type = @type');
    params.type = filter.type;
  }
  if (filter.key !== undefined) {
    clauses.push('key = @key');
    params.key = filter.key;
  }
  if (ids !== undefined) {
    // One named placeholder per id; the caller has already bounded the count.
    const names = ids.map((_, i) => `@id${String(i)}`);
    clauses.push(`id IN (${names.join(', ')})`);
    ids.forEach((id, i) => {
      params[`id${String(i)}`] = id;
    });
  }
  if (filter.includeStale === false) {
    clauses.push('(stale_after IS NULL OR stale_after > @now)');
    params.now = Date.now();
  }
  const direction = filter.order === 'asc' ? 'ASC' : 'DESC';
  // rowid (insertion order) is the tiebreaker so same-ms writes get a total,
  // deterministic order and asc is the exact reverse of desc.
  let sql = `SELECT * FROM memory_entries WHERE ${clauses.join(' AND ')} ORDER BY created_at ${direction}, rowid ${direction}`;
  // When a tag post-filter runs in JS, LIMIT must be applied AFTER it — pushing
  // LIMIT into SQL here would cap the rows before the tag filter and under-return.
  const tagPostFilter = filter.tag !== undefined;
  if (filter.limit !== undefined && !tagPostFilter) {
    sql += ' LIMIT @limit';
    params.limit = filter.limit;
  }
  return {
    sql: `${sql};`,
    params,
    postFilterTag: filter.tag,
    postFilterLimit: tagPostFilter ? filter.limit : undefined,
  };
}

export function createMemoryStore(db: Database.Database): MemoryStore {
  ensureSchema(db);
  const upsert = db.prepare(UPSERT_SQL);
  const selectById = db.prepare(SELECT_BY_ID);

  function write(entry: MemoryInput): WriteResult {
    assertValidInput(entry);
    const now = Date.now();
    const id = entry.id ?? crypto.randomUUID();
    const existing = entry.id !== undefined ? (selectById.get({ id }) as EntryRow | undefined) : undefined;
    const createdAt = existing ? existing.created_at : now;
    const row = {
      id,
      type: entry.type,
      key: entry.key ?? null,
      content: entry.content,
      tags: JSON.stringify(entry.tags ?? []),
      createdAt,
      updatedAt: now,
      staleAfter: entry.staleAfter ?? null,
    };
    try {
      upsert.run(row);
      const stored = selectById.get({ id });
      return { ok: true, value: rowToEntry(stored) };
    } catch (cause: unknown) {
      return { ok: false, error: memoryError(cause) };
    }
  }

  function read(filter: MemoryFilter = {}): MemoryEntry[] {
    assertValidFilter(filter);
    return readRows(filter);
  }

  /** `read` plus the delete-only `ids` selector, which stays off the public read filter. */
  function readRows(filter: MemoryFilter, ids?: readonly string[]): MemoryEntry[] {
    const query = buildReadQuery(filter, ids);
    const rows = db.prepare(query.sql).all(query.params);
    let entries = rows.map(rowToEntry);
    if (query.postFilterTag !== undefined) {
      const tag = query.postFilterTag;
      entries = entries.filter((e) => e.tags.includes(tag));
      if (query.postFilterLimit !== undefined) {
        entries = entries.slice(0, query.postFilterLimit);
      }
    }
    return entries;
  }

  /**
   * The one delete-by-id primitive: removes the given ids and returns how many
   * rows were actually removed (unknown ids add nothing). It does NOT open a
   * transaction: callers run it inside `deleteWhere` so the read that chose the
   * ids and these deletes are one atomic unit.
   */
  function removeIds(ids: readonly string[]): number {
    const stmt = db.prepare(`DELETE FROM memory_entries WHERE id = @id;`);
    let deleted = 0;
    for (const id of ids) {
      deleted += stmt.run({ id }).changes;
    }
    return deleted;
  }

  /**
   * Select-then-delete as ONE transaction, for every path that chooses rows in
   * JS (tag) or by id. The read must be inside it: the delete is by id only, so
   * a row retagged or retyped by another connection between a read outside the
   * transaction and the delete would still be removed. It is run `.immediate`,
   * so it takes the write lock before the read: another writer waits, or this
   * delete waits for the other up to the connection's busy timeout and then
   * fails with ok:false (kind 'db'), deleting nothing; a retry is safe.
   */
  const deleteWhere = db.transaction((filter: MemoryFilter, ids: readonly string[] | undefined): number =>
    removeIds(readRows(filter, ids).map((e) => e.id)),
  );

  function del(filter: MemoryDeleteFilter): DeleteResult {
    const idFilter = assertValidDeleteFilter(filter);
    if (idFilter?.length === 0) return { ok: true, value: { deleted: 0 } }; // Nothing to do: do not wait for the write lock.
    const clauses: string[] = ['1 = 1'];
    const params: Record<string, unknown> = {};
    if (filter.type !== undefined) {
      clauses.push('type = @type');
      params.type = filter.type;
    }
    if (filter.key !== undefined) {
      clauses.push('key = @key');
      params.key = filter.key;
    }
    try {
      if (filter.tag !== undefined || idFilter !== undefined) {
        // Tags live in a JSON text column, so tag matching cannot happen in
        // SQL. Reuse readRows() as the single definition of "which rows match
        // this filter" (it also ANDs in `ids`; an empty list yields `id IN ()`,
        // which SQLite evaluates as false, so it selects nothing rather than
        // meaning "no filter"), and remove the matched ids in one transaction.
        // This reuse alone did NOT make read and delete agree: the call below
        // drops any field read applies and delete does not, which is exactly
        // how { tag, limit } over-deleted (#87). What makes them agree is the
        // narrowed filter, which carries only the fields read matches on
        // identically and refuses the rest before this point.
        const deleted = deleteWhere.immediate({ type: filter.type, key: filter.key, tag: filter.tag }, idFilter);
        return { ok: true, value: { deleted } };
      }
      if (clauses.length === 1) {
        // Unreachable today (the guard requires type, key, tag or ids), but if a
        // future MemoryFilter field is added to the guard without a clause
        // here, fail loud instead of running an unconstrained DELETE.
        throw new TypeError('delete filter produced no WHERE clause; refusing to wipe the table');
      }
      const info = db.prepare(`DELETE FROM memory_entries WHERE ${clauses.join(' AND ')};`).run(params);
      return { ok: true, value: { deleted: info.changes } };
    } catch (cause: unknown) {
      return { ok: false, error: memoryError(cause) };
    }
  }

  return { write, read, delete: del };
}
