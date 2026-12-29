# Agent Memory Skill

**Working memory for coding agents that run on local AI models.** One short log per task, stored in the folder you start the agent in.

This skill is made for local models (llama.cpp, llama-swap, Ollama, LM Studio, ...) and is meant to alleviate their typical weaknesses:

| Weakness of local models | What the skill does about it |
|---|---|
| Small context window (e.g. 64k on a consumer GPU), so long tasks are compacted often | Keeps goal, facts and failed attempts in a file outside the context |
| Summaries written by a small model lose details | Puts the log back in front of the model after each compaction (pi extension) |
| Compaction summaries that keep growing until the context is full again right after compacting | Writes details to a history file and keeps only a small index in context (pi extension) |
| Repeating an approach that already failed | `Tried` and `Lessons` in the log, plus a rule to change the method after two failures |
| Forgetting to use its own memory | Listing, reminding and cleanup are done in code, not by the model (pi extension) |

Large hosted models with long context windows need this much less. The skill also works with other agents (**Claude Code**, **Gemini CLI / Antigravity**, **Codex**, **Cursor**, **Aider**, ...), but local AI is what it is designed for. It reduces these weaknesses; it does not remove them.

It addresses two problems:
1. **Context compaction loss**: long sessions get summarized, and details such as "tried X with Y, it failed because of Z" disappear. The log keeps them.
2. **Picking up a task later**: the log stays after the task is finished, so a new session can continue it.

It is deliberately **not an archive**. Starting a different task removes the finished logs.

---

## Architecture

| What | Where | Lifetime |
|---|---|---|
| Task log (`Goal`, `Status`, `Request`, `Facts`, `Lessons`, `Tried`, `Stuck`, `Next`) | `.agent-memory/<slug>.txt` in the start folder | Until a log for a different task is created |
| History (pi, written automatically) | `.agent-memory/history-<session>.txt` in the start folder | Removed after 14 days without a change, when a new log is created |
| `LESSONS.md`: only what you explicitly ask the agent to remember | `LESSONS.md` in the start folder | Until you say "forget" |

- **The start folder is the environment.** Each folder has its own task memory and its own notes. Nothing is stored centrally.
- **Parallel agents** can share a folder: one file per task and no shared pointer file.
- **Lessons belong to the task** and disappear with it.

### pi extensions

Models often forget to use their memory, so for pi the housekeeping is done in code by [`pi-extension/agent-memory.js`](pi-extension/agent-memory.js):
- lists the folder's logs at the first prompt, so the model can continue a similar task
- attaches the session's log after every compaction, or asks for one if there is none
- removes finished logs when a new one is created, and any log untouched for 14 days; keeps the last removed one as `.agent-memory/.previous.txt`
- never removes a log that another running pi is using
- keeps `.agent-memory/` out of git

[`pi-extension/history-index.js`](pi-extension/history-index.js) replaces pi's compaction summary (it needs `agent-memory.js` next to it):
- **Why:** pi asks the model to copy the previous summary and add to it. In one long run on a 64k model the summary grew from 6,000 to 41,000 characters, and the context was over the compaction threshold again almost immediately.
- At each compaction the model describes only the new messages. Code appends the details to the history file.
- Context keeps your request word for word, a short state with enforced size limits, and an index of the history with line numbers. The model looks up the rest with `grep`.
- With OpenAI-compatible APIs (llama.cpp, llama-swap, Ollama, ...), thinking from before the last compaction is dropped from the context.
- If it fails twice, pi's own compaction runs.
- **Tested** with pi 1.12.0 and a local 35B model: replaying that run, 11 of 11 compactions succeeded and the summary leveled off at about 6,000 characters. On a copy of the session, the model found early details in the file. Not yet proven in a long live run; feedback is welcome.
- The history file contains parts of your conversation in plain text, including your messages. It is kept out of git, like the logs.

Without the extensions, the rules tell the agent to do the cleanup itself.

---

## Supported Tools & Instruction Files

| Tool | Global / User-Level File | Project-Level File |
|---|---|---|
| **pi** | `~/.pi/agent/AGENTS.md` | `AGENTS.md` |
| **Claude Code** | `~/.claude/CLAUDE.md` | `CLAUDE.md` |
| **Gemini CLI / Antigravity** | `~/.gemini/GEMINI.md` | `GEMINI.md` |
| **Codex CLI** | `~/.codex/AGENTS.md` | `AGENTS.md` |
| **Cursor** | *N/A* | `.cursor/rules/agent-memory.mdc` |
| **Cline** | *N/A* | `.clinerules` |
| **Windsurf** | Global rules in settings | `.windsurfrules` |
| **Aider** | Added via `.aider.conf.yml` | `CONVENTIONS.md` |
| **GitHub Copilot** | *N/A* | `.github/copilot-instructions.md` |

---

## Installation

### Automatic (Prompt an Agent)
Copy this skill directory into your agent's skills directory (e.g. `~/.pi/agent/skills/memory/`, `~/.claude/skills/memory/`, or `~/.gemini/config/skills/memory/`), then ask your agent:

> *"Install the memory skill for yourself."*

The agent reads `SKILL.md`, identifies its environment and puts the rules from `rules-template.md` into its instruction file without duplicate entries. For pi it also installs the extensions.

### Manual Setup
1. Paste the block from `rules-template.md` into your agent's instructions file (e.g., `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`).
2. pi only: copy `pi-extension/agent-memory.js` and `pi-extension/history-index.js` to `~/.pi/agent/extensions/` and run `/reload`.

`LESSONS.md` is created in the start folder the first time you ask the agent to remember something. Unlike `.agent-memory/`, it is not kept out of git automatically; add it to `.gitignore` if your notes are private.

### Only for one folder (pi)
To have the skill in one folder only, put it in `<folder>/.pi/skills/memory/` instead of `~/.pi/agent/skills/memory/`. pi asks you to trust the folder and loads the skill only when started in exactly that folder. The rules and the extensions stay in `~/.pi/agent/`; in folders without the skill, the rules tell the agent to keep the log by hand.

### Upgrading from the old layout
Earlier versions kept `LESSONS.md`, `CURRENT.md` and `tasks/` in `~/agent-memory/`. That folder is no longer used. Reinstall the skill, move `LESSONS.md` to the folder you start the agent in, and delete the rest yourself when you no longer need it.

---

## Runtime Usage

Once installed, short and clear tasks run without any memory-file overhead. Task logging (**TRACK mode**) activates automatically on demand when:
- An approach fails **twice** with the same or similar error
- A task is long/multi-phase or risks context compaction
- You continue a task that already has a log

You can also explicitly trigger memory operations (**REMEMBER mode**):

- **Remember**: *"Remember that on this system ffmpeg needs -c:a copy for mp4 remuxing"*
- **Recall**: *"What did I ask you to remember?"* or *"What do you know about our database setup?"*
- **Forget**: *"Forget the rule about X"*

---

## Add-ons

Optional extras that build on the memory folder:

| Add-on | For | What it does |
|---|---|---|
| [pi compaction-optimizer](addons/pi-compaction-optimizer/) | **pi** | Uses finished task logs as compaction checkpoints, limits the summary when pi's own compaction runs, stops runaway loops of identical tool calls, and warns when different commands keep failing the same way. |

---

## Support

If this tool saved you some time, you can [buy me a coffee on Ko-fi](https://ko-fi.com/arthur9366) ☕

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/arthur9366)

## License

MIT License. See [LICENSE](LICENSE) for details.
