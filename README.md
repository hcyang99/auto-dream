# Auto Dream for OpenCode V2

Keep what your coding agent learns alongside the code. Auto Dream is an OpenCode V2 plugin that saves project decisions, corrections, and references as editable YAML and makes them searchable with local BM25.

## Install

```sh
opencode plugin add github:hcyang99/auto-dream
```

For a project-only install, add the package to `plugins` in the project's `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:hcyang99/auto-dream"]
}
```

Open your project in OpenCode and run `/dream` to review what the current session has learned and build its search index. Starting from scratch? Ask OpenCode to remember one project-specific lesson. Review the resulting `.agents/memory/` changes in Git and commit the notes you want to keep.

## Why Auto Dream?

- **Memory you can review with the code.** Diff, correct, and revert shared notes in the same pull requests as the changes they describe.
- **Private notes for each subagent session.** Subagents can keep their own findings and suggest durable lessons in their reports. The parent decides which suggestions to keep.
- **Search built for project vocabulary.** Local SQLite FTS5/BM25 finds notes by terms such as file paths, symbols, and errors. Results point to the original YAML lines. There’s no embedding model or separate memory service to run.

```mermaid
flowchart LR
    Find["A subagent finds that replay can apply a batch twice"] --> Report["It suggests keeping the replay guard"]
    Report --> Keep["The parent adds the note"]
    Keep --> Review["You review it with the fix"]
```

Once committed, the note travels with the code. A later session can rebuild its index and find the note by searching for `replay`.

See [design notes, research, and related projects](docs/design.md) for why we chose this approach.

## Architecture

The YAML files are the source of truth; each session's SQLite index can be rebuilt from its notes. Main sessions in a checkout share the YAML. Subagents write to their own files and can also search their root session’s published index when they share the same project and checkout.

```mermaid
flowchart TB
    Main["Main session"] -->|edits| Shared["Shared YAML · .agents/memory/"]
    Shared -->|rebuild| MainIndex["Main session index"]
    ChildA["Child session A"] -->|edits| PrivateA["Private YAML A"]
    PrivateA -->|rebuild| IndexA["Child A index"]
    ChildB["Child session B"] -->|edits| PrivateB["Private YAML B"]
    PrivateB -->|rebuild| IndexB["Child B index"]
    MainIndex -.->|shared search| ChildA
    MainIndex -.->|shared search| ChildB
```

`/dream` asks the current session to review its notes and rebuild. Confirmed compaction and newly delivered child reports add reminders to normal model requests. The session chooses what to save, and a failed rebuild preserves the last good compatible index.

<details>
<summary>Configuration, tools, and development</summary>

### Configuration and compatibility

Auto Dream runs on the OpenCode V2 server and uses its bundled Bun runtime with SQLite FTS5. The SQLite index requires a local filesystem. The plugin was checked with OpenCode v2.4.4 and v2.6.7 using a live server and a mock OpenAI-compatible provider, including plugin load, main and child sessions, `/dream`, and search and rebuild. The v2.6.7 check also covered config reload.

For a local checkout of the plugin, run `bun install` there and use its absolute directory path as the `plugins` entry. See the [local configuration example](opencode.jsonc).

To override the storage location for child notes and indexes, set `dataDirectory` to an absolute path on the OpenCode server:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:hcyang99/auto-dream",
      "options": {
        "dataDirectory": "/absolute/path/to/auto-dream-data"
      }
    }
  ]
}
```

The default is `$XDG_DATA_HOME/opencode/auto-dream` (or `~/.local/share/opencode/auto-dream`) on macOS/Linux and `%LOCALAPPDATA%\opencode\auto-dream` on Windows.

### Memory files

Each of `project.yaml`, `feedback.yaml`, and `reference.yaml` is a YAML list. The filename determines the category; notes have no IDs or `type` field. An example for `feedback.yaml`:

```yaml
- title: Replays can encounter an already-applied batch
  text: |
    Use the existing idempotency guard when resuming an expired lease.
  sources:
    - src/worker/replay.ts
```

- Each item requires non-empty strings `title` and `text` and may have a `sources` list of non-empty strings. Other fields, duplicate or non-string keys, aliases, anchors, merges, and multiple YAML documents are rejected.
- Missing files count as empty lists. Main files aren’t seeded; child files are initialized as `[]` on first use of `memory_read`, `memory_edit`, or `memory_rebuild`.
- Unexpected entries fail rebuild. The legacy directories `backlog/`, `details/`, `knowledge/`, `pitfalls/`, `logs/`, and `schemas/` are ignored in main memory only.

### Storage layout

| Data | Path |
| --- | --- |
| Main YAML | `<checkout>/.agents/memory/{project,feedback,reference}.yaml` |
| Child YAML | `<dataDirectory>/worktrees/<checkout-key>/sessions/<child-session-id>/memory/{project,feedback,reference}.yaml` |
| SQLite index, one per session | `<dataDirectory>/worktrees/<checkout-key>/sessions/<session-id>/index.sqlite` |
| Rebuild error sidecar | `<index-path>.error.json` |

The checkout root is the Git top level of the session directory, or the session directory itself outside Git. `<checkout-key>` incorporates the OpenCode project ID and canonical checkout root. Nested children follow the parent chain to the root session for shared search.

### Tools and permissions

- `memory_search({ query, titlesOnly?, limit? })` searches published indexes and returns ranked titles, YAML locations, and optional snippets. The default limit is 10 and the maximum is 50 per scope. Results are grouped by scope for child sessions. Search checks permission on the source files and warns about missing, incompatible, or stale indexes for the caller’s own scope.
- `memory_rebuild()` validates the caller’s YAML and publishes that session’s index transactionally. It reuses a compatible index for an unchanged snapshot, rechecks source metadata before commit, and returns empty content on success. A failed rebuild records an error next to the index.
- `memory_read({ path, offset?, limit? })` and `memory_edit({ path, oldString, newString, replaceAll? })` are child-only wrappers around OpenCode’s file tools. They accept one of the three YAML basenames and fail if the corresponding host tool is unavailable. The edit alias runs the path-based permission hook, but name-only hooks for `edit` don’t run for the alias.

Main sessions use OpenCode’s ordinary file tools. For child sessions, Auto Dream adds file-tool denials for writes to shared notes and for direct access to the plugin data directory outside the child’s own notes. Existing OpenCode permissions still apply, including separate shell permissions.

### OpenCode integration

[`src/opencode/`](src/opencode/) handles session scope, tools, permissions, request guidance, and `/dream`. [`src/memory/`](src/memory/) validates YAML and manages snapshots, index rebuilds, and search without depending on the OpenCode plugin API.

The request hook adds guidance without starting a separate turn. It remembers which completed compaction checkpoints and child reports it has already handled. The `/dream` command submits a normal prompt in the current session and preserves attachments and `steer`/`queue` delivery. See the [prompt wording](src/opencode/prompts.ts).

### Development

```sh
bun install
bun run check
```

`bun run check` runs TypeScript type checking and the Bun test suite (`tests/memory.test.ts` and `tests/opencode.test.ts`).

</details>

## License

[MIT](LICENSE) © 2026 Haichao Yang
