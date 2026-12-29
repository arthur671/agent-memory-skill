/**
 * Automatic Compaction & Milestone Context Optimizer for Pi
 * Add-on for agent-memory-skill: https://github.com/arthur671/agent-memory-skill
 *
 * Task logs live in `<cwd>/.agent-memory/` and are managed by agent-memory.js
 * next to this file. Only the log of the current session is used here, so
 * several agents can work in parallel (20.12.2026; before: ~/agent-memory/tasks).
 *
 * Implements zero-accuracy-degradation optimizations:
 * 1. Milestone Reset (`agent_before_settle`):
 *    When this session's task log is updated to
 *    `Status: DONE` during a run, automatically inserts a lightweight compaction
 *    checkpoint at the end of the run so the next task starts with a small
 *    context window instead of carrying tens of thousands of tokens and stale
 *    summaries from completed tasks.
 * 2. Lossless `<previous-summary>` Cleanup (`session_before_compact`):
 *    - Strips duplicate `<read-files>` / `<modified-files>` footers from
 *      `preparation.previousSummary` before LLM summarization (`compact()`
 *      re-appends them deterministically from `preparation.fileOps`).
 *    - If `previousSummary` has snowballed (>15k chars) and this session's
 *      unfinished task log was updated since the last compaction, replaces the bloated 30k+ char
 *      historical summary with the verified task log so the summarizer only
 *      needs to merge the latest turn history into the clean task checkpoint.
 * 3. Summarization Output Headroom (`before_provider_request`):
 *    Raises `max_tokens` to 16384 only for standalone compaction summarization
 *    calls, so thinking + summary tokens do not hit a lower normal-turn
 *    `max_tokens` cap and fail. Detected by pi's summarization system prompt.
 * 3b. Summary Length Limit (`before_provider_request`, same detection):
 *    Appends SUMMARY_LENGTH_LIMIT to the summarization prompt. Without it the
 *    summary grew to 39k chars, hit the 16384-token cap and every compaction was
 *    discarded. Replay test 04.12.2026: 3/3 finished, 8.6k-9.8k chars; long file
 *    lists were NOT always kept, so those belong in a task log.
 * 4. Repeat-Loop Guard (`tool_call` / `tool_result`):
 *    Motivation: a local model re-ran the same bash command 881 times over
 *    ~3.5h through 21 compactions, although each summary said the loop "MUST
 *    be broken". The compaction summary kept the loop alive instead of ending it.
 *    A call counts as a repeat only if tool + input AND output are identical,
 *    so re-running tests after an edit is never affected.
 *    - 2nd and 3rd identical result: a warning is appended to the tool result.
 *    - After 3 identical results, further identical calls are blocked.
 *    - 5th block since the last user message: blocks with `terminate` to stop
 *      the run and notifies the user.
 *    Counters reset on user input / session start, NOT on `agent_start`
 *    (auto-compaction starts new low-level runs and would wipe them).
 * 5. Same-Failure Guard (`tool_result`, added 29.12.2026):
 *    Motivation: 45 different test commands all died with exit code 137 because
 *    their own `pgrep -f` cleanup killed them. No two calls were identical, so
 *    guard 4 never reacted, and the model blamed low memory.
 *    - Counts equal failures (tool + error text, numbers ignored) within the
 *      last FAILURE_WINDOW calls, whatever the command was.
 *    - From the 3rd on, a warning is appended to the result. Nothing is blocked,
 *      because edit-and-retest loops can fail the same way for good reasons.
 *    - Silent exit code 1 is ignored (grep/diff without a match).
 */
import { createHash } from "node:crypto";
import { isDone, ownLog } from "./agent-memory.js";

const BLOATED_SUMMARY_CHARS = 15000;
const MIN_TOKENS_FOR_MILESTONE_RESET = 20000;
const SUMMARIZATION_MAX_TOKENS = 16384;
const SUMMARY_LENGTH_LIMIT = `LENGTH LIMIT (this overrides any instruction to preserve all existing information): the whole summary must be at most 12,000 characters, about 4,000 tokens. Merge and condense. Collapse finished work into short grouped bullets. Drop resolved errors, helper script names and finished details.
These rules matter more than brevity of the file list:
1. Copy every path and file name character for character from the input. Never retype from memory, translate, shorten or correct them.
2. List EVERY file that still needs action (move, delete, decide, identify) by its exact name, one per line, under Critical Context. No "etc.", no ranges, no "and similar". This includes duplicates and archives awaiting a decision.
3. Always keep: every user request, rules and approvals, and what is still open.
4. Never make "read a whole large file" a next step. Say which part to read, in small chunks.
Keep your reasoning brief.
`;
const REPEAT_WARN_AT = 2; // identical results before a warning is appended
const REPEAT_BLOCK_AT = 3; // identical results before further calls are blocked
const TERMINATE_AFTER_BLOCKS = 5; // blocks since last user input before stopping the run

const FAILURE_WARN_AT = 3; // equal failures within the window before a warning
const FAILURE_WINDOW = 15; // number of most recent tool calls looked at

function failureSignature(toolName, content) {
    const text = (Array.isArray(content) ? content : [])
        .map((c) => (c?.type === "text" ? c.text ?? "" : ""))
        .join("\n")
        .trim();
    const code = text.match(/Command exited with code (\d+)\s*$/)?.[1];
    const output = text.replace(/Command exited with code \d+\s*$/, "").replace("(no output)", "").trim();
    if (code === "1" && !output) return undefined;
    // The end of the output holds the error; numbers differ between attempts.
    const tail = output.slice(-300).replace(/\d+/g, "#").replace(/\s+/g, " ");
    return { key: `${toolName}|${code ?? "-"}|${tail}`, code };
}

function sameFailureWarning(count, code, input) {
    const command = String(input?.command ?? "");
    let hint = "";
    if (code === "137" || code === "143") {
        hint = /\b(pkill|pgrep|killall)\b/.test(command)
            ? ` Exit code ${code} means the command was killed. This command uses pkill/pgrep/killall: with -f it also ` +
              "matches your own shell, because the command text contains the search word. That is the likely cause, not low " +
              "memory, and a [x] bracket does not help if the word appears elsewhere in the command. Save the script to a " +
              "file first, run it in a separate command, and end child processes from inside the script."
            : ` Exit code ${code} means the command was killed. Find out what killed it before trying again; do not assume low memory.`;
    }
    return {
        type: "text",
        text:
            `\n[LOOP GUARD] ${count} of your recent calls failed in the same way, although the commands differed. ` +
            "Small variations will not fix this, and an earlier note about the cause or workaround is probably wrong. " +
            "Stop retrying: find the common cause with one minimal test, or take a different approach." +
            hint,
    };
}

function appendSummaryLimit(messages) {
    const user = [...messages].reverse().find((m) => m?.role === "user");
    if (!user) return;
    const addition = `\n\nAdditional focus: ${SUMMARY_LENGTH_LIMIT}`;
    if (typeof user.content === "string") {
        if (!user.content.includes(SUMMARY_LENGTH_LIMIT)) user.content += addition;
    } else if (Array.isArray(user.content)) {
        const last = [...user.content].reverse().find((c) => c?.type === "text");
        if (last && !last.text.includes(SUMMARY_LENGTH_LIMIT)) last.text += addition;
    }
}

function stableStringify(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
    return `{${Object.keys(value)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
        .join(",")}}`;
}

function toolCallSignature(toolName, input) {
    // Whitespace-insensitive so trivially reformatted repeats still match.
    return `${toolName}:${stableStringify(input ?? {}).replace(/\s+/g, " ")}`;
}

function toolResultHash(content, isError) {
    const text = Array.isArray(content)
        ? content.map((c) => (c?.type === "text" ? c.text ?? "" : `[${c?.type}]`)).join("\n")
        : String(content ?? "");
    return createHash("sha1").update(`${isError ? "E" : "O"}\n${text}`).digest("hex");
}

function stripAutoAppendedFileLists(summary) {
    if (typeof summary !== "string") return summary;
    return summary
        .replace(/\n*<read-files>\n[\s\S]*?<\/read-files>/g, "")
        .replace(/\n*<modified-files>\n[\s\S]*?<\/modified-files>/g, "")
        .trimEnd();
}

function buildTaskCheckpointSummary(taskLogs) {
    const taskBlocks = taskLogs
        .map((t) => `### Task Log (${t.path})\n${t.content}`)
        .join("\n\n");
    return [
        "## Goal",
        "Continue active task(s) using verified state persisted in the task log.",
        "",
        "## Constraints & Preferences",
        "- Follow operating rules in `AGENTS.md`.",
        "",
        "## Progress",
        "### Done",
        ...taskLogs.map((t) => `- [x] State checkpointed in \`${t.path}\``),
        "",
        "### In Progress",
        "- [ ] See task log below and incorporate new conversation messages.",
        "",
        "## Critical Context",
        taskBlocks,
        "",
        "## Next Steps",
        "1. If the task log is not DONE, continue from its Next. If it is DONE, wait for the next request.",
    ].join("\n");
}

export default function compactionOptimizerExtension(pi) {
    let runStartTime = Date.now();
    const resetTaskMtimes = new Map();

    pi.on("agent_start", () => {
        runStartTime = Date.now();
    });

    // 1. Automatic milestone reset when a task is marked Status: DONE
    pi.on("agent_before_settle", async (event, ctx) => {
        if (ctx.hasPendingMessages()) return undefined;

        const log = ownLog(ctx);
        if (!log || !isDone(log.content) || log.mtimeMs < runStartTime - 2000) return undefined;
        if (resetTaskMtimes.get(log.path) === log.mtimeMs) return undefined;
        const completed = [log];

        const usage = ctx.getContextUsage();
        const branch = ctx.sessionManager.getBranch();
        const hasExistingCompaction = branch.some((e) => e.type === "compaction");
        const currentTokens = usage?.tokens ?? 0;

        if (!hasExistingCompaction && currentTokens < MIN_TOKENS_FOR_MILESTONE_RESET) {
            return undefined;
        }

        for (const t of completed) {
            resetTaskMtimes.set(t.path, t.mtimeMs);
        }

        let firstKeptEntryId;
        for (let i = branch.length - 1; i >= 0; i--) {
            const entry = branch[i];
            if (entry.type === "message" && entry.message.role === "assistant") {
                firstKeptEntryId = entry.id;
                break;
            }
        }

        const summary = buildTaskCheckpointSummary(completed);
        return {
            entries: [
                {
                    type: "compaction",
                    summary,
                    firstKeptEntryId,
                    details: {
                        milestone: true, // history-index.js starts a new index here
                        readFiles: completed.map((t) => t.path),
                        modifiedFiles: completed.map((t) => t.path),
                    },
                },
            ],
        };
    });

    // 2. Lossless cleanup of previousSummary before compaction runs
    pi.on("session_before_compact", async (event, ctx) => {
        const prep = event?.preparation;
        if (!prep || typeof prep.previousSummary !== "string") return undefined;

        // Always strip auto-appended <read-files>/<modified-files> tags (re-added by compact())
        prep.previousSummary = stripAutoAppendedFileLists(prep.previousSummary);

        // If previousSummary has snowballed (>15k chars), use this session's task log as the
        // base instead, so the LLM does not re-copy 30k+ chars of stale history. Only if the
        // log is unfinished and newer than the last compaction: otherwise it lacks the state.
        if (prep.previousSummary.length > BLOATED_SUMMARY_CHARS) {
            const log = ownLog(ctx);
            const last = ctx.sessionManager.getBranch().findLast((e) => e.type === "compaction");
            if (log && !isDone(log.content) && last && log.mtimeMs > Date.parse(last.timestamp)) {
                prep.previousSummary = buildTaskCheckpointSummary([log]);
            }
        }
        return undefined;
    });

    // 3. Ensure standalone compaction summarization never aborts on the 12,288 normal-turn cap
    pi.on("before_provider_request", async (event) => {
        const payload = event?.payload;
        if (!payload || typeof payload !== "object" || !Array.isArray(payload.messages)) {
            return undefined;
        }
        const firstMsg = payload.messages[0];
        const sysText =
            typeof firstMsg?.content === "string"
                ? firstMsg.content
                : Array.isArray(firstMsg?.content)
                  ? firstMsg.content.map((c) => c?.text ?? "").join("")
                  : "";
        if (
            firstMsg?.role === "system" &&
            sysText.includes("You are a context summarization assistant")
        ) {
            appendSummaryLimit(payload.messages);
            if (typeof payload.max_tokens === "number" && payload.max_tokens < SUMMARIZATION_MAX_TOKENS) {
                payload.max_tokens = SUMMARIZATION_MAX_TOKENS;
            }
            if (
                typeof payload.max_completion_tokens === "number" &&
                payload.max_completion_tokens < SUMMARIZATION_MAX_TOKENS
            ) {
                payload.max_completion_tokens = SUMMARIZATION_MAX_TOKENS;
            }
        }
        return payload;
    });

    // 4. Repeat-loop guard: identical tool call + identical output, over and over
    // signature -> { lastHash, identicalRuns }
    const repeatStats = new Map();
    // toolCallId -> signature (input may be mutated by later handlers)
    const callSignatures = new Map();
    const blockedCallIds = new Set();
    let blocksSinceUserInput = 0;
    // failure signature (or undefined for a success) of the most recent calls
    const recentFailures = [];

    const resetRepeatGuard = () => {
        repeatStats.clear();
        callSignatures.clear();
        blockedCallIds.clear();
        blocksSinceUserInput = 0;
        recentFailures.length = 0;
    };
    pi.on("session_start", () => {
        resetRepeatGuard();
    });
    pi.on("input", () => {
        resetRepeatGuard();
        return undefined;
    });

    pi.on("tool_call", async (event, ctx) => {
        const sig = toolCallSignature(event.toolName, event.input);
        callSignatures.set(event.toolCallId, sig);
        const stats = repeatStats.get(sig);
        if (!stats || stats.identicalRuns < REPEAT_BLOCK_AT) return undefined;

        blocksSinceUserInput++;
        blockedCallIds.add(event.toolCallId);
        const terminate = blocksSinceUserInput >= TERMINATE_AFTER_BLOCKS;
        if (terminate && ctx?.hasUI) {
            ctx.ui.notify(
                `Loop guard stopped the run: ${blocksSinceUserInput} repeated tool calls blocked (same command, same output).`,
                "warning"
            );
        }
        return {
            block: true,
            terminate,
            reason:
                `LOOP GUARD: this exact ${event.toolName} call already returned identical output ` +
                `${stats.identicalRuns} times. Running it again cannot produce new information. ` +
                (terminate
                    ? "The run is being stopped. Report what you found so far, what is still unknown, and why you got stuck."
                    : "Do something different (another source, another approach), or stop and give the user your answer " +
                      "with what you know, including what you could not find."),
        };
    });

    pi.on("tool_result", async (event) => {
        const sig =
            callSignatures.get(event.toolCallId) ?? toolCallSignature(event.toolName, event.input);
        callSignatures.delete(event.toolCallId);
        // A blocked call's synthetic result must not reset the repeat counter.
        if (blockedCallIds.delete(event.toolCallId)) return undefined;

        // 5. Same failure from different commands
        const failure = event.isError ? failureSignature(event.toolName, event.content) : undefined;
        recentFailures.push(failure?.key);
        if (recentFailures.length > FAILURE_WINDOW) recentFailures.shift();
        const failureCount = failure ? recentFailures.filter((k) => k === failure.key).length : 0;
        const withNotice = (notice) => {
            const patch = { content: [...(Array.isArray(event.content) ? event.content : []), notice] };
            if (event.structuredContent !== undefined) patch.structuredContent = event.structuredContent;
            return patch;
        };

        const hash = toolResultHash(event.content, event.isError);
        const stats = repeatStats.get(sig);
        if (!stats || stats.lastHash !== hash) {
            repeatStats.set(sig, { lastHash: hash, identicalRuns: 1 });
        } else {
            stats.identicalRuns++;
        }
        const identicalRuns = repeatStats.get(sig).identicalRuns;
        if (identicalRuns < REPEAT_WARN_AT) {
            return failureCount >= FAILURE_WARN_AT
                ? withNotice(sameFailureWarning(failureCount, failure.code, event.input))
                : undefined;
        }

        return withNotice({
            type: "text",
            text:
                `\n[LOOP GUARD] You have now run this exact ${event.toolName} call ${identicalRuns} times ` +
                "with identical output. Do not run it again; it will be blocked. Change approach or answer the user.",
        });
    });
}
