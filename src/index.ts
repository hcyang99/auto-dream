import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { registerDreamCommand } from "./opencode/command.js"
import { registerContextHook } from "./opencode/context.js"
import { parsePluginOptions } from "./opencode/options.js"
import { registerPermissionHook } from "./opencode/permissions.js"
import { registerMemoryTools } from "./opencode/tools.js"

export const plugin = Plugin.define({
  id: "auto-dream",
  effect: (ctx) =>
    Effect.gen(function* () {
      const config = yield* Effect.try({
        try: () => parsePluginOptions(ctx.options),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }).pipe(Effect.orDie)

      yield* registerPermissionHook(ctx, config)
      yield* registerContextHook(ctx, config)
      yield* registerMemoryTools(ctx, config)
      yield* registerDreamCommand(ctx)
    }),
})

export default plugin
