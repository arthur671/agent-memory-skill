/**
 * Growing history on disk, small index in context (27.12.2026).
 *
 * Motivation: pi's compaction asks the model to copy the whole previous summary
 * and add to it. In a live run it grew from 6k to 41k characters, so context was
 * back at ~44k tokens right after a compaction and the next one was due at once.
 *
 * 1. `session_before_compact` replaces pi's summary. The model only describes the
 *    NEW messages. Code appends those notes to
 *    `<cwd>/.agent-memory/history-<session>.txt` and builds the summary from:
 *    the user's request word for word, a short state (size limits enforced here),
 *    and one index line per history entry with its line numbers.
 *    Whatever is cut to stay within the limits is written to the history file.
 *    If this fails twice, pi's own compaction runs as before.
 * 2. `context` drops the thinking of messages from before the last compaction. It
 *    was about 60% of the kept messages. The set is fixed until the next
 *    compaction, so the prompt cache stays valid.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { memoryDir } from "./agent-memory.js";

const MAX_OUTPUT_TOKENS = 8192;
const REQUEST_CHARS = 2500;
const INDEX_CHARS = 1600;
const TITLE_CHARS = 140;
const LAST_THINKING_CHARS = 4000;
const CHARS_PER_TOKEN = 2.6; // low on purpose: code and paths are token-heavy
// Section heading -> character limit in the summary
const STATE_SECTIONS = {
    "Rules": 600,
    "Current state": 800,
    "Open problems": 700,
    "Do not repeat": 900,
    "Key facts": 1100,
    "Next": 700,
};

const SYSTEM_PROMPT =
    "You write handover notes for an AI agent whose chat is about to be cleared. " +
    "Do not continue the conversation and do not answer questions in it. Output only the notes in the requested format.";

const FORMAT = `Write the notes in EXACTLY this format, with these headings:

## TITLE
<one line, at most ${TITLE_CHARS} characters: what the new messages were about and the result, with the words someone would search for>

## STATE
### Rules
<user rules and approvals that are NOT already in the request; "- none" if none>
### Current state
<what exists and works now, which files matter>
### Open problems
<what is still broken or unverified, with exact symptoms>
### Do not repeat
<approaches that failed, each with the reason in a few words>
### Key facts
<exact paths, commands and values needed all the time>
### Next
<the next one to three actions>

## HISTORY
<detailed notes on the NEW messages only: what was done, findings, causes, exact values, commands that worked, errors>

Rules:
- STATE describes the situation NOW. Update the previous state: remove what is solved or outdated, do not collect finished work there. Most important line first. Short "- " bullets, at most 6 per section, whole STATE under 4000 characters.
- HISTORY goes to a file the agent can search later. Put details there, under 6000 characters. Do not repeat older work.
- Copy paths, names and numbers character for character. Never state something as verified if the messages do not show it.`;

const textOf = (content) =>
    typeof content === "string" ? content : (content ?? []).filter((c) => c?.type === "text").map((c) => c.text).join("\n");
const oneLine = (text, max) => {
    const line = text.replace(/\s+/g, " ").trim();
    return line.length > max ? `${line.slice(0, max - 3)}...` : line;
};

/** Splits text at headings of the given level. */
function sections(text, level) {
    const result = {};
    const re = new RegExp(`^#{${level}}[ \\t]+(.+?)[ \\t]*$`, "gm");
    const heads = [...text.matchAll(re)];
    heads.forEach((h, i) => {
        const name = h[1].replace(/[*:]/g, "").trim().toLowerCase();
        result[name] ??= text.slice(h.index + h[0].length, heads[i + 1]?.index ?? text.length).trim();
    });
    return result;
}

export function parseNotes(text, truncated = false) {
    // Only these three headings split the answer: the notes may contain "## ..." themselves
    const at = (name, from) => {
        const m = new RegExp(`^##[ \\t]+\\**${name}\\**:?[ \\t]*$`, "im").exec(text.slice(from));
        return m && { start: from + m.index, end: from + m.index + m[0].length };
    };
    const title = at("TITLE", 0);
    const stateHead = title && at("STATE", title.end);
    const history = stateHead && at("HISTORY", stateHead.end);
    if (!history) return undefined;
    const top = {
        title: text.slice(title.end, stateHead.start).trim(),
        state: text.slice(stateHead.end, history.start).trim(),
        history: text.slice(history.end).trim(),
    };
    if (!top.title || !top.state || !top.history) return undefined;
    const state = sections(top.state, 3);
    if (!state["current state"] || !state["next"]) return undefined;
    return { title: oneLine(top.title, TITLE_CHARS), state, history: top.history + (truncated ? "\n(notes cut off here)" : "") };
}

/** Keeps whole lines up to max characters; returns what did not fit as well. */
function fit(text, max) {
    const kept = [];
    const cut = [];
    let used = 0;
    for (const line of text.split("\n")) {
        if (cut.length === 0 && used + line.length + 1 <= max) {
            kept.push(line);
            used += line.length + 1;
        } else if (kept.length === 0) {
            kept.push(oneLine(line, max));
            used = max;
            cut.push(line);
        } else cut.push(line);
    }
    return { kept: kept.join("\n").trimEnd(), cut: cut.join("\n").trim() };
}

export function limitState(state) {
    const kept = {};
    const cut = [];
    for (const [name, max] of Object.entries(STATE_SECTIONS)) {
        const text = state[name.toLowerCase()]?.trim();
        if (!text) continue;
        const parts = fit(text, max);
        kept[name] = parts.kept;
        if (parts.cut) cut.push(`${name}:\n${parts.cut}`);
    }
    return { text: Object.entries(kept).map(([n, t]) => `### ${n}\n${t}`).join("\n"), cut: cut.join("\n") };
}

export function requestText(requests) {
    if (requests.length === 0) return "(see the history file)";
    const last = requests.at(-1);
    if (requests.length === 1) return fitText(last, REQUEST_CHARS);
    const older = requests.slice(0, -1).slice(-5).map((r) => `- earlier: ${oneLine(r, 160)}`);
    return `${older.join("\n")}\n- latest:\n${fitText(last, REQUEST_CHARS - 900)}`;
}
const fitText = (t, max) =>
    t.length <= max ? t : `${t.slice(0, max * 0.7)}\n[... shortened, full text in the history file ...]\n${t.slice(-max * 0.25)}`;

export function indexText(entries) {
    const lines = entries.map((e) => `- lines ${e.from}-${e.to}: ${e.title}`);
    let start = lines.length;
    let used = 0;
    while (start > 0 && used + lines[start - 1].length + 1 <= INDEX_CHARS) used += lines[--start].length + 1;
    if (start === 0) return lines.join("\n");
    const older = entries.slice(0, start);
    return `- lines ${older[0].from}-${older.at(-1).to}: ${older.length} older entries, list them with: grep -n '^=== ' <history file>\n${lines.slice(start).join("\n")}`;
}

/** Appends one entry and returns its line numbers. */
export function appendHistory(file, title, body) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const ignore = path.join(dir, ".gitignore");
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
    const old = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
    // Lines starting with "=== " are reserved for entry headings
    const safeBody = body.trim().replace(/^=== /gm, " === ");
    const entry = `=== ${new Date().toISOString().slice(0, 16)}Z ${title}\n${safeBody}\n\n`;
    const from = old.split("\n").length;
    fs.appendFileSync(file, entry, { mode: 0o600 });
    return { from, to: from + entry.split("\n").length - 3, title };
}

function clip(text, max) {
    if (text.length <= max) return text;
    return `${text.slice(0, max * 0.3)}\n[... ${text.length - max} characters left out ...]\n${text.slice(-max * 0.7)}`;
}

async function askModel(ctx, prompt, signal) {
    const response = await ctx.modelRegistry.complete(
        ctx.model,
        { systemPrompt: SYSTEM_PROMPT, messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
        // No reasoning option: thinking stays off, so it cannot use up the output limit
        { maxTokens: Math.min(MAX_OUTPUT_TOKENS, ctx.model.maxTokens ?? MAX_OUTPUT_TOKENS), signal, cacheRetention: "none" }
    );
    if (response.stopReason === "error" || response.stopReason === "aborted") {
        throw new Error(response.errorMessage || response.stopReason);
    }
    // STATE comes before HISTORY, so a cut-off answer is still usable once HISTORY has begun
    const notes = parseNotes(textOf(response.content), response.stopReason === "length");
    if (!notes) throw new Error(`notes not in the expected format (stop reason: ${response.stopReason})`);
    return { notes, usage: response.usage };
}

export async function compactToIndex(event, ctx) {
    const { preparation: prep, signal, customInstructions } = event;
    const branch = event.branchEntries;
    const messages = [...prep.messagesToSummarize, ...prep.turnPrefixMessages];
    if (!ctx.model || messages.length === 0) return undefined;

    // A finished task's checkpoint (compaction-optimizer) starts a new index
    const compactions = branch.filter((e) => e.type === "compaction");
    const last = compactions.at(-1);
    const milestone = compactions.findLast((e) => e.details?.milestone);
    const sinceMilestone = milestone ? compactions.slice(compactions.indexOf(milestone)) : compactions;
    const base = sinceMilestone.findLast((e) => e.details?.historyIndex)?.details.historyIndex;
    const sessionId = String(ctx.sessionManager.getSessionId()).replace(/[^\w-]/g, "").slice(-12);
    const file = base?.file ?? path.join(memoryDir(ctx), `history-${sessionId}.txt`);
    const entries = [...(base?.entries ?? [])];

    // The user's words come from the session, not from the model
    const firstKept = branch.findIndex((e) => e.id === prep.firstKeptEntryId);
    const from = milestone ? branch.indexOf(milestone) + 1 : 0;
    const requests = branch
        .slice(from, firstKept < 0 ? undefined : firstKept)
        .filter((e) => e.type === "message" && e.message.role === "user")
        .map((e) => textOf(e.message.content).trim())
        .filter(Boolean);

    const lastIsIndex = Boolean(last?.details?.historyIndex);
    const previousState = lastIsIndex ? last.details.historyIndex.state : prep.previousSummary;
    const window = ctx.model.contextWindow || 65536;
    const budget = Math.max(20000, (window - MAX_OUTPUT_TOKENS - 3000) * CHARS_PER_TOKEN);
    const previous = clip(previousState ?? "", budget * 0.4);
    const request = requestText(requests);
    const conversation = clip(serializeConversation(convertToLlm(messages)), budget - previous.length - request.length);

    const prompt = [
        `# User's request (kept automatically, do not repeat it)\n${request}`,
        previous && `# Previous state\n${previous}`,
        `# NEW messages\n${conversation}`,
        `# Instructions\n${FORMAT}`,
        customInstructions && `Additional focus: ${customInstructions}`,
    ].filter(Boolean).join("\n\n");

    let answer;
    let failure;
    for (let attempt = 0; attempt < 2 && !answer; attempt++) {
        try {
            answer = await askModel(ctx, prompt, signal);
        } catch (err) {
            if (signal?.aborted) return { cancel: true };
            failure = err;
        }
    }
    if (!answer) throw failure;

    const { notes, usage } = answer;
    const { text: state, cut } = limitState(notes.state);
    // First run on a session that still has one of pi's long summaries: keep it in full
    if (last && !lastIsIndex) entries.push(appendHistory(file, "Full summary of the work before this history", last.summary));
    const newRequests = messages.filter((m) => m.role === "user").map((m) => textOf(m.content).trim()).filter(Boolean);
    entries.push(
        appendHistory(
            file,
            notes.title,
            [
                newRequests.length > 0 && `User's messages, word for word:\n${newRequests.join("\n---\n")}\n`,
                notes.history,
                cut && `\nAlso part of the state at this point:\n${cut}`,
            ].filter(Boolean).join("\n")
        )
    );

    const summary = [
        "## User's request (word for word)",
        request,
        "",
        "## State",
        state,
        "",
        "## History index",
        `Details of all earlier work are in ${file}. Before you redo, re-check or re-decide something from earlier, look it up there: ` +
            `grep -n for a keyword, or read only the lines you need. Never read the whole file. Do not edit it; it is written automatically.`,
        indexText(entries),
    ].join("\n");

    return {
        compaction: {
            summary,
            firstKeptEntryId: prep.firstKeptEntryId,
            tokensBefore: prep.tokensBefore,
            usage,
            details: {
                readFiles: [],
                modifiedFiles: [...new Set([...(prep.fileOps?.written ?? []), ...(prep.fileOps?.edited ?? [])])],
                historyIndex: { file, entries, state },
            },
        },
    };
}

/** Removes thinking from messages older than the compaction; the newest keeps the end of its plan. */
export function dropOldThinking(messages, compactedAt) {
    const old = messages.filter((m) => m.role === "assistant" && Array.isArray(m.content) && m.timestamp <= compactedAt);
    let changed = false;
    old.forEach((m, i) => {
        if (!m.content.some((c) => c.type === "thinking")) return;
        changed = true;
        m.content = m.content.flatMap((c) => {
            if (c.type !== "thinking") return [c];
            if (i < old.length - 1) return [];
            return [{ ...c, thinking: c.thinking.slice(-LAST_THINKING_CHARS) }];
        });
    });
    return changed;
}

export default function historyIndexExtension(pi) {
    pi.on("session_before_compact", async (event, ctx) => {
        try {
            return await compactToIndex(event, ctx);
        } catch (err) {
            if (ctx.hasUI) ctx.ui.notify(`History index failed, using pi's own summary: ${err?.message ?? err}`, "warning");
            return undefined;
        }
    });

    pi.on("context", (event, ctx) => {
        // Hosted APIs may require signed thinking blocks unchanged; the local models do not
        if (ctx.model?.api !== "openai-completions") return undefined;
        const last = ctx.sessionManager.getBranch().findLast((e) => e.type === "compaction");
        if (!last || !dropOldThinking(event.messages, Date.parse(last.timestamp))) return undefined;
        return { messages: event.messages };
    });
}
