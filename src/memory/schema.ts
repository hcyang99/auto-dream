/** Note schema, strict YAML parsing, and searchable-text preparation. No OpenCode imports. */

import { isAlias, isMap, isScalar, isSeq, parseAllDocuments } from "yaml"
import { MemoryError, errorMessage } from "./errors.js"

export const NOTE_FILES = ["project.yaml", "feedback.yaml", "reference.yaml"] as const
export type NoteFile = (typeof NOTE_FILES)[number]

export const CATEGORIES = ["project", "feedback", "reference"] as const
export type Category = (typeof CATEGORIES)[number]

export const CATEGORY_OF_FILE: Readonly<Record<NoteFile, Category>> = {
  "project.yaml": "project",
  "feedback.yaml": "feedback",
  "reference.yaml": "reference",
}

export function isNoteFile(value: unknown): value is NoteFile {
  return typeof value === "string" && (NOTE_FILES as readonly string[]).includes(value)
}

export interface Note {
  readonly title: string
  readonly text: string
  readonly sources?: readonly string[]
}

export interface IndexedNote extends Note {
  readonly category: Category
  readonly file: NoteFile
  readonly line: number
}

interface YamlNode {
  readonly anchor?: unknown
  readonly range?: readonly [number, number, number]
}

function lineAt(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++
  }
  return line
}

function checkYamlNode(
  node: unknown,
  file: NoteFile,
  errors: string[],
  seen: WeakSet<object>,
): void {
  if (node === null || typeof node !== "object") return
  if (seen.has(node)) return
  seen.add(node)

  if (isAlias(node)) {
    errors.push(`${file}: YAML aliases are not allowed`)
    return
  }
  const anchored = node as YamlNode
  if (anchored.anchor !== undefined && anchored.anchor !== null) {
    errors.push(`${file}: YAML anchors are not allowed`)
  }

  if (isMap(node)) {
    const keys = new Set<string>()
    for (const pair of node.items as ReadonlyArray<{ key: unknown; value: unknown }>) {
      checkYamlNode(pair.key, file, errors, seen)
      if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
        errors.push(`${file}: YAML mapping keys must be strings`)
      } else {
        if (keys.has(pair.key.value)) {
          errors.push(`${file}: duplicate key "${pair.key.value}"`)
        }
        keys.add(pair.key.value)
      }
      checkYamlNode(pair.value, file, errors, seen)
    }
    return
  }
  if (isSeq(node)) {
    for (const item of node.items as ReadonlyArray<unknown>) checkYamlNode(item, file, errors, seen)
  }
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && /\S/.test(value)
}

/**
 * Parse one category file. Deterministic source snapshots make later async phases safe to check with metadata.
 * Every error names the logical filename and field; no filesystem paths appear in messages.
 */
export function parseMemoryYaml(file: NoteFile, text: string): readonly IndexedNote[] {
  const docs = parseAllDocuments(text, {
    version: "1.2",
    strict: true,
    uniqueKeys: true,
    merge: false,
    prettyErrors: false,
  })

  if (docs.length !== 1) {
    throw new MemoryError(
      docs.length === 0
        ? `${file}: expected a YAML list of notes`
        : `${file}: expected a single YAML document (found ${docs.length})`,
    )
  }

  const doc = docs[0]!
  if (doc.errors.length > 0) {
    throw new MemoryError(`${file}: ${doc.errors[0]!.message.split("\n")[0]}`)
  }
  if (!isSeq(doc.contents)) {
    throw new MemoryError(`${file}: expected a YAML list of notes`)
  }

  const structural: string[] = []
  checkYamlNode(doc.contents, file, structural, new WeakSet<object>())
  if (structural.length > 0) throw new MemoryError(structural.join("\n"))

  let data: unknown
  try {
    data = doc.toJS()
  } catch (error) {
    throw new MemoryError(`${file}: ${errorMessage(error)}`)
  }
  if (!Array.isArray(data)) throw new MemoryError(`${file}: expected a YAML list of notes`)

  const nodes = doc.contents.items as ReadonlyArray<YamlNode>
  const errors: string[] = []
  const notes: IndexedNote[] = []
  const allowed = new Set(["title", "text", "sources"])

  data.forEach((raw, index) => {
    const node = nodes[index]
    if (node?.range === undefined) {
      // Every item in an array came from a YAML node; this guards malformed parser output.
      throw new MemoryError(`${file}: expected a YAML list of notes`)
    }
    const line = lineAt(text, node.range[0])
    const where = `${file}: note ${index + 1} (line ${line})`
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      errors.push(`${where}: expected an object`)
      return
    }
    const item = raw as Record<string, unknown>
    for (const key of Object.keys(item)) {
      if (!allowed.has(key)) errors.push(`${where}: unexpected field "${key}"`)
    }
    if (!hasText(item.title)) errors.push(`${where}: field "title" must be a non-empty string`)
    if (!hasText(item.text)) errors.push(`${where}: field "text" must be a non-empty string`)
    let sources: string[] | undefined
    if (Object.prototype.hasOwnProperty.call(item, "sources")) {
      if (!Array.isArray(item.sources)) {
        errors.push(`${where}: field "sources" must be an array of non-empty strings`)
      } else {
        sources = []
        item.sources.forEach((source, sourceIndex) => {
          if (!hasText(source)) {
            errors.push(`${where}: field "sources[${sourceIndex}]" must be a non-empty string`)
          } else {
            sources!.push(source)
          }
        })
      }
    }
    if (errors.length > 0) return
    notes.push({
      category: CATEGORY_OF_FILE[file],
      file,
      line,
      title: item.title as string,
      text: item.text as string,
      ...(sources === undefined ? {} : { sources }),
    })
  })

  if (errors.length > 0) throw new MemoryError(errors.join("\n"))
  return notes
}

/** Plain-text query terms. FTS operators and punctuation in user input are never interpreted. */
export function queryTerms(query: string): readonly string[] {
  const terms: string[] = []
  const seen = new Set<string>()
  for (const match of query.matchAll(/[\p{L}\p{N}]+/gu)) {
    const term = match[0].toLowerCase()
    if (seen.has(term)) continue
    seen.add(term)
    terms.push(term)
  }
  return terms
}

/** Build a safe FTS5 MATCH expression from plain-text terms. */
export function ftsQuery(terms: readonly string[]): string | undefined {
  if (terms.length === 0) return undefined
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND ")
}

function splitIdentifierTerms(text: string): string[] {
  const base = new Set<string>()
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) base.add(match[0].toLowerCase())

  const extra = new Set<string>()
  for (const match of text.matchAll(/[\p{L}\p{N}_$./\\:@-]+/gu)) {
    const raw = match[0]
    const hasBoundary = /[\p{Ll}\p{N}][\p{Lu}]|[\p{Lu}]{2}[\p{Lu}][\p{Ll}]|[_$./\\:@-]/u.test(raw)
    if (!hasBoundary) continue
    const spaced = raw
      .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
      .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, "$1 $2")
      .replace(/[_$./\\:@-]+/gu, " ")
    for (const part of spaced.matchAll(/[\p{L}\p{N}]+/gu)) {
      const token = part[0].toLowerCase()
      if (token.length > 0 && !base.has(token)) extra.add(token)
    }
  }
  return [...extra].sort()
}

/** Searchable text keeps exact notes and adds component terms for camel-case or acronym identifiers. */
export function searchableBody(note: Pick<IndexedNote, "title" | "text" | "sources">): string {
  const pieces = [note.text]
  for (const source of note.sources ?? []) pieces.push(source)
  const body = pieces.join("\n")
  const extras = new Set<string>()
  for (const piece of [note.title, ...pieces]) {
    for (const term of splitIdentifierTerms(piece)) extras.add(term)
  }
  if (extras.size === 0) return body
  return `${body}\n${[...extras].sort().join(" ")}`
}

/** Optional snippet for a search hit, built from the authored note text rather than synthetic terms. */
export function makeSnippet(text: string, terms: readonly string[], maxLength = 180): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= maxLength) return flat
  const lower = flat.toLowerCase()
  let best = -1
  for (const term of terms) {
    if (term.length === 0) continue
    const at = lower.indexOf(term)
    if (at !== -1 && (best === -1 || at < best)) best = at
  }
  if (best === -1) return `${flat.slice(0, maxLength - 1).trimEnd()}…`
  const half = Math.floor(maxLength / 2)
  let start = Math.max(0, best - half)
  let end = Math.min(flat.length, start + maxLength)
  if (end === flat.length) start = Math.max(0, end - maxLength)
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`
}

export function fileFromSourcePath(sourcePath: string): NoteFile | undefined {
  return isNoteFile(sourcePath) ? sourcePath : undefined
}
