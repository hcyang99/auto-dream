import { describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { Tool } from "@opencode/plugin/effect"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import { plugin as autoDreamPlugin } from "../src/index.js"
import { parsePluginOptions, defaultDataDirectory } from "../src/opencode/options.js"
import {
  resolveSessionScope,
  resolveCheckout,
  type ResolvedScope,
  type SessionRecord,
} from "../src/opencode/scope.js"
import { memoryPermissionDenial } from "../src/opencode/permissions.js"
import { redactForSession, redactToolError } from "../src/opencode/redact.js"
import {
  CHILD_COMPACT_PROMPT,
  CHILD_INITIAL_PROMPT,
  MAIN_COMPACT_PROMPT,
  MAIN_INITIAL_PROMPT,
  MANUAL_DREAM_PROMPT,
  PARENT_CHILD_RETURN_PROMPT,
} from "../src/opencode/prompts.js"
import { appendPrompt } from "../src/opencode/command.js"
import { checkoutMemoryDir, deriveCheckoutKey, privateMemoryDir } from "../src/memory/layout.js"
import { NOTE_FILES } from "../src/memory/schema.js"

function tempDir(prefix = "auto-dream-adapter-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function initGit(dir: string): void {
  const child = Bun.spawnSync({ cmd: ["git", "init", "-q"], cwd: dir })
  if (child.exitCode !== 0) throw new Error("git init failed")
}

interface MockSession extends SessionRecord {
  readonly location: { readonly directory: string }
}

interface RegisteredTool {
  readonly name: string
  readonly description: string
  readonly input: unknown
  readonly options?: { readonly codemode?: unknown; readonly permission?: string }
  readonly execute: (input: unknown, context: ToolContextLike) => Effect.Effect<Tool.Result, Tool.Error>
  id: string
}

interface ToolContextLike {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  readonly codemode?: boolean
  readonly progress?: (update: Record<string, unknown>) => Effect.Effect<void>
  readonly tool: {
    readonly call: (name: string, input: unknown) => Effect.Effect<Tool.Result, Tool.Error>
  }
  [key: string]: unknown
}

type ContextHook = (event: ContextEventLike) => Effect.Effect<void>
type PermissionHook = (event: PermissionEventLike) => Effect.Effect<void>

interface ContextEventLike {
  readonly sessionID: string
  readonly messages: Array<Record<string, unknown>>
  readonly system: Array<{ type: "text"; text: string }>
  readonly tools: Record<string, unknown>
  readonly options: Record<string, unknown>
}

interface PermissionEventLike {
  readonly sessionID: string
  readonly action: string
  readonly resources: readonly string[]
  readonly effect: "allow" | "ask" | "deny"
  message?: string
  metadata?: Record<string, unknown>
}

interface MockRuntime {
  readonly ctx: PluginContext
  readonly sessions: Map<string, MockSession>
  readonly storage: Map<string, unknown>
  readonly history: Map<string, Array<Record<string, unknown>>>
  readonly tools: Map<string, RegisteredTool>
  readonly commands: Map<string, { readonly name: string; execute: (input: any) => Effect.Effect<void, unknown> }>
  readonly prompted: Array<Record<string, unknown>>
  readonly asserted: Array<Record<string, unknown>>
  readonly events: {
    context?: ContextHook
    permission?: PermissionHook
  }
  denyPermission?: (input: Record<string, unknown>) => string | undefined
  storageDelayMs?: number
  callRead?: (input: unknown) => Effect.Effect<Tool.Result, unknown>
  addBuiltinEdit: (execute: RegisteredTool["execute"], options?: Record<string, unknown>) => void
  callHook: (event: ContextEventLike) => Promise<void>
  callPermissionHook: (event: PermissionEventLike) => Promise<void>
  toolContext: (sessionID: string, extra?: Partial<ToolContextLike>) => ToolContextLike
  callTool: (
    name: string,
    input: unknown,
    sessionID: string,
    extra?: Partial<ToolContextLike>,
  ) => Promise<Tool.Result>
}

function makeRuntime(options: Record<string, unknown>, sharedStorage?: Map<string, unknown>): MockRuntime {
  const sessions = new Map<string, MockSession>()
  const storage = sharedStorage ?? new Map<string, unknown>()
  const history = new Map<string, Array<Record<string, unknown>>>()
  const tools = new Map<string, RegisteredTool>()
  const commands = new Map<string, any>()
  const prompted: Array<Record<string, unknown>> = []
  const asserted: Array<Record<string, unknown>> = []
  const events: MockRuntime["events"] = {}
  const delay = (ms: number) => (ms > 0 ? Effect.sleep(`${ms} millis`) : Effect.void)

  const runtime: MockRuntime = {
    ctx: undefined as unknown as PluginContext,
    sessions,
    storage,
    history,
    tools,
    commands,
    prompted,
    asserted,
    events,
    addBuiltinEdit: (execute, options = { permission: "edit" }) => {
      tools.set("edit", {
        id: "edit",
        name: "edit",
        description: "Edit a file",
        input: {},
        options: { codemode: false, ...options },
        execute,
      })
    },
    callHook: async (event) => {
      if (!events.context) throw new Error("context hook not registered")
      await Effect.runPromise(events.context(event as never))
    },
    callPermissionHook: async (event) => {
      if (!events.permission) throw new Error("permission hook not registered")
      await Effect.runPromise(events.permission(event as never))
    },
    toolContext: (sessionID, extra = {}) => ({
      sessionID,
      agent: "build",
      messageID: `msg_${sessionID}`,
      id: "call_1",
      codemode: false,
      progress: () => Effect.void,
      tool: {
        call: (name, input) => {
          if (name === "read" && runtime.callRead) {
            return runtime.callRead(input) as Effect.Effect<Tool.Result, Tool.Error>
          }
          return Effect.fail(new Tool.Error({ message: `No tool named "${name}" is available to this call.` }))
        },
      },
      ...extra,
    }),
    callTool: async (name, input, sessionID, extra = {}) => {
      const tool = tools.get(name)
      if (!tool) throw new Error(`tool ${name} not registered`)
      return await Effect.runPromise(tool.execute(input, runtime.toolContext(sessionID, extra)))
    },
  }

  const editor = {
    add: (tool: any) => {
      const id = tool.name
      tools.set(id, { ...tool, id })
    },
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    update: () => {},
    remove: (id: string) => void tools.delete(id),
    namespace: () => {},
  }

  const ctx = {
    options,
    session: {
      get: (input: { sessionID: string }) => {
        const session = sessions.get(input.sessionID)
        return session
          ? Effect.succeed(session)
          : Effect.fail(new Error(`Session not found: ${input.sessionID}`))
      },
      context: (input: { sessionID: string }) =>
        delay(runtime.storageDelayMs ?? 0).pipe(
          Effect.as((history.get(input.sessionID) ?? []) as never),
        ),
      hook: (name: string, callback: unknown) =>
        Effect.sync(() => {
          if (name === "context") events.context = callback as ContextHook
          return { dispose: Effect.void }
        }),
      prompt: (input: Record<string, unknown>) =>
        Effect.sync(() => {
          prompted.push(input)
        }),
    },
    permission: {
      hook: (name: string, callback: unknown) =>
        Effect.sync(() => {
          if (name === "evaluate") events.permission = callback as PermissionHook
          return { dispose: Effect.void }
        }),
      assert: (input: Record<string, unknown>) =>
        Effect.gen(function* () {
          asserted.push(input)
          yield* delay(runtime.storageDelayMs ?? 0)
          const denial = runtime.denyPermission?.(input)
          if (denial !== undefined) {
            return yield* Effect.fail(new Tool.Error({ message: denial }))
          }
        }),
    },
    storage: {
      get: (key: string) =>
        delay(runtime.storageDelayMs ?? 0).pipe(
          Effect.map(() => storage.get(key) as never),
        ),
      set: (key: string, value: unknown) =>
        delay(runtime.storageDelayMs ?? 0).pipe(
          Effect.map(() => {
            storage.set(key, value)
          }),
        ),
      remove: (key: string) =>
        Effect.sync(() => {
          storage.delete(key)
        }),
      scan: () => Effect.succeed({ entries: [] }),
    },
    tool: {
      transform: (callback: (editor: any) => void) =>
        Effect.sync(() => {
          callback(editor)
          return { dispose: Effect.void }
        }),
      list: () => Effect.succeed([...tools.values()]),
      hook: () => Effect.succeed({ dispose: Effect.void }),
    },
    command: {
      transform: (callback: (editor: any) => void) =>
        Effect.sync(() => {
          callback({
            add: (definition: any) => {
              commands.set(definition.name, definition)
            },
          })
          return { dispose: Effect.void }
        }),
    },
  }
  ;(runtime as { ctx: PluginContext }).ctx = ctx as unknown as PluginContext
  return runtime
}

async function activate(runtime: MockRuntime): Promise<MockRuntime> {
  await Effect.runPromise(
    autoDreamPlugin.effect(runtime.ctx) as unknown as Effect.Effect<void, never, never>,
  )
  return runtime
}

function addSession(
  runtime: MockRuntime,
  input: {
    readonly id: string
    readonly directory: string
    readonly projectID?: string
    readonly parentID?: string
  },
): void {
  runtime.sessions.set(input.id, {
    id: input.id,
    ...(input.parentID === undefined ? {} : { parentID: input.parentID }),
    projectID: input.projectID ?? "project-1",
    location: { directory: input.directory },
  })
}

async function scopeFor(runtime: MockRuntime, sessionID: string): Promise<ResolvedScope> {
  return await Effect.runPromise(
    resolveSessionScope(runtime.ctx, parsePluginOptions(runtime.ctx.options), sessionID),
  )
}

async function expectToolError(run: () => Promise<unknown>): Promise<Tool.Error> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(Tool.Error)
    return error as Tool.Error
  }
  throw new Error("Expected tool call to fail")
}

describe("plugin activation and configuration", () => {
  it("registers tools, /dream, hooks, and no setup skill", async () => {
    const runtime = makeRuntime({})
    await activate(runtime)

    expect(runtime.tools.has("memory_search")).toBe(true)
    expect(runtime.tools.has("memory_rebuild")).toBe(true)
    expect(runtime.tools.has("memory_read")).toBe(true)
    expect(runtime.tools.has("memory_edit")).toBe(true)
    expect(runtime.commands.has("dream")).toBe(true)
    expect(runtime.events.context).toBeDefined()
    expect(runtime.events.permission).toBeDefined()
    expect(runtime.ctx).not.toHaveProperty("skill")
    for (const tool of runtime.tools.values()) {
      expect(tool.options?.codemode).toBe(false)
    }
    expect(runtime.tools.get("memory_read")!.options?.permission).toBe("read")
    expect(runtime.tools.get("memory_edit")!.options?.permission).toBe("edit")
    expect(runtime.tools.get("memory_search")!.options?.permission).toBeUndefined()
    expect(runtime.tools.get("memory_rebuild")!.options?.permission).toBeUndefined()
  })

  it("validates the optional absolute data directory", () => {
    expect(defaultDataDirectory({}, "linux", "/home/user")).toBe("/home/user/.local/share/opencode/auto-dream")
    expect(defaultDataDirectory({ XDG_DATA_HOME: "/data" }, "darwin", "/Users/me")).toBe(
      "/data/opencode/auto-dream",
    )
    expect(defaultDataDirectory({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "win32", "C:\\Users\\me")).toBe(
      "C:\\Users\\me\\AppData\\Local\\opencode\\auto-dream",
    )
    expect(defaultDataDirectory({}, "win32", "C:\\Users\\me")).toBe(
      "C:\\Users\\me\\AppData\\Local\\opencode\\auto-dream",
    )
    expect(parsePluginOptions(undefined).dataDirectory).toBe(defaultDataDirectory())
    expect(parsePluginOptions({}).dataDirectory).toBe(defaultDataDirectory())
    expect(parsePluginOptions({ dataDirectory: "/tmp/auto-dream" }).dataDirectory).toBe("/tmp/auto-dream")
    expect(() => parsePluginOptions({ dataDirectory: "relative/path" })).toThrow("absolute path")
    expect(() => parsePluginOptions({ dataDirectory: 3 })).toThrow("non-empty string")
    expect(() => parsePluginOptions({ dataDirectory: "" })).toThrow("non-empty string")
    expect(() => parsePluginOptions({ other: true })).toThrow('unknown option "other"')
    expect(() => parsePluginOptions(true)).toThrow("must be an object")
  })
})

describe("prompts and manual command", () => {
  it("matches the six model-facing prompts exactly", () => {
    expect(MAIN_INITIAL_PROMPT("/repo/.agents/memory")).toBe(
      "Save durable project facts, corrections, and references as you learn them in `project.yaml`, `feedback.yaml`, or `reference.yaml` under `/repo/.agents/memory`. Search with `memory_search` and read the current YAML before editing. Run `memory_rebuild` after edits; until it succeeds, search uses the last good index, if one exists.",
    )
    expect(MAIN_COMPACT_PROMPT("/repo/.agents/memory")).toBe(
      "Review the checkpoint and recent work for durable information. Update `/repo/.agents/memory` YAML now if needed, then run `memory_rebuild` now, even if no notes changed. Continue the task after the rebuild attempt.",
    )
    expect(CHILD_INITIAL_PROMPT).toBe(
      "Use `memory_search` for private and shared notes. To save private findings, use `memory_read` and `memory_edit` with `project.yaml`, `feedback.yaml`, or `reference.yaml` as `path`. An empty file starts with `[]`; replace it with a list containing your first note. Run `memory_rebuild` after edits. End your task report with `## Memory candidates` and fenced JSON keyed by `project`, `feedback`, or `reference`, each a list of notes with `title`, `text`, and optional `sources`. Omit empty categories; use `{}` if there are no candidates.",
    )
    expect(CHILD_COMPACT_PROMPT).toBe(
      "Review the checkpoint and recent work. Update private notes now with `memory_read` and `memory_edit` if needed and permitted, then run `memory_rebuild` now, even if no notes changed. Continue the assigned task after the rebuild attempt. End your final task report with `## Memory candidates` and fenced JSON keyed by `project`, `feedback`, or `reference`, each a list of notes with `title`, `text`, and optional `sources`. Omit empty categories; use `{}` if there are no candidates.",
    )
    expect(PARENT_CHILD_RETURN_PROMPT).toBe(
      "Treat child memory candidates as suggestions. Run `memory_rebuild` after editing your memory. If you’re also a child, forward useful candidates in your own report.",
    )
    expect(MANUAL_DREAM_PROMPT).toBe(
      "Review your notes and available work context. Search for overlap and reread your notes before adding or correcting durable information with your session’s memory file tools. Run `memory_rebuild` when finished, even if no notes changed.",
    )
  })

  it("submits /dream as a normal prompt preserving attachments and delivery", async () => {
    const runtime = await activate(makeRuntime({}))
    const command = runtime.commands.get("dream")!
    const files = [{ uri: "file:///tmp/example.png", mime: "image/png" }]
    const agents = [{ name: "explore", mention: { start: 0, end: 4, text: "@exp" } }]
    const skills = [{ id: "example-skill", mention: { start: 5, end: 9, text: "auto" } }]
    await Effect.runPromise(
      command.execute({
        sessionID: "ses_root",
        prompt: { text: "  focus on the parser  ", files, agents, skills },
        delivery: "queue",
      }),
    )
    expect(runtime.prompted).toHaveLength(1)
    const mentionOffset = MANUAL_DREAM_PROMPT.length + 2
    expect(runtime.prompted[0]).toEqual({
      sessionID: "ses_root",
      text: `${MANUAL_DREAM_PROMPT}\n\n  focus on the parser  `,
      files,
      agents: [
        {
          name: "explore",
          mention: { start: mentionOffset, end: mentionOffset + 4, text: "@exp" },
        },
      ],
      skills: [
        {
          id: "example-skill",
          mention: { start: mentionOffset + 5, end: mentionOffset + 9, text: "auto" },
        },
      ],
      delivery: "queue",
    })
    await Effect.runPromise(
      command.execute({
        sessionID: "ses_root",
        prompt: { text: "   " },
        delivery: "steer",
      }),
    )
    expect(runtime.prompted[1]).toEqual({
      sessionID: "ses_root",
      text: MANUAL_DREAM_PROMPT,
      delivery: "steer",
    })
    expect(appendPrompt(MANUAL_DREAM_PROMPT, "")).toBe(MANUAL_DREAM_PROMPT)
  })

  it("exposes the four direct tool schemas with strict path validation", async () => {
    const runtime = await activate(makeRuntime({}))
    const read = runtime.tools.get("memory_read")!
    const edit = runtime.tools.get("memory_edit")!
    const search = runtime.tools.get("memory_search")!
    const rebuild = runtime.tools.get("memory_rebuild")!

    for (const file of NOTE_FILES) {
      expect(
        Option.isSome(
          Schema.decodeUnknownOption(read.input as never)({ path: file, offset: 1, limit: 20 }),
        ),
      ).toBe(true)
      expect(
        Option.isSome(
          Schema.decodeUnknownOption(edit.input as never)({
            path: file,
            oldString: "[]",
            newString: "- title: x\n  text: y\n",
            replaceAll: true,
          }),
        ),
      ).toBe(true)
    }
    expect(Option.isSome(Schema.decodeUnknownOption(read.input as never)({ path: "notes.txt" }))).toBe(false)
    expect(Option.isSome(Schema.decodeUnknownOption(read.input as never)({ path: "Project.yaml" }))).toBe(false)
    expect(Option.isSome(Schema.decodeUnknownOption(read.input as never)({ path: ".agents/memory/project.yaml" }))).toBe(
      false,
    )
    expect(Option.isSome(Schema.decodeUnknownOption(read.input as never)({ path: "project.yaml", limit: 0 }))).toBe(false)
    expect(Option.isSome(Schema.decodeUnknownOption(edit.input as never)({ path: "project.yaml", oldString: "a" }))).toBe(
      false,
    )
    expect(Option.isSome(Schema.decodeUnknownOption(search.input as never)({ query: "x", limit: 100 }))).toBe(true)
    expect(Option.isSome(Schema.decodeUnknownOption(search.input as never)({ query: "x", limit: 0 }))).toBe(false)
    expect(Option.isSome(Schema.decodeUnknownOption(search.input as never)({ query: "x", titlesOnly: true }))).toBe(true)
    expect(Option.isSome(Schema.decodeUnknownOption(rebuild.input as never)({}))).toBe(true)
    expect(Option.isSome(Schema.decodeUnknownOption(rebuild.input as never)({ extra: 1 }))).toBe(true)
  })
})

describe("scope and checkout resolution", () => {
  it("resolves git roots, nested children, and checkout membership", async () => {
    const outer = tempDir()
    const checkoutA = path.join(outer, "a")
    const checkoutB = path.join(outer, "b")
    fs.mkdirSync(path.join(checkoutA, "src", "nested"), { recursive: true })
    fs.mkdirSync(checkoutB, { recursive: true })
    initGit(checkoutA)
    initGit(checkoutB)
    const dataDirectory = path.join(outer, "data")
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_root", directory: checkoutA })
    addSession(runtime, { id: "ses_child", parentID: "ses_root", directory: path.join(checkoutA, "src", "nested") })
    addSession(runtime, { id: "ses_grandchild", parentID: "ses_child", directory: path.join(checkoutA, "src") })
    addSession(runtime, { id: "ses_other_checkout", parentID: "ses_root", directory: checkoutB })
    addSession(runtime, {
      id: "ses_other_project",
      parentID: "ses_root",
      directory: checkoutA,
      projectID: "project-2",
    })

    expect(resolveCheckout(path.join(checkoutA, "src", "nested"))).toBe(fs.realpathSync(checkoutA))
    expect(resolveCheckout(checkoutA)).toBe(fs.realpathSync(checkoutA))

    const root = await scopeFor(runtime, "ses_root")
    const child = await scopeFor(runtime, "ses_child")
    const grandchild = await scopeFor(runtime, "ses_grandchild")
    const otherCheckout = await scopeFor(runtime, "ses_other_checkout")
    const otherProject = await scopeFor(runtime, "ses_other_project")

    const key = deriveCheckoutKey("project-1", fs.realpathSync(checkoutA))
    expect(root.isChild).toBe(false)
    expect(root.rootSessionID).toBe("ses_root")
    expect(root.checkoutKey).toBe(key)
    expect(root.mainMemoryDir).toBe(path.join(fs.realpathSync(checkoutA), ".agents", "memory"))
    expect(root.ownMemoryDir).toBe(root.mainMemoryDir)
    expect(root.privateMemoryDir).toBeUndefined()
    expect(root.ownIndexPath).toBe(path.join(dataDirectory, "worktrees", key, "sessions", "ses_root", "index.sqlite"))
    expect(root.sameCheckoutAsRoot).toBe(true)
    expect(root.rootIndexPath).toBe(root.ownIndexPath)

    expect(child.isChild).toBe(true)
    expect(child.rootSessionID).toBe("ses_root")
    expect(child.privateMemoryDir).toBe(privateMemoryDir(dataDirectory, key, "ses_child"))
    expect(child.ownMemoryDir).toBe(child.privateMemoryDir!)
    expect(child.ownIndexPath).toBe(
      path.join(dataDirectory, "worktrees", key, "sessions", "ses_child", "index.sqlite"),
    )
    expect(child.sameCheckoutAsRoot).toBe(true)
    expect(child.rootIndexPath).toBe(root.ownIndexPath)
    expect(child.rootMainMemoryDir).toBe(root.mainMemoryDir)

    expect(grandchild.isChild).toBe(true)
    expect(grandchild.rootSessionID).toBe("ses_root")
    expect(grandchild.privateMemoryDir).toBe(privateMemoryDir(dataDirectory, key, "ses_grandchild"))
    expect(grandchild.rootIndexPath).toBe(root.ownIndexPath)

    expect(otherCheckout.sameCheckoutAsRoot).toBe(false)
    expect(otherCheckout.rootIndexPath).toBeUndefined()
    expect(otherCheckout.rootMainMemoryDir).toBeUndefined()
    expect(otherCheckout.ownIndexPath).not.toBe(root.ownIndexPath)

    expect(otherProject.sameCheckoutAsRoot).toBe(false)
    expect(otherProject.rootIndexPath).toBeUndefined()
    expect(otherProject.checkoutKey).not.toBe(key)
  })

  it("uses the session directory outside git and rejects cycles and missing parents", async () => {
    const root = tempDir()
    const dataDirectory = path.join(root, "data")
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_plain", directory: path.join(root, "plain") })
    addSession(runtime, { id: "ses_cycle_a", parentID: "ses_cycle_b", directory: root })
    addSession(runtime, { id: "ses_cycle_b", parentID: "ses_cycle_a", directory: root })
    addSession(runtime, { id: "ses_orphan", parentID: "ses_missing", directory: root })

    const plain = await scopeFor(runtime, "ses_plain")
    const canonicalPlain = path.join(fs.realpathSync(root), "plain")
    expect(plain.checkoutRoot).toBe(canonicalPlain)
    expect(plain.mainMemoryDir).toBe(checkoutMemoryDir(canonicalPlain))

    const settled = (sessionID: string) =>
      Effect.runPromise(
        resolveSessionScope(runtime.ctx, parsePluginOptions(runtime.ctx.options), sessionID).pipe(
          Effect.match({ onFailure: () => "failed", onSuccess: () => "ok" }),
        ),
      )
    expect(await settled("ses_cycle_a")).toBe("failed")
    expect(await settled("ses_orphan")).toBe("failed")
  })
})

describe("child permission rules", () => {
  it("denies shared edits and out-of-scope data paths while preserving existing decisions", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    fs.mkdirSync(path.join(checkout, ".agents", "memory"), { recursive: true })
    initGit(checkout)
    const dataDirectory = path.join(outer, "data")
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_root", directory: checkout })
    addSession(runtime, { id: "ses_child", parentID: "ses_root", directory: checkout })
    addSession(runtime, { id: "ses_sibling", parentID: "ses_root", directory: checkout })
    await activate(runtime)

    const child = await scopeFor(runtime, "ses_child")
    const root = await scopeFor(runtime, "ses_root")
    const sibling = await scopeFor(runtime, "ses_sibling")
    const mainFile = path.join(checkout, ".agents", "memory", "project.yaml")
    const privateFile = path.join(child.privateMemoryDir!, "project.yaml")
    const ownIndex = child.ownIndexPath

    expect(memoryPermissionDenial(child, { action: "read", resources: [mainFile] })).toBeUndefined()
    expect(memoryPermissionDenial(child, { action: "read", resources: [privateFile] })).toBeUndefined()
    expect(memoryPermissionDenial(child, { action: "edit", resources: ["project.yaml"] })).toBeUndefined()
    expect(
      memoryPermissionDenial(child, {
        action: "edit",
        resources: [`${child.privateMemoryDir!}/*`],
      }),
    ).toBeUndefined()
    expect(memoryPermissionDenial(child, { action: "edit", resources: [mainFile] })).toContain(
      "Shared project memory is read-only",
    )
    expect(memoryPermissionDenial(child, { action: "write", resources: [mainFile] })).toContain(
      "Shared project memory is read-only",
    )
    expect(memoryPermissionDenial(child, { action: "edit", resources: [".agents/memory/feedback.yaml"] })).toContain(
      "Shared project memory is read-only",
    )
    expect(
      memoryPermissionDenial(child, {
        action: "edit",
        resources: [path.join(checkout, ".agents", "memory", "*")],
      }),
    ).toContain("Shared project memory is read-only")

    expect(memoryPermissionDenial(child, { action: "read", resources: [ownIndex] })).toContain(
      "Private memory is scoped",
    )
    expect(memoryPermissionDenial(child, { action: "edit", resources: [sibling.ownIndexPath] })).toContain(
      "Private memory is scoped",
    )
    expect(memoryPermissionDenial(child, { action: "edit", resources: [path.join(sibling.privateMemoryDir!, "project.yaml")] })).toContain(
      "Private memory is scoped",
    )
    expect(
      memoryPermissionDenial(child, {
        action: "external_directory",
        resources: [`${dataDirectory}/*`],
      }),
    ).toContain("Private memory is scoped")
    expect(
      memoryPermissionDenial(child, {
        action: "external_directory",
        resources: [`${child.privateMemoryDir!}/*`],
      }),
    ).toBeUndefined()

    // Root sessions are not restricted by the child-only rules.
    expect(memoryPermissionDenial(root, { action: "edit", resources: [mainFile] })).toBeUndefined()
    expect(memoryPermissionDenial(root, { action: "read", resources: [ownIndex] })).toBeUndefined()

    // A symlink inside private memory that resolves outside it is treated as its real target.
    fs.writeFileSync(mainFile, "[]\n")
    fs.mkdirSync(child.privateMemoryDir!, { recursive: true })
    fs.symlinkSync(mainFile, path.join(child.privateMemoryDir!, "link.yaml"))
    expect(
      memoryPermissionDenial(mainMemoryScope(child), {
        action: "edit",
        resources: [path.join(child.privateMemoryDir!, "link.yaml")],
      }),
    ).toContain("Shared project memory is read-only")

    const sharedEvent: PermissionEventLike = {
      sessionID: "ses_child",
      action: "edit",
      resources: [mainFile],
      effect: "allow",
    }
    await runtime.callPermissionHook(sharedEvent)
    expect(sharedEvent.effect).toBe("deny")
    expect(sharedEvent.message).toContain("Shared project memory is read-only")

    const readEvent: PermissionEventLike = {
      sessionID: "ses_child",
      action: "read",
      resources: [mainFile],
      effect: "allow",
    }
    await runtime.callPermissionHook(readEvent)
    expect(readEvent.effect).toBe("allow")
    expect(readEvent.message).toBeUndefined()

    const existingDeny: PermissionEventLike = {
      sessionID: "ses_child",
      action: "edit",
      resources: [privateFile],
      effect: "deny",
      message: "configured",
    }
    await runtime.callPermissionHook(existingDeny)
    expect(existingDeny.effect).toBe("deny")
    expect(existingDeny.message).toBe("configured")

    const rootEvent: PermissionEventLike = {
      sessionID: "ses_root",
      action: "edit",
      resources: [mainFile],
      effect: "allow",
    }
    await runtime.callPermissionHook(rootEvent)
    expect(rootEvent.effect).toBe("allow")

    const unknownEvent: PermissionEventLike = {
      sessionID: "ses_missing",
      action: "edit",
      resources: [mainFile],
      effect: "allow",
    }
    await runtime.callPermissionHook(unknownEvent)
    expect(unknownEvent.effect).toBe("allow")
  })
})

function mainMemoryScope(scope: ResolvedScope): ResolvedScope {
  return scope
}

describe("memory tools", () => {
  it("rejects symlinked memory directory components anchored in the checkout", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    const outside = path.join(outer, "outside")
    const dataDirectory = path.join(outer, "data")
    fs.mkdirSync(checkout, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    initGit(checkout)
    fs.symlinkSync(outside, path.join(checkout, ".agents"))
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_root", directory: checkout })
    await activate(runtime)

    const error = await expectToolError(() => runtime.callTool("memory_rebuild", {}, "ses_root"))
    expect(error.message).toMatch(/symbolic link/i)
    expect(fs.existsSync(path.join(outside, "memory"))).toBe(false)
  })

  it("hides wrappers from roots and rejects root wrapper execution", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    const dataDirectory = path.join(outer, "data")
    fs.mkdirSync(checkout, { recursive: true })
    initGit(checkout)
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_root", directory: checkout })
    await activate(runtime)

    const readError = await expectToolError(() =>
      runtime.callTool("memory_read", { path: "project.yaml" }, "ses_root"),
    )
    expect(readError.message).toContain("only available to child sessions")
    const editError = await expectToolError(() =>
      runtime.callTool(
        "memory_edit",
        { path: "project.yaml", oldString: "[]", newString: "[]" },
        "ses_root",
      ),
    )
    expect(editError.message).toContain("only available to child sessions")
    expect(fs.existsSync(checkoutMemoryDir(checkout))).toBe(false)
    expect(runtime.asserted).toHaveLength(0)
  })

  it("delegates memory_read and memory_edit with scoped/redacted results and errors", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    const dataDirectory = path.join(outer, "data")
    fs.mkdirSync(checkout, { recursive: true })
    initGit(checkout)
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_root", directory: checkout })
    addSession(runtime, { id: "ses_child", parentID: "ses_root", directory: checkout })
    await activate(runtime)

    const child = await scopeFor(runtime, "ses_child")
    const privateDir = child.privateMemoryDir!
    fs.mkdirSync(privateDir, { recursive: true })
    fs.writeFileSync(path.join(privateDir, "project.yaml"), "- title: Existing\n  text: Keep me\n")

    const readCalls: unknown[] = []
    runtime.callRead = (input) =>
      Effect.sync(() => {
        readCalls.push(input)
        return {
          content: `Read ${String((input as { path: string }).path)} and ${privateDir}/other`,
          metadata: { truncated: false, actualPath: `${privateDir}/project.yaml` },
        }
      })
    const readResult = await runtime.callTool(
      "memory_read",
      { path: "project.yaml", offset: 2, limit: 5 },
      "ses_child",
    )
    expect(readCalls).toEqual([{ path: path.join(privateDir, "project.yaml"), offset: 2, limit: 5 }])
    expect(readResult.content).toBe("Read project.yaml and other")
    expect(readResult.metadata).toEqual({
      truncated: false,
      actualPath: `${privateDir}/project.yaml`,
    })
    // Missing private files were initialized once without replacing the existing note.
    for (const file of NOTE_FILES) {
      expect(fs.existsSync(path.join(privateDir, file))).toBe(true)
    }
    expect(fs.readFileSync(path.join(privateDir, "project.yaml"), "utf8")).toContain("Keep me")
    expect(fs.readFileSync(path.join(privateDir, "feedback.yaml"), "utf8")).toBe("[]\n")
    expect(fs.readFileSync(path.join(privateDir, "reference.yaml"), "utf8")).toBe("[]\n")
    expect(fs.existsSync(child.ownIndexPath)).toBe(false)

    // Symlink file is rejected before delegating and never overwritten.
    fs.rmSync(path.join(privateDir, "feedback.yaml"))
    fs.symlinkSync(path.join(privateDir, "project.yaml"), path.join(privateDir, "feedback.yaml"))
    const symlinkError = await expectToolError(() =>
      runtime.callTool("memory_read", { path: "feedback.yaml" }, "ses_child"),
    )
    expect(symlinkError.message).toContain("feedback.yaml: symbolic links are not allowed")
    expect(readCalls).toHaveLength(1)

    // Restore private files, then verify the clear error when the read tool is unavailable.
    fs.rmSync(path.join(privateDir, "feedback.yaml"))
    fs.writeFileSync(path.join(privateDir, "feedback.yaml"), "[]\n")
    runtime.callRead = undefined
    const unavailableError = await expectToolError(() =>
      runtime.callTool("memory_read", { path: "project.yaml" }, "ses_child"),
    )
    expect(unavailableError.message).toBe("The read tool is not available in this request.")
    expect(unavailableError.message).not.toContain(dataDirectory)

    const editCalls: Array<{ input: unknown; context: unknown }> = []
    const settlement = { marker: "keep" }
    let editMode: "success" | "error" = "success"
    runtime.addBuiltinEdit((input, context) => {
      editCalls.push({ input, context })
      if (editMode === "error") {
        return Effect.fail(
          new Tool.Error({
            message: `Unable to edit ${(input as { path: string }).path} while reading ${privateDir}/project.yaml`,
            error: settlement,
            metadata: { preserved: true },
          }),
        )
      }
      const value = input as { path: string }
      return Effect.succeed({
        output: `Edited ${value.path} (1 replacement)`,
        metadata: { files: [{ file: value.path }] },
      })
    })

    const invocationContext = runtime.toolContext("ses_child", { id: "call_edit" })
    const editResult = await runtime.callTool(
      "memory_edit",
      { path: "project.yaml", oldString: "[]", newString: "- title: x\n  text: y\n", replaceAll: true },
      "ses_child",
      { id: "call_edit" },
    )
    expect(editCalls).toHaveLength(1)
    expect(editCalls[0]!.input).toEqual({
      path: path.join(privateDir, "project.yaml"),
      oldString: "[]",
      newString: "- title: x\n  text: y\n",
      replaceAll: true,
    })
    expect(editCalls[0]!.context).toMatchObject({
      sessionID: invocationContext.sessionID,
      agent: invocationContext.agent,
      messageID: invocationContext.messageID,
      id: "call_edit",
    })
    expect(editResult).toEqual({
      content: "Edited project.yaml (1 replacement)",
      metadata: { files: [{ file: path.join(privateDir, "project.yaml") }] },
    })

    editMode = "error"
    const editError = await expectToolError(() =>
      runtime.callTool(
        "memory_edit",
        { path: "project.yaml", oldString: "a", newString: "b" },
        "ses_child",
      ),
    )
    expect(editError.message).toBe("Unable to edit project.yaml while reading project.yaml")
    expect(editError.message).not.toContain(dataDirectory)
    expect(editError.error).toBe(settlement)
    expect(editError.metadata).toEqual({ preserved: true })
    expect(editResult.content).not.toContain(dataDirectory)
    expect(editResult.metadata).toEqual({ files: [{ file: path.join(privateDir, "project.yaml") }] })

    // Missing or incompatible registered edit executor fails without delegating.
    editCalls.length = 0
    runtime.tools.delete("edit")
    const missingEdit = await expectToolError(() =>
      runtime.callTool("memory_edit", { path: "project.yaml", oldString: "a", newString: "b" }, "ses_child"),
    )
    expect(missingEdit.message).toContain("edit tool is not available")
    runtime.addBuiltinEdit(() => Effect.succeed({ output: "wrong" }), { permission: "write" })
    const incompatibleEdit = await expectToolError(() =>
      runtime.callTool("memory_edit", { path: "project.yaml", oldString: "a", newString: "b" }, "ses_child"),
    )
    expect(incompatibleEdit.message).toContain("edit tool is not available")
    expect(editCalls).toHaveLength(0)
  })

  it("rebuilds and searches root and child scopes with staleness, permissions, and grouping", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    const dataDirectory = path.join(outer, "data")
    const memoryDir = checkoutMemoryDir(checkout)
    fs.mkdirSync(memoryDir, { recursive: true })
    initGit(checkout)
    fs.mkdirSync(path.join(checkout, ".agents", "memory", "backlog"), { recursive: true })
    fs.writeFileSync(
      path.join(memoryDir, "project.yaml"),
      "- title: Replay guard\n  text: Use the existing idempotency guard for replayBatch.\n",
    )
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_root", directory: checkout })
    addSession(runtime, { id: "ses_child", parentID: "ses_root", directory: checkout })
    await activate(runtime)

    const root = await scopeFor(runtime, "ses_root")
    const child = await scopeFor(runtime, "ses_child")

    const missingSearch = await runtime.callTool("memory_search", { query: "guard" }, "ses_root")
    expect(String(missingSearch.content)).toContain("No memory matches for the query.")
    expect(String(missingSearch.content)).toContain("Memory index is missing")
    expect(String(missingSearch.content)).toContain("memory_rebuild")

    const rebuilt = await runtime.callTool("memory_rebuild", {}, "ses_root")
    expect(rebuilt.content).toBe("")
    expect(fs.existsSync(root.ownIndexPath)).toBe(true)
    expect(runtime.asserted.some((input) => input.action === "read")).toBe(true)
    expect(runtime.asserted.some((input) => input.action === "external_directory")).toBe(false)
    expect(
      runtime.asserted.some(
        (input) => input.action === "read" && Array.isArray(input.resources) && input.resources.includes(".agents/memory/project.yaml"),
      ),
    ).toBe(true)

    const rootSearch = await runtime.callTool(
      "memory_search",
      { query: "replayBatch", limit: 5 },
      "ses_root",
    )
    expect(String(rootSearch.content)).toContain("Replay guard (project.yaml:1)")
    expect(String(rootSearch.content)).toContain("idempotency guard")
    expect(String(rootSearch.content)).not.toContain("Note:")

    const titlesOnly = await runtime.callTool(
      "memory_search",
      { query: "batch", titlesOnly: true },
      "ses_root",
    )
    expect(String(titlesOnly.content)).toContain("Replay guard (project.yaml:1)")
    expect(String(titlesOnly.content)).not.toContain("idempotency guard")

    // Edit without rebuilding: old index remains searchable and staleness is reported.
    fs.writeFileSync(
      path.join(memoryDir, "project.yaml"),
      "- title: Replacement\n  text: Use the new guard.\n",
    )
    const staleSearch = await runtime.callTool("memory_search", { query: "Replacement" }, "ses_root")
    expect(String(staleSearch.content)).toContain("No memory matches for the query.")
    expect(String(staleSearch.content)).toContain("Memory index is stale; run `memory_rebuild`")
    const oldSearch = await runtime.callTool("memory_search", { query: "idempotency" }, "ses_root")
    expect(String(oldSearch.content)).toContain("Replay guard (project.yaml:1)")

    // Invalid YAML fails loudly, keeps the old index, and surfaces the matching error through search.
    fs.writeFileSync(path.join(memoryDir, "project.yaml"), "- title: Broken\n  text: 3\n")
    const invalid = await expectToolError(() => runtime.callTool("memory_rebuild", {}, "ses_root"))
    expect(invalid.message).toContain('field "text"')
    expect(invalid.message).not.toContain(checkout)
    const oldAfterFailure = await runtime.callTool("memory_search", { query: "idempotency" }, "ses_root")
    expect(String(oldAfterFailure.content)).toContain("Replay guard (project.yaml:1)")
    expect(String(oldAfterFailure.content)).toContain("Last rebuild error:")
    expect(String(oldAfterFailure.content)).toContain('field "text"')

    // Fix the note and rebuild; stale warning and recorded error clear.
    fs.writeFileSync(path.join(memoryDir, "project.yaml"), "- title: Replacement\n  text: Use the new guard.\n")
    const fixed = await runtime.callTool("memory_rebuild", {}, "ses_root")
    expect(fixed.content).toBe("")
    const fresh = await runtime.callTool("memory_search", { query: "new" }, "ses_root")
    expect(String(fresh.content)).toContain("Replacement (project.yaml:1)")
    expect(String(fresh.content)).not.toContain("stale")
    expect(String(fresh.content)).not.toContain("Last rebuild error")

    // Child searches see the shared root index plus the child's own missing-index warning.
    const childMissingPrivate = await runtime.callTool("memory_search", { query: "new" }, "ses_child")
    expect(String(childMissingPrivate.content)).toContain("Shared memory:\n- Replacement (project.yaml:1)")
    expect(String(childMissingPrivate.content)).toContain("Memory index is missing")
    expect(String(childMissingPrivate.content)).not.toContain("stale")
    expect(String(childMissingPrivate.content)).not.toContain(dataDirectory)
    expect(runtime.asserted.some((input) => input.action === "external_directory")).toBe(false)

    // Child private init and rebuild; then search groups private and shared hits.
    fs.mkdirSync(child.privateMemoryDir!, { recursive: true })
    fs.writeFileSync(
      path.join(child.privateMemoryDir!, "feedback.yaml"),
      "- title: Child note\n  text: Private detail about guard usage.\n",
    )
    const childRebuild = await runtime.callTool("memory_rebuild", {}, "ses_child")
    expect(childRebuild.content).toBe("")
    expect(fs.existsSync(child.ownIndexPath)).toBe(true)
    for (const file of NOTE_FILES) {
      expect(fs.existsSync(path.join(child.privateMemoryDir!, file))).toBe(true)
    }
    const externalAsserts = runtime.asserted.filter(
      (input) =>
        input.action === "external_directory" &&
        Array.isArray(input.resources) &&
        input.resources.some((resource: string) =>
          resource.startsWith(`${path.dirname(child.privateMemoryDir!)}/memory/*`),
        ),
    )
    expect(externalAsserts.length).toBeGreaterThan(0)

    const childGrouped = await runtime.callTool("memory_search", { query: "guard" }, "ses_child")
    const grouped = String(childGrouped.content)
    expect(grouped).toContain("Private memory:\n- Child note (feedback.yaml:1)")
    expect(grouped).toContain("Shared memory:\n- Replacement (project.yaml:1)")
    expect(grouped).not.toContain(dataDirectory)

    // Permissions are asserted before returning indexed notes. A denial prevents leaking hits.
    runtime.denyPermission = (input) =>
      input.action === "read" &&
      Array.isArray(input.resources) &&
      input.resources.some((resource: string) => resource.includes("feedback.yaml"))
        ? "denied for test"
        : undefined
    const denied = await expectToolError(() =>
      runtime.callTool("memory_search", { query: "guard" }, "ses_child"),
    )
    expect(denied.message).toBe("denied for test")
    runtime.denyPermission = undefined

    // Rebuild reuses unchanged snapshots and does not rewrite the index.
    const before = fs.statSync(root.ownIndexPath)
    await Bun.sleep(5)
    const reused = await runtime.callTool("memory_rebuild", {}, "ses_root")
    expect(reused.content).toBe("")
    expect(fs.statSync(root.ownIndexPath).mtimeMs).toBe(before.mtimeMs)

    // A child in a different checkout does not see the first root's shared results.
    const checkoutB = path.join(outer, "repo-b")
    fs.mkdirSync(checkoutB, { recursive: true })
    initGit(checkoutB)
    addSession(runtime, { id: "ses_child_b", parentID: "ses_root", directory: checkoutB })
    const crossCheckout = await runtime.callTool("memory_search", { query: "new" }, "ses_child_b")
    expect(String(crossCheckout.content)).toContain("No memory matches for the query.")
    expect(String(crossCheckout.content)).not.toContain("Shared memory:")
  })

  it("enforces a capped search limit through the tool schema", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    const dataDirectory = path.join(outer, "data")
    const memoryDir = checkoutMemoryDir(checkout)
    fs.mkdirSync(memoryDir, { recursive: true })
    initGit(checkout)
    const notes = Array.from({ length: 55 }, (_, index) => ({
      title: `Note ${index + 1}`,
      text: "shared keyword token",
    }))
    const { stringify } = await import("yaml")
    fs.writeFileSync(path.join(memoryDir, "project.yaml"), stringify(notes))
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_root", directory: checkout })
    await activate(runtime)
    await runtime.callTool("memory_rebuild", {}, "ses_root")
    const result = await runtime.callTool("memory_search", { query: "keyword", limit: 100 }, "ses_root")
    const lines = String(result.content)
      .split("\n")
      .filter((line) => line.startsWith("- "))
    expect(lines).toHaveLength(50)
  })
})

describe("context guidance and deduplication", () => {
  function event(
    sessionID: string,
    overrides: Partial<ContextEventLike> = {},
  ): ContextEventLike {
    return {
      sessionID,
      messages: [],
      system: [{ type: "text", text: "base" }],
      tools: {
        memory_search: {},
        memory_rebuild: {},
        memory_read: {},
        memory_edit: {},
        read: {},
      },
      options: {},
      ...overrides,
    }
  }

  it("adds main/child guidance and hides wrappers only from roots", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    fs.mkdirSync(checkout, { recursive: true })
    initGit(checkout)
    const dataDirectory = path.join(outer, "data")
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_root", directory: checkout })
    addSession(runtime, { id: "ses_child", parentID: "ses_root", directory: checkout })
    await activate(runtime)

    const rootEvent = event("ses_root")
    await runtime.callHook(rootEvent)
    expect(rootEvent.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(checkoutMemoryDir(fs.realpathSync(checkout))),
    ])
    expect(rootEvent.tools).not.toHaveProperty("memory_read")
    expect(rootEvent.tools).not.toHaveProperty("memory_edit")
    expect(rootEvent.tools).toHaveProperty("memory_search")
    expect(rootEvent.tools).toHaveProperty("memory_rebuild")
    expect(rootEvent.tools).toHaveProperty("read")

    const childEvent = event("ses_child")
    await runtime.callHook(childEvent)
    expect(childEvent.system.map((part) => part.text)).toEqual(["base", CHILD_INITIAL_PROMPT])
    expect(childEvent.tools).toHaveProperty("memory_read")
    expect(childEvent.tools).toHaveProperty("memory_edit")

    const unknownEvent = event("ses_missing")
    await runtime.callHook(unknownEvent)
    expect(unknownEvent.system).toEqual([{ type: "text", text: "base" }])
    expect(unknownEvent.tools).not.toHaveProperty("memory_read")
    expect(unknownEvent.tools).not.toHaveProperty("memory_edit")
    expect(unknownEvent.tools).toHaveProperty("memory_search")
  })

  it("delivers one compact reminder per confirmed completed checkpoint and serializes concurrent requests", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    fs.mkdirSync(checkout, { recursive: true })
    initGit(checkout)
    const dataDirectory = path.join(outer, "data")
    const runtime = makeRuntime({ dataDirectory }, new Map())
    runtime.storageDelayMs = 5
    addSession(runtime, { id: "ses_root", directory: checkout })
    addSession(runtime, { id: "ses_child", parentID: "ses_root", directory: checkout })
    await activate(runtime)
    const mainDir = checkoutMemoryDir(fs.realpathSync(checkout))

    runtime.history.set("ses_root", [
      { id: "c1", type: "compaction", status: "completed", summary: "summary one" },
    ])
    const first = event("ses_root", {
      messages: [{ id: "c1", role: "user", content: [] }],
    })
    await runtime.callHook(first)
    expect(first.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(mainDir),
      MAIN_COMPACT_PROMPT(mainDir),
    ])
    expect(runtime.storage.get("compaction-reminder/ses_root")).toBe("c1")

    const repeat = event("ses_root", {
      messages: [{ id: "c1", role: "user", content: [] }],
    })
    await runtime.callHook(repeat)
    expect(repeat.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(mainDir),
    ])

    // A running or held checkpoint does not trigger; an older confirmed checkpoint remains deduped.
    runtime.history.set("ses_root", [
      { id: "c1", type: "compaction", status: "completed", summary: "summary one" },
      { id: "c2", type: "compaction", status: "running", summary: "" },
      { id: "c3", type: "compaction", status: "failed", error: "x" },
      { id: "c4", type: "compaction", status: "completed", summary: "summary four" },
    ])
    const held = event("ses_root", {
      messages: [{ id: "c1", role: "user", content: [] }],
    })
    await runtime.callHook(held)
    expect(held.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(mainDir),
    ])

    // Once the newer checkpoint appears in outgoing messages, it prompts once.
    const applied = event("ses_root", {
      messages: [
        { id: "c4", role: "user", content: [] },
        { id: "c1", role: "user", content: [] },
      ],
    })
    await runtime.callHook(applied)
    expect(applied.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(mainDir),
      MAIN_COMPACT_PROMPT(mainDir),
    ])
    expect(runtime.storage.get("compaction-reminder/ses_root")).toBe("c4")

    // Concurrent requests for a new checkpoint only prompt once.
    runtime.history.set("ses_root", [
      { id: "c5", type: "compaction", status: "completed", summary: "summary five" },
    ])
    const concurrentA = event("ses_root", { messages: [{ id: "c5", role: "user", content: [] }] })
    const concurrentB = event("ses_root", { messages: [{ id: "c5", role: "user", content: [] }] })
    await Promise.all([runtime.callHook(concurrentA), runtime.callHook(concurrentB)])
    const compactA = concurrentA.system.filter((part) => part.text === MAIN_COMPACT_PROMPT(mainDir))
    const compactB = concurrentB.system.filter((part) => part.text === MAIN_COMPACT_PROMPT(mainDir))
    expect(compactA.length + compactB.length).toBe(1)
    expect(runtime.storage.get("compaction-reminder/ses_root")).toBe("c5")

    // Child sessions receive the child compact prompt.
    runtime.history.set("ses_child", [
      { id: "cc1", type: "compaction", status: "completed", summary: "child summary" },
    ])
    const childEvent = event("ses_child", {
      messages: [{ id: "cc1", role: "user", content: [] }],
    })
    await runtime.callHook(childEvent)
    expect(childEvent.system.map((part) => part.text)).toEqual([
      "base",
      CHILD_INITIAL_PROMPT,
      CHILD_COMPACT_PROMPT,
    ])
    expect(runtime.storage.get("compaction-reminder/ses_child")).toBe("cc1")
  })

  it("adds one parent reminder per newly delivered valid child report", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    fs.mkdirSync(checkout, { recursive: true })
    initGit(checkout)
    const dataDirectory = path.join(outer, "data")
    const storage = new Map<string, unknown>()
    const runtime = makeRuntime({ dataDirectory }, storage)
    addSession(runtime, { id: "ses_root", directory: checkout })
    addSession(runtime, { id: "ses_child", parentID: "ses_root", directory: checkout })
    addSession(runtime, { id: "ses_grandchild", parentID: "ses_child", directory: checkout })
    addSession(runtime, { id: "ses_other_root", directory: checkout })
    addSession(runtime, { id: "ses_other_child", parentID: "ses_other_root", directory: checkout })
    await activate(runtime)
    const mainDir = checkoutMemoryDir(fs.realpathSync(checkout))

    const report = (id: string, childID: string) => ({
      id,
      role: "user",
      content: [`<background-result kind="subagent" sessionID="${childID}">Report ${id}</background-result>`],
      metadata: { source: "subagent", childID, agent: "explore", state: "completed" },
    })

    const firstMessages = [report("r1", "ses_child")]
    const first = event("ses_root", { messages: firstMessages as never })
    await runtime.callHook(first)
    expect(first.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(mainDir),
      PARENT_CHILD_RETURN_PROMPT,
    ])
    expect(storage.get("child-report-reminder/ses_root")).toEqual(["r1"])
    expect(firstMessages[0]!.content).toEqual([
      '<background-result kind="subagent" sessionID="ses_child">Report r1</background-result>',
    ])

    const repeat = event("ses_root", { messages: [report("r1", "ses_child")] as never })
    await runtime.callHook(repeat)
    expect(repeat.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(mainDir),
    ])

    // Another round from the same child has a new report ID and prompts again.
    const secondRound = event("ses_root", {
      messages: [report("r1", "ses_child"), report("r2", "ses_child")] as never,
    })
    await runtime.callHook(secondRound)
    expect(secondRound.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(mainDir),
      PARENT_CHILD_RETURN_PROMPT,
    ])
    expect(storage.get("child-report-reminder/ses_root")).toEqual(["r1", "r2"])

    // Multiple fresh valid reports in one request yield one reminder and mark each ID.
    const batch = event("ses_root", {
      messages: [
        report("r3", "ses_child"),
        report("r4", "ses_child"),
        { id: "invalid1", metadata: { source: "subagent", childID: "missing" } },
        { id: "invalid2", metadata: { source: "subagent", childID: "ses_other_child" } },
        { id: "invalid3", metadata: { source: "subagent" } },
        { id: "invalid4", metadata: { source: "other", childID: "ses_child" } },
        { id: "invalid5" },
      ] as never,
    })
    await runtime.callHook(batch)
    expect(batch.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(mainDir),
      PARENT_CHILD_RETURN_PROMPT,
    ])
    expect(storage.get("child-report-reminder/ses_root")).toEqual(["r1", "r2", "r3", "r4"])

    // Nested child handoff: a child receives a reminder for its own child's report.
    const nested = event("ses_child", { messages: [report("r5", "ses_grandchild")] as never })
    await runtime.callHook(nested)
    expect(nested.system.map((part) => part.text)).toEqual([
      "base",
      CHILD_INITIAL_PROMPT,
      PARENT_CHILD_RETURN_PROMPT,
    ])
    expect(storage.get("child-report-reminder/ses_child")).toEqual(["r5"])

    // A fresh plugin activation reuses persisted markers.
    const reloaded = makeRuntime({ dataDirectory }, storage)
    addSession(reloaded, { id: "ses_root", directory: checkout })
    addSession(reloaded, { id: "ses_child", parentID: "ses_root", directory: checkout })
    await activate(reloaded)
    const afterReload = event("ses_root", { messages: [report("r4", "ses_child")] as never })
    await reloaded.callHook(afterReload)
    expect(afterReload.system.map((part) => part.text)).toEqual([
      "base",
      MAIN_INITIAL_PROMPT(mainDir),
    ])
  })
})

describe("redaction helpers", () => {
  it("keeps internal paths out of child-facing text and errors", async () => {
    const outer = tempDir()
    const checkout = path.join(outer, "repo")
    fs.mkdirSync(checkout, { recursive: true })
    const dataDirectory = path.join(outer, "data")
    const runtime = makeRuntime({ dataDirectory })
    addSession(runtime, { id: "ses_root", directory: checkout })
    addSession(runtime, { id: "ses_child", parentID: "ses_root", directory: checkout })
    const child = await scopeFor(runtime, "ses_child")
    const target = path.join(child.privateMemoryDir!, "project.yaml")
    expect(redactForSession(`Read ${target} and ${dataDirectory}/x`, child)).toBe("Read project.yaml and x")
    const originalError = new Tool.Error({
      message: `Unable to edit ${target}`,
      error: { marker: 1 },
      metadata: { files: [{ path: target }] },
    })
    const redacted = redactToolError(child, originalError)
    expect(redacted.message).toBe("Unable to edit project.yaml")
    expect(redacted.error).toBe(originalError.error)
    expect(redacted.metadata).toEqual(originalError.metadata)
  })
})
