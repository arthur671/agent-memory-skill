/**
 * Task memory for pi, scoped to the folder pi was started in.
 *
 *   <cwd>/.agent-memory/<slug>.txt     one log per task (.md is accepted too)
 *   <cwd>/.agent-memory/.previous.txt  the last removed log (one only, overwritten)
 *   <cwd>/.agent-memory/history-<session>.txt  written by history-index.js, not a log
 *   <cwd>/.agent-memory/.live-<pid>    which log a running pi is using
 *
 * The model writes the logs (see the `memory` skill). This extension does what
 * models forget to do:
 * 1. First prompt of a session: names the logs in this folder, so the model can
 *    continue a similar task instead of starting over.
 * 2. New log created: removes finished logs. Never touches a log another running
 *    pi uses. Unfinished logs go only after STALE_DAYS without a change.
 * 3. After a compaction: attaches this session's log to the summary. The copy is
 *    frozen until the next compaction, so the prompt cache stays valid.
 *
 * .txt rather than .md so that tools scanning a folder for Markdown (e.g. the
 * LLM wiki scripts) do not pick the logs up.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const MEMORY_DIR_NAME = ".agent-memory";
const OWN_ENTRY = "agent-memory-log"; // { name }: the log this session works with
const SNAPSHOT_ENTRY = "agent-memory-snapshot"; // { compactionId, text }
const LIST_MESSAGE = "agent-memory-list";
const PREVIOUS = ".previous.txt";
const STALE_DAYS = 14;
const MAX_LISTED = 8;
const SNAPSHOT_HEAD = 6000;
const SNAPSHOT_TAIL = 2500;
const HISTORY_NAME = /^history-[\w-]+\.txt$/;
const LOG_NAME = /^(?!history-)[A-Za-z0-9_][\w.-]*\.(?:txt|md)$/;

// Only the first Status line counts, so quoted text further down cannot finish a task.
export const isDone = (text) => /^DONE\b/i.test(/^[ \t*#-]*Status[ \t*]*:[ \t*]*(.*)$/im.exec(text)?.[1] ?? "");
export const memoryDir = (ctx) => path.join(ctx.cwd, MEMORY_DIR_NAME);

function readLogs(dir) {
    let names;
    try {
        names = fs.readdirSync(dir);
    } catch {
        return [];
    }
    const logs = [];
    for (const name of names) {
        if (!LOG_NAME.test(name)) continue;
        const file = path.join(dir, name);
        try {
            const stat = fs.statSync(file);
            if (stat.isFile()) logs.push({ name, path: file, mtimeMs: stat.mtimeMs, content: fs.readFileSync(file, "utf-8").trim() });
        } catch {
            // removed by another agent in the meantime
        }
    }
    return logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** The log this session last worked with, or undefined. */
export function ownLog(ctx) {
    const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === OWN_ENTRY);
    return entry && readLogs(memoryDir(ctx)).find((l) => l.name === entry.data?.name);
}

const liveFile = (dir) => path.join(dir, `.live-${process.pid}`);

function setLive(dir, name) {
    try {
        if (name) fs.writeFileSync(liveFile(dir), name);
        else fs.rmSync(liveFile(dir), { force: true });
    } catch {
        // folder missing or read-only: nothing to protect
    }
}

/** Names of logs that other running pi processes use. Cleans up after crashed ones. */
function logsInUseByOthers(dir) {
    const used = new Set();
    for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const pid = Number(/^\.live-(\d+)$/.exec(file)?.[1]);
        if (!pid || pid === process.pid) continue;
        let alive = true;
        try {
            process.kill(pid, 0);
        } catch (err) {
            alive = err.code === "EPERM";
        }
        try {
            if (alive) used.add(fs.readFileSync(path.join(dir, file), "utf-8").trim());
            else fs.rmSync(path.join(dir, file), { force: true });
        } catch {
            // the other process just exited
        }
    }
    return used;
}

/** Removes finished and long-abandoned logs; keeps the newest removed one as .previous.txt. */
function prune(dir, keepName) {
    const inUse = logsInUseByOthers(dir);
    const staleBefore = Date.now() - STALE_DAYS * 86400000;
    const old = readLogs(dir).filter(
        (l) => l.name !== keepName && !inUse.has(l.name) && (isDone(l.content) || l.mtimeMs < staleBefore)
    );
    old.forEach((log, i) => {
        try {
            if (i === 0) fs.renameSync(log.path, path.join(dir, PREVIOUS));
            else fs.rmSync(log.path, { force: true });
        } catch {
            // another agent removed it first
        }
    });
    for (const name of fs.readdirSync(dir).filter((n) => HISTORY_NAME.test(n))) {
        try {
            if (fs.statSync(path.join(dir, name)).mtimeMs < staleBefore) fs.rmSync(path.join(dir, name), { force: true });
        } catch {
            // another agent removed it first
        }
    }
    return old.map((l) => l.name);
}

function field(text, name) {
    const m = new RegExp(`^[\\s*#-]*${name}[\\s*:]*(.+)$`, "im").exec(text);
    return m ? m[1].replace(/\s+/g, " ").trim().slice(0, 200) : "(none)";
}

function shorten(text) {
    if (text.length <= SNAPSHOT_HEAD + SNAPSHOT_TAIL) return text;
    return `${text.slice(0, SNAPSHOT_HEAD)}\n[... middle left out, read the file if you need it ...]\n${text.slice(-SNAPSHOT_TAIL)}`;
}

function snapshotText(ctx) {
    const log = ownLog(ctx);
    if (!log) {
        return (
            `[Task memory] The conversation was just compacted and this session has no task log. If the work is not ` +
            `finished, create ${path.join(memoryDir(ctx), "<short-slug>.txt")} now (memory skill, TRACK mode): the user's ` +
            `request word for word, status, verified facts, what was tried, lessons, next step.`
        );
    }
    if (isDone(log.content)) return `[Task memory] The log ${log.path} is marked DONE. Do not reopen that task unless the user asks.`;
    // Not touched since the compaction before this one: the summary is newer than the log
    const previous = ctx.sessionManager.getBranch().filter((e) => e.type === "compaction").at(-2);
    if (previous && log.mtimeMs < Date.parse(previous.timestamp)) {
        return (
            `[Task memory] Your log ${log.path} is OLDER than the summary above. Where they differ, trust the summary. ` +
            `Bring Status, Facts, Tried and Next in the log up to date now.\n\n${shorten(log.content)}`
        );
    }
    return (
        `[Task memory] Your log ${log.path} at the time of this compaction. Where it differs from the summary above, ` +
        `trust the log. Continue from "Next", do not repeat anything under "Tried", and keep the log up to date.\n\n${shorten(log.content)}`
    );
}

export default function agentMemoryExtension(pi) {
    // toolCallId -> Map(log name -> mtime before the call, undefined if it did not exist)
    const pending = new Map();
    const mtime = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;

    pi.on("session_start", (_event, ctx) => {
        pending.clear();
        setLive(memoryDir(ctx), ownLog(ctx)?.name);
    });
    pi.on("session_shutdown", (_event, ctx) => setLive(memoryDir(ctx), undefined));

    // 1. Name the existing logs once per session
    pi.on("before_agent_start", (event, ctx) => {
        if (event.messageType === "custom") return undefined;
        const branch = ctx.sessionManager.getBranch();
        if (branch.some((e) => (e.type === "custom_message" && e.customType === LIST_MESSAGE) || (e.type === "custom" && e.customType === OWN_ENTRY))) {
            return undefined;
        }
        const dir = memoryDir(ctx);
        const logs = readLogs(dir);
        if (logs.length === 0) return undefined;
        const inUse = logsInUseByOthers(dir);
        const lines = logs.slice(0, MAX_LISTED).map(
            (l) => `- ${l.path}${inUse.has(l.name) ? " (IN USE by another agent, do not edit)" : ""}\n  Goal: ${field(l.content, "Goal")}\n  Status: ${field(l.content, "Status")}`
        );
        return {
            message: {
                customType: LIST_MESSAGE,
                display: true,
                content:
                    `[Task memory] Logs in this folder:\n${lines.join("\n")}\n` +
                    "If the request continues one of these tasks or is very similar, read that log first and keep using it. " +
                    "Otherwise ignore them. Finished logs are removed automatically when you create a log for a new task.",
            },
        };
    });

    // 2. Notice which log this session writes; clean up when it creates a new one
    pi.on("tool_call", (event, ctx) => {
        const text = JSON.stringify(event.input ?? {});
        if (!text.includes(MEMORY_DIR_NAME) || event.toolName === "read") return undefined;
        const names = new Set([...text.matchAll(/\.agent-memory[\\/]+([\w.-]+\.(?:txt|md))/g)].map((m) => m[1]).filter((n) => LOG_NAME.test(n)));
        const dir = memoryDir(ctx);
        if (names.size > 0) pending.set(event.toolCallId, new Map([...names].map((n) => [n, mtime(path.join(dir, n))])));
        return undefined;
    });

    pi.on("tool_result", (event, ctx) => {
        const before = pending.get(event.toolCallId);
        if (!pending.delete(event.toolCallId)) return undefined;
        const dir = memoryDir(ctx);
        const changed = [...before].filter(([name, old]) => {
            const now = mtime(path.join(dir, name));
            return now !== undefined && now !== old;
        });
        if (changed.length === 0) return undefined;
        const [name] = changed.at(-1);
        const previousOwn = ownLog(ctx)?.name;
        if (previousOwn !== name) pi.appendEntry(OWN_ENTRY, { name });
        setLive(dir, name);
        if (!changed.some(([, old]) => old === undefined)) return undefined;

        // A new log: keep the folder out of git, then remove finished logs
        const ignore = path.join(dir, ".gitignore");
        if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
        const removed = prune(dir, name);
        if (removed.length > 0 && ctx.hasUI) ctx.ui.notify(`Task memory: removed ${removed.join(", ")}`, "info");
        return undefined;
    });

    // 3. Bring the log back after a compaction
    pi.on("session_compact", (event, ctx) => {
        pi.appendEntry(SNAPSHOT_ENTRY, { compactionId: event.compactionEntry.id, text: snapshotText(ctx) });
    });

    pi.on("context", (event, ctx) => {
        const summary = event.messages.findLast((m) => m.role === "compactionSummary");
        if (!summary) return undefined;
        const branch = ctx.sessionManager.getBranch();
        const compaction = branch.findLast((e) => e.type === "compaction");
        const snapshot = branch.findLast((e) => e.type === "custom" && e.customType === SNAPSHOT_ENTRY);
        if (!snapshot || snapshot.data?.compactionId !== compaction?.id) return undefined;
        summary.summary += `\n\n${snapshot.data.text}`;
        return { messages: event.messages };
    });
}
