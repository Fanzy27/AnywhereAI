# Core Features Overview

AnywhereAI is built around a single purpose: **all-in-one assistance for both your work and your daily life, reducing cognitive overhead without sacrificing human control.**

Its interface follows three calm-software principles (*Alabaster Atelier*):

1. **Quiet by default** — Only truly blocking decisions interrupt you. Low-priority updates settle quietly in the background.
2. **Always visible, always reversible** — You can always see what every agent is doing, which device it is running on, and undo any AI document change in one click.
3. **One clear question per screen** — Every workspace view answers one job cleanly, with progressive disclosure instead of visual clutter.

---

## 1. Today Workbench (`Home`)

Your daily command center unifies work and life on a single calm page:

- **Today's Schedule**: Confirmed human events alongside AI-extracted entries (marked with a subtle purple AI emblem) and a terracotta `NOW` timeline indicator.
- **Actionable To-dos**: Markdown-backed tasks with due dates, priorities, linked project notes, acceptance criteria, and a one-click **`▶ Start`** launcher that opens a live agent session on the right computer with full task context.
- **Needs You & Active Agents**: A single top pill surfaces blocking items requiring your approval, paired with live status of your Super Agent, server bots, and device CLI agents — each with an immediate **Stop** button.
- **Weekly Digest & Recently Settled**: Summarizes what AI settled for you across projects, people, and journals this week (each entry has an instant **Undo** button) and alerts you if any information source goes silent.
- **Document-Driven Layout**: Your entire Home layout is itself a validated Markdown file (`system/home` for desktop, `system/home.mobile` for phones). Customize it by asking your Super Agent (`/customize-docs`) rather than fighting drag-and-drop grid builders.

---

## 2. Super Agent (`Chief`) & Multi-Device Chat

Stop juggling scattered terminal tabs, web chats, and disconnected bots across laptops, desktops, and remote servers:

- **One Orchestrator Across Everything**: Tell **Chief** a goal (*"Reviewer 2 wants a small-scale cross experiment — have Claude Code on my Mac run it and log the result in Paper-A"*). Chief reads your project documents, dispatches the right CLI agent on the right device with explicit done-criteria, monitors progress, and only pings you when a real decision or approval is needed.
- **Clear Provenance**: Messages dispatched by Chief into another agent's session are visually marked (`Chief →`), and every device action prints a concrete receipt (`On My MacBook Pro: Edited 2 files`).
- **Non-Interruptive Queue & Steer**: Send follow-up instructions while an agent is mid-turn — queue them to run after the current turn, edit/withdraw queued messages, or steer immediately without losing work.
- **Native Slash Commands, Modes & Models**: Every agent dynamically advertises its native slash commands (`/`), models, reasoning effort levels, and unified permission/plan modes (`read-only`, `workspace-write`, `danger-full-access`, `plan`) through one clean picker.
- **Right-Side Inspector Workbench**: Inspect live workspace files, git diffs, nested subagent runs, interactive PTY terminals, and an embedded browser right beside the conversation.
- **Project Grouping & Managed Project Bots**: Group related sessions under a project, inspect progress in `ProjectInspector`, and assign dedicated Project Bots that isolate internal sub-session chatter from your main timeline.

---

## 3. Calm Human-in-the-Loop Inbox

Every item that needs your attention — across all devices, agents, and incoming messages — lands in one structured Inbox with a clear progress bar (`0 of 7 handled`):

- **Four Clear Card Types**:
  - **Blocking Confirmations**: Device commands, GPU scripts, or irreversible actions waiting on your approval before running (with optional reply instructions passed back natively to Claude/Codex!).
  - **Proposals**: Multi-step plans extracted from emails, chats, or meetings showing *who runs it*, *what it edits*, *whether it sends anything externally*, and *whether it is reversible*.
  - **Document Suggestions**: Exact inline diffs against your Markdown notes before applying.
  - **Questions & Schedule Conflicts**: Quick option chips when an agent is genuinely unsure (e.g., which project a message belongs to, or resolving overlapping meetings).
- **Safe Batch Triage & Keyboard Speed**: Click **Select all low-risk** to approve safe todos and append-only notes in one gesture with reverse-order **Undo**, or fly through your queue with `j` / `k` / `x` / `a` / `Enter` / `Esc`.
- **Hard Guardrails on External Side Effects**: Outgoing emails, deletions, financial actions, and foreground device control are always flagged as external and never auto-approved.

---

## 4. Validated Markdown Vault (`Docs`)

Your personal memory and knowledge base belongs to you in plain, portable Markdown:

- **Obsidian-Style Knowledge Graph, Built In**: Organize Journals (`journal/YYYY/MM/YYYY-MM-DD`), hierarchical Projects (up to 3 levels of sub-projects), People, Research papers, Areas, and `AGENTS.md` guides in a crisp Feishu-style folder tree with `[[wikilinks]]`, backlinks, and live outline.
- **LiveDoc Inline Editing**: Click any heading, paragraph, list, table, code block, or checkbox to edit in place with 800 ms debounced save and line-level 3-way auto-merge when agents edit concurrently. Machine metadata comments (`<!-- todo/event -->`) stay safely hidden and preserved.
- **5-Layer Validation & Structured Feedback**: Agents never corrupt your structured documents. Every write passes through Core's `commit()` validator, returning exact error codes and fixes on invalid edits, recording atomic changesets with one-click Undo.
- **Hybrid Search & Obsidian Migration**: Combine semantic vector search (`pgvector`) with full-text CJK/English keyword search, or import an existing Obsidian vault (`.zip` or folder) with atomic preview and undo.

See [Markdown Vault & Starter Packs](documents.md) for full details.

---

## 5. Unified Calendar & Two-Way Sync

- **Work + Life in One Timeline**: Month, Week, Day, and Mobile 3-day views backed directly by monthly Markdown files (`calendar/YYYY-MM.md`).
- **Pending AI Events & Conflict Detection**: Events extracted from SMS, email, or chat appear with a subtle dashed border (`To confirm`) and automatically flag overlaps against existing meetings.
- **Two-Way External Sync**: Sync with **Feishu / Lark Calendar v4**, **CalDAV** (ETag / `If-Match` optimistic locking with conflict cards), and **ICS subscriptions** (`304 Not Modified` polling + RRULE expansion).

---

## 6. Always-On Information Sources

Turn passive chat noise into structured clarity without copy-pasting:

- **24/7 Cloud Connectors**: Gmail & Outlook (OAuth2 PKCE, strictly read-only), universal IMAP presets, Feishu / Lark, Slack, Discord, Telegram, and WeChat ClawBot (QR login).
- **Universal Open Ingest & Bridges**: Zero-dependency CLI bridges (`folder-bridge`, `source-feed`), open HTTP push (`POST /api/v1/ingest/push`) for any external tool or script (e.g. WeFlow, DingTalk, iMessage, webhooks), and manual file imports.
- **Read-Only Monitor Bot**: Windows incoming messages (10 min silence / 50 messages) in isolated worker sessions, reads your Vault strictly read-only, extracts tasks/notes/events, and escalates complex work to Chief.

See [Information Sources & Monitoring](sources.md) for the complete platform matrix.

---

## 7. Global Command Palette & Mobile Companion

- **`⌘K` / `Ctrl+K` Everywhere**: Jump to any page, document, session, task, or quick action (`New chat`, `Quick capture`, `Today's journal`, `Sync calendars`, `Switch theme`, `Stop all agents`) with full CJK IME protection.
- **True Multi-Platform Continuity**: Desktop (Electron with tray, Dock badge & global `⌘⇧Space` quick capture), Mobile (Capacitor iOS/Android with frosted floating pill navigation, edge swipe back, native QR pairing & local scheduled reminders), and Web/PWA (VAPID Web Push + offline cache).
