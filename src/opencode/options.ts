/** Plugin activation options. Validated once in the plugin's setup effect. */

import os from "node:os"
import path from "node:path"

export interface PluginConfig {
  readonly dataDirectory: string
}

export const DATA_DIRECTORY_OPTION = "dataDirectory"

export function defaultDataDirectory(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === "win32") {
    const rules = path.win32
    const local = env.LOCALAPPDATA
    const base = local && rules.isAbsolute(local) ? local : rules.join(home, "AppData", "Local")
    return rules.join(base, "opencode", "auto-dream")
  }
  const rules = path.posix
  const xdg = env.XDG_DATA_HOME
  const base = xdg && rules.isAbsolute(xdg) ? xdg : rules.join(home, ".local", "share")
  return rules.join(base, "opencode", "auto-dream")
}

export function parsePluginOptions(
  options: unknown,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): PluginConfig {
  if (options === undefined || options === null) {
    return { dataDirectory: defaultDataDirectory(env, platform, home) }
  }
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new Error("auto-dream: plugin options must be an object.")
  }
  const record = options as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== DATA_DIRECTORY_OPTION) throw new Error(`auto-dream: unknown option "${key}".`)
  }
  if (record.dataDirectory === undefined) {
    return { dataDirectory: defaultDataDirectory(env, platform, home) }
  }
  if (typeof record.dataDirectory !== "string" || record.dataDirectory.trim() === "") {
    throw new Error("auto-dream: dataDirectory must be a non-empty string.")
  }
  if (!path.isAbsolute(record.dataDirectory)) {
    throw new Error("auto-dream: dataDirectory must be an absolute path on the OpenCode server.")
  }
  return { dataDirectory: path.resolve(record.dataDirectory) }
}
