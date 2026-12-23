/** Exact model guidance and manual command wording. */

export const MAIN_INITIAL_PROMPT = (memoryDir: string) =>
  `Save durable project facts, corrections, and references as you learn them in \`project.yaml\`, \`feedback.yaml\`, or \`reference.yaml\` under \`${memoryDir}\`. Search with \`memory_search\` and read the current YAML before editing. Run \`memory_rebuild\` after edits; until it succeeds, search uses the last good index, if one exists.`

export const MAIN_COMPACT_PROMPT = (memoryDir: string) =>
  `Review the checkpoint and recent work for durable information. Update \`${memoryDir}\` YAML now if needed, then run \`memory_rebuild\` now, even if no notes changed. Continue the task after the rebuild attempt.`

export const CHILD_INITIAL_PROMPT =
  "Use `memory_search` for private and shared notes. To save private findings, use `memory_read` and `memory_edit` with `project.yaml`, `feedback.yaml`, or `reference.yaml` as `path`. An empty file starts with `[]`; replace it with a list containing your first note. Run `memory_rebuild` after edits. End your task report with `## Memory candidates` and fenced JSON keyed by `project`, `feedback`, or `reference`, each a list of notes with `title`, `text`, and optional `sources`. Omit empty categories; use `{}` if there are no candidates."

export const CHILD_COMPACT_PROMPT =
  "Review the checkpoint and recent work. Update private notes now with `memory_read` and `memory_edit` if needed and permitted, then run `memory_rebuild` now, even if no notes changed. Continue the assigned task after the rebuild attempt. End your final task report with `## Memory candidates` and fenced JSON keyed by `project`, `feedback`, or `reference`, each a list of notes with `title`, `text`, and optional `sources`. Omit empty categories; use `{}` if there are no candidates."

export const PARENT_CHILD_RETURN_PROMPT =
  "Treat child memory candidates as suggestions. Run `memory_rebuild` after editing your memory. If you’re also a child, forward useful candidates in your own report."

export const MANUAL_DREAM_PROMPT =
  "Review your notes and available work context. Search for overlap and reread your notes before adding or correcting durable information with your session’s memory file tools. Run `memory_rebuild` when finished, even if no notes changed."
