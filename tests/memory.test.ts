import { describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Database } from "bun:sqlite"
import { stringify } from "yaml"
import {
  NOTE_FILES,
  ftsQuery,
  makeSnippet,
  parseMemoryYaml,
  queryTerms,
  searchableBody,
} from "../src/memory/schema.js"
import {
  ensurePrivateMemoryFiles,
  inspectMemoryDir,
  resolvePrivateNoteFile,
  snapshotEqual,
} from "../src/memory/files.js"
import { checkoutMemoryDir, deriveCheckoutKey, sessionIndexPath } from "../src/memory/layout.js"
import {
  INDEX_BUSY_TIMEOUT_MS,
  readIndexError,
  rebuildIndex,
  searchIndex,
  type MemoryScope,
} from "../src/memory/index.js"

function tempDir(prefix = "auto-dream-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeNote(dir: string, file: string, notes: unknown): void {
  fs.mkdirSync(dir, { recursive: true })
  const yaml = notes === undefined ? "[]\n" : stringify(notes)
  fs.writeFileSync(path.join(dir, file), yaml)
}

function scopeFor(root: string, sessionID: string): MemoryScope {
  return {
    memoryDir: checkoutMemoryDir(root),
    indexPath: sessionIndexPath(path.join(root, "data"), deriveCheckoutKey("project-1", root), sessionID),
    legacyExceptions: true,
    ensurePrivate: false,
  }
}

describe("YAML note schema", () => {
  it("parses valid notes and records starting lines", () => {
    const text = [
      "# comment",
      "- title: Replays can encounter an already-applied batch",
      "  text: |",
      "    Use the existing idempotency guard when resuming an expired lease.",
      "  sources:",
      "    - src/worker/replay.ts",
      "",
      "- title: Second",
      "  text: Body",
      "",
    ].join("\n")
    const notes = parseMemoryYaml("project.yaml", text)
    expect(notes).toHaveLength(2)
    expect(notes[0]).toMatchObject({
      file: "project.yaml",
      category: "project",
      line: 2,
      title: "Replays can encounter an already-applied batch",
      sources: ["src/worker/replay.ts"],
    })
    expect(notes[0]!.text).toContain("idempotency guard")
    expect(notes[1]!.line).toBe(8)
    expect(notes[1]!.sources).toBeUndefined()
  })

  it("treats an empty list as zero notes", () => {
    expect(parseMemoryYaml("feedback.yaml", "[]\n")).toEqual([])
  })

  it("rejects invalid shapes with logical filenames and fields", () => {
    expect(() => parseMemoryYaml("project.yaml", "")).toThrow("project.yaml")
    expect(() => parseMemoryYaml("project.yaml", "{}\n")).toThrow("project.yaml: expected a YAML list")
    expect(() => parseMemoryYaml("project.yaml", "- title: 1\n  text: ok\n")).toThrow('field "title"')
    expect(() => parseMemoryYaml("project.yaml", "- title: ok\n  text: ok\n  extra: 1\n")).toThrow(
      'unexpected field "extra"',
    )
    expect(() => parseMemoryYaml("project.yaml", "- title: ok\n  text: ok\n  sources: [bad, 3]\n")).toThrow(
      'sources[1]',
    )
    expect(() => parseMemoryYaml("project.yaml", "- title: ok\n  text: '  '\n")).toThrow('field "text"')
  })

  it("rejects duplicate keys, non-string keys, anchors, aliases, merges, and multiple documents", () => {
    expect(() => parseMemoryYaml("project.yaml", "- title: a\n  title: b\n  text: ok\n")).toThrow("project.yaml")
    expect(() => parseMemoryYaml("project.yaml", "- 1: value\n  title: ok\n  text: ok\n")).toThrow(
      "mapping keys must be strings",
    )
    expect(() =>
      parseMemoryYaml("project.yaml", "- title: &t Anchor\n  text: ok\n- title: *t\n  text: ok\n"),
    ).toThrow(/anchor|alias/i)
    expect(() =>
      parseMemoryYaml("project.yaml", "- &note\n  title: ok\n  text: ok\n"),
    ).toThrow(/anchor/i)
    expect(() =>
      parseMemoryYaml("project.yaml", "- <<: *base\n  title: ok\n  text: ok\n"),
    ).toThrow(/alias/i)
    expect(() =>
      parseMemoryYaml("project.yaml", "- title: ok\n  text: ok\n  ? [x]\n  : y\n"),
    ).toThrow(/mapping keys must be strings/)
    expect(() => parseMemoryYaml("project.yaml", "[]\n---\n[]\n")).toThrow("single YAML document")
    expect(() =>
      parseMemoryYaml("project.yaml", "- ? &key title\n  : x\n  text: ok\n"),
    ).toThrow(/anchor|keys must be strings/i)
    expect(() => parseMemoryYaml("project.yaml", "- title: ok\n  text: |\n    ok\n  sources: []\n")).not.toThrow()
  })

  it("builds safe plain-text FTS terms and identifier splits", () => {
    expect(queryTerms('replayBatch "quoted" OR *')).toEqual(["replaybatch", "quoted", "or"])
    expect(ftsQuery(['a"b', "c"])).toBe('"a""b" AND "c"')
    expect(ftsQuery([])).toBeUndefined()

    const body = searchableBody({
      title: "Handle replayBatch in HTTPRequest",
      text: "Use src/worker/replay.ts for the existing guard.",
      sources: ["src/worker/replay.ts"],
    })
    expect(body).toContain("batch")
    expect(body).toContain("http")
    expect(body).toContain("request")
    expect(body).toContain("replay")
    expect(body).not.toContain("Handle replayBatch")

    const snippet = makeSnippet("The quick brown fox jumps over the lazy dog", ["brown"], 30)
    expect(snippet).toContain("brown")
  })
})

describe("memory directory inspection and private initialization", () => {
  it("reports unexpected entries and rejects symlinks, while ignoring legacy dirs only when allowed", () => {
    const root = tempDir()
    const dir = checkoutMemoryDir(root)
    fs.mkdirSync(path.join(dir, "backlog"), { recursive: true })
    fs.writeFileSync(path.join(dir, "backlog", "old.yaml"), "old: true\n")
    fs.writeFileSync(path.join(dir, "project.yaml"), "[]\n")
    fs.writeFileSync(path.join(dir, "notes.txt"), "extra")
    fs.writeFileSync(path.join(dir, "reference.yaml"), "[]\n")

    const rootInspection = inspectMemoryDir(dir, { legacyExceptions: true })
    expect(rootInspection.problems).toEqual(['unexpected entry "notes.txt" (file)'])
    expect(rootInspection.notePaths["project.yaml"]).toBe(path.join(dir, "project.yaml"))

    const childInspection = inspectMemoryDir(dir, { legacyExceptions: false })
    expect(childInspection.problems.join("\n")).toContain("backlog")
    expect(childInspection.problems.join("\n")).toContain("notes.txt")

    fs.symlinkSync(path.join(dir, "project.yaml"), path.join(dir, "feedback.yaml"))
    const withLink = inspectMemoryDir(dir, { legacyExceptions: true })
    expect(withLink.problems.join("\n")).toContain("feedback.yaml")
    expect(withLink.problems.join("\n")).toContain("symbolic link")
  })

  it("treats a missing directory as empty and rejects a symlinked memory directory", () => {
    const root = tempDir()
    const dir = path.join(root, ".agents", "memory")
    const missing = inspectMemoryDir(dir, { legacyExceptions: true })
    expect(missing.exists).toBe(false)
    expect(missing.problems).toEqual([])
    expect(Object.values(missing.snapshot.files).every((file) => !file.present)).toBe(true)

    fs.mkdirSync(path.dirname(dir), { recursive: true })
    fs.symlinkSync(root, dir)
    expect(() => inspectMemoryDir(dir, { legacyExceptions: true })).toThrow("symbolic link")
  })

  it("initializes missing private files atomically with [] and preserves existing content", () => {
    const root = tempDir()
    const privateDir = path.join(root, "sessions", "child", "memory")
    fs.mkdirSync(privateDir, { recursive: true })
    fs.writeFileSync(path.join(privateDir, "project.yaml"), "- title: Existing\n  text: Keep me\n")

    ensurePrivateMemoryFiles(privateDir)
    expect(fs.readFileSync(path.join(privateDir, "project.yaml"), "utf8")).toContain("Keep me")
    expect(fs.readFileSync(path.join(privateDir, "feedback.yaml"), "utf8")).toBe("[]\n")
    expect(fs.readFileSync(path.join(privateDir, "reference.yaml"), "utf8")).toBe("[]\n")
    expect(fs.readdirSync(privateDir).sort()).toEqual([...NOTE_FILES].sort())

    const target = resolvePrivateNoteFile(privateDir, "feedback.yaml")
    expect(target).toBe(path.join(privateDir, "feedback.yaml"))

    fs.unlinkSync(path.join(privateDir, "feedback.yaml"))
    fs.symlinkSync(path.join(privateDir, "project.yaml"), path.join(privateDir, "feedback.yaml"))
    expect(() => ensurePrivateMemoryFiles(privateDir)).toThrow("feedback.yaml: symbolic links are not allowed")
    expect(() => resolvePrivateNoteFile(privateDir, "feedback.yaml")).toThrow("symbolic links are not allowed")
  })
})

describe("SQLite rebuild and search", () => {
  it("publishes BM25-ranked notes, searchable identifier parts, and placement order", () => {
    const root = tempDir()
    const scope = scopeFor(root, "root-a")
    const dir = scope.memoryDir
    writeNote(dir, "project.yaml", [
      {
        title: "Replay guard",
        text: "Use the existing idempotency guard when resuming an expired lease in replayBatch.",
        sources: ["src/worker/replay.ts"],
      },
      {
        title: "Expired lease cleanup",
        text: "Expired lease rows are deleted by the janitor.",
      },
    ])
    writeNote(dir, "feedback.yaml", [
      { title: "Do not retry expired lease blindly", text: "Resuming an expired lease needs the guard." },
    ])
    writeNote(dir, "reference.yaml", [])

    const result = rebuildIndex(scope)
    expect(result.status).toBe("rebuilt")
    expect(fs.existsSync(scope.indexPath)).toBe(true)

    const byTerm = searchIndex(scope.indexPath, "expired lease", { limit: 5 })
    expect(byTerm.status).toBe("ok")
    expect(byTerm.results.length).toBeGreaterThan(0)
    expect(byTerm.results[0]!.title).toContain("Expired lease")
    expect(byTerm.results[0]!.file).toBe("project.yaml")
    expect(byTerm.results[0]!.snippet).toBeDefined()

    const split = searchIndex(scope.indexPath, "batch", { limit: 5 })
    expect(split.results.map((hit) => hit.title)).toContain("Replay guard")

    const sourceOnly = searchIndex(scope.indexPath, "src/worker/replay.ts", { limit: 5 })
    expect(sourceOnly.results.map((hit) => hit.title)).toContain("Replay guard")

    const titlesOnly = searchIndex(scope.indexPath, "lease", { limit: 5, titlesOnly: true })
    expect(titlesOnly.results.every((hit) => hit.snippet === undefined)).toBe(true)

    const limited = searchIndex(scope.indexPath, "lease", { limit: 1 })
    expect(limited.results).toHaveLength(1)

    const db = new Database(scope.indexPath, { readonly: true })
    const counts = JSON.parse(
      (db.query("SELECT value FROM meta WHERE key = 'counts'").get() as { value: string }).value,
    )
    expect(counts).toEqual({ project: 2, feedback: 1, reference: 0 })
    expect(db.query("SELECT COUNT(*) AS count FROM notes").get()).toEqual({ count: 3 })
    db.close()
  })

  it("reuses an unchanged index without rewriting and marks stale after edits until rebuild", () => {
    const root = tempDir()
    const scope = scopeFor(root, "root-a")
    writeNote(scope.memoryDir, "project.yaml", [{ title: "One", text: "First body" }])

    expect(rebuildIndex(scope).status).toBe("rebuilt")
    const statBefore = fs.statSync(scope.indexPath)
    expect(rebuildIndex(scope).status).toBe("reused")
    const statAfter = fs.statSync(scope.indexPath)
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs)

    const inspection = inspectMemoryDir(scope.memoryDir, { legacyExceptions: true })
    fs.writeFileSync(
      path.join(scope.memoryDir, "project.yaml"),
      "- title: One\n  text: First body edited\n",
    )
    const nextInspection = inspectMemoryDir(scope.memoryDir, { legacyExceptions: true })
    expect(snapshotEqual(inspection.snapshot, nextInspection.snapshot)).toBe(false)

    const staleSearch = searchIndex(scope.indexPath, "First", {})
    expect(staleSearch.results[0]!.title).toBe("One")

    const rebuilt = rebuildIndex(scope)
    expect(rebuilt.status).toBe("rebuilt")
    expect(searchIndex(scope.indexPath, "edited", {}).results).toHaveLength(1)
  })

  it("keeps the last good index on validation failure and records the matching error", () => {
    const root = tempDir()
    const scope = scopeFor(root, "root-a")
    writeNote(scope.memoryDir, "project.yaml", [{ title: "Good", text: "Original note" }])
    rebuildIndex(scope)

    fs.writeFileSync(path.join(scope.memoryDir, "project.yaml"), "- title: Bad\n  text: 3\n")
    expect(() => rebuildIndex(scope)).toThrow('field "text"')

    const oldSearch = searchIndex(scope.indexPath, "Original", {})
    expect(oldSearch.status).toBe("ok")
    expect(oldSearch.results[0]!.title).toBe("Good")

    const recorded = readIndexError(scope.indexPath)
    expect(recorded?.message).toContain("project.yaml")
    expect(recorded?.snapshot).toBeDefined()
    expect(snapshotEqual(recorded!.snapshot!, inspectMemoryDir(scope.memoryDir, { legacyExceptions: true }).snapshot)).toBe(
      true,
    )
  })

  it("reports unexpected entries before testing unchanged snapshots", () => {
    const root = tempDir()
    const scope = scopeFor(root, "root-a")
    writeNote(scope.memoryDir, "project.yaml", [])
    rebuildIndex(scope)
    fs.writeFileSync(path.join(scope.memoryDir, "notes.txt"), "unexpected")
    expect(() => rebuildIndex(scope)).toThrow('unexpected entry "notes.txt" (file)')
    expect(readIndexError(scope.indexPath)?.message).toContain("notes.txt")
  })

  it("does not publish a first index when validation fails", () => {
    const root = tempDir()
    const scope = scopeFor(root, "root-a")
    writeNote(scope.memoryDir, "project.yaml", [{ title: "Missing text" }])
    expect(() => rebuildIndex(scope)).toThrow('field "text"')
    expect(searchIndex(scope.indexPath, "Missing", {}).status).toBe("missing")
  })

  it("reports busy instead of waiting indefinitely during a conflicting writer commit", async () => {
    const root = tempDir()
    const scope = scopeFor(root, "root-a")
    writeNote(scope.memoryDir, "project.yaml", [{ title: "One", text: "Body" }])
    rebuildIndex(scope)

    fs.writeFileSync(path.join(scope.memoryDir, "project.yaml"), "- title: Two\n  text: Second body\n")
    const ready = path.join(root, "reader-ready")
    const holder = Bun.spawn({
      cmd: [
        "bun",
        "-e",
        `import { Database } from "bun:sqlite"; import fs from "node:fs";
         const db = new Database(${JSON.stringify(scope.indexPath)}, { readonly: true });
         db.run("PRAGMA busy_timeout = 750");
         db.run("BEGIN"); db.query("SELECT COUNT(*) AS count FROM notes").get();
         fs.writeFileSync(${JSON.stringify(ready)}, "ready");
         await Bun.sleep(2000); db.run("COMMIT"); db.close();`,
      ],
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      const deadline = Date.now() + 2000
      while (!fs.existsSync(ready) && Date.now() < deadline) await Bun.sleep(10)
      expect(fs.existsSync(ready)).toBe(true)
      const started = Date.now()
      expect(() => rebuildIndex(scope)).toThrow("Memory index is busy")
      expect(Date.now() - started).toBeGreaterThanOrEqual(INDEX_BUSY_TIMEOUT_MS - 50)
      expect(readIndexError(scope.indexPath)?.message).toContain("busy")
    } finally {
      holder.kill()
      await holder.exited
    }
    // The previous index remains committed and readable.
    const search = searchIndex(scope.indexPath, "Body", {})
    expect(search.status).toBe("ok")
    expect(search.results[0]!.title).toBe("One")
  })

  it("keeps independent root indexes for two sessions sharing one checkout", () => {
    const root = tempDir()
    const a = scopeFor(root, "root-a")
    const b = scopeFor(root, "root-b")
    expect(a.memoryDir).toBe(b.memoryDir)
    expect(a.indexPath).not.toBe(b.indexPath)
    writeNote(a.memoryDir, "project.yaml", [{ title: "Shared note", text: "Shared source text" }])

    rebuildIndex(a)
    expect(searchIndex(a.indexPath, "Shared", {}).status).toBe("ok")
    expect(searchIndex(b.indexPath, "Shared", {}).status).toBe("missing")

    rebuildIndex(b)
    expect(searchIndex(b.indexPath, "Shared", {}).results[0]!.title).toBe("Shared note")
    expect(searchIndex(a.indexPath, "Shared", {}).status).toBe("ok")
  })

  it("rejects a stale rebuild precondition and preserves the published index", () => {
    const root = tempDir()
    const scope = scopeFor(root, "root-a")
    writeNote(scope.memoryDir, "project.yaml", [{ title: "First", text: "Original text" }])
    rebuildIndex(scope)
    const oldSnapshot = inspectMemoryDir(scope.memoryDir, { legacyExceptions: true }).snapshot

    fs.writeFileSync(path.join(scope.memoryDir, "project.yaml"), "- title: Second\n  text: Changed text\n")
    expect(() => rebuildIndex(scope, oldSnapshot)).toThrow("Memory files changed during rebuild")
    expect(searchIndex(scope.indexPath, "Original", {}).results[0]!.title).toBe("First")
    const recorded = readIndexError(scope.indexPath)
    expect(recorded?.snapshot).toBeDefined()
    expect(snapshotEqual(recorded!.snapshot!, inspectMemoryDir(scope.memoryDir, { legacyExceptions: true }).snapshot)).toBe(true)

    rebuildIndex(scope)
    expect(searchIndex(scope.indexPath, "Changed", {}).results[0]!.title).toBe("Second")
  })

  it("upgrades old formats and recovers missing or unreadable indexes on rebuild", () => {
    const root = tempDir()
    const scope = scopeFor(root, "root-a")
    writeNote(scope.memoryDir, "project.yaml", [{ title: "Recoverable", text: "Still searchable" }])
    rebuildIndex(scope)

    const oldFormat = new Database(scope.indexPath)
    oldFormat.run("UPDATE meta SET value = '1' WHERE key = 'format_version'")
    oldFormat.close()
    expect(searchIndex(scope.indexPath, "Recoverable", {}).status).toBe("incompatible")
    expect(rebuildIndex(scope).status).toBe("rebuilt")
    expect(searchIndex(scope.indexPath, "Recoverable", {}).results).toHaveLength(1)

    const missingFts = new Database(scope.indexPath)
    missingFts.run("DROP TABLE notes_fts")
    missingFts.close()
    expect(searchIndex(scope.indexPath, "Recoverable", {}).status).toBe("incompatible")
    expect(rebuildIndex(scope).status).toBe("rebuilt")
    expect(searchIndex(scope.indexPath, "Recoverable", {}).results).toHaveLength(1)

    fs.writeFileSync(scope.indexPath, "not a sqlite database")
    expect(rebuildIndex(scope).status).toBe("rebuilt")
    expect(searchIndex(scope.indexPath, "Recoverable", {}).results).toHaveLength(1)
  })

  it("reports invalid UTF-8 without replacing the last good index", () => {
    const root = tempDir()
    const scope = scopeFor(root, "root-a")
    writeNote(scope.memoryDir, "project.yaml", [{ title: "Good", text: "Readable text" }])
    rebuildIndex(scope)
    fs.writeFileSync(path.join(scope.memoryDir, "project.yaml"), Buffer.from([0xff, 0xfe, 0xfd]))
    expect(() => rebuildIndex(scope)).toThrow("project.yaml: invalid UTF-8")
    expect(searchIndex(scope.indexPath, "Readable", {}).results[0]!.title).toBe("Good")
    expect(readIndexError(scope.indexPath)?.message).toContain("invalid UTF-8")
  })
})
