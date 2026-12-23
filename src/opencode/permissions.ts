/** Scoped deny-only permission rules for child memory access. */

import path from "node:path"
import { Effect } from "effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { canonicalizePath, canonicalizeResource, isGlobInside, isWithinOrEqual } from "./paths.js"
import { resolveSessionScope, type ResolvedScope } from "./scope.js"
import type { PluginConfig } from "./options.js"

export interface MemoryPermissionRule {
  readonly action: string
  readonly resources: readonly string[]
}

export function memoryPermissionDenial(
  scope: ResolvedScope,
  input: MemoryPermissionRule,
): string | undefined {
  if (!scope.isChild) return undefined
  if (
    input.action !== "read" &&
    input.action !== "edit" &&
    input.action !== "external_directory" &&
    input.action !== "write"
  ) {
    return undefined
  }

  const cwd = scope.workingDirectory
  const dataDirectory = canonicalizePath(scope.dataDirectory)
  const ownPrivate =
    scope.privateMemoryDir === undefined ? undefined : canonicalizePath(scope.privateMemoryDir)
  const mainDirs = [
    ...new Set(
      [scope.mainMemoryDir, scope.rootMainMemoryDir]
        .filter((value): value is string => value !== undefined)
        .flatMap((value) => [canonicalizePath(value), path.resolve(value)]),
    ),
  ]

  for (const resource of input.resources) {
    if (typeof resource !== "string" || resource.length === 0) continue
    const candidate = canonicalizeResource(resource, cwd)

    if (isWithinOrEqual(dataDirectory, candidate) || isGlobInside(dataDirectory, candidate)) {
      const insideOwn = ownPrivate !== undefined && isWithinOrEqual(ownPrivate, candidate)
      if (!insideOwn) {
        return "Private memory is scoped to the calling child session."
      }
    }

    if (input.action === "edit" || input.action === "write") {
      for (const mainDir of mainDirs) {
        if (isWithinOrEqual(mainDir, candidate) || isGlobInside(mainDir, candidate)) {
          return "Shared project memory is read-only for child sessions."
        }
      }
      // Catch relative shared paths even when the memory directory does not exist yet.
      const lexical = path.resolve(cwd, resource)
      for (const mainDir of mainDirs) {
        if (isWithinOrEqual(mainDir, lexical) || isGlobInside(mainDir, lexical)) {
          return "Shared project memory is read-only for child sessions."
        }
      }
    }
  }
  return undefined
}

const MEMORY_PERMISSION_ACTIONS = new Set(["read", "edit", "external_directory", "write"])

export function registerPermissionHook(ctx: Context, config: PluginConfig) {
  return ctx.permission.hook("evaluate", (event) =>
    Effect.gen(function* () {
      if (event.effect === "deny") return
      if (!MEMORY_PERMISSION_ACTIONS.has(event.action)) return
      const caller = yield* (
        ctx.session.get({ sessionID: event.sessionID as never }) as Effect.Effect<
          { readonly parentID?: string | null },
          unknown
        >
      )
      if (caller.parentID === undefined || caller.parentID === null) return
      const scope = yield* resolveSessionScope(ctx, config, event.sessionID)
      if (!scope.isChild) return
      const denial = memoryPermissionDenial(scope, {
        action: event.action,
        resources: event.resources,
      })
      if (denial === undefined) return
      event.effect = "deny"
      event.message = denial
    }).pipe(
      Effect.catch(() => Effect.void),
      Effect.catchDefect(() => Effect.void),
    ),
  )
}
