/** Keep internal server paths out of child model-facing results and errors. */

import path from "node:path"
import { Tool } from "@opencode/plugin/effect"
import { errorMessage } from "../memory/errors.js"
import { canonicalizePath } from "./paths.js"
import type { ResolvedScope } from "./scope.js"

export function redactForSession(text: string, scope: ResolvedScope): string {
  if (!scope.isChild) return text
  const prefixes = new Set<string>()
  const add = (value: string | undefined) => {
    if (value === undefined) return
    prefixes.add(value)
    const canonical = canonicalizePath(value)
    prefixes.add(canonical)
  }
  add(scope.privateMemoryDir)
  if (scope.privateMemoryDir !== undefined) add(path.dirname(scope.privateMemoryDir))
  add(scope.dataDirectory)
  add(scope.mainMemoryDir)
  add(scope.rootMainMemoryDir)

  let result = text
  for (const prefix of [...prefixes].sort((a, b) => b.length - a.length)) {
    if (prefix.length === 0) continue
    result = result.replaceAll(`${prefix}${path.sep}`, "")
    result = result.replaceAll(`${prefix}/`, "")
    result = result.replaceAll(prefix, "memory")
  }
  return result
}

export function redactToolError(scope: ResolvedScope, error: unknown): Tool.Error {
  const message = redactForSession(errorMessage(error), scope)
  if (error instanceof Tool.Error) {
    return new Tool.Error({
      message,
      ...(error.error === undefined ? {} : { error: error.error }),
      ...(error.metadata === undefined ? {} : { metadata: error.metadata }),
    })
  }
  return new Tool.Error({ message })
}

export function toolError(scope: ResolvedScope | undefined, error: unknown): Tool.Error {
  if (scope === undefined) return new Tool.Error({ message: errorMessage(error) })
  return redactToolError(scope, error)
}
