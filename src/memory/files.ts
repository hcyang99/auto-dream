/** Private-file initialization and metadata snapshots for YAML memory directories. */

import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { MemoryError } from "./errors.js"
import { NOTE_FILES, type NoteFile } from "./schema.js"

export const LEGACY_DIRECTORIES = new Set([
  "backlog",
  "details",
  "knowledge",
  "pitfalls",
  "logs",
  "schemas",
])

export type EntryKind = "file" | "directory" | "symlink" | "other"

export interface MemoryEntry {
  readonly name: string
  readonly kind: EntryKind
}

export interface FileVersion {
  readonly present: boolean
  readonly kind?: EntryKind
  readonly size?: number
  readonly mtimeMs?: number
  readonly mtimeNs?: string
}

export interface MemorySnapshot {
  readonly entries: readonly MemoryEntry[]
  readonly files: Readonly<Record<NoteFile, FileVersion>>
}

export interface MemoryDirInspection {
  readonly exists: boolean
  readonly snapshot: MemorySnapshot
  readonly problems: readonly string[]
  /** Absolute paths only for recognized regular files that exist. */
  readonly notePaths: Partial<Record<NoteFile, string>>
}

export interface InspectMemoryDirOptions {
  readonly legacyExceptions: boolean
  /** Optional anchor root; symlinks below it are rejected even if the target is inside it. */
  readonly root?: string
}

export function snapshotEqual(a: MemorySnapshot, b: MemorySnapshot): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function emptyFiles(): Record<NoteFile, FileVersion> {
  return Object.fromEntries(NOTE_FILES.map((file) => [file, { present: false }])) as Record<
    NoteFile,
    FileVersion
  >
}

function missingSnapshot(): MemorySnapshot {
  return { entries: [], files: emptyFiles() }
}

function kindOf(stat: fs.BigIntStats): EntryKind {
  if (stat.isSymbolicLink()) return "symlink"
  if (stat.isDirectory()) return "directory"
  if (stat.isFile()) return "file"
  return "other"
}

function describeKind(kind: EntryKind): string {
  if (kind === "symlink") return "symbolic link"
  return kind
}

function fileVersion(stat: fs.BigIntStats, kind: EntryKind): FileVersion {
  return {
    present: true,
    kind,
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeNs) / 1_000_000,
    mtimeNs: stat.mtimeNs.toString(),
  }
}

function lstatBig(target: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(target, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/**
 * Reject symlinked components between an anchor root and a memory directory.
 * The anchor itself may be a symlink; everything below it must be a real directory.
 */
export function assertMemoryDirectoryAnchored(root: string, directory: string): void {
  const absoluteRoot = path.resolve(root)
  const absoluteDirectory = path.resolve(directory)
  const relative = path.relative(absoluteRoot, absoluteDirectory)
  if (relative === "") return
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new MemoryError("Memory directory is outside its anchor root.")
  }
  let current = absoluteRoot
  for (const segment of relative.split(path.sep)) {
    if (segment === "") continue
    current = path.join(current, segment)
    const stat = lstatBig(current)
    if (stat === undefined) return
    const kind = kindOf(stat)
    if (kind === "symlink") {
      throw new MemoryError("Memory directory must not be reached through a symbolic link.")
    }
    if (kind !== "directory") {
      throw new MemoryError("Memory directory is not a directory.")
    }
  }
}

/**
 * Read only directory metadata. No YAML file is opened here.
 * `legacyExceptions` is enabled only for shared checkout memory, never private child memory.
 */
export function inspectMemoryDir(
  directory: string,
  options: InspectMemoryDirOptions,
): MemoryDirInspection {
  if (options.root !== undefined) assertMemoryDirectoryAnchored(options.root, directory)
  const dirStat = lstatBig(directory)
  if (dirStat === undefined) {
    return { exists: false, snapshot: missingSnapshot(), problems: [], notePaths: {} }
  }
  const dirKind = kindOf(dirStat)
  if (dirKind === "symlink") {
    throw new MemoryError("Memory directory is a symbolic link; expected a regular directory.")
  }
  if (dirKind !== "directory") {
    throw new MemoryError("Memory directory is not a directory.")
  }

  let names: string[]
  try {
    names = fs.readdirSync(directory).sort()
  } catch {
    throw new MemoryError("Memory directory could not be listed.")
  }

  const entries: MemoryEntry[] = []
  const problems: string[] = []
  const files = emptyFiles()
  const notePaths: Partial<Record<NoteFile, string>> = {}

  for (const name of names) {
    const full = path.join(directory, name)
    const stat = lstatBig(full)
    if (stat === undefined) {
      // Removed while listing; the snapshot changed and the caller will detect it.
      continue
    }
    const kind = kindOf(stat)
    const recognized = (NOTE_FILES as readonly string[]).includes(name)
    if (!recognized && options.legacyExceptions && LEGACY_DIRECTORIES.has(name) && kind === "directory") {
      continue
    }

    entries.push({ name, kind })
    if (recognized) {
      const file = name as NoteFile
      files[file] = fileVersion(stat, kind)
      if (kind !== "file") {
        problems.push(`${file}: expected a regular file, found ${describeKind(kind)}`)
      } else {
        notePaths[file] = full
      }
      continue
    }
    problems.push(`unexpected entry "${name}" (${describeKind(kind)})`)
  }

  return {
    exists: true,
    snapshot: { entries, files },
    problems,
    notePaths,
  }
}

function assertDirectoryNotSymlink(directory: string, label: string): void {
  const stat = lstatBig(directory)
  if (stat === undefined) return
  const kind = kindOf(stat)
  if (kind === "symlink") throw new MemoryError(`${label} must not be a symbolic link.`)
  if (kind !== "directory") throw new MemoryError(`${label} is not a directory.`)
}

function createEmptyFileAtomically(directory: string, target: string, file: NoteFile): void {
  const temp = path.join(directory, `.${file}.${process.pid}.${randomUUID()}.tmp`)
  let fd: number | undefined
  let created = false
  try {
    fd = fs.openSync(temp, "wx", 0o600)
    created = true
    fs.writeSync(fd, "[]\n")
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    try {
      // Hard-linking publishes the complete file and fails rather than replacing an existing one.
      fs.linkSync(temp, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return
    throw new MemoryError(`${file}: could not initialize private memory file.`)
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore close failure while unwinding
      }
    }
    if (created) {
      try {
        fs.unlinkSync(temp)
      } catch {
        // temp may already be gone
      }
    }
  }
}

/**
 * Ensure all three private YAML files exist without overwriting any existing file.
 * Missing files are published atomically as `[]\n`.
 */
export function ensurePrivateMemoryFiles(privateMemoryDir: string, root?: string): void {
  const sessionDir = path.dirname(privateMemoryDir)
  try {
    if (root !== undefined) assertMemoryDirectoryAnchored(root, privateMemoryDir)
    if (lstatBig(sessionDir) === undefined) fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
    assertDirectoryNotSymlink(sessionDir, "Private session directory")
    if (lstatBig(privateMemoryDir) === undefined) {
      fs.mkdirSync(privateMemoryDir, { recursive: true, mode: 0o700 })
    }
    assertDirectoryNotSymlink(privateMemoryDir, "Private memory directory")
    if (root !== undefined) assertMemoryDirectoryAnchored(root, privateMemoryDir)
  } catch (error) {
    if (error instanceof MemoryError) throw error
    throw new MemoryError("Private memory directory could not be prepared.")
  }

  for (const file of NOTE_FILES) {
    const target = path.join(privateMemoryDir, file)
    const existing = lstatBig(target)
    if (existing !== undefined) {
      const kind = kindOf(existing)
      if (kind === "symlink") throw new MemoryError(`${file}: symbolic links are not allowed`)
      if (kind !== "file") throw new MemoryError(`${file}: expected a regular file, found ${describeKind(kind)}`)
      continue
    }
    createEmptyFileAtomically(privateMemoryDir, target, file)

    const after = lstatBig(target)
    if (after === undefined) throw new MemoryError(`${file}: could not initialize private memory file.`)
    const kind = kindOf(after)
    if (kind === "symlink") throw new MemoryError(`${file}: symbolic links are not allowed`)
    if (kind !== "file") throw new MemoryError(`${file}: expected a regular file, found ${describeKind(kind)}`)
  }
}

/** Resolve one of the three logical files inside a child's private memory directory. */
export function resolvePrivateNoteFile(privateMemoryDir: string, file: NoteFile, root?: string): string {
  ensurePrivateMemoryFiles(privateMemoryDir, root)
  const target = path.join(privateMemoryDir, file)
  const stat = lstatBig(target)
  if (stat === undefined) throw new MemoryError(`${file}: file does not exist`)
  const kind = kindOf(stat)
  if (kind === "symlink") throw new MemoryError(`${file}: symbolic links are not allowed`)
  if (kind !== "file") throw new MemoryError(`${file}: expected a regular file, found ${describeKind(kind)}`)

  let realDir: string
  let realTarget: string
  try {
    realDir = fs.realpathSync.native(privateMemoryDir)
    realTarget = fs.realpathSync.native(target)
  } catch {
    throw new MemoryError(`${file}: path could not be resolved inside private memory`)
  }
  if (path.dirname(realTarget) !== realDir || path.basename(realTarget) !== file) {
    throw new MemoryError(`${file}: path resolves outside private memory`)
  }
  return target
}

/** Read a UTF-8 category file without following links. */
export function readNoteFile(file: NoteFile, absolutePath: string): string {
  let fd: number | undefined
  let bytes: Buffer
  try {
    const flags =
      fs.constants.O_RDONLY |
      (process.platform === "win32" ? 0 : (fs.constants.O_NOFOLLOW ?? 0))
    fd = fs.openSync(absolutePath, flags)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new MemoryError(`${file}: expected a regular file`)
    bytes = fs.readFileSync(fd)
  } catch (error) {
    if (error instanceof MemoryError) throw error
    throw new MemoryError(`${file}: could not be read; memory files may have changed`)
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore close failure while unwinding
      }
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new MemoryError(`${file}: invalid UTF-8`)
  }
}

export function emptyMemorySnapshot(): MemorySnapshot {
  return missingSnapshot()
}
