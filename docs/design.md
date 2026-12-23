# Auto Dream: design and related work

[Back to the README](../README.md)

## Design choices

- **Version the notes with the code.** Shared memory lives in `.agents/memory/`. Commit useful changes with the code they describe so they can be reviewed, corrected, and reverted in the same workflow. A branch or worktree sees the notes in its checkout. SQLite indexes and child notes live in OpenCode’s data directory by default.
- **Scope private memory to the child session.** Two invocations of the same subagent can pursue different leads without sharing a writable notebook. A child can search its own notes and, in the same project and checkout, its root session’s published notes. A report can propose a durable lesson; the receiving parent decides whether to retain or forward it.
- **Index authored notes on demand.** `AGENTS.md` is a good home for standing instructions; memory is for discoveries that matter to particular tasks. Auto Dream indexes notes that a person or agent writes deliberately. Search returns a ranked list with YAML filenames and line numbers, so the agent can reread the source and check whether the note still applies.
- **Make the index disposable.** The YAML files are authoritative. The plugin validates them before publishing an index transactionally and keeps the last good compatible index if a rebuild fails. Indexing and searching use SQLite FTS5 inside OpenCode, with no embedding calls or separate service.
- **Make review part of the session.** `/dream` asks the current session to review notes and rebuild. A confirmed compaction or newly delivered child report adds guidance to a normal request. The plugin does not start a background consolidation agent, mine full transcripts, or commit memory changes.

## Why BM25?

Project notes often contain exact symbols, paths, commands, and error strings. Auto Dream preserves complete identifiers and adds their component terms for search. BM25 is a practical starting point for this small, deliberately written corpus. Dense retrieval can help when a query uses different vocabulary from the relevant note, but better retrieval scores don’t guarantee better coding outcomes.

| Research | Finding |
| --- | --- |
| [Wang et al., *Improving Code Localization with Repository Memory* (ICLR 2026), Table 4](https://arxiv.org/html/2510.01003v2) | In a Django ablation using repository history, BM25 reached 77.9% top-five file localization accuracy with whitespace tokenization and 79.7% with a code-aware tokenizer. The tested dense retriever, GritLM-7B, reached 73.6%. The direct dense comparison covers one repository. |
| [Sen et al., *Is Grep All You Need?* (2026), Table 1](https://arxiv.org/html/2605.15184v1) | On a 116-question LongMemEval subset, inline grep beat inline vector retrieval in all ten tested harness/model combinations. Results were mixed when agents read tool output from files. This was a conversational recall test and evaluated grep, not BM25. |
| [Tao et al., *Agentic-Grep* (2026), Tables 2–3](https://arxiv.org/html/2612.13150) | Dense search helped some localization metrics. In the study’s 500-task SWE-bench Verified repair comparison, BM25 resolved 59.0% of tasks and Qwen3 dense search resolved 58.2%. Higher localization scores did not translate into more solved issues in this setup. |
| [Galimzyanov et al., *Practical Code RAG at Scale* (JetBrains Research, 2025)](https://kairos.jetbrains.com/research/articles/practical-code-rag-at-scale) | BM25 was a strong choice for code-to-code retrieval, while some dense encoders ranked files better for bug reports written in natural language. The choice depends on what is being searched and how queries are written. |
| [Chen et al., *MemDev-Bench* (2026)](https://arxiv.org/abs/2610.27524) | Repository history helped some fine-grained edits and harmed some otherwise solvable tasks, especially when irrelevant history was included. This motivates giving agents small, inspectable notes they can assess against current code. |

These studies motivate a simple default. They don’t benchmark Auto Dream’s note collection or establish that embeddings never help. The operational benefit is concrete: search and rebuild need neither an embedding model nor a vector database.

## Comparison with coding-agent memory projects

The useful differences are where the durable record lives, what gets written to it, and how another session finds it.

| System | Durable record and recall | How Auto Dream differs |
| --- | --- | --- |
| [Claude Code auto memory](https://code.claude.com/docs/en/memory#storage-location) | Claude writes editable Markdown under `~/.claude/projects/<project>/memory/` by default, shared across worktrees. It loads a short `MEMORY.md` index and reads topics on demand. [Named subagents can keep persistent memory](https://code.claude.com/docs/en/sub-agents#enable-persistent-memory) at user, project, or local scope; project scope can be committed. | Shared notes live in the checkout by default. Private notes belong to a particular child session rather than a named subagent across runs. A child proposes shared updates in its report. |
| [Codex memories](https://learn.chatgpt.com/docs/customization/memories) | Eligible prior chats generate memory files and supporting evidence under `$CODEX_HOME` in the background. Codex recommends treating them as generated state and keeping team guidance in `AGENTS.md` or checked-in docs. | The checked-in YAML is the editable primary record. The search index is derived from those notes. |
| [GitHub Copilot Memory](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-memory) | Repository facts are shared with eligible collaborators through GitHub. Copilot checks their citations against the current branch before use; a fork doesn’t copy the stored facts. | Committed memory travels with branches, clones, and forks as ordinary files. Source references are optional pointers for the reader. |
| [Serena](https://oraios.github.io/serena/02-usage/045_memories.html) | Markdown in `.serena/memories/` is editable and can be committed with the project. The agent discovers notes through names and explicit `mem:` links; it can also use basic text search. | The same commit-and-review workflow, with ranked search over note content and per-child session notes and handoffs. |
| [Claude-Mem](https://github.com/thedotmack/claude-mem) | Hooks capture activity, an observer turns it into observations and summaries, and SQLite holds the durable record. [Search](https://docs.claude-mem.ai/architecture/search-architecture) combines FTS5 and local vectors when semantic search is enabled. | Agents write selected lessons directly as YAML, so the database can be discarded and rebuilt. Recall uses lexical ranking. |
| [gitmem](https://github.com/dev-boz/gitmem) | A cross-tool memory system with transcript capture, a Dream pipeline, and versioned Markdown in dedicated memory repositories. FTS5 is the default; semantic reranking is optional. | Shared notes are part of the code checkout and can change in the same commit. Review is integrated into the OpenCode session. |
| [Rekal](https://rekal.dev/) | Captures conversations and memory-note revisions at Git checkpoints. Sharing uses separate Rekal branches, and search runs against a local derived index. | The handoff is a proposed note in a child’s report. The shared record is a small set of authored notes on the same branch as the code. |

The combination is the point: **shared notes you can review in Git, private findings per child session, and local search over the notes you choose to keep.**
