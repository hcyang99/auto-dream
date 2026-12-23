/** Authorize direct memory reads using the caller's OpenCode permission context. */

import path from "node:path"
import { Effect } from "effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Tool } from "@opencode/plugin/effect"
import { canonicalizePath, isWithinOrEqual } from "./paths.js"
import type { ResolvedScope } from "./scope.js"

export interface ToolInvocation {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
}

export interface ReadPermissionResources {
  readonly externalDirectories: readonly string[]
  readonly readResources: readonly string[]
}

function slashOnWindows(value: string): string {
  return process.platform === "win32" ? value.replaceAll("\\", "/") : value
}

export function buildReadPermissionResources(
  scope: ResolvedScope,
  absolutePaths: readonly string[],
): ReadPermissionResources {
  const cwd = canonicalizePath(scope.workingDirectory)
  const checkout = canonicalizePath(scope.checkoutRoot)
  const external = new Set<string>()
  const read = new Set<string>()

  for (const absolute of absolutePaths) {
    // Match OpenCode's file tools, which authorize the lexical path requested rather than a realpath target.
    const resolved = path.resolve(absolute)
    const internal = isWithinOrEqual(cwd, resolved) || isWithinOrEqual(checkout, resolved)
    if (internal) {
      const relative = path.relative(cwd, resolved) || "."
      read.add(slashOnWindows(relative))
      continue
    }
    read.add(slashOnWindows(resolved))
    external.add(`${slashOnWindows(path.dirname(resolved))}/*`)
  }

  return {
    externalDirectories: [...external],
    readResources: [...read],
  }
}

function source(invocation: ToolInvocation) {
  return { type: "tool" as const, messageID: invocation.messageID, id: invocation.id }
}

export const assertReadAccess = (
  ctx: Context,
  scope: ResolvedScope,
  invocation: ToolInvocation,
  absolutePaths: readonly string[],
): Effect.Effect<void, Tool.Error> =>
  Effect.gen(function* () {
    const resources = buildReadPermissionResources(scope, absolutePaths)
    if (resources.externalDirectories.length > 0) {
      yield* ctx.permission.assert({
        sessionID: invocation.sessionID as never,
        agent: invocation.agent as never,
        action: "external_directory",
        resources: resources.externalDirectories,
        save: resources.externalDirectories,
        source: source(invocation),
      })
    }
    if (resources.readResources.length > 0) {
      yield* ctx.permission.assert({
        sessionID: invocation.sessionID as never,
        agent: invocation.agent as never,
        action: "read",
        resources: resources.readResources,
        save: ["*"],
        source: source(invocation),
      })
    }
  })
