/** Filesystem layout shared by checkout memory and per-session private memory. */

import path from "node:path"
import { createHash } from "node:crypto"

export const CHECKOUT_MEMORY_DIRNAME = ".agents"
export const CHECKOUT_MEMORY_NAME = "memory"

export function safeSegment(value: string): string {
  return /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== ".."
    ? value
    : encodeURIComponent(value).replaceAll("%", "_")
}

/** Stable key derived from both the OpenCode project and the checkout's real root path. */
export function deriveCheckoutKey(projectID: string, checkoutRoot: string): string {
  const digest = createHash("sha256")
    .update(projectID)
    .update("\0")
    .update(checkoutRoot)
    .digest("hex")
    .slice(0, 32)
  const prefix = sanitizePrefix(projectID)
  return `${prefix}-${digest}`
}

function sanitizePrefix(projectID: string): string {
  const cleaned = projectID.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")
  return (cleaned || "project").slice(0, 24)
}

export function checkoutMemoryDir(checkoutRoot: string): string {
  return path.join(checkoutRoot, CHECKOUT_MEMORY_DIRNAME, CHECKOUT_MEMORY_NAME)
}

export function sessionDir(dataDirectory: string, checkoutKey: string, sessionID: string): string {
  return path.join(dataDirectory, "worktrees", checkoutKey, "sessions", safeSegment(sessionID))
}

export function privateMemoryDir(dataDirectory: string, checkoutKey: string, sessionID: string): string {
  return path.join(sessionDir(dataDirectory, checkoutKey, sessionID), "memory")
}

export function sessionIndexPath(dataDirectory: string, checkoutKey: string, sessionID: string): string {
  return path.join(sessionDir(dataDirectory, checkoutKey, sessionID), "index.sqlite")
}

export function sessionIndexErrorPath(indexPath: string): string {
  return `${indexPath}.error.json`
}

/** Relative path in the form OpenCode resolves for internal file permission resources. */
export function internalResourcePath(workingDirectory: string, absolutePath: string): string {
  const relative = path.relative(workingDirectory, absolutePath)
  return relative.length === 0 ? "." : relative
}
