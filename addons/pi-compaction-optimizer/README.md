# pi compaction-optimizer (add-on)

An extension for the [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) that connects pi's automatic context compaction to the agent-memory task logs, and stops runaway tool-call loops.

It is optional. The memory skill works without it; this add-on makes long pi sessions cheaper and more robust.

## What it does

| Hook | Effect |
|------|--------|
| `agent_before_settle` | **Milestone reset.** When this session's task log in `.agent-memory/` is set to `Status: DONE` during a run, inserts a compaction checkpoint built from that log. The next task starts with a small context instead of carrying the finished one. Only fires above 20k tokens of context or when a compaction already exists. |
| `session_before_compact` | **Summary cleanup.** Strips duplicated `<read-files>` / `<modified-files>` footers from the previous summary (pi re-appends them). If the previous summary has grown past 15k characters, replaces it with this session's task log, if that log is unfinished and newer than the last compaction. With `history-index.js` installed, this only matters when pi's own compaction runs as a fallback. |
| `before_provider_request` | **Summary limit and headroom.** Asks for at most 12,000 characters (models do not always comply; `history-index.js` is the reliable fix) and raises `max_tokens` to 16384 for compaction summarization calls only, so a thinking model has room for reasoning plus the summary. |
| `tool_call` + `tool_result` | **Repeat-loop guard.** Detects the same tool call with the same input returning the same output. The 2nd and 3rd repeats get a `[LOOP GUARD]` warning appended. After that, identical calls are blocked with an explanation, and the 5th block since your last message stops the run and shows a warning. |

### Why the loop guard

A local model once re-ran one identical bash command 881 times over about 3.5 hours. Automatic compaction ran 21 times in between, and every summary said the agent was stuck and "the loop MUST be broken". The model read that as history, not as an instruction, and ran the command again. A deterministic check in the harness catches this; a prompt does not.

The guard is output-aware: if the output changes (e.g. re-running tests after an edit), the counter resets, so normal work is not blocked. Counters reset when you send a message or start a session, not on every low-level agent run, because auto-compaction starts new runs.

## Install

1. Install the memory skill first (see the [main README](../../README.md)), including `agent-memory.js` in `~/.pi/agent/extensions/`. This add-on imports it and does not load without it.
2. Copy the extension into pi's global extensions folder:
   ```bash
   mkdir -p ~/.pi/agent/extensions
   cp compaction-optimizer.js ~/.pi/agent/extensions/
   ```
3. In a running pi session, type `/reload` (or restart pi).

Task logs are read from `.agent-memory/` in the folder pi was started in. Earlier versions used `~/agent-memory` and `$AGENT_MEMORY_DIR`; both are no longer used.

## Configuration

Constants at the top of `compaction-optimizer.js`:

| Constant | Default | Meaning |
|----------|---------|---------|
| `BLOATED_SUMMARY_CHARS` | 15000 | Previous-summary size above which it is replaced by the task log |
| `MIN_TOKENS_FOR_MILESTONE_RESET` | 20000 | Minimum context before a milestone reset fires |
| `SUMMARIZATION_MAX_TOKENS` | 16384 | `max_tokens` for summarization calls |
| `REPEAT_WARN_AT` | 2 | Identical results before a warning is appended |
| `REPEAT_BLOCK_AT` | 3 | Identical results before further identical calls are blocked |
| `TERMINATE_AFTER_BLOCKS` | 5 | Blocks since your last message before the run is stopped |

If the loop guard gets in the way of legitimate polling (e.g. waiting for a server to come up), raise `REPEAT_BLOCK_AT` or `TERMINATE_AFTER_BLOCKS`.

## Compatibility

- Used with pi 1.12.0 (ES module extension, plain JavaScript, no dependencies).
- The summarization detection matches pi's built-in system prompt text ("You are a context summarization assistant"). If a pi update changes it, that one hook silently stops applying; the others are unaffected.
- The loop guard has been verified with a mock `pi` object and by replaying a real 988-call session log (blocked at call 108, stopped at call 142). Feedback from live runs is welcome.

## Uninstall

Delete `~/.pi/agent/extensions/compaction-optimizer.js` and `/reload`. Your memory folder is not touched.
