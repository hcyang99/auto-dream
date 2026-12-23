/** Standing guidance, applied-checkpoint reminders, and child-report handoff prompts. */

import { Effect, Option, Semaphore } from "effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { PluginConfig } from "./options.js"
import {
  CHILD_COMPACT_PROMPT,
  CHILD_INITIAL_PROMPT,
  MAIN_COMPACT_PROMPT,
  MAIN_INITIAL_PROMPT,
  PARENT_CHILD_RETURN_PROMPT,
} from "./prompts.js"
import { resolveSessionScope, type ResolvedScope } from "./scope.js"

const COMPACTION_KEY = (sessionID: string) => `compaction-reminder/${sessionID}`
const REPORT_KEY = (sessionID: string) => `child-report-reminder/${sessionID}`

function systemPart(text: string): { type: "text"; text: string } {
  return { type: "text", text }
}

function messageID(message: unknown): string | undefined {
  if (typeof message !== "object" || message === null) return undefined
  const id = (message as { id?: unknown }).id
  return typeof id === "string" ? id : undefined
}

function reportMetadata(message: unknown): { id: string; childID: string } | undefined {
  if (typeof message !== "object" || message === null) return undefined
  const id = messageID(message)
  if (id === undefined) return undefined
  const metadata = (message as { metadata?: unknown }).metadata
  if (typeof metadata !== "object" || metadata === null) return undefined
  const values = metadata as { source?: unknown; childID?: unknown }
  if (values.source !== "subagent" || typeof values.childID !== "string") return undefined
  return { id, childID: values.childID }
}

function storedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  for (const item of value) if (typeof item === "string") ids.push(item)
  return ids
}

export function registerContextHook(ctx: Context, config: PluginConfig) {
  const locks = new Map<string, Semaphore.Semaphore>()
  const lockFor = (sessionID: string) => {
    let lock = locks.get(sessionID)
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1)
      locks.set(sessionID, lock)
    }
    return lock
  }

  const updateDynamic = (scope: ResolvedScope, event: SessionHooks["context"]) =>
    Effect.gen(function* () {
      const presentIds = new Set<string>()
      for (const message of event.messages) {
        const id = messageID(message)
        if (id !== undefined) presentIds.add(id)
      }

      const history = yield* ctx.session.context({ sessionID: event.sessionID as never })

      // The latest completed checkpoint that is actually confirmed in this outgoing model context.
      let confirmedCheckpoint: string | undefined
      for (let index = history.length - 1; index >= 0; index--) {
        const message = history[index] as {
          readonly id?: unknown
          readonly type?: unknown
          readonly status?: unknown
        }
        if (
          message.type === "compaction" &&
          message.status === "completed" &&
          typeof message.id === "string" &&
          presentIds.has(message.id)
        ) {
          confirmedCheckpoint = message.id
          break
        }
      }

      if (confirmedCheckpoint !== undefined) {
        const key = COMPACTION_KEY(event.sessionID)
        const stored = yield* ctx.storage.get(key)
        if (stored !== confirmedCheckpoint) {
          yield* ctx.storage.set(key, confirmedCheckpoint)
          event.system.push(
            systemPart(
              scope.isChild ? CHILD_COMPACT_PROMPT : MAIN_COMPACT_PROMPT(scope.mainMemoryDir),
            ),
          )
        }
      }

      // Newly delivered child reports in this request's normal context.
      const reports: Array<{ id: string; childID: string }> = []
      for (const message of event.messages) {
        const report = reportMetadata(message)
        if (report !== undefined) reports.push(report)
      }
      if (reports.length > 0) {
        const key = REPORT_KEY(event.sessionID)
        const seen = new Set(storedIds(yield* ctx.storage.get(key)))
        const fresh: string[] = []
        for (const report of reports) {
          if (seen.has(report.id)) continue
          const child = yield* (
            ctx.session.get({ sessionID: report.childID as never }) as Effect.Effect<
              { readonly parentID?: string | null },
              unknown
            >
          ).pipe(Effect.option)
          if (Option.isNone(child)) continue
          if (child.value.parentID !== event.sessionID) continue
          seen.add(report.id)
          fresh.push(report.id)
        }
        if (fresh.length > 0) {
          yield* ctx.storage.set(key, [...seen])
          event.system.push(systemPart(PARENT_CHILD_RETURN_PROMPT))
        }
      }
    })

  return ctx.session.hook("context", (event) =>
    Effect.gen(function* () {
      const scopeOption = yield* resolveSessionScope(ctx, config, event.sessionID).pipe(Effect.option)
      if (Option.isNone(scopeOption)) {
        // Never expose private wrappers when we cannot establish that this is a child request.
        delete event.tools.memory_read
        delete event.tools.memory_edit
        return
      }
      const scope = scopeOption.value
      const initial = scope.isChild
        ? CHILD_INITIAL_PROMPT
        : MAIN_INITIAL_PROMPT(scope.mainMemoryDir)
      event.system.push(systemPart(initial))
      if (!scope.isChild) {
        delete event.tools.memory_read
        delete event.tools.memory_edit
      }

      const lock = lockFor(event.sessionID)
      yield* lock.withPermit(updateDynamic(scope, event)).pipe(
        Effect.catch((error) =>
          Effect.logWarning("auto-dream context reminder update failed", {
            sessionID: event.sessionID,
            error,
          }),
        ),
        Effect.catchDefect((defect) =>
          Effect.logWarning("auto-dream context reminder update failed", {
            sessionID: event.sessionID,
            defect,
          }),
        ),
      )
    }).pipe(
      Effect.catch((error) => Effect.logWarning("auto-dream context hook failed", { error })),
      Effect.catchDefect((defect) => Effect.logWarning("auto-dream context hook failed", { defect })),
    ),
  )
}
