---
name: memory
description: Task memory in the current working folder (.agent-memory/<slug>.txt, one log per task, no history) plus a small LESSONS.md for things the user explicitly asked to remember. Three modes. TRACK mode - use ONLY when issues arise or tasks grow complex (an approach fails twice, debugging loops/thrashing, long multi-phase work risking compaction, jobs with many files, or continuing an existing task log); DO NOT invoke for short, clear tasks. REMEMBER mode - use whenever the user explicitly asks to memorize or keep something ("remember", "memorize", "don't forget", "keep in mind", "note this down", "save this for later", "from now on ...", "merk dir", "merke dir", "vergiss nicht") or asks to forget it or to recall what was saved. INSTALL mode - use when the user asks to set up, add, install, upgrade or repair the memory system for an AI tool (pi, Claude Code, Codex, Gemini CLI, Aider, Cursor, Cline, Windsurf, Copilot, ...); it writes the operating rules into that tool's instruction file.
---

# Memory

Working memory for the current task, not an archive. Intended for agents running on **local AI models**, to alleviate their weaknesses: small context windows, frequent compaction, lossy summaries and repeated failed attempts.

| What | Where | Lifetime |
|---|---|---|
| Task log | `.agent-memory/<short-slug>.txt` in the folder the agent was started in | Until a log for a different task is created |
| Standing notes | `LESSONS.md` in the notes folder named in the instruction file | Until the user says forget it |

Principles:
- **The start folder is the environment.** Always use its `.agent-memory/`, even when the work happens in a subfolder.
- **One file per task, no shared pointer file.** Agents can work in parallel in one folder. Never edit a log that another agent is using.
- **Lessons belong to the task.** They stop you from hitting the same problem twice in this job and disappear with it.

---

## TRACK mode (on-demand task logging)

**Do NOT use this mode for short, clear, single-turn tasks.** Activate it only when one of these triggers fires:
1. **Repeated failure / thrashing:** an approach fails **twice** with the same or similar error, before attempting a 3rd fix.
2. **Long / compaction-risk work:** multi-phase work, long background jobs, many files, or right after a compaction if you have no log yet.
3. **Continuing earlier work:** the user refers to an earlier task, or an existing log matches the request.

### 1. Continue or start new
Look at the logs in `.agent-memory/` (pi lists them at the start of a session under "[Task memory]").
- **Same task, or very similar** (same deliverable, same project, or a follow-up to it): read that log and keep using the same file. If it is `DONE`, set `Status` back to `in progress` and update the goal. Do not redo anything under `Tried` or `Facts` unless something changed.
- **Different task:** create a new file with the `write` tool. Do not reuse the old file and do not copy its content.
- A log marked as in use by another agent: leave it alone and create your own.

### 2. Cleanup when starting new
- **pi:** automatic. Creating a log removes the finished logs of the folder and those untouched for 14 days. The last removed one stays as `.agent-memory/.previous.txt`. Do not delete anything yourself.
- **Other tools:** after creating your log, delete logs in `.agent-memory/` whose `Status` is `DONE`. Leave all others. If it is missing, create `.agent-memory/.gitignore` containing `*`.

### 3. While working
- Before any new experiment, check `Tried` and `Lessons`. After each experiment (success or failure), add one line to `Tried` and update `Status` and `Next`.
- Also update the log before long-running steps, on significant discoveries, and when blocked. After a compaction only what is in the log is certain.
- Keep it under ~100 lines (file checklists may be longer); condense finished parts instead of truncating.

### 4. Finishing
Verify against `Goal`, set `Status: DONE` with a one-line result, and leave the file there. Do not copy lessons into `LESSONS.md`. If something is worth keeping for good, mention it in the final report and let the user decide.

### Log template
Keep `Goal:` and `Status:` as single lines near the top, with exactly one `Status:` line in the file.
```
# <task>
Goal: <one line: what "done" looks like, including how to verify it>
Status: <in progress / BLOCKED: <reason> / DONE: <result>>
Request: <the user's request, word for word>
Facts (verified, with how): - ...
Lessons (pitfalls and working commands for this task): - ...
Tried (one line each: what -> result, and why it failed): - ...
Stuck: <current blocker + the 3 different things you will try, in order>
Next: <the single next action>
```

---

## REMEMBER mode (runtime)

Trigger: the user's message explicitly asks to memorize something, to forget something, or to recall what is saved. Do this in addition to the normal always-on rules in the instruction file, and do it right away, before continuing the task.

### Remember
1. **Pick the store.**
   - Tied to the current task (a fact, decision, path or constraint that only matters for this job) -> the task log under `Facts`. No log yet: create one from the log template above.
   - General and lasting (a user preference or rule, a command, path or pitfall the user wants kept) -> `LESSONS.md`. Put user preferences under a `## Preferences` heading and other items under the existing heading that fits best, or `## General` if none fits. Create a heading only when it is missing.
   - When unsure, use `LESSONS.md`. Do not ask the user which store.
2. **Read the target file first.** If an equivalent line exists, update it instead of adding one. If the new item contradicts an old line, replace the old line.
3. **Write one short, concrete line** with the date: `- <what to remember> (YYYY-MM-DD)`. Keep the user's meaning; strip chatter. Nothing task-specific goes into `LESSONS.md`.
4. **Keep the caps.** `LESSONS.md` should stay under 60 lines. If the write would exceed them, merge or remove outdated lines first. Never drop a line the user explicitly asked to remember unless a newer one contradicts it.
5. **Never store secrets** (passwords, API keys, tokens, private keys). If asked, say you did not store it and, if useful, store only where it lives (for example "API key is in env var X").
6. **Confirm in one line**: what was saved and where, e.g. `Saved to LESSONS.md > Preferences: <line>`.

### Forget
Find the matching line in `LESSONS.md` and your task log, delete it, and confirm in one line. If several lines match, delete only the clear match and list the others.

### Recall
For "what did I ask you to remember" or "what do you know about X": read `LESSONS.md` and your task log, and answer from them. Do not answer from chat memory alone.

---

## INSTALL mode (setup and upgrade)

### Inputs (find out, do not ask unless truly unknown)
1. **Target tool**: the AI to set up. Default: the tool you are running in. If the user names another, set up that one.
2. **Notes folder** (for `LESSONS.md` only; task logs always go to `.agent-memory/` in the working folder): default `%USERPROFILE%\agent-memory\` (native Windows) or `~/agent-memory/` elsewhere. These are home-folder placeholders, never a hard-coded user name. Resolve the placeholder on the machine you run on (`$HOME` / `$env:USERPROFILE`) and render the resulting absolute path into the rules, because file tools do not reliably expand `~` or `%USERPROFILE%`. Never copy a resolved path from another machine or another user's rules file. Reuse it if it exists; use another path only if the user names one. The path must be valid on the machine the tool actually runs on: a `C:\...` path is only valid on native Windows, never under Linux or WSL (there, use the WSL home or `/mnt/c/...`), and a `/home/...` path is never valid on native Windows. Check the parent folder exists (`test -d` / `Test-Path`). If a path you were given (by the user, a rules file, or an old instruction file) does not exist on this machine, treat it as wrong: do not install it, use the default and say so in the report.
   All tools on one machine share one folder. If another tool's instruction file already has a rules block, read its `folder:` line and reuse that path.
3. **Autonomy**: the template makes the agent work without asking questions, except for the "Hard stop" section (irreversible or external actions are never done unattended; they are written to "Next" as `BLOCKED: needs approval`). If the user wants an interactive agent, delete the line starting "Work autonomously" and the "Do not ask the user" phrases in the copy you install; keep the Hard stop section.

### Steps
1. **Notes folder.** Create it if missing. Create `LESSONS.md` only if missing, containing `# Lessons`, `## Preferences` and `## General`. Never truncate or rewrite an existing one. Older versions of this skill kept `CURRENT.md` and a `tasks/` folder there: they are no longer used, leave them alone and mention them in the report.
2. **Find the target's instruction file** (see table). If the tool's location is not in the table or you are unsure, check its docs or ask the user for the path. Prefer the user-level (global) file over a project file unless the user asks for project scope.
3. **Render the rules.** Read `rules-template.md`. Replace `{{MEMORY_DIR}}` with the absolute notes folder path. Always render from `rules-template.md`, never from another copy of the rules.
   **External rules file** (the user points at a file with memory rules, e.g. on a Desktop or share): never install it verbatim. Its paths belong to the machine it was written on, and its wording may be older or newer than the template. Compare it with `rules-template.md`, merge any real improvements into `rules-template.md` itself (keeping `{{MEMORY_DIR}}` as a placeholder and the BEGIN/END markers and the `# Operating rules (apply to every task)` heading), list the differences you took or left, then render and install from the template. Copy the merged template into every tool's `memory/` skill folder so they stay identical.
4. **Install without ever duplicating.** The template is wrapped in `<!-- BEGIN agent-memory rules ... -->` and `<!-- END agent-memory rules -->` markers. Read the whole instruction file and look for an existing copy, in this order:
   - **Marked block(s):** count the BEGIN markers. One: replace it (BEGIN to END inclusive) with the new block. More than one: keep a single block in the place of the first, delete the others, and say so.
   - **Unmarked copy:** no markers, but the file already contains this setup, recognizable by the heading `# Operating rules (apply to every task)` or by `LESSONS.md` together with task logs and a "Log template" section. Replace that whole section (from its heading to the end of the "Finishing" part, or to the next unrelated top-level heading) with the new marked block. Do not append a second copy. Keep every line outside that section.
   - **Different memory rules** (the file has its own, non-matching memory or logging instructions): do not merge silently. Tell the user what you found and ask whether to replace it or keep it.
   - **File missing:** create it with the rendered block.
   - **None of the above:** append the block after a blank line and leave all other content untouched.
   A tool that needs a different file format (for example Cursor `.mdc` needs frontmatter) gets the same block wrapped in that format. The same rule applies: replace, never add a second copy.
5. **Install the skill once, and remove the old one.** In the target tool's skills folder, put this skill at `memory/`, overwriting an existing `memory/` folder (never `memory-2`). Then delete the old `setup-memory/` folder in that same skills folder if it exists, because this skill replaces it. Delete only a folder named exactly `setup-memory` that contains a `SKILL.md` whose frontmatter says `name: setup-memory`; leave anything else alone. Skip this step for tools without a skills folder, since the rules block already carries the remember behavior.
   **pi only:** copy `pi-extension/agent-memory.js` from this skill to `~/.pi/agent/extensions/agent-memory.js` and tell the user to run `/reload`.
6. **Verify (mechanically, do not just eyeball).** Read the instruction file back and check all of these; fix any failure before reporting:
   - Exactly one BEGIN marker, exactly one END marker, exactly one `# Operating rules (apply to every task)` heading, exactly one `## Hard stop: irreversible or external actions` heading, no unreplaced `{{...}}`.
   - The text from BEGIN to END inclusive is identical to the rendered template (render it again and compare, e.g. with `diff`). Any difference means the block was edited or came from another source: reinstall it from the template.
   - The path in the `Standing notes (folder: ...)` line exists as a directory on this machine (`test -d` / `Test-Path`), contains `LESSONS.md`, and uses this OS's style (no `C:\` under Linux/WSL).
   - pi only: `~/.pi/agent/extensions/agent-memory.js` exists and is identical to the copy in this skill (automatic cleanup, log list, log after compaction). Without it, follow the "Other tools" line under TRACK mode, Cleanup.
   - If other tools on this machine already have the block, their `folder:` line is the same path.
   - `memory/` exists in the tool's skills folder and is identical to this skill (`diff -r`), and `setup-memory/` does not exist. If the tool can be run non-interactively, ask it where its memory files live and to name its skills; say so if it cannot be run.
7. **Report** in a few lines: notes folder, instruction file written, whether `LESSONS.md` was new or existing, whether the old skill was removed, and any conflict you left alone.

### Where each tool reads instructions

| Tool | User-level file | Project-level file |
|---|---|---|
| pi | `~/.pi/agent/AGENTS.md` | `AGENTS.md` |
| Claude Code | `~/.claude/CLAUDE.md` | `CLAUDE.md` |
| Codex CLI | `~/.codex/AGENTS.md` | `AGENTS.md` |
| Gemini CLI | `~/.gemini/GEMINI.md` | `GEMINI.md` |
| Aider | none: add `read: [<file>]` in `.aider.conf.yml` pointing at a `CONVENTIONS.md` that holds the block | `CONVENTIONS.md` |
| Cline | none | `.clinerules` |
| Cursor | none | `.cursor/rules/agent-memory.mdc` (frontmatter `alwaysApply: true`) |
| Windsurf | global rules in its settings | `.windsurfrules` |
| GitHub Copilot | none | `.github/copilot-instructions.md` |

These locations are from memory and tools change them. If a path does not exist or the tool has a different convention, check its documentation instead of guessing.

### Notes
- Task logs live in the working folder, so a tool sandboxed to it can use them. The notes folder must be reachable too; if it is not, say so and install without it.
- The block is meant for long, unattended runs. Keep the caps from the rules.
- A hand-edited block is overwritten on the next install (the verify step requires it to match the template). Put lasting changes into `rules-template.md` and re-run INSTALL for every tool, instead of editing one tool's block.
- To remove the setup from a tool, delete the text between the markers (inclusive) and the `memory/` skill folder. Leave the notes folder and any `.agent-memory/` folders alone unless the user asks.
