# Markdown Vault, Starter Packs & Living Guides

In AnywhereAI, **plain Markdown files are the single source of truth** for your life and work — including your daily journal, projects, people, reading notes, to-dos, calendar events, and even your Home workbench layout. PostgreSQL and `pgvector` serve only as derived indexes for fast queries and instant multi-device sync.

---

## Why a Validated Markdown Vault?

Most AI assistants trap your memory inside opaque vector databases or fragile chat histories. Others give agents unchecked file write access that silently breaks your note formatting.

AnywhereAI takes the best of both worlds:
- **Human-readable & portable**: Every note, project, task, and schedule is clean Markdown you can read, search, back up, or export anytime.
- **Machine-validated `commit()` pipeline**: Every agent write passes through five layers of deterministic validation (frontmatter schema, path/sharding conventions, structured todo/event syntax, `AGENTS.md` guide receipts, and access boundaries).
- **Structured error feedback**: If an agent produces an invalid edit, Core rejects it and returns an exact `{ code, line, expected, fix }` response so the agent can self-correct rather than corrupt your vault.
- **Atomic changesets & one-click Undo**: Every turn of agent edits is grouped into a single auditable changeset with attribution (`Extractor · 35 min ago`) and instant rollback.

---

## Built-In Workspace Structure

| Directory | Purpose | Conventions |
| --- | --- | --- |
| `inbox/` | Loose tasks & unsorted captures | `inbox/tasks.md` collects standalone to-dos |
| `journal/` | Daily notes, weekly & monthly reviews | Automatically sharded by date (`journal/YYYY/MM/YYYY-MM-DD.md`) |
| `calendar/` | Monthly schedule source files | `calendar/YYYY-MM.md`, synced bidirectionally with Feishu / CalDAV / ICS |
| `projects/` | Projects & up to 3 levels of sub-projects | Owner doc `projects/<slug>.md` with child docs (`log`, `decisions`, sub-projects) |
| `people/` | Contacts, meeting context & follow-ups | Automatically refreshed with last-contact timestamps and backlinks |
| `research/` | Papers, literature notes & reading queue | BibTeX-style paper handles (`@smith2025trajectory`) |
| `areas/` | Long-term life & health areas | Personal zones (`health`, `finance`, etc.) |
| `system/` | Workbench layout (`system/home`), rules & guides | Read-only to autonomous extractors; edited only via explicit user approval |
| `sealed/` | Strictly private documents (`agent_access = 'none'`) | Invisible to all agents, global search, and weekly digests |

---

## LiveDoc Inline Editing & Concurrent Auto-Merge

AnywhereAI's **Docs** view renders Markdown as a clean, calm document canvas:

- **Click any block to edit**: Headings, paragraphs, lists, checkboxes, blockquotes, tables, and fenced code blocks edit inline with an 800 ms debounced save that preserves your cursor.
- **Hidden machine metadata**: Structured metadata comments (`<!-- todo ... -->`, `<!-- event ... -->`) stay hidden while you type and are safely preserved on save.
- **Line-level 3-way merge**: If an agent updates another section of the same file while you are editing, LiveDoc automatically merges non-overlapping hunks using Myers/LCS `merge3` and only opens a conflict dialog on exact overlapping lines.
- **Atomic move & wikilink rewrite**: Moving or renaming a document (`POST /api/v1/docs/move`) atomically rewrites `[[wikilinks]]` across the entire vault in one transaction with one-click Undo.

---

## Living `AGENTS.md` Guides & `/customize-docs`

Every governed directory can include an `AGENTS.md` file documenting its schema, tone, and rules (`AGENTS.md`, `system/AGENTS.md`, `calendar/AGENTS.md`, `projects/AGENTS.md`, `journal/AGENTS.md`, plus any custom folder guides).

- **Verified Read Receipts**: Whenever an agent reads a document, Core attaches the full ancestor `AGENTS.md` chain and records a hash receipt. Attempting to write without reading the latest guide returns `E_GUIDE_UNREAD`.
- **Natural-Language Customization**: Type `/customize-docs` in Chat with Chief (or click **Customize with Agent** in **Settings → Home**) to reshape your Home workbench cards, add new custom folders, or tailor templates — always previewed, validated, and reversible.

---

## Starter Packs

Bootstrap your workspace in one click with four bilingual Starter Packs (frozen read-only baselines built into `@anywhereai/docs/presets`):

| Pack ID | Best For | Included Modules |
| --- | --- | --- |
| `general` | Everyday work & personal life | Today schedule, to-dos, recent docs, Needs You, Quick Capture, `notes/`, `journal/` |
| `researcher` | Academic & R&D workflows | Deadlines, reading list, project progress, agent status, `research/`, `experiments/`, `projects/` |
| `developer` | Engineering & CLI agent fleets | Tasks, active agent runs, dev commands, projects, `dev/`, `projects/` |
| `student` | Coursework & exam prep | 3-day schedule, assignments, weekly deadlines, study stats, `courses/`, `journal/` |

Use `/restore-pack` or **Settings → Home → Switch starter pack** to preview exact file diffs before restoring or switching packs. Your personal notes are never deleted, and modified starter docs are preserved by default.

---

## Obsidian Migration & Hybrid Search

- **One-Click Obsidian Importer**: Import an existing Obsidian vault (`.zip` archive or directory up to 25 MiB) with folder-to-doc-type mapping, automatic isolation of `_private/` into `sealed/`, dry-run preview, and one-click atomic undo.
- **Hybrid Semantic + Keyword Search**: Combines `pgvector` embedding similarity with PostgreSQL full-text search (Reciprocal Rank Fusion) and optional `nodejieba` Chinese word segmentation, transparently surfacing the active search mode (`Semantic + Keyword`, `FTS`, or `Exact text match`) in the UI.
