/** Resolve an OpenCode session into its checkout memory and private session scopes. */

import { execFile, execFileSync } from "node:child_process"
import path from "node:path"
import { Effect } from "effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { canonicalizePath } from "./paths.js"
import type { PluginConfig } from "./options.js"
import {
  checkoutMemoryDir,
  deriveCheckoutKey,
  privateMemoryDir,
  sessionIndexPath,
} from "../memory/layout.js"

export interface SessionRecord {
  readonly id: string
  readonly parentID?: string | null
  readonly projectID: string
  readonly location: {
    readonly directory: string
  }
}

export interface ResolvedScope {
  readonly sessionID: string
  readonly isChild: boolean
  readonly rootSessionID: string
  readonly projectID: string
  readonly workingDirectory: string
  readonly checkoutRoot: string
  readonly checkoutKey: string
  readonly availableRoot: string
  readonly dataDirectory: string
  /** Anchor root for memory path symlink checks: checkout for shared memory, data directory for private memory. */
  readonly memoryRoot: string
  readonly mainMemoryDir: string
  readonly privateMemoryDir?: string
  readonly ownMemoryDir: string
  readonly ownIndexPath: string
  readonly sameCheckoutAsRoot: boolean
  readonly rootMainMemoryDir?: string
  readonly rootIndexPath?: string
}

/** Git top-level for a session directory, or the directory itself outside Git. */
export function resolveCheckout(directory: string): string {
  const absolute = path.resolve(directory)
  try {
    const output = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: absolute,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true,
    }).trim()
    if (output.length > 0) return canonicalizePath(output)
  } catch {
    // Not a Git checkout, git unavailable, or the directory does not exist yet.
  }
  return canonicalizePath(absolute)
}

/** Asynchronous Git checkout resolution for request and permission paths. */
export function resolveCheckoutAsync(directory: string): Effect.Effect<string> {
  const absolute = path.resolve(directory)
  const fallback = canonicalizePath(absolute)
  return Effect.tryPromise({
    try: (signal) =>
      new Promise<string>((resolve, reject) => {
        execFile(
          "git",
          ["rev-parse", "--show-toplevel"],
          {
            cwd: absolute,
            encoding: "utf8",
            timeout: 5000,
            windowsHide: true,
            signal,
          },
          (error, stdout) => {
            if (error) reject(error)
            else resolve(stdout.trim())
          },
        )
      }),
    catch: (error) => error,
  }).pipe(
    Effect.map((output) => (output.length > 0 ? canonicalizePath(output) : fallback)),
    Effect.catch(() => Effect.succeed(fallback)),
  )
}

export const resolveSessionScope = (
  ctx: Context,
  config: PluginConfig,
  sessionID: string,
): Effect.Effect<ResolvedScope, unknown> =>
  Effect.gen(function* () {
    const read = (id: string) =>
      ctx.session.get({ sessionID: id as never }) as Effect.Effect<SessionRecord, unknown>
    const caller = yield* read(sessionID)
    if (caller.id !== sessionID) {
      return yield* Effect.fail(new Error("Session lookup returned a different session."))
    }

    const chain: SessionRecord[] = [caller]
    const seen = new Set<string>([caller.id])
    let current = caller
    while (current.parentID !== undefined && current.parentID !== null) {
      const parentID = current.parentID
      if (seen.has(parentID)) {
        return yield* Effect.fail(new Error("Session parent chain contains a cycle."))
      }
      seen.add(parentID)
      const parent = yield* read(parentID)
      if (parent.id !== parentID) {
        return yield* Effect.fail(new Error("Session lookup returned a different session."))
      }
      chain.push(parent)
      current = parent
    }
    const root = current
    const isChild = caller.parentID !== undefined && caller.parentID !== null

    const workingDirectory = path.resolve(caller.location.directory)
    const rootDirectory = path.resolve(root.location.directory)
    const checkoutRoot = yield* resolveCheckoutAsync(workingDirectory)
    const rootCheckout =
      rootDirectory === workingDirectory ? checkoutRoot : yield* resolveCheckoutAsync(rootDirectory)
    const sameCheckoutAsRoot =
      root.projectID === caller.projectID && rootCheckout === checkoutRoot

    const checkoutKey = deriveCheckoutKey(caller.projectID, checkoutRoot)
    const ownPrivate = isChild
      ? privateMemoryDir(config.dataDirectory, checkoutKey, caller.id)
      : undefined
    const mainMemoryDir = checkoutMemoryDir(checkoutRoot)
    const ownIndexPath = sessionIndexPath(config.dataDirectory, checkoutKey, caller.id)
    const rootIndexPath = sameCheckoutAsRoot
      ? sessionIndexPath(config.dataDirectory, checkoutKey, root.id)
      : undefined
    const rootMainMemoryDir = sameCheckoutAsRoot ? checkoutMemoryDir(rootCheckout) : undefined

    return {
      sessionID: caller.id,
      isChild,
      rootSessionID: root.id,
      projectID: caller.projectID,
      workingDirectory,
      checkoutRoot,
      checkoutKey,
      availableRoot: checkoutRoot,
      dataDirectory: config.dataDirectory,
      memoryRoot: isChild ? config.dataDirectory : checkoutRoot,
      mainMemoryDir,
      ...(ownPrivate === undefined ? {} : { privateMemoryDir: ownPrivate }),
      ownMemoryDir: ownPrivate ?? mainMemoryDir,
      ownIndexPath,
      sameCheckoutAsRoot,
      ...(rootMainMemoryDir === undefined ? {} : { rootMainMemoryDir }),
      ...(rootIndexPath === undefined ? {} : { rootIndexPath }),
    }
  })
