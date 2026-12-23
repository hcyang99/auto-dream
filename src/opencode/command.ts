/** Manual `/dream` command registration. */

import { Effect } from "effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { MANUAL_DREAM_PROMPT } from "./prompts.js"

export function appendPrompt(template: string, input: string): string {
  const value = input.trim()
  return [template, value].filter(Boolean).join("\n\n")
}

interface MentionRange {
  readonly start: number
  readonly end: number
}

interface Mentioned {
  readonly mention?: MentionRange
}

interface DreamPrompt extends Mentioned {
  readonly text: string
  readonly files?: readonly Mentioned[]
  readonly agents?: readonly Mentioned[]
  readonly skills?: readonly Mentioned[]
}

function shiftMention<T extends Mentioned>(item: T, offset: number): T {
  if (item.mention === undefined) return item
  return {
    ...item,
    mention: {
      ...item.mention,
      start: item.mention.start + offset,
      end: item.mention.end + offset,
    },
  }
}

export function prepareDreamPrompt<P extends DreamPrompt>(
  prompt: P,
  template: string = MANUAL_DREAM_PROMPT,
): P {
  const hasMentions = [prompt.files, prompt.agents, prompt.skills].some((items) =>
    items?.some((item) => item.mention !== undefined),
  )
  if (!hasMentions) return { ...prompt, text: appendPrompt(template, prompt.text) }

  const prefix = `${template}\n\n`
  const offset = prefix.length
  const shift = <T extends Mentioned>(items: readonly T[] | undefined) =>
    items?.map((item) => shiftMention(item, offset))
  return {
    ...prompt,
    text: `${prefix}${prompt.text}`,
    ...(prompt.files === undefined ? {} : { files: shift(prompt.files) }),
    ...(prompt.agents === undefined ? {} : { agents: shift(prompt.agents) }),
    ...(prompt.skills === undefined ? {} : { skills: shift(prompt.skills) }),
  }
}

export function registerDreamCommand(ctx: Context) {
  return ctx.command.transform((editor) => {
    editor.add({
      name: "dream",
      description: "Review notes and available context, save durable memory updates, and rebuild the index",
      execute: (input) => {
        const prepared = prepareDreamPrompt(input.prompt)
        return ctx.session
          .prompt({
            ...input.prompt,
            ...prepared,
            sessionID: input.sessionID,
            delivery: input.delivery,
          })
          .pipe(Effect.asVoid)
      },
    })
  })
}
