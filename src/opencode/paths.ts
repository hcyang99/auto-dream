/** Filesystem path comparison and canonicalization helpers for permissions. */

import fs from "node:fs"
import path from "node:path"

export function canonicalizePath(input: string): string {
  const absolute = path.resolve(input)
  const tail: string[] = []
  let current = absolute
  while (true) {
    try {
      const real = fs.realpathSync.native(current)
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR") return absolute
      const parent = path.dirname(current)
      if (parent === current) return absolute
      tail.push(path.basename(current))
      current = parent
    }
  }
}

/** Canonicalize a permission resource, including external-directory globs ending in `/*`. */
export function canonicalizeResource(resource: string, workingDirectory: string): string {
  const absolute = path.isAbsolute(resource) ? path.resolve(resource) : path.resolve(workingDirectory, resource)
  const star = absolute.search(/[*?]/)
  if (star === -1) return canonicalizePath(absolute)
  const wildcard = absolute.slice(star)
  const base = absolute.slice(0, star)
  if (base.endsWith(path.sep) || base.endsWith("/")) {
    return `${canonicalizePath(base.slice(0, -1))}${path.sep}${wildcard}`
  }
  return `${canonicalizePath(base)}${wildcard}`
}

export function isWithinOrEqual(root: string, candidate: string): boolean {
  const normalizedRoot = root.endsWith(path.sep) ? root.slice(0, -1) : root
  if (candidate === normalizedRoot) return true
  return candidate.startsWith(`${normalizedRoot}${path.sep}`)
}

export function isGlobInside(root: string, glob: string): boolean {
  // A glob is considered inside when its static directory is at or below root and it does not escape with `..`.
  if (isWithinOrEqual(root, glob)) return true
  const star = glob.search(/[*?]/)
  if (star === -1) return false
  const base = glob.slice(0, star)
  const normalizedBase = base.endsWith(path.sep) ? base : path.dirname(base)
  return isWithinOrEqual(root, normalizedBase)
}
