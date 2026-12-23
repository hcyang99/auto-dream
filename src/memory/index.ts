/** SQLite FTS5 index lifecycle and BM25 search. No OpenCode imports. */

import { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { MemoryError, MemoryIndexBusyError, errorMessage } from "./errors.js"
import {
  ensurePrivateMemoryFiles,
  inspectMemoryDir,
  readNoteFile,
  snapshotEqual,
  type MemorySnapshot,
} from "./files.js"
import {
  NOTE_FILES,
  fileFromSourcePath,
  ftsQuery,
  makeSnippet,
  parseMemoryYaml,
  queryTerms,
  searchableBody,
  CATEGORIES,
  type IndexedNote,
  type NoteFile,
} from "./schema.js"
import { sessionIndexErrorPath } from "./layout.js"

export const INDEX_FORMAT_VERSION = 2
export const DEFAULT_SEARCH_LIMIT = 10
export const MAX_SEARCH_LIMIT = 50
/** Short, bounded wait on the derived index's writer/reader lock. */
export const INDEX_BUSY_TIMEOUT_MS = 750

export interface MemoryScope {
  readonly memoryDir: string
  readonly indexPath: string
  readonly legacyExceptions: boolean
  readonly ensurePrivate: boolean
  /** Anchor root used to reject symlinked path components below it. */
  readonly memoryRoot?: string
}

export interface SearchHit {
  readonly file: NoteFile
  readonly line: number
  readonly title: string
  readonly snippet?: string
}

export type IndexSearchStatus = "ok" | "missing" | "incompatible"

export interface IndexSearch {
  readonly status: IndexSearchStatus
  readonly snapshot?: MemorySnapshot
  readonly results: readonly SearchHit[]
}

export interface RebuildResult {
  readonly status: "rebuilt" | "reused"
}

export interface RebuildErrorRecord {
  readonly message: string
  readonly snapshot?: MemorySnapshot
}

interface IndexMeta {
  readonly formatVersion: number
  readonly snapshot: MemorySnapshot
  readonly counts: Readonly<Record<string, number>>
}

function isBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const candidate = error as { code?: unknown; errno?: unknown; message?: unknown }
  const code = typeof candidate.code === "string" ? candidate.code : ""
  const message = typeof candidate.message === "string" ? candidate.message : ""
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(message)
  )
}



function sanitize(scope: MemoryScope, message: string): string {
  let value = message
  const prefixes = [scope.memoryDir, scope.indexPath, path.dirname(scope.indexPath)]
  for (const prefix of prefixes) {
    if (!prefix) continue
    value = value.replaceAll(`${prefix}${path.sep}`, "")
    value = value.replaceAll(`${prefix}/`, "")
    value = value.replaceAll(prefix, "memory index")
  }
  return value
}

function ensureIndexDirectory(indexPath: string): void {
  const parent = path.dirname(indexPath)
  try {
    let stat: fs.Stats | undefined
    try {
      stat = fs.lstatSync(parent)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) throw new MemoryError("Memory index directory must not be a symbolic link.")
      if (!stat.isDirectory()) throw new MemoryError("Memory index directory is not a directory.")
      return
    }
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
    const created = fs.lstatSync(parent)
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new MemoryError("Memory index directory could not be prepared.")
    }
  } catch (error) {
    if (error instanceof MemoryError) throw error
    throw new MemoryError("Memory index directory could not be prepared.")
  }
}

function recordIndexError(scope: MemoryScope, snapshot: MemorySnapshot | undefined, message: string): void {
  const errorPath = sessionIndexErrorPath(scope.indexPath)
  try {
    ensureIndexDirectory(scope.indexPath)
    const temp = path.join(path.dirname(errorPath), `.index-error.${process.pid}.${randomUUID()}.tmp`)
    fs.writeFileSync(temp, JSON.stringify({ message, snapshot }), { mode: 0o600 })
    fs.renameSync(temp, errorPath)
  } catch {
    // The index error sidecar is advisory; never mask the rebuild failure.
  }
}

function clearIndexError(indexPath: string): void {
  try {
    fs.rmSync(sessionIndexErrorPath(indexPath), { force: true })
  } catch {
    // ignore
  }
}

export function readIndexError(indexPath: string): RebuildErrorRecord | undefined {
  let raw: string
  try {
    raw = fs.readFileSync(sessionIndexErrorPath(indexPath), "utf8")
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== "object" || parsed === null) return undefined
    const record = parsed as { message?: unknown; snapshot?: unknown }
    if (typeof record.message !== "string") return undefined
    return { message: record.message, snapshot: record.snapshot as MemorySnapshot | undefined }
  } catch {
    return undefined
  }
}

function fail(scope: MemoryScope, snapshot: MemorySnapshot | undefined, message: string): never {
  recordIndexError(scope, snapshot, message)
  throw new MemoryError(message)
}

function decodeSnapshot(value: unknown): MemorySnapshot | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const candidate = value as { entries?: unknown; files?: unknown }
  if (!Array.isArray(candidate.entries) || typeof candidate.files !== "object" || candidate.files === null) {
    return undefined
  }
  const files = candidate.files as Record<string, unknown>
  for (const file of NOTE_FILES) {
    const version = files[file]
    if (typeof version !== "object" || version === null) return undefined
    if (typeof (version as { present?: unknown }).present !== "boolean") return undefined
  }
  return candidate as unknown as MemorySnapshot
}

function metaFromRows(rows: ReadonlyArray<{ key: string; value: string }>): IndexMeta | undefined {
  const map = new Map<string, string>()
  for (const row of rows) map.set(row.key, row.value)
  const versionRaw = map.get("format_version")
  const snapshotRaw = map.get("snapshot")
  if (versionRaw === undefined || snapshotRaw === undefined) return undefined
  const formatVersion = Number.parseInt(versionRaw, 10)
  if (!Number.isFinite(formatVersion)) return undefined
  let snapshot: MemorySnapshot | undefined
  try {
    snapshot = decodeSnapshot(JSON.parse(snapshotRaw))
  } catch {
    return undefined
  }
  if (snapshot === undefined) return undefined
  let counts: Record<string, number> = {}
  const countsRaw = map.get("counts")
  if (countsRaw !== undefined) {
    try {
      const parsed = JSON.parse(countsRaw)
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        counts = Object.fromEntries(
          Object.entries(parsed).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
        )
      }
    } catch {
      counts = {}
    }
  }
  return { formatVersion, snapshot, counts }
}

function readMetaFromDb(db: Database): IndexMeta | undefined {
  const rows = db.query("SELECT key, value FROM meta").all() as ReadonlyArray<{ key: string; value: string }>
  return metaFromRows(rows)
}

function tablesUsable(db: Database): boolean {
  try {
    db.query("SELECT COUNT(*) AS count FROM notes").get()
    db.query("SELECT COUNT(*) AS count FROM notes_fts").get()
    db
      .query(
        `SELECT notes.source_path AS source_path, notes.line AS line, notes.title AS title, notes.text AS text
         FROM notes_fts JOIN notes ON notes.id = notes_fts.rowid
         WHERE notes_fts MATCH ? LIMIT 1`,
      )
      .all('"__auto_dream_probe__"')
    return true
  } catch (error) {
    if (isBusyError(error)) throw error
    return false
  }
}

function compatibleMeta(db: Database, snapshot: MemorySnapshot): IndexMeta | undefined {
  const meta = readMetaFromDb(db)
  if (
    meta === undefined ||
    meta.formatVersion !== INDEX_FORMAT_VERSION ||
    !snapshotEqual(meta.snapshot, snapshot)
  ) {
    return undefined
  }
  return tablesUsable(db) ? meta : undefined
}

function canReusePublishedIndex(indexPath: string, snapshot: MemorySnapshot): boolean {
  if (!fs.existsSync(indexPath)) return false
  let db: Database | undefined
  try {
    db = new Database(indexPath, { readonly: true })
    db.run(`PRAGMA busy_timeout = ${INDEX_BUSY_TIMEOUT_MS}`)
    return compatibleMeta(db, snapshot) !== undefined
  } catch (error) {
    if (isBusyError(error) || error instanceof MemoryIndexBusyError) {
      throw error instanceof MemoryIndexBusyError ? error : new MemoryIndexBusyError()
    }
    return false
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
}

function prepareNotes(contents: Partial<Record<NoteFile, string>>): readonly IndexedNote[] {
  const notes: IndexedNote[] = []
  const errors: string[] = []
  for (const file of NOTE_FILES) {
    const text = contents[file]
    if (text === undefined) continue
    try {
      notes.push(...parseMemoryYaml(file, text))
    } catch (error) {
      errors.push(errorMessage(error))
    }
  }
  if (errors.length > 0) throw new MemoryError(errors.join("\n"))
  return notes
}

function writeTables(db: Database, notes: readonly IndexedNote[], snapshot: MemorySnapshot): void {
  db.run("DROP TABLE IF EXISTS notes_fts")
  db.run("DROP TABLE IF EXISTS notes")
  db.run("DROP TABLE IF EXISTS meta")
  db.run(`CREATE TABLE notes (
    id INTEGER PRIMARY KEY,
    category TEXT NOT NULL,
    source_path TEXT NOT NULL,
    line INTEGER NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    sources TEXT
  )`)
  db.run("CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tokenize='unicode61')")
  db.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")

  const insertNote = db.prepare(
    "INSERT INTO notes (id, category, source_path, line, title, text, sources) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
  const insertFts = db.prepare("INSERT INTO notes_fts (rowid, title, body) VALUES (?, ?, ?)")
  const counts: Record<string, number> = Object.fromEntries(CATEGORIES.map((category) => [category, 0]))

  notes.forEach((note, index) => {
    const id = index + 1
    counts[note.category] = (counts[note.category] ?? 0) + 1
    insertNote.run(
      id,
      note.category,
      note.file,
      note.line,
      note.title,
      note.text,
      note.sources === undefined ? null : JSON.stringify(note.sources),
    )
    insertFts.run(id, note.title, searchableBody(note))
  })

  const insertMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
  insertMeta.run("format_version", String(INDEX_FORMAT_VERSION))
  insertMeta.run("snapshot", JSON.stringify(snapshot))
  insertMeta.run("counts", JSON.stringify(counts))
}

function inspectScopeMemory(scope: MemoryScope): ReturnType<typeof inspectMemoryDir> {
  return inspectMemoryDir(scope.memoryDir, {
    legacyExceptions: scope.legacyExceptions,
    ...(scope.memoryRoot === undefined ? {} : { root: scope.memoryRoot }),
  })
}

function readSources(
  scope: MemoryScope,
  expectedSnapshot: MemorySnapshot,
): {
  readonly inspection: ReturnType<typeof inspectMemoryDir>
  readonly notes: readonly IndexedNote[]
} {
  const inspection = inspectScopeMemory(scope)
  if (inspection.problems.length > 0) {
    fail(scope, inspection.snapshot, inspection.problems.join("\n"))
  }
  if (!snapshotEqual(inspection.snapshot, expectedSnapshot)) {
    fail(scope, inspection.snapshot, "Memory files changed during rebuild; run memory_rebuild again.")
  }

  const contents: Partial<Record<NoteFile, string>> = {}
  for (const file of NOTE_FILES) {
    const absolute = inspection.notePaths[file]
    if (absolute === undefined) continue
    try {
      contents[file] = readNoteFile(file, absolute)
    } catch (error) {
      let afterError: ReturnType<typeof inspectMemoryDir> | undefined
      try {
        afterError = inspectScopeMemory(scope)
      } catch {
        afterError = undefined
      }
      if (afterError !== undefined && !snapshotEqual(afterError.snapshot, inspection.snapshot)) {
        fail(scope, afterError.snapshot, "Memory files changed during rebuild; run memory_rebuild again.")
      }
      fail(scope, afterError?.snapshot ?? inspection.snapshot, errorMessage(error))
    }
  }

  const afterRead = inspectScopeMemory(scope)
  if (afterRead.problems.length > 0) {
    fail(scope, afterRead.snapshot, afterRead.problems.join("\n"))
  }
  if (!snapshotEqual(afterRead.snapshot, inspection.snapshot)) {
    fail(scope, afterRead.snapshot, "Memory files changed during rebuild; run memory_rebuild again.")
  }

  let notes: readonly IndexedNote[]
  try {
    notes = prepareNotes(contents)
  } catch (error) {
    fail(scope, inspection.snapshot, errorMessage(error))
  }
  return { inspection, notes }
}

function cleanupDatabaseFiles(basePath: string): void {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${basePath}${suffix}`, { force: true })
    } catch {
      // ignore cleanup failure
    }
  }
}

function buildReplacementIndex(
  scope: MemoryScope,
  notes: readonly IndexedNote[],
  snapshot: MemorySnapshot,
): string {
  const directory = path.dirname(scope.indexPath)
  const tempPath = path.join(
    directory,
    `.${path.basename(scope.indexPath)}.${process.pid}.${randomUUID()}.tmp`,
  )
  let db: Database | undefined
  try {
    db = new Database(tempPath)
    db.run(`PRAGMA busy_timeout = ${INDEX_BUSY_TIMEOUT_MS}`)
    db.run("PRAGMA journal_mode = DELETE")
    db.run("BEGIN IMMEDIATE")
    writeTables(db, notes, snapshot)
    db.run("COMMIT")
    db.close()
    db = undefined
    return tempPath
  } catch (error) {
    try {
      db?.close()
    } catch {
      // ignore
    }
    cleanupDatabaseFiles(tempPath)
    if (error instanceof MemoryError) throw error
    if (isBusyError(error)) throw new MemoryIndexBusyError()
    return fail(scope, snapshot, `Memory index error: ${sanitize(scope, errorMessage(error))}`)
  }
}

function acquirePublishLock(scope: MemoryScope, snapshot: MemorySnapshot): { release(): void } {
  const lockPath = `${scope.indexPath}.publish.lock`
  let db: Database | undefined
  try {
    db = new Database(lockPath)
    db.run(`PRAGMA busy_timeout = ${INDEX_BUSY_TIMEOUT_MS}`)
    db.run("PRAGMA journal_mode = DELETE")
    db.run("BEGIN IMMEDIATE")
    const held = db
    return {
      release() {
        try {
          held.run("ROLLBACK")
        } catch {
          // ignore
        }
        try {
          held.close()
        } catch {
          // ignore
        }
      },
    }
  } catch (error) {
    try {
      db?.close()
    } catch {
      // ignore
    }
    if (isBusyError(error)) throw new MemoryIndexBusyError()
    return fail(scope, snapshot, `Memory index error: ${sanitize(scope, errorMessage(error))}`)
  }
}

function replaceUnreadableIndex(
  scope: MemoryScope,
  notes: readonly IndexedNote[],
  snapshot: MemorySnapshot,
): RebuildResult {
  let tempPath: string | undefined
  let lock: { release(): void } | undefined
  try {
    tempPath = buildReplacementIndex(scope, notes, snapshot)
    lock = acquirePublishLock(scope, snapshot)

    const recheck = inspectScopeMemory(scope)
    if (recheck.problems.length > 0) fail(scope, recheck.snapshot, recheck.problems.join("\n"))
    if (!snapshotEqual(recheck.snapshot, snapshot)) {
      fail(scope, recheck.snapshot, "Memory files changed during rebuild; run memory_rebuild again.")
    }
    if (canReusePublishedIndex(scope.indexPath, snapshot)) {
      clearIndexError(scope.indexPath)
      return { status: "reused" }
    }
    try {
      for (const suffix of ["-journal", "-wal", "-shm"]) {
        fs.rmSync(`${scope.indexPath}${suffix}`, { force: true })
      }
      fs.renameSync(tempPath, scope.indexPath)
    } catch (error) {
      fail(scope, snapshot, `Memory index error: ${sanitize(scope, errorMessage(error))}`)
    }
    tempPath = undefined
    clearIndexError(scope.indexPath)
    return { status: "rebuilt" }
  } catch (error) {
    if (error instanceof MemoryIndexBusyError) {
      recordIndexError(scope, snapshot, error.message)
      throw error
    }
    if (error instanceof MemoryError) throw error
    return fail(scope, snapshot, `Memory index error: ${sanitize(scope, errorMessage(error))}`)
  } finally {
    if (tempPath !== undefined) cleanupDatabaseFiles(tempPath)
    lock?.release()
  }
}

/**
 * Validate YAML, reusing a compatible index for the same metadata snapshot, or publish a complete new index
 * transaction. Failures keep the last good committed index and record an actionable error sidecar.
 */
export function rebuildIndex(scope: MemoryScope, precondition?: MemorySnapshot): RebuildResult {
  if (scope.ensurePrivate) ensurePrivateMemoryFiles(scope.memoryDir, scope.memoryRoot)

  let initial: ReturnType<typeof inspectMemoryDir>
  try {
    initial = inspectScopeMemory(scope)
  } catch (error) {
    if (error instanceof MemoryError) fail(scope, undefined, error.message)
    fail(scope, undefined, "Memory directory could not be inspected.")
  }
  if (initial.problems.length > 0) fail(scope, initial.snapshot, initial.problems.join("\n"))
  if (precondition !== undefined && !snapshotEqual(precondition, initial.snapshot)) {
    fail(scope, initial.snapshot, "Memory files changed during rebuild; run memory_rebuild again.")
  }

  try {
    if (canReusePublishedIndex(scope.indexPath, initial.snapshot)) {
      clearIndexError(scope.indexPath)
      return { status: "reused" }
    }
  } catch (error) {
    if (error instanceof MemoryIndexBusyError) {
      recordIndexError(scope, initial.snapshot, error.message)
      throw error
    }
    // An unreadable or incompatible index is rebuilt below.
  }

  let sources: { inspection: ReturnType<typeof inspectMemoryDir>; notes: readonly IndexedNote[] }
  try {
    sources = readSources(scope, initial.snapshot)
  } catch (error) {
    if (error instanceof MemoryError) throw error
    fail(scope, initial.snapshot, "Memory files could not be read.")
  }
  const inspection = sources.inspection
  const notes = sources.notes

  try {
    ensureIndexDirectory(scope.indexPath)
  } catch (error) {
    fail(scope, inspection.snapshot, errorMessage(error))
  }

  let db: Database | undefined
  let inTransaction = false
  let fallbackToReplacement = false
  try {
    db = new Database(scope.indexPath)
    db.run(`PRAGMA busy_timeout = ${INDEX_BUSY_TIMEOUT_MS}`)
    db.run("PRAGMA journal_mode = DELETE")
    db.run("BEGIN IMMEDIATE")
    inTransaction = true

    const recheck = inspectScopeMemory(scope)
    if (recheck.problems.length > 0) fail(scope, recheck.snapshot, recheck.problems.join("\n"))
    if (!snapshotEqual(recheck.snapshot, inspection.snapshot)) {
      fail(scope, recheck.snapshot, "Memory files changed during rebuild; run memory_rebuild again.")
    }

    let committedCompatible = false
    try {
      committedCompatible = compatibleMeta(db, inspection.snapshot) !== undefined
    } catch (error) {
      if (isBusyError(error)) throw error
      committedCompatible = false
    }
    if (committedCompatible) {
      db.run("ROLLBACK")
      inTransaction = false
      clearIndexError(scope.indexPath)
      return { status: "reused" }
    }

    writeTables(db, notes, inspection.snapshot)

    // Do not publish rows derived from a copy the files have already superseded.
    const beforeCommit = inspectScopeMemory(scope)
    if (beforeCommit.problems.length > 0) fail(scope, beforeCommit.snapshot, beforeCommit.problems.join("\n"))
    if (!snapshotEqual(beforeCommit.snapshot, inspection.snapshot)) {
      fail(scope, beforeCommit.snapshot, "Memory files changed during rebuild; run memory_rebuild again.")
    }

    db.run("COMMIT")
    inTransaction = false
    clearIndexError(scope.indexPath)
    return { status: "rebuilt" }
  } catch (error) {
    if (inTransaction) {
      try {
        db?.run("ROLLBACK")
      } catch {
        // ignore rollback failure
      }
    }
    if (error instanceof MemoryIndexBusyError) {
      recordIndexError(scope, inspection.snapshot, error.message)
      throw error
    }
    if (isBusyError(error)) {
      const busy = new MemoryIndexBusyError()
      recordIndexError(scope, inspection.snapshot, busy.message)
      throw busy
    }
    if (error instanceof MemoryError) throw error
    fallbackToReplacement = true
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }

  if (fallbackToReplacement) {
    return replaceUnreadableIndex(scope, notes, inspection.snapshot)
  }
  return fail(scope, inspection.snapshot, "Memory index could not be rebuilt.")
}

/** Search one published compatible index in a short read-only transaction. */
export function searchIndex(
  indexPath: string,
  query: string,
  options: { readonly limit?: number; readonly titlesOnly?: boolean } = {},
): IndexSearch {
  if (!fs.existsSync(indexPath)) return { status: "missing", results: [] }
  const terms = queryTerms(query)
  const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT)))

  let db: Database | undefined
  let inTransaction = false
  try {
    db = new Database(indexPath, { readonly: true })
    db.run(`PRAGMA busy_timeout = ${INDEX_BUSY_TIMEOUT_MS}`)
    db.run("BEGIN")
    inTransaction = true

    let meta: IndexMeta | undefined
    try {
      meta = readMetaFromDb(db)
    } catch {
      meta = undefined
    }
    if (meta === undefined || meta.formatVersion !== INDEX_FORMAT_VERSION) {
      db.run("ROLLBACK")
      inTransaction = false
      return { status: "incompatible", results: [] }
    }

    const expression = ftsQuery(terms)
    if (expression === undefined) {
      db.run("COMMIT")
      inTransaction = false
      return { status: "ok", snapshot: meta.snapshot, results: [] }
    }

    let rows: ReadonlyArray<{
      source_path: string
      line: number
      title: string
      text: string
    }>
    try {
      rows = db
        .query(
          `SELECT notes.source_path AS source_path, notes.line AS line, notes.title AS title, notes.text AS text
           FROM notes_fts JOIN notes ON notes.id = notes_fts.rowid
           WHERE notes_fts MATCH ?
           ORDER BY bm25(notes_fts, 2.0, 1.0) ASC, notes.source_path ASC, notes.line ASC
           LIMIT ?`,
        )
        .all(expression, limit) as typeof rows
    } catch {
      db.run("ROLLBACK")
      inTransaction = false
      return { status: "incompatible", results: [] }
    }

    const results: SearchHit[] = []
    for (const row of rows) {
      const file = fileFromSourcePath(row.source_path)
      if (file === undefined) continue
      results.push({
        file,
        line: row.line,
        title: row.title,
        ...(options.titlesOnly === true ? {} : { snippet: makeSnippet(row.text, terms) }),
      })
    }

    db.run("COMMIT")
    inTransaction = false
    return { status: "ok", snapshot: meta.snapshot, results }
  } catch (error) {
    if (inTransaction) {
      try {
        db?.run("ROLLBACK")
      } catch {
        // ignore
      }
    }
    if (isBusyError(error)) throw new MemoryIndexBusyError()
    return { status: "incompatible", results: [] }
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
}
