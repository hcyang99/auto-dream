/** OpenCode tool registrations and host-dispatch adapters for memory operations. */

import path from "node:path"
import { Effect, Schema } from "effect"
import { Tool } from "@opencode/plugin/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { assertReadAccess } from "./access.js"
import type { PluginConfig } from "./options.js"
import { redactForSession, redactToolError } from "./redact.js"
import { resolveSessionScope, type ResolvedScope } from "./scope.js"
import { ensurePrivateMemoryFiles, inspectMemoryDir, snapshotEqual } from "../memory/files.js"
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  readIndexError,
  rebuildIndex,
  searchIndex,
  type MemoryScope,
  type SearchHit,
} from "../memory/index.js"
import { NOTE_FILES, type NoteFile } from "../memory/schema.js"
import { resolvePrivateNoteFile } from "../memory/files.js"
import { errorMessage } from "../memory/errors.js"

const NoteFileInput = Schema.Literals([...NOTE_FILES])
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))

const MemorySearchInput = Schema.Struct({
  query: Schema.String.annotate({ description: "Plain-text search query" }),
  titlesOnly: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Return titles and locations without snippets. Defaults to false.",
  }),
  limit: Schema.optionalKey(PositiveInt).annotate({
    description: `Maximum results per scope (defaults to ${DEFAULT_SEARCH_LIMIT}, capped at ${MAX_SEARCH_LIMIT}).`,
  }),
})

const MemoryRebuildInput = Schema.Struct({})

const MemoryReadInput = Schema.Struct({
  path: NoteFileInput.annotate({
    description: "Private memory YAML file to read: project.yaml, feedback.yaml, or reference.yaml",
  }),
  offset: Schema.optionalKey(Schema.Int).annotate({
    description: "The line to start reading from (1-based)",
  }),
  limit: Schema.optionalKey(PositiveInt).annotate({
    description: "The maximum number of lines to read",
  }),
})

const MemoryEditInput = Schema.Struct({
  path: NoteFileInput.annotate({
    description: "Private memory YAML file to edit: project.yaml, feedback.yaml, or reference.yaml",
  }),
  oldString: Schema.String.annotate({ description: "Exact text to find and replace" }),
  newString: Schema.String.annotate({
    description: "Text to replace oldString with (must differ from oldString)",
  }),
  replaceAll: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether to replace every occurrence of oldString. When false, oldString must match exactly once. Defaults to false.",
  }),
})

interface ToolInvocation {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  readonly tool: {
    readonly call: (name: string, input: unknown) => Effect.Effect<Tool.Result, unknown>
  }
}

function invocation(context: ToolInvocation) {
  return {
    sessionID: context.sessionID,
    agent: context.agent,
    messageID: context.messageID,
    id: context.id,
  }
}

function safe<A>(run: () => A): Effect.Effect<A, Tool.Error> {
  return Effect.try({
    try: run,
    catch: (error) =>
      error instanceof Tool.Error ? error : new Tool.Error({ message: errorMessage(error) }),
  })
}

function withScope<R>(
  ctx: Context,
  config: PluginConfig,
  context: ToolInvocation,
  handler: (scope: ResolvedScope) => Effect.Effect<R, Tool.Error>,
): Effect.Effect<R, Tool.Error> {
  return Effect.gen(function* () {
    const scope = yield* resolveSessionScope(ctx, config, context.sessionID).pipe(
      Effect.mapError(
        (error) =>
          new Tool.Error({ message: `Unable to resolve session memory scope: ${errorMessage(error)}` }),
      ),
    )
    return yield* handler(scope).pipe(
      Effect.catch((error) => Effect.fail(redactToolError(scope, error))),
    )
  })
}

function memoryScope(scope: ResolvedScope): MemoryScope {
  return {
    memoryDir: scope.ownMemoryDir,
    indexPath: scope.ownIndexPath,
    legacyExceptions: !scope.isChild,
    ensurePrivate: scope.isChild,
    memoryRoot: scope.memoryRoot,
  }
}

function formatHit(hit: SearchHit): string {
  const lines = [`- ${hit.title} (${hit.file}:${hit.line})`]
  if (hit.snippet !== undefined) {
    const snippet = hit.snippet.replace(/\s+/g, " ").trim()
    if (snippet.length > 0) lines.push(`  ${snippet}`)
  }
  return lines.join("\n")
}

function formatResults(sections: ReadonlyArray<{ readonly label?: string; readonly hits: readonly SearchHit[] }>): string {
  const chunks: string[] = []
  for (const section of sections) {
    if (section.hits.length === 0) continue
    const body = section.hits.map(formatHit).join("\n")
    chunks.push(section.label === undefined ? body : `${section.label}\n${body}`)
  }
  return chunks.join("\n\n")
}

function ownWarning(
  scope: ResolvedScope,
  searchStatus: "ok" | "missing" | "incompatible",
  indexSnapshot: ReturnType<typeof searchIndex>["snapshot"] | undefined,
  currentSnapshot: ReturnType<typeof inspectMemoryDir>["snapshot"] | undefined,
  inspectionError: boolean,
): string | undefined {
  let warning: string | undefined
  if (searchStatus === "missing") {
    warning = "Memory index is missing; run `memory_rebuild` to build it from the YAML files."
  } else if (searchStatus === "incompatible") {
    warning = "Memory index is incompatible with this plugin version; run `memory_rebuild` to rebuild it."
  } else if (inspectionError) {
    warning = "Memory directory could not be inspected for freshness; run `memory_rebuild` to check it."
  } else if (
    currentSnapshot !== undefined &&
    indexSnapshot !== undefined &&
    !snapshotEqual(currentSnapshot, indexSnapshot)
  ) {
    warning = "Memory index is stale; run `memory_rebuild` to update it."
  }
  if (warning === undefined) return undefined
  if (currentSnapshot !== undefined) {
    const lastError = readIndexError(scope.ownIndexPath)
    if (lastError !== undefined && lastError.snapshot !== undefined && snapshotEqual(lastError.snapshot, currentSnapshot)) {
      warning = `${warning}\nLast rebuild error: ${lastError.message}`
    }
  }
  return warning
}

function checkChild(scope: ResolvedScope, toolName: string): Effect.Effect<void, Tool.Error> {
  if (!scope.isChild || scope.privateMemoryDir === undefined) {
    return Effect.fail(
      new Tool.Error({
        message: `${toolName} is only available to child sessions; main sessions use ordinary file tools on memory YAML.`,
      }),
    )
  }
  return Effect.void
}

function unavailableRead(error: unknown): Tool.Error | undefined {
  const message = errorMessage(error)
  if (/No tool named "read"|Tool is not available/i.test(message)) {
    return new Tool.Error({ message: "The read tool is not available in this request." })
  }
  return undefined
}

export function registerMemoryTools(ctx: Context, config: PluginConfig) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "memory_search",
      description:
        "Search this session's published memory index and its root session's index when they share a checkout. Returns BM25-ranked note titles with YAML filename and line, and optional snippets. Run memory_rebuild after editing YAML.",
      options: { codemode: false },
      input: MemorySearchInput,
      execute: (input, context) =>
        withScope(ctx, config, context as unknown as ToolInvocation, (scope) =>
          Effect.gen(function* () {
            const limit = input.limit ?? DEFAULT_SEARCH_LIMIT
            const options = { limit, titlesOnly: input.titlesOnly === true }
            const invocationValue = invocation(context as unknown as ToolInvocation)

            let currentSnapshot: ReturnType<typeof inspectMemoryDir>["snapshot"] | undefined
            let inspectionError = false
            try {
              currentSnapshot = inspectMemoryDir(scope.ownMemoryDir, {
                legacyExceptions: !scope.isChild,
                root: scope.memoryRoot,
              }).snapshot
            } catch {
              inspectionError = true
            }

            const ownSearch = yield* safe(() => searchIndex(scope.ownIndexPath, input.query, options))
            const ownHits = ownSearch.status === "ok" ? ownSearch.results : []
            if (ownHits.length > 0) {
              const files = [...new Set(ownHits.map((hit) => hit.file))].map((file) =>
                path.join(scope.ownMemoryDir, file),
              )
              yield* assertReadAccess(ctx, scope, invocationValue, files)
            }

            let sharedHits: readonly SearchHit[] = []
            if (
              scope.isChild &&
              scope.sameCheckoutAsRoot &&
              scope.rootIndexPath !== undefined &&
              scope.rootMainMemoryDir !== undefined
            ) {
              const sharedSearch = yield* safe(() =>
                searchIndex(scope.rootIndexPath!, input.query, options),
              )
              if (sharedSearch.status === "ok") {
                sharedHits = sharedSearch.results
                if (sharedHits.length > 0) {
                  const files = [...new Set(sharedHits.map((hit) => hit.file))].map((file) =>
                    path.join(scope.rootMainMemoryDir!, file),
                  )
                  yield* assertReadAccess(ctx, scope, invocationValue, files)
                }
              }
            }

            const warning = ownWarning(
              scope,
              ownSearch.status,
              ownSearch.snapshot,
              currentSnapshot,
              inspectionError,
            )

            if (scope.isChild) {
              const body = formatResults([
                { label: "Private memory:", hits: ownHits },
                { label: "Shared memory:", hits: sharedHits },
              ])
              const parts = [
                body.length > 0 ? body : "No memory matches for the query.",
                ...(warning === undefined ? [] : [`Note: ${warning}`]),
              ]
              return { content: redactForSession(parts.join("\n\n"), scope) }
            }

            const body = formatResults([{ hits: ownHits }])
            const parts = [
              body.length > 0 ? body : "No memory matches for the query.",
              ...(warning === undefined ? [] : [`Note: ${warning}`]),
            ]
            return { content: parts.join("\n\n") }
          }),
        ),
    })

    editor.add({
      name: "memory_rebuild",
      description:
        "Validate this session's memory YAML files and publish its SQLite search index. Call after edits and after compaction or /dream, even when notes did not change. Returns no content on success; on failure the previous compatible index remains until a later rebuild succeeds.",
      options: { codemode: false },
      input: MemoryRebuildInput,
      execute: (_input, context) =>
        withScope(ctx, config, context as unknown as ToolInvocation, (scope) =>
          Effect.gen(function* () {
            if (scope.isChild && scope.privateMemoryDir !== undefined) {
              yield* safe(() => ensurePrivateMemoryFiles(scope.privateMemoryDir!, scope.memoryRoot))
            }

            const inspection = yield* safe(() =>
              inspectMemoryDir(scope.ownMemoryDir, {
                legacyExceptions: !scope.isChild,
                root: scope.memoryRoot,
              }),
            )
            if (inspection.problems.length === 0) {
              const present = Object.values(inspection.notePaths).filter(
                (value): value is string => value !== undefined,
              )
              if (present.length > 0) {
                yield* assertReadAccess(ctx, scope, invocation(context as unknown as ToolInvocation), present)
              }
            }
            yield* safe(() => rebuildIndex(memoryScope(scope), inspection.snapshot))
            return { content: "" }
          }),
        ),
    })

    editor.add({
      name: "memory_read",
      description:
        "Read a private memory YAML file in a child session. path must be project.yaml, feedback.yaml, or reference.yaml. Delegates to OpenCode's read tool with the calling child's permissions and paging behavior.",
      options: { codemode: false, permission: "read" },
      input: MemoryReadInput,
      execute: (input, context) =>
        withScope(ctx, config, context as unknown as ToolInvocation, (scope) =>
          Effect.gen(function* () {
            yield* checkChild(scope, "memory_read")
            const target = yield* safe(() =>
              resolvePrivateNoteFile(scope.privateMemoryDir!, input.path, scope.memoryRoot),
            )
            const payload: Record<string, unknown> = { path: target }
            if (input.offset !== undefined) payload.offset = input.offset
            if (input.limit !== undefined) payload.limit = input.limit

            const result = yield* (context.tool.call("read", payload) as Effect.Effect<Tool.Result, unknown>).pipe(
              Effect.catch((error) =>
                Effect.fail(
                  unavailableRead(error) ??
                    (error instanceof Tool.Error
                      ? error
                      : new Tool.Error({ message: errorMessage(error) })),
                ),
              ),
            )
            let content = ""
            if (typeof result.content === "string") content = result.content
            else if (Array.isArray(result.content)) {
              content = result.content
                .map((part) => (part.type === "text" ? part.text : ""))
                .filter((text) => text.length > 0)
                .join("")
            } else if (result.output !== undefined) {
              content = typeof result.output === "string" ? result.output : JSON.stringify(result.output)
            }
            return {
              content: redactForSession(content, scope),
              ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
            }
          }),
        ),
    })

    editor.add({
      name: "memory_edit",
      description:
        "Edit a private memory YAML file in a child session by replacing exact text. path must be project.yaml, feedback.yaml, or reference.yaml. Uses the registered edit executor with the calling child's edit and external-directory permissions. Run memory_rebuild after edits.",
      options: { codemode: false, permission: "edit" },
      input: MemoryEditInput,
      execute: (input, context) =>
        withScope(ctx, config, context as unknown as ToolInvocation, (scope) =>
          Effect.gen(function* () {
            yield* checkChild(scope, "memory_edit")
            const target = yield* safe(() =>
              resolvePrivateNoteFile(scope.privateMemoryDir!, input.path, scope.memoryRoot),
            )

            const tools = yield* ctx.tool.list()
            const editTool = tools.find((tool) => tool.id === "edit")
            if (
              editTool === undefined ||
              editTool.name !== "edit" ||
              editTool.options?.permission !== "edit" ||
              typeof editTool.execute !== "function"
            ) {
              return yield* Effect.fail(
                new Tool.Error({
                  message: "Unable to edit memory: the edit tool is not available in this server.",
                }),
              )
            }

            const builtinInput = {
              path: target,
              oldString: input.oldString,
              newString: input.newString,
              ...(input.replaceAll === undefined ? {} : { replaceAll: input.replaceAll }),
            }
            const result = yield* editTool.execute(builtinInput as never, context as never)
            let text = "Edited memory file."
            if (typeof result.output === "string") text = result.output
            else if (typeof result.content === "string") text = result.content
            else if (Array.isArray(result.content)) {
              const joined = result.content
                .map((part) => (part.type === "text" ? part.text : ""))
                .filter((part) => part.length > 0)
                .join("")
              if (joined.length > 0) text = joined
            }
            return {
              content: redactForSession(text, scope),
              ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
            }
          }),
        ),
    })
  })
}

export type { NoteFile }
