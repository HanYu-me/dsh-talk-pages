// src/host/digest/extract.ts
var MAX_MESSAGES = 40;
var MAX_CHARS = 24e3;
function textOfBlocks(content) {
  if (!Array.isArray(content)) return "";
  return content.filter((block) => typeof block === "object" && block !== null && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n").trim();
}
function isHumanMessage(source) {
  const kind = source?.kind;
  return kind === void 0 || kind === "user";
}
function extractFromSurface(events, capturedThroughSeq) {
  const lines = [];
  let todoNext;
  let lastSeq = capturedThroughSeq ?? 0;
  for (const event of events) {
    if (event.seq > lastSeq) lastSeq = event.seq;
    if (event.type === "user/message") {
      const message = event.data;
      const kind = message?.source?.kind;
      if (kind === "tool") continue;
      const text = textOfBlocks(message?.content);
      if (text !== "") lines.push({ role: "user", text });
    } else if (event.type === "assistant/message") {
      const data = event.data;
      const text = textOfBlocks(data?.message?.content);
      if (text !== "") lines.push({ role: "assistant", text });
    } else if (event.type === "todo/write") {
      const data = event.data;
      const open = data?.todos?.find((item) => item.status !== "completed");
      todoNext = open?.content;
    }
  }
  const recent = lines.slice(-MAX_MESSAGES);
  let transcript = recent.map((line) => `${line.role === "user" ? "USER" : "ASSISTANT"}: ${line.text}`).join("\n\n");
  if (transcript.length > MAX_CHARS) {
    transcript = transcript.slice(transcript.length - MAX_CHARS);
  }
  return {
    transcript,
    ...todoNext !== void 0 && todoNext !== "" ? { todoNext } : {},
    lastSeq,
    messageCount: recent.length
  };
}

// src/host/digest/pipeline.ts
import { createHash } from "node:crypto";

// src/host/digest/prompt.ts
var DIGEST_SYSTEM_PROMPT = [
  "You are a conversation digester for a visual conversation map.",
  "Read the conversation transcript and output STRICT JSON, nothing else:",
  '{"summary": string, "keyFindings": string[], "nextStep": string}',
  "",
  "Rules:",
  "- Use the language the conversation itself is in (Chinese conversation → Chinese output).",
  "- summary: what this conversation is about and where it stands, ≤120 characters.",
  "- keyFindings: at most 5 short bullet strings — decisions made, facts established, artifacts produced.",
  "- nextStep: ONE imperative sentence naming the next concrete action to take, ≤40 characters.",
  "  The reader has ADHD and returns after days away — nextStep must be directly actionable,",
  '  never vague ("continue working" is forbidden; "run the M2 browser test" is right).',
  "- If the conversation is finished with nothing left to do, nextStep is an empty string.",
  "- Output raw JSON only: no markdown fences, no commentary."
].join("\n");
function digestUserPrompt(transcript) {
  return `Conversation transcript (oldest first):

${transcript}

Output the JSON digest now.`;
}
function parseDigestOutput(raw) {
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```[a-z]*\s*/i, "").replace(/```\s*$/, "").trim();
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("digest output contains no JSON object");
  const parsed = JSON.parse(text.slice(start, end + 1));
  if (typeof parsed.summary !== "string" || typeof parsed.nextStep !== "string" || !Array.isArray(parsed.keyFindings)) {
    throw new Error("digest output missing required fields");
  }
  return {
    summary: parsed.summary.slice(0, 300),
    keyFindings: parsed.keyFindings.filter((finding) => typeof finding === "string").slice(0, 5).map((finding) => finding.slice(0, 200)),
    nextStep: parsed.nextStep.slice(0, 120)
  };
}

// src/host/digest/pipeline.ts
var DIGEST_DEFAULTS = { enabled: false, idleMs: 3e4 };
var MIN_MESSAGES = 2;
var DigestPipeline = class {
  constructor(services, storeReady, config = DIGEST_DEFAULTS, onFresh) {
    this.services = services;
    this.storeReady = storeReady;
    this.config = config;
    this.onFresh = onFresh;
  }
  services;
  storeReady;
  config;
  onFresh;
  timers = /* @__PURE__ */ new Map();
  queue = [];
  queued = /* @__PURE__ */ new Set();
  draining = false;
  disposed = false;
  /** Wire the turn/end trigger; returns the disposer. */
  start() {
    const off = this.services.on("session/event", (...args) => {
      const session = args[0];
      const event = args[1];
      if (event?.type !== "turn/end" || typeof session?.id !== "string") return;
      if (!this.config.enabled && !(this.config.shouldAuto?.(session.id) ?? false)) return;
      this.schedule(session.id);
    });
    return () => {
      this.disposed = true;
      off();
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
    };
  }
  /** Debounced trigger: a busy session settles idleMs before digesting. */
  schedule(sessionId) {
    if (this.disposed) return;
    const existing = this.timers.get(sessionId);
    if (existing !== void 0) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.enqueue(sessionId);
    }, this.config.idleMs);
    timer.unref?.();
    this.timers.set(sessionId, timer);
  }
  /** Manual refresh: skips the debounce, forces regeneration (ignores hash). */
  async refresh(sessionId) {
    return await this.run(sessionId, { force: true });
  }
  /**
   * Regenerate only if the conversation actually moved on: identical transcript
   * → the stored digest comes back untouched, no LLM call.
   */
  async ensure(sessionId) {
    return await this.run(sessionId, { force: false });
  }
  /** Queue sessions that have no digest yet (imported/backlog cards). */
  backfill(sessionIds) {
    for (const sessionId of sessionIds) this.enqueue(sessionId);
  }
  enqueue(sessionId) {
    if (this.queued.has(sessionId)) return;
    this.queued.add(sessionId);
    this.queue.push(sessionId);
    void this.drain();
  }
  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0 && !this.disposed) {
        const sessionId = this.queue.shift();
        if (sessionId === void 0) break;
        this.queued.delete(sessionId);
        try {
          await this.run(sessionId, { force: false });
        } catch (error) {
          this.services.logger?.warn(`[dsh-talk-pages] digest for ${sessionId} failed: ${String(error)}`);
        }
      }
    } finally {
      this.draining = false;
    }
  }
  async run(sessionId, options) {
    const store = await this.storeReady;
    const surface = await this.services.sessionQuery.readSurface(sessionId);
    const extracted = extractFromSurface(surface.events, surface.capturedThroughSeq);
    const previous = store.digests.get(sessionId);
    if (extracted.transcript === "" || extracted.messageCount < MIN_MESSAGES) {
      const digest = {
        atSeq: extracted.lastSeq,
        summary: previous?.summary ?? "",
        keyFindings: previous?.keyFindings ?? [],
        nextStep: previous?.nextStep ?? "",
        ...extracted.todoNext !== void 0 ? { todoNext: extracted.todoNext } : {},
        generatedAt: Date.now()
      };
      await store.digests.put(sessionId, digest);
      return digest;
    }
    const inputHash = createHash("sha256").update(extracted.transcript).digest("hex");
    if (!options.force && previous?.inputHash === inputHash && previous.error === void 0) {
      return previous;
    }
    const route = this.services.agentDefaultModel.currentSelection();
    try {
      const raw = await this.generate(route, extracted.transcript, sessionId);
      const parsed = parseDigestOutput(raw);
      const digest = {
        atSeq: extracted.lastSeq,
        summary: parsed.summary,
        keyFindings: parsed.keyFindings,
        nextStep: parsed.nextStep,
        ...extracted.todoNext !== void 0 ? { todoNext: extracted.todoNext } : {},
        generatedAt: Date.now(),
        model: `${route.provider}/${route.model}`,
        inputHash
      };
      await store.digests.put(sessionId, digest);
      if (previous?.inputHash !== inputHash) {
        try {
          this.onFresh?.(sessionId, digest);
        } catch (hookError) {
          this.services.logger?.warn(`[dsh-talk-pages] onFresh hook failed: ${String(hookError)}`);
        }
      }
      return digest;
    } catch (error) {
      const digest = {
        atSeq: extracted.lastSeq,
        summary: previous?.summary ?? "",
        keyFindings: previous?.keyFindings ?? [],
        nextStep: previous?.nextStep ?? "",
        ...extracted.todoNext !== void 0 ? { todoNext: extracted.todoNext } : {},
        generatedAt: Date.now(),
        error: String(error).slice(0, 500)
      };
      await store.digests.put(sessionId, digest);
      return digest;
    }
  }
  async generate(route, transcript, sessionId) {
    const message = {
      id: crypto.randomUUID(),
      role: "user",
      content: [{ type: "text", text: digestUserPrompt(transcript) }],
      source: { kind: "plugin:dsh-talk-pages" }
    };
    let text = "";
    let failure;
    for await (const chunk of this.services.llm.stream({
      provider: route.provider,
      model: route.model,
      messages: [message],
      system: DIGEST_SYSTEM_PROMPT,
      maxTokens: 4096,
      sessionId
    })) {
      if (chunk.type === "text-delta" && typeof chunk.text === "string") text += chunk.text;
      else if (chunk.type === "finish" && chunk.reason !== void 0 && chunk.reason.kind !== "stop") {
        failure = chunk.reason.failure?.message ?? chunk.reason.kind;
      }
    }
    if (failure !== void 0 && failure !== "max-tokens") throw new Error(`llm finish: ${failure}`);
    if (text.trim() === "") throw new Error(`llm produced no text${failure !== void 0 ? ` (${failure})` : ""}`);
    return text;
  }
};

// src/host/agent-api.ts
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, watch, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

// src/host/reload-bus.ts
var listeners = /* @__PURE__ */ new Set();
function onReload(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function emitReload() {
  for (const listener of listeners) listener();
}

// src/host/agent-api.ts
var num = z.number().finite();
var priority = z.union([z.literal(1), z.literal(2), z.literal(3)]);
var opSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("createBox"),
    id: z.string().min(1).optional(),
    page: z.string().min(1),
    title: z.string(),
    x: num,
    y: num,
    width: num.positive(),
    height: num.positive(),
    color: z.string().optional(),
    free: z.boolean().optional()
  }),
  z.object({
    op: z.literal("updateBox"),
    id: z.string().min(1),
    title: z.string().optional(),
    color: z.string().nullable().optional(),
    free: z.boolean().optional(),
    x: num.optional(),
    y: num.optional(),
    width: num.positive().optional(),
    height: num.positive().optional()
  }),
  z.object({ op: z.literal("deleteBox"), id: z.string().min(1) }),
  z.object({
    op: z.literal("placeCards"),
    cards: z.array(z.object({
      session: z.string().min(1),
      x: num.optional(),
      y: num.optional(),
      box: z.string().nullable().optional(),
      priority: priority.nullable().optional()
    })).min(1)
  }),
  z.object({ op: z.literal("setPriority"), session: z.string().min(1), priority: priority.nullable() }),
  z.object({ op: z.literal("removeCards"), sessions: z.array(z.string().min(1)).min(1) }),
  z.object({ op: z.literal("setPage"), page: z.string().min(1) }),
  z.object({ op: z.literal("setSnap"), enabled: z.boolean() })
]);
var commandSchema = z.object({ ops: z.array(opSchema).min(1).max(2e3) });
function agentDir(env = process.env) {
  return join(env["DSH_HOME"] ?? join(homedir(), ".dsh"), "talk-pages");
}
function snapshot(store) {
  const global = store.global();
  const cards = [...store.cards.entries()].map(([cardId, card]) => ({
    cardId,
    session: card.sessionId,
    x: card.x,
    y: card.y,
    ...card.boxId !== void 0 ? { box: card.boxId } : {},
    ...card.priority !== void 0 ? { priority: card.priority } : {}
  }));
  const boxes = Object.fromEntries(Object.entries(global.boxes ?? {}).map(([id, box]) => [id, {
    page: box.pageId,
    title: box.title,
    free: box.free === true,
    color: global.wsColors?.[id] ?? null,
    ...global.wsFrames?.[id] ?? {}
  }]));
  return {
    note: "Read-only. Edit the map by dropping a command file into ./inbox (see docs/AGENT.md). A page id is a workspace id (see storages/workspace.json); sessions are dsh session ids. Card x/y are canvas units; a card is 224x120.",
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    activePage: global.activePage ?? null,
    snap: global.snap !== false,
    boxes,
    cards
  };
}
async function applyOps(store, ops) {
  let global = { ...store.global() };
  let cardsTouched = 0;
  const cardOfSession = (session) => [...store.cards.entries()].find(([, card]) => card.sessionId === session);
  const touchGlobal = (patch) => {
    global = { ...global, ...patch };
  };
  for (const op of ops) {
    switch (op.op) {
      case "createBox": {
        const id = op.id ?? `box-${randomUUID()}`;
        touchGlobal({
          boxes: { ...global.boxes, [id]: { pageId: op.page, title: op.title, free: op.free ?? true } },
          wsFrames: { ...global.wsFrames, [id]: { x: op.x, y: op.y, width: op.width, height: op.height } },
          ...op.color !== void 0 ? { wsColors: { ...global.wsColors, [id]: op.color } } : {}
        });
        break;
      }
      case "updateBox": {
        const box = global.boxes?.[op.id];
        if (box === void 0) throw new Error(`updateBox: unknown box ${op.id}`);
        const nextBox = { ...box, ...op.title !== void 0 ? { title: op.title } : {}, ...op.free !== void 0 ? { free: op.free } : {} };
        const frame = global.wsFrames?.[op.id] ?? { x: 0, y: 0, width: 400, height: 300 };
        const wsColors = { ...global.wsColors };
        if (op.color === null) delete wsColors[op.id];
        else if (op.color !== void 0) wsColors[op.id] = op.color;
        touchGlobal({
          boxes: { ...global.boxes, [op.id]: nextBox },
          wsFrames: { ...global.wsFrames, [op.id]: {
            x: op.x ?? frame.x,
            y: op.y ?? frame.y,
            width: op.width ?? frame.width,
            height: op.height ?? frame.height
          } },
          wsColors
        });
        break;
      }
      case "deleteBox": {
        for (const [cardId, card] of [...store.cards.entries()]) {
          if (card.boxId !== op.id) continue;
          const { boxId: _removed, ...rest } = card;
          await store.cards.put(cardId, rest);
          cardsTouched += 1;
        }
        const boxes = { ...global.boxes };
        delete boxes[op.id];
        const wsFrames = { ...global.wsFrames };
        delete wsFrames[op.id];
        touchGlobal({ boxes, wsFrames });
        break;
      }
      case "placeCards": {
        for (const spec of op.cards) {
          const found = cardOfSession(spec.session);
          const [cardId, base] = found ?? [`card-${randomUUID()}`, {
            boardId: "inbox",
            sessionId: spec.session,
            x: 0,
            y: 0,
            createdAt: Date.now()
          }];
          const next = { ...base };
          if (spec.x !== void 0) next.x = spec.x;
          if (spec.y !== void 0) next.y = spec.y;
          if (spec.box === null) delete next.boxId;
          else if (spec.box !== void 0) next.boxId = spec.box;
          if (spec.priority === null) delete next.priority;
          else if (spec.priority !== void 0) next.priority = spec.priority;
          await store.cards.put(cardId, next);
          cardsTouched += 1;
        }
        break;
      }
      case "setPriority": {
        const found = cardOfSession(op.session);
        if (found === void 0) throw new Error(`setPriority: session ${op.session} is not on the map`);
        const next = { ...found[1] };
        if (op.priority === null) delete next.priority;
        else next.priority = op.priority;
        await store.cards.put(found[0], next);
        cardsTouched += 1;
        break;
      }
      case "removeCards": {
        const ids = /* @__PURE__ */ new Set();
        for (const session of op.sessions) {
          const found = cardOfSession(session);
          if (found !== void 0) ids.add(found[0]);
        }
        for (const id of ids) await store.cards.delete(id);
        for (const [edgeId, edge] of [...store.edges.entries()]) {
          if (ids.has(edge.fromCardId) || ids.has(edge.toCardId)) await store.edges.delete(edgeId);
        }
        cardsTouched += ids.size;
        break;
      }
      case "setPage":
        touchGlobal({ activePage: op.page });
        break;
      case "setSnap":
        touchGlobal({ snap: op.enabled });
        break;
    }
  }
  await store.setGlobal(global);
  return `${ops.length} op(s), ${cardsTouched} card(s) written`;
}
function startAgentApi(storeReady, log, subscribeChanged, dir = agentDir()) {
  const inbox = join(dir, "inbox");
  let disposed = false;
  let writeTimer;
  const abort = new AbortController();
  const writeSnapshot = async () => {
    const store = await storeReady;
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.map.${process.pid}.tmp`);
    await writeFile(tmp, JSON.stringify(snapshot(store), null, 2));
    await rename(tmp, join(dir, "map.json"));
  };
  const scheduleSnapshot = () => {
    if (disposed || writeTimer !== void 0) return;
    writeTimer = setTimeout(() => {
      writeTimer = void 0;
      writeSnapshot().catch((error) => {
        log(`[dsh-talk-pages] map.json write failed: ${String(error)}`);
      });
    }, 500);
    writeTimer.unref?.();
  };
  let unsubscribeChanged;
  let draining = false;
  const drain = async () => {
    if (draining || disposed) return;
    draining = true;
    try {
      const store = await storeReady;
      await mkdir(join(inbox, "done"), { recursive: true });
      await mkdir(join(inbox, "failed"), { recursive: true });
      const files = (await readdir(inbox)).filter((name2) => name2.endsWith(".json")).sort();
      for (const name2 of files) {
        const path8 = join(inbox, name2);
        try {
          const command = commandSchema.parse(JSON.parse(await readFile(path8, "utf8")));
          const summary = await applyOps(store, command.ops);
          await rename(path8, join(inbox, "done", `${Date.now()}-${name2}`));
          log(`[dsh-talk-pages] agent command ${name2}: ${summary}`);
        } catch (error) {
          await writeFile(join(inbox, "failed", `${name2}.error.txt`), String(error instanceof Error ? error.message : error));
          await rename(path8, join(inbox, "failed", name2)).catch(() => void 0);
          log(`[dsh-talk-pages] agent command ${name2} failed: ${String(error)}`);
        }
        emitReload();
      }
      if (files.length > 0) scheduleSnapshot();
    } catch (error) {
      log(`[dsh-talk-pages] agent inbox error: ${String(error)}`);
    } finally {
      draining = false;
    }
  };
  void (async () => {
    try {
      await mkdir(join(inbox, "done"), { recursive: true });
      const store = await storeReady;
      void store;
      await writeSnapshot();
      void drain();
      unsubscribeChanged = subscribeChanged(scheduleSnapshot);
      if (!existsSync(inbox)) return;
      for await (const _event of watch(inbox, { signal: abort.signal, persistent: false })) {
        setTimeout(() => {
          void drain();
        }, 250).unref?.();
      }
    } catch (error) {
      if (!abort.signal.aborted) log(`[dsh-talk-pages] agent api stopped: ${String(error)}`);
    }
  })();
  const poll = setInterval(() => {
    void drain();
  }, 5e3);
  poll.unref?.();
  const snapshotPoll = setInterval(scheduleSnapshot, 15e3);
  snapshotPoll.unref?.();
  return () => {
    disposed = true;
    unsubscribeChanged?.();
    abort.abort();
    clearInterval(poll);
    clearInterval(snapshotPoll);
    if (writeTimer !== void 0) clearTimeout(writeTimer);
  };
}

// src/host/reports/tracker.ts
import { spawn } from "node:child_process";
import { readFile as readFile5, stat as stat2 } from "node:fs/promises";
import path7 from "node:path";

// src/host/reports/fingerprint.ts
import { createHash as createHash2 } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir as readdir2, readFile as readFile2, stat } from "node:fs/promises";
import path2 from "node:path";

// src/host/reports/paths.ts
import path from "node:path";
var REPORT_EXTS = /* @__PURE__ */ new Set([".html", ".htm", ".md", ".markdown", ".pdf", ".docx", ".pptx"]);
var PRIMARY_REPORT_EXTS = /* @__PURE__ */ new Set([".html", ".htm", ".pdf", ".docx", ".pptx"]);
var DATA_EXTS = /* @__PURE__ */ new Set([
  ".csv",
  ".tsv",
  ".xlsx",
  ".xls",
  ".json",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".mp4",
  ".mov",
  ".txt"
]);
var TOOL_EXTS = /* @__PURE__ */ new Set([".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".yml", ".yaml", ".toml", ".ipynb"]);
var STATE_DIR_NAME = ".talk-pages";
var STATE_FILE_NAME = "reports.json";
function classifyKind(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (REPORT_EXTS.has(ext)) return "report";
  if (DATA_EXTS.has(ext)) return "data";
  if (TOOL_EXTS.has(ext)) return "tool";
  return "other";
}
function isPrimaryReportExt(filePath) {
  return PRIMARY_REPORT_EXTS.has(path.extname(filePath).toLowerCase());
}
function isReportOrDataKind(filePath) {
  const kind = classifyKind(filePath);
  return kind === "report" || kind === "data";
}
function allTrackedExtensions() {
  return /* @__PURE__ */ new Set([...REPORT_EXTS, ...DATA_EXTS]);
}
function normalizePath(p) {
  const resolved = path.resolve(p);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return resolved;
  return resolved.replace(/[\\/]+$/, "");
}
function canonicalSessionId(id) {
  return id.startsWith("session-") ? id.slice(8) : id;
}
function isInsideRoot(absPath, root) {
  const normPath = normalizePath(absPath);
  const normRoot = normalizePath(root);
  if (normPath === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normPath.startsWith(prefix);
}
function toStateKey(absPath, root) {
  const normPath = normalizePath(absPath);
  const normRoot = normalizePath(root);
  if (!isInsideRoot(normPath, normRoot)) {
    return { key: normPath, rel: null };
  }
  const rel = path.relative(normRoot, normPath).split(path.sep).join("/");
  return { key: rel, rel };
}
function fromStateKey(key, root) {
  if (path.isAbsolute(key)) {
    const norm = normalizePath(key);
    if (isInsideRoot(norm, root)) {
      const rel2 = path.relative(normalizePath(root), norm).split(path.sep).join("/");
      return { absPath: norm, rel: rel2 };
    }
    return { absPath: norm, rel: null };
  }
  const absPath = normalizePath(path.resolve(root, key));
  const rel = key.split(/[\\/]/).join("/");
  return { absPath, rel };
}
function normalizeExcludeRule(rule) {
  let clean = rule.trim().replace(/\\/g, "/");
  while (clean.startsWith("./")) clean = clean.slice(2);
  clean = clean.replace(/^\/+/, "");
  return clean;
}
function hasHiddenOrDraftSegment(absPath, containingRoot) {
  const normPath = normalizePath(absPath);
  let target = normPath;
  if (containingRoot !== void 0 && isInsideRoot(normPath, containingRoot)) {
    target = path.relative(normalizePath(containingRoot), normPath);
  }
  if (target === "") return false;
  const segments = target.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg.startsWith(".") || seg.startsWith("_")) return true;
  }
  return false;
}
function isIgnoredPath(absPath, root) {
  if (hasHiddenOrDraftSegment(absPath, root)) return true;
  const normPath = normalizePath(absPath);
  let target = normPath;
  if (root !== void 0 && isInsideRoot(normPath, root)) {
    target = path.relative(normalizePath(root), normPath);
  }
  if (target === "") return false;
  const segments = target.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === "node_modules" || seg === "__pycache__") return true;
  }
  return false;
}
function isInsideStateDir(absPath, root) {
  const stateDir = path.join(normalizePath(root), STATE_DIR_NAME);
  return isInsideRoot(absPath, stateDir);
}
function isStateFilePath(absPath, root) {
  return normalizePath(absPath) === path.join(normalizePath(root), STATE_DIR_NAME, STATE_FILE_NAME);
}
function matchExcludeRule(rel, rules) {
  if (rel === null) return void 0;
  for (const raw of rules) {
    const rule = normalizeExcludeRule(raw);
    if (rule === "") continue;
    if (rule.endsWith("/")) {
      if (rel.startsWith(rule) || rel === rule.slice(0, -1)) return raw;
    } else if (rel === rule) {
      return raw;
    }
  }
  return void 0;
}
function findWorkspaceRoot(cwd, registeredRoots) {
  if (cwd === void 0 || cwd === "") return void 0;
  const normCwd = normalizePath(cwd);
  let best;
  for (const rawRoot of registeredRoots) {
    if (rawRoot === "") continue;
    const root = normalizePath(rawRoot);
    if (isInsideRoot(normCwd, root)) {
      if (best === void 0 || root.length > best.length) best = root;
    }
  }
  return best;
}
var VERSION_SUFFIX_PATTERNS = [
  /-\d{4}-\d{2}-\d{2}$/,
  /_\d{8}$/,
  /_v\d+(?:\.\d+)*$/i,
  /\s*\(\d+\)$/,
  /\s*（\d+）$/
];
function versionFamilyKey(absPath) {
  const norm = normalizePath(absPath);
  const dir = path.dirname(norm);
  const ext = path.extname(norm).toLowerCase();
  let stem = path.basename(norm, path.extname(norm));
  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of VERSION_SUFFIX_PATTERNS) {
      const next = stem.replace(pattern, "");
      if (next !== stem && next.trim() !== "") {
        stem = next.trim();
        changed = true;
      }
    }
  }
  return `${dir}${path.sep}${stem}${ext}`;
}

// src/host/reports/fingerprint.ts
var MAX_BINARY_HASH_BYTES = 20 * 1024 * 1024;
var SHORT_HASH_LEN = 12;
function sha1(input) {
  return createHash2("sha1").update(input).digest("hex");
}
function shortSha1(input) {
  return sha1(input).slice(0, SHORT_HASH_LEN);
}
function decodeEntities(text) {
  return text.replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;/g, "'").replace(/&#x27;/gi, "'");
}
function collapseWs(text) {
  return text.replace(/\s+/g, " ").trim();
}
function stripNonVisibleHtml(html) {
  return html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
}
function htmlToPlainText(fragment) {
  return collapseWs(decodeEntities(fragment.replace(/<[^>]+>/g, " ")));
}
function extractHtmlContent(html) {
  const cleaned = stripNonVisibleHtml(html);
  const text = htmlToPlainText(cleaned);
  const sections = {};
  const headingRe = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  const matches = [];
  let match;
  while ((match = headingRe.exec(cleaned)) !== null) {
    const heading = htmlToPlainText(match[2] ?? "");
    if (heading === "") continue;
    matches.push({ heading, start: match.index, bodyStart: match.index + match[0].length });
  }
  for (let i = 0; i < matches.length; i += 1) {
    const current = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : cleaned.length;
    const body = htmlToPlainText(cleaned.slice(current.bodyStart, nextStart));
    sections[current.heading] = shortSha1(body);
  }
  return { text, sections };
}
function extractMarkdownContent(raw, withSections) {
  const text = collapseWs(raw);
  const sections = {};
  if (!withSections) return { text, sections };
  const lines = raw.split(/\r?\n/);
  let currentHeading = null;
  let currentLines = [];
  const flush = () => {
    if (currentHeading === null) return;
    sections[currentHeading] = shortSha1(collapseWs(currentLines.join(" ")));
  };
  for (const line of lines) {
    const headingMatch = /^\s*#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch !== null) {
      flush();
      currentHeading = headingMatch[1].trim();
      currentLines = [];
    } else if (currentHeading !== null) {
      currentLines.push(line);
    }
  }
  flush();
  return { text, sections };
}
async function hashFileBytes(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash2("sha1");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}
async function computeFingerprint(filePath) {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  const ext = path2.extname(filePath).toLowerCase();
  const mtimeMs = Math.round(info.mtimeMs);
  const size = info.size;
  if (ext === ".html" || ext === ".htm") {
    const raw = await readFile2(filePath, "utf8");
    const { text, sections } = extractHtmlContent(raw);
    return { fingerprint: sha1(text), sections, mtimeMs, size };
  }
  if (ext === ".md" || ext === ".markdown") {
    const raw = await readFile2(filePath, "utf8");
    const { text, sections } = extractMarkdownContent(raw, true);
    return { fingerprint: sha1(text), sections, mtimeMs, size };
  }
  if (ext === ".txt") {
    const raw = await readFile2(filePath, "utf8");
    const { text, sections } = extractMarkdownContent(raw, false);
    return { fingerprint: sha1(text), sections, mtimeMs, size };
  }
  if (size <= MAX_BINARY_HASH_BYTES) {
    const fingerprint = await hashFileBytes(filePath);
    return { fingerprint, sections: {}, mtimeMs, size };
  }
  return { fingerprint: `${size}:${mtimeMs}`, sections: {}, mtimeMs, size };
}
function diffChangedSections(prev, next) {
  const base = prev ?? {};
  const changed = [];
  for (const [heading, hash] of Object.entries(next)) {
    if (base[heading] !== hash) changed.push(heading);
  }
  return changed;
}
async function buildWorkspaceFileIndex(root) {
  const normRoot = normalizePath(root);
  const byExt = /* @__PURE__ */ new Map();
  const queue = [normRoot];
  while (queue.length > 0) {
    const dir = queue.pop();
    let entries;
    try {
      entries = await readdir2(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path2.join(dir, entry.name);
      if (isInsideStateDir(full, normRoot) || isIgnoredPath(full, normRoot)) continue;
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        const ext = path2.extname(entry.name).toLowerCase();
        let list = byExt.get(ext);
        if (list === void 0) {
          list = [];
          byExt.set(ext, list);
        }
        list.push(full);
      }
    }
  }
  return { byExt, sizedByExt: /* @__PURE__ */ new Map() };
}
async function getFilesWithExt(root, ext, index, needSizes = true) {
  if (index === void 0) {
    const fresh = await buildWorkspaceFileIndex(root);
    return getFilesWithExt(root, ext, fresh, needSizes);
  }
  if (!needSizes) {
    return (index.byExt.get(ext) ?? []).map((absPath) => ({ absPath }));
  }
  const cached = index.sizedByExt.get(ext);
  if (cached !== void 0) return cached;
  const paths = index.byExt.get(ext) ?? [];
  const out = [];
  for (const absPath of paths) {
    try {
      const info = await stat(absPath);
      if (info.isFile()) out.push({ absPath, size: info.size });
    } catch {
    }
  }
  index.sizedByExt.set(ext, out);
  return out;
}
async function findMoveCandidates(root, missingAbsPath, fingerprint, knownSize, index) {
  const ext = path2.extname(missingAbsPath).toLowerCase();
  const base = path2.basename(missingAbsPath);
  const normMissing = normalizePath(missingAbsPath);
  const canFpSearch = fingerprint !== "" && knownSize !== void 0;
  const files = (await getFilesWithExt(root, ext, index, canFpSearch)).filter((item) => item.absPath !== normMissing);
  const fpMatches = [];
  if (canFpSearch) {
    const sizeFiltered = files.filter((item) => item.size === knownSize);
    for (const candidate of sizeFiltered) {
      try {
        const result = await computeFingerprint(candidate.absPath);
        if (result !== null && result.fingerprint === fingerprint) {
          fpMatches.push(candidate.absPath);
        }
      } catch {
      }
    }
  }
  if (fpMatches.length === 1) {
    return { unique: fpMatches[0], candidates: [fpMatches[0]] };
  }
  const nameMatches = files.filter((item) => path2.basename(item.absPath) === base).map((item) => item.absPath);
  if (fpMatches.length === 0 && nameMatches.length === 1) {
    return { unique: nameMatches[0], candidates: [nameMatches[0]] };
  }
  const seen = /* @__PURE__ */ new Set();
  const combined = [];
  for (const p of [...fpMatches, ...nameMatches]) {
    if (seen.has(p)) continue;
    seen.add(p);
    combined.push(p);
    if (combined.length >= 5) break;
  }
  return { candidates: combined };
}

// src/host/reports/signals.ts
import { homedir as homedir2 } from "node:os";
import path3 from "node:path";
var AGY_WRITE_TOOLS = /* @__PURE__ */ new Set([
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content"
]);
var AGY_PATH_KEYS = ["TargetFile", "Path", "AbsolutePath", "file_path", "path"];
var TRACKED_EXTS = allTrackedExtensions();
function parseJsonObject(raw) {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function extractPresentedFiles(event) {
  if (event.type !== "deliverables/presented") return [];
  const data = parseJsonObject(event.data);
  if (data === null || !Array.isArray(data.files)) return [];
  const out = [];
  for (const item of data.files) {
    const rec = parseJsonObject(item);
    if (rec === null || typeof rec.path !== "string" || rec.path.trim() === "") continue;
    out.push({
      path: rec.path.trim(),
      ...typeof rec.description === "string" && rec.description.trim() !== "" ? { description: rec.description.trim() } : {}
    });
  }
  return out;
}
function extractWriteCall(event) {
  if (event.type !== "tool/call") return null;
  const data = parseJsonObject(event.data);
  if (data === null || typeof data.name !== "string") return null;
  const name2 = data.name;
  const args = parseJsonObject(data.arguments);
  if (args === null) return null;
  if (name2 === "write" || name2 === "edit") {
    const filePath = args.file_path;
    if (typeof filePath === "string" && filePath.trim() !== "") {
      return { paths: [filePath.trim()], isEdit: name2 === "edit" };
    }
    return null;
  }
  if (name2 === "agy_tool") {
    const tool = typeof args.tool === "string" ? args.tool : "";
    if (!AGY_WRITE_TOOLS.has(tool)) return null;
    const input = parseJsonObject(args.input);
    if (input === null) return null;
    for (const key of AGY_PATH_KEYS) {
      const value = input[key];
      if (typeof value === "string" && value.trim() !== "") {
        return { paths: [value.trim()], isEdit: tool !== "write_file" };
      }
    }
  }
  return null;
}
function extractShellCommand(event) {
  if (event.type !== "tool/call") return null;
  const data = parseJsonObject(event.data);
  if (data === null || typeof data.name !== "string" || typeof data.callId !== "string") return null;
  const args = parseJsonObject(data.arguments);
  if (args === null) return null;
  if (data.name === "bash") {
    if (typeof args.command === "string" && args.command !== "") {
      return { callId: data.callId, command: args.command };
    }
    return null;
  }
  if (data.name === "agy_tool" && args.tool === "run_command") {
    const input = parseJsonObject(args.input);
    const cmd = input?.CommandLine;
    if (typeof cmd === "string" && cmd !== "") {
      return { callId: data.callId, command: cmd };
    }
  }
  return null;
}
function extractToolResultCallId(event) {
  if (event.type !== "tool/result") return null;
  const data = parseJsonObject(event.data);
  if (data === null) return null;
  const message = parseJsonObject(data.message);
  if (message !== null && typeof message.toolCallId === "string") return message.toolCallId;
  if (typeof data.callId === "string") return data.callId;
  return null;
}
function expandTilde(token) {
  if (token === "~") return homedir2();
  if (token.startsWith("~/")) return path3.join(homedir2(), token.slice(2));
  return token;
}
function hasTrackedExtension(token) {
  const ext = path3.extname(token).toLowerCase();
  if (ext === "" || !TRACKED_EXTS.has(ext)) return false;
  const base = path3.basename(token);
  return base.length > ext.length;
}
function extractCommandPaths(command, baseCwd) {
  let effectiveCwd = baseCwd;
  const cdMatch = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))(?:\s*(?:&&|;|\n|\|))/.exec(command);
  if (cdMatch !== null) {
    const rawDir = cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? "";
    if (rawDir !== "" && !rawDir.includes("$")) {
      effectiveCwd = path3.resolve(baseCwd, expandTilde(rawDir));
    }
  }
  const rawTokens = [];
  const tokenRe = /"([^"\n]+)"|'([^'\n]+)'|([^\s"'`;|&<>()]+)/g;
  let match;
  while ((match = tokenRe.exec(command)) !== null) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (raw === "") continue;
    rawTokens.push(raw);
  }
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (let token of rawTokens) {
    const eqIdx = token.indexOf("=");
    if (eqIdx >= 0 && !token.includes(" ")) {
      token = token.slice(eqIdx + 1);
    }
    token = token.replace(/[,;:)]+$/, "");
    if (token === "" || token.startsWith("-")) continue;
    if (/^(?:https?|file|ftp):\/\//i.test(token)) continue;
    if (/[*?<>$]/.test(token)) continue;
    if (token.includes("\n")) continue;
    if (!hasTrackedExtension(token)) continue;
    if (/[\[\]{}]/.test(token)) continue;
    const resolved = path3.resolve(effectiveCwd, expandTilde(token));
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}
function commandMentionsBasename(command, absPath) {
  const base = path3.basename(absPath);
  if (base === "") return false;
  return command.includes(base);
}

// src/host/reports/state-file.ts
import { randomBytes } from "node:crypto";
import { mkdir as mkdir2, readFile as readFile3, rename as rename2, writeFile as writeFile2 } from "node:fs/promises";
import { homedir as homedir3 } from "node:os";
import path4 from "node:path";
function defaultDshHome(env = process.env) {
  return env["DSH_HOME"] ?? path4.join(homedir3(), ".dsh");
}
function defaultCursorPath(dshHome = defaultDshHome()) {
  return path4.join(dshHome, "talk-pages", "report-cursors.json");
}
function defaultStateFilePath(root) {
  return path4.join(normalizePath(root), STATE_DIR_NAME, STATE_FILE_NAME);
}
function createEmptyState() {
  return {
    version: 1,
    updatedAt: 0,
    excludeRules: [],
    excludeUpdatedAt: 0,
    files: {}
  };
}
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function sanitizeState(raw) {
  if (!isPlainObject(raw)) return createEmptyState();
  const files = {};
  if (isPlainObject(raw.files)) {
    for (const [key, value] of Object.entries(raw.files)) {
      if (isPlainObject(value) && typeof value.kind === "string" && isPlainObject(value.owner)) {
        files[key] = value;
      }
    }
  }
  const excludeRules = Array.isArray(raw.excludeRules) ? raw.excludeRules.filter((item) => typeof item === "string") : [];
  return {
    version: 1,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    excludeRules,
    excludeUpdatedAt: typeof raw.excludeUpdatedAt === "number" ? raw.excludeUpdatedAt : 0,
    files
  };
}
async function loadStateFile(filePath) {
  try {
    const raw = await readFile3(filePath, "utf8");
    return sanitizeState(JSON.parse(raw));
  } catch {
    return createEmptyState();
  }
}
function mergeStateFiles(local, incoming) {
  let changed = false;
  const mergedFiles = { ...local.files };
  for (const [key, inRec] of Object.entries(incoming.files)) {
    const curRec = mergedFiles[key];
    if (curRec === void 0 || inRec.updatedAt > curRec.updatedAt) {
      mergedFiles[key] = inRec;
      changed = true;
    }
  }
  let excludeRules = local.excludeRules;
  let excludeUpdatedAt = local.excludeUpdatedAt;
  if (incoming.excludeUpdatedAt > local.excludeUpdatedAt) {
    excludeRules = [...incoming.excludeRules];
    excludeUpdatedAt = incoming.excludeUpdatedAt;
    changed = true;
  }
  const updatedAt = Math.max(local.updatedAt, incoming.updatedAt);
  return {
    merged: {
      version: 1,
      updatedAt,
      excludeRules,
      excludeUpdatedAt,
      files: mergedFiles
    },
    changed
  };
}
async function writeJsonAtomic(filePath, data) {
  const dir = path4.dirname(filePath);
  await mkdir2(dir, { recursive: true });
  const tmp = path4.join(dir, `.${path4.basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  await writeFile2(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  await rename2(tmp, filePath);
}
async function saveStateFileAtomic(filePath, state) {
  await writeJsonAtomic(filePath, state);
}
async function loadCursors(filePath) {
  try {
    const raw = JSON.parse(await readFile3(filePath, "utf8"));
    if (!isPlainObject(raw)) return {};
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        out[key] = { seq: value };
      } else if (isPlainObject(value) && typeof value.seq === "number" && Number.isFinite(value.seq)) {
        out[key] = {
          seq: value.seq,
          ...typeof value.size === "number" && Number.isFinite(value.size) ? { size: value.size } : {},
          ...typeof value.mtimeMs === "number" && Number.isFinite(value.mtimeMs) ? { mtimeMs: value.mtimeMs } : {}
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}
async function saveCursorsAtomic(filePath, cursors) {
  await writeJsonAtomic(filePath, cursors);
}

// src/host/reports/watcher.ts
import { existsSync as existsSync2, watch as watch2 } from "node:fs";
import path5 from "node:path";
var WorkspaceWatcher = class {
  constructor(options) {
    this.options = options;
    this.root = normalizePath(options.root);
    this.debounceMs = options.debounceMs ?? 1500;
  }
  options;
  root;
  debounceMs;
  timers = /* @__PURE__ */ new Map();
  stateTimer;
  watcher;
  closed = false;
  start() {
    if (this.closed || this.watcher !== void 0) return;
    if (!existsSync2(this.root)) return;
    try {
      this.watcher = watch2(this.root, { recursive: true, persistent: false }, (_eventType, filename) => {
        if (this.closed || typeof filename !== "string" || filename === "") return;
        const absPath = normalizePath(path5.join(this.root, filename));
        if (isStateFilePath(absPath, this.root)) {
          this.scheduleStateReload();
          return;
        }
        if (isInsideStateDir(absPath, this.root)) return;
        const known = this.options.isKnownPath(absPath);
        if (!known && (isIgnoredPath(absPath, this.root) || !isReportOrDataKind(absPath))) return;
        this.schedulePath(absPath);
      });
      this.watcher.on("error", (error) => {
        this.options.warn?.(`[dsh-talk-pages] watcher error for ${this.root}: ${String(error)}`);
      });
    } catch (error) {
      this.options.warn?.(`[dsh-talk-pages] cannot watch ${this.root}: ${String(error)}`);
    }
  }
  scheduleStateReload() {
    if (this.stateTimer !== void 0) clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => {
      this.stateTimer = void 0;
      if (!this.closed) this.options.onStateFileChange();
    }, Math.min(this.debounceMs, 500));
    this.stateTimer.unref?.();
  }
  schedulePath(absPath) {
    const existing = this.timers.get(absPath);
    if (existing !== void 0) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(absPath);
      if (!this.closed) this.options.onFileChange(absPath);
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(absPath, timer);
  }
  dispose() {
    this.closed = true;
    if (this.stateTimer !== void 0) {
      clearTimeout(this.stateTimer);
      this.stateTimer = void 0;
    }
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    try {
      this.watcher?.close();
    } catch {
    }
    this.watcher = void 0;
  }
};

// src/host/reports/zstd.ts
import { existsSync as existsSync3 } from "node:fs";
import { readdir as readdir3, readFile as readFile4 } from "node:fs/promises";
import path6 from "node:path";
import { zstdDecompressSync } from "node:zlib";
var ZSTD_MAGIC = 4247762216;
var SKIPPABLE_MAGIC_MASK = 4294967280;
var SKIPPABLE_MAGIC = 407710288;
var SESSION_LOG_NAME = "session.v4.jsonl.zstd";
function decompressZstdConcat(buf) {
  const chunks = [];
  let off = 0;
  while (off + 4 <= buf.length) {
    const magic = buf.readUInt32LE(off);
    if ((magic & SKIPPABLE_MAGIC_MASK) === SKIPPABLE_MAGIC) {
      if (off + 8 > buf.length) break;
      off += 8 + buf.readUInt32LE(off + 4);
      continue;
    }
    if (magic !== ZSTD_MAGIC) break;
    const start = off;
    off += 4;
    if (off >= buf.length) break;
    const fhd = buf[off++];
    const fcsFlag = fhd >>> 6;
    const singleSeg = (fhd & 32) !== 0;
    const hasChecksum = (fhd & 4) !== 0;
    const dictFlag = fhd & 3;
    if (!singleSeg) off += 1;
    off += dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4;
    off += fcsFlag === 0 ? singleSeg ? 1 : 0 : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
    let ok = true;
    while (off + 3 <= buf.length) {
      const hdr = buf[off] | buf[off + 1] << 8 | buf[off + 2] << 16;
      off += 3;
      const last = hdr & 1;
      const btype = hdr >>> 1 & 3;
      const bsize = hdr >>> 3;
      if (btype === 1) {
        off += 1;
      } else if (btype === 0 || btype === 2) {
        off += bsize;
      } else {
        ok = false;
        break;
      }
      if (last !== 0) break;
    }
    if (!ok || hasChecksum && off + 4 > buf.length || off > buf.length) break;
    if (hasChecksum) off += 4;
    try {
      chunks.push(zstdDecompressSync(buf.subarray(start, off)));
    } catch {
      break;
    }
  }
  return Buffer.concat(chunks);
}
async function listSessionCwdDirs(dshHome) {
  const sessionsDir = path6.join(dshHome, "sessions");
  try {
    const entries = await readdir3(sessionsDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}
async function buildSessionLogIndex(dshHome) {
  const sessionsDir = path6.join(dshHome, "sessions");
  const map = /* @__PURE__ */ new Map();
  const cwdDirs = await listSessionCwdDirs(dshHome);
  for (const cwdDir of cwdDirs) {
    const fullCwd = path6.join(sessionsDir, cwdDir);
    let children;
    try {
      children = await readdir3(fullCwd);
    } catch {
      continue;
    }
    for (const dirName of children) {
      const logPath = path6.join(fullCwd, dirName, SESSION_LOG_NAME);
      if (!existsSync3(logPath)) continue;
      map.set(dirName, logPath);
      const canon = canonicalSessionId(dirName);
      if (!map.has(canon)) map.set(canon, logPath);
    }
  }
  return map;
}
async function readSessionLog(logPath, afterSeq) {
  const raw = await readFile4(logPath);
  const text = decompressZstdConcat(raw).toString("utf8");
  const lines = text.split("\n");
  let header = null;
  const events = [];
  let maxSeq = afterSeq;
  for (const line of lines) {
    if (line === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed.type === "session") {
      if (typeof parsed.id === "string") {
        header = {
          id: parsed.id,
          ...typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {},
          ...typeof parsed.parentSession === "string" ? { parentSession: parsed.parentSession } : {},
          ...typeof parsed.createdAt === "number" ? { createdAt: parsed.createdAt } : {}
        };
      }
      continue;
    }
    const seq = parsed.seq;
    if (typeof seq !== "number") continue;
    if (seq > maxSeq) maxSeq = seq;
    if (seq <= afterSeq) continue;
    events.push({
      type: String(parsed.type ?? ""),
      seq,
      time: typeof parsed.time === "number" ? parsed.time : Date.now(),
      data: parsed.data
    });
  }
  return { header, events, maxSeq };
}

// src/host/reports/tracker.ts
var MAX_TOUCHED_BY = 20;
var SHELL_PRE_WINDOW_MS = 5e3;
var SHELL_POST_WINDOW_MS = 3e4;
var WATCHER_RECENT_CALL_MS = 3e4;
var SCAN_CONCURRENCY = 4;
var SCAN_EVENT_YIELD_EVERY = 100;
var STATE_SAVE_DEBOUNCE_MS = 1e3;
var CHANGE_NOTIFY_DEBOUNCE_MS = 150;
function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}
var RELEVANT_LIVE_EVENTS = /* @__PURE__ */ new Set([
  "deliverables/presented",
  "tool/call",
  "tool/result",
  "working-directory/change"
]);
function extractWorkingDirectory(event) {
  if (event.type !== "working-directory/change") return null;
  const data = event.data;
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const cwd = data.cwd;
    if (typeof cwd === "string" && cwd.trim() !== "") return normalizePath(cwd.trim());
  }
  return null;
}
function defaultOpenFile(targetPath, reveal) {
  return new Promise((resolve, reject) => {
    let cmd;
    let args;
    if (process.platform === "darwin") {
      cmd = "open";
      args = reveal ? ["-R", targetPath] : [targetPath];
    } else if (process.platform === "win32") {
      cmd = "explorer";
      args = reveal ? [`/select,${targetPath}`] : [targetPath];
    } else {
      cmd = "xdg-open";
      args = [reveal ? path7.dirname(targetPath) : targetPath];
    }
    try {
      const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
      child.once("error", reject);
      child.unref();
      resolve();
    } catch (error) {
      reject(error);
    }
  });
}
async function readRegisteredWorkspacePathsFromDisk(dshHome) {
  try {
    const raw = JSON.parse(await readFile5(path7.join(dshHome, "storages", "workspace.json"), "utf8"));
    const table = raw.tables?.workspaces ?? {};
    return Object.values(table).map((entry) => typeof entry?.path === "string" ? normalizePath(entry.path) : "").filter((p) => p !== "");
  } catch {
    return [];
  }
}
var ReportsTracker = class {
  constructor(options) {
    this.options = options;
    this.dshHome = options.dshHome ?? defaultDshHome();
    this.cursorPath = options.cursorPath ?? defaultCursorPath(this.dshHome);
    this.enableWatcher = options.enableWatcher ?? true;
    this.watcherDebounceMs = options.watcherDebounceMs ?? 1500;
    this.saveDebounceMs = options.saveDebounceMs ?? STATE_SAVE_DEBOUNCE_MS;
    this.opener = options.opener ?? defaultOpenFile;
    this.readLogFn = options.readLog ?? readSessionLog;
  }
  options;
  dshHome;
  cursorPath;
  enableWatcher;
  watcherDebounceMs;
  saveDebounceMs;
  opener;
  readLogFn;
  buckets = /* @__PURE__ */ new Map();
  headersByCanonical = /* @__PURE__ */ new Map();
  currentCwdByCanonical = /* @__PURE__ */ new Map();
  sessionQueues = /* @__PURE__ */ new Map();
  cardSessionsByCanonical = /* @__PURE__ */ new Map();
  openShellCalls = /* @__PURE__ */ new Map();
  recentShellCalls = [];
  externalExcludeCache = /* @__PURE__ */ new Map();
  sessionLogIndex;
  registeredRoots = [];
  cursors = {};
  cursorsLoaded = false;
  cursorSaveTimer;
  initPromise;
  disposed = false;
  /** Initialize caches, load cursors, and trigger initial catch-up scan. */
  start() {
    if (this.initPromise !== void 0) return this.initPromise;
    this.initPromise = this.doStart().catch((error) => {
      this.options.warn?.(`[dsh-talk-pages] reports init failed: ${String(error)}`);
    });
    return this.initPromise;
  }
  async doStart() {
    await this.ensureCursorsLoaded();
    await this.refreshIndex();
    const roots = this.getActiveRoots();
    for (const root of roots) {
      await this.ensureBucket(root);
    }
    if (this.disposed) return;
    for (const root of roots) {
      void this.scanRoot(root, { fromStart: false });
    }
  }
  async ensureCursorsLoaded() {
    if (this.cursorsLoaded) return;
    this.cursors = await loadCursors(this.cursorPath);
    this.cursorsLoaded = true;
  }
  /** Refresh registered workspace roots, session headers, and card sessions. */
  async refreshIndex() {
    const roots = /* @__PURE__ */ new Set();
    if (this.options.listWorkspacePaths !== void 0) {
      try {
        for (const p of await this.options.listWorkspacePaths()) {
          if (p !== "") roots.add(normalizePath(p));
        }
      } catch {
      }
    }
    for (const p of await readRegisteredWorkspacePathsFromDisk(this.dshHome)) {
      roots.add(p);
    }
    this.registeredRoots = [...roots];
    if (this.options.sessionQuery !== void 0) {
      try {
        const records = await this.options.sessionQuery.listSessions();
        for (const record of records) {
          this.recordHeader({
            id: record.header.id,
            ...record.header.cwd !== void 0 ? { cwd: record.header.cwd } : {},
            ...record.header.parentSession !== void 0 ? { parentSession: record.header.parentSession } : {},
            createdAt: record.header.createdAt
          });
        }
      } catch {
      }
    }
    try {
      const store = await this.options.storeReady;
      this.cardSessionsByCanonical.clear();
      for (const [, card] of store.cards.entries()) {
        this.cardSessionsByCanonical.set(canonicalSessionId(card.sessionId), card.sessionId);
      }
    } catch {
    }
  }
  recordHeader(header) {
    const key = canonicalSessionId(header.id);
    const prev = this.headersByCanonical.get(key);
    this.headersByCanonical.set(key, {
      id: header.id,
      cwd: header.cwd ?? prev?.cwd,
      parentSession: header.parentSession ?? prev?.parentSession,
      createdAt: header.createdAt ?? prev?.createdAt
    });
  }
  /** Find the nearest ancestor (including self) that is a card session. */
  resolveRootSessionId(sessionId) {
    const visited = /* @__PURE__ */ new Set();
    let cur = canonicalSessionId(sessionId);
    while (cur !== void 0 && cur !== "" && !visited.has(cur)) {
      visited.add(cur);
      const cardSessionId = this.cardSessionsByCanonical.get(cur);
      if (cardSessionId !== void 0) return cardSessionId;
      const header = this.headersByCanonical.get(cur);
      if (header?.parentSession === void 0 || header.parentSession === "") break;
      cur = canonicalSessionId(header.parentSession);
    }
    return void 0;
  }
  /** Resolve workspace root for a card session using longest-match against registered roots. */
  resolveWorkspaceRootForSession(sessionId) {
    const header = this.headersByCanonical.get(canonicalSessionId(sessionId));
    const cwd = header?.cwd;
    if (cwd === void 0 || cwd === "") return void 0;
    return findWorkspaceRoot(cwd, this.registeredRoots) ?? normalizePath(cwd);
  }
  /** All known workspace roots that are registered or hold card sessions. */
  getActiveRoots() {
    const roots = new Set(this.registeredRoots.map(normalizePath));
    for (const cardSessionId of this.cardSessionsByCanonical.values()) {
      const root = this.resolveWorkspaceRootForSession(cardSessionId);
      if (root !== void 0) roots.add(root);
    }
    return [...roots];
  }
  /** Card session ids mapped to a given workspace root. */
  getCardSessionsForRoot(root) {
    const normRoot = normalizePath(root);
    const out = [];
    for (const cardSessionId of this.cardSessionsByCanonical.values()) {
      if (this.resolveWorkspaceRootForSession(cardSessionId) === normRoot) {
        out.push(cardSessionId);
      }
    }
    return out;
  }
  getAllowedRoot(rawRoot) {
    const normRoot = normalizePath(rawRoot);
    if (this.buckets.has(normRoot)) return normRoot;
    for (const root of this.getActiveRoots()) {
      if (root === normRoot) return normRoot;
    }
    return null;
  }
  async ensureBucket(root) {
    const normRoot = normalizePath(root);
    let bucket = this.buckets.get(normRoot);
    if (bucket !== void 0) {
      if (!bucket.loaded) {
        bucket.state = await loadStateFile(bucket.stateFilePath);
        bucket.loaded = true;
      }
      return bucket;
    }
    const stateFilePath = this.options.stateFilePathForRoot?.(normRoot) ?? defaultStateFilePath(normRoot);
    const state = await loadStateFile(stateFilePath);
    bucket = {
      root: normRoot,
      stateFilePath,
      state,
      loaded: true,
      scanning: false
    };
    this.buckets.set(normRoot, bucket);
    if (this.enableWatcher && !this.disposed) {
      const hasCardSessions = this.getCardSessionsForRoot(normRoot).length > 0;
      if (hasCardSessions) this.startWatcher(bucket);
    }
    return bucket;
  }
  startWatcher(bucket) {
    if (bucket.watcher !== void 0 || this.disposed || !this.enableWatcher) return;
    const watcher = new WorkspaceWatcher({
      root: bucket.root,
      debounceMs: this.watcherDebounceMs,
      onStateFileChange: () => {
        void this.reloadAndMergeBucket(bucket);
      },
      onFileChange: (absPath) => {
        void this.handleWatchedFile(bucket, absPath);
      },
      isKnownPath: (absPath) => {
        const { key } = toStateKey(absPath, bucket.root);
        return bucket.state.files[key] !== void 0;
      },
      warn: this.options.warn
    });
    watcher.start();
    bucket.watcher = watcher;
  }
  async reloadAndMergeBucket(bucket) {
    const incoming = await loadStateFile(bucket.stateFilePath);
    const { merged, changed } = mergeStateFiles(bucket.state, incoming);
    if (changed) {
      bucket.state = merged;
      this.notifyChange(bucket);
    }
  }
  scheduleSave(bucket) {
    bucket.state.updatedAt = Math.max(bucket.state.updatedAt, Date.now());
    if (this.saveDebounceMs <= 0) {
      void saveStateFileAtomic(bucket.stateFilePath, bucket.state).catch((error) => {
        this.options.warn?.(`[dsh-talk-pages] failed to save reports state: ${String(error)}`);
      });
      return;
    }
    if (bucket.saveTimer !== void 0) clearTimeout(bucket.saveTimer);
    bucket.saveTimer = setTimeout(() => {
      bucket.saveTimer = void 0;
      void saveStateFileAtomic(bucket.stateFilePath, bucket.state).catch((error) => {
        this.options.warn?.(`[dsh-talk-pages] failed to save reports state: ${String(error)}`);
      });
    }, this.saveDebounceMs);
    bucket.saveTimer.unref?.();
  }
  /** Force pending state and cursor writes to disk immediately. */
  async flush() {
    for (const bucket of this.buckets.values()) {
      if (bucket.saveTimer !== void 0) {
        clearTimeout(bucket.saveTimer);
        bucket.saveTimer = void 0;
      }
      if (bucket.loaded) {
        await saveStateFileAtomic(bucket.stateFilePath, bucket.state);
      }
    }
    if (this.cursorSaveTimer !== void 0) {
      clearTimeout(this.cursorSaveTimer);
      this.cursorSaveTimer = void 0;
    }
    if (this.cursorsLoaded) {
      await saveCursorsAtomic(this.cursorPath, this.cursors);
    }
  }
  scheduleCursorSave() {
    if (this.cursorSaveTimer !== void 0) return;
    this.cursorSaveTimer = setTimeout(() => {
      this.cursorSaveTimer = void 0;
      void saveCursorsAtomic(this.cursorPath, this.cursors).catch((error) => {
        this.options.warn?.(`[dsh-talk-pages] failed to save report cursors: ${String(error)}`);
      });
    }, 1e3);
    this.cursorSaveTimer.unref?.();
  }
  notifyChange(bucket) {
    if (this.options.onChange === void 0) return;
    if (bucket.notifyTimer !== void 0) return;
    bucket.notifyTimer = setTimeout(() => {
      bucket.notifyTimer = void 0;
      if (!this.disposed) this.options.onChange?.(bucket.root);
    }, CHANGE_NOTIFY_DEBOUNCE_MS);
    bucket.notifyTimer.unref?.();
  }
  /** Called when a card is added/changed in `store.cards`. */
  async handleCardAdded(sessionId) {
    await this.ensureCursorsLoaded();
    await this.refreshIndex();
    const root = this.resolveWorkspaceRootForSession(sessionId);
    if (root === void 0) return;
    const bucket = await this.ensureBucket(root);
    if (this.enableWatcher && !this.disposed) this.startWatcher(bucket);
    await this.scanSessionsForRoot(bucket, [sessionId], { fromStart: false });
  }
  /**
   * Handle a live `session/event` emission from the DSH host.
   * Returns synchronously (no I/O) for irrelevant event types, and serializes
   * processing per canonical session id so order and cursors stay monotonic.
   */
  handleLiveEvent(header, event) {
    if (this.disposed) return Promise.resolve();
    if (!RELEVANT_LIVE_EVENTS.has(event.type)) return Promise.resolve();
    const canonical = canonicalSessionId(header.id);
    const prev = this.sessionQueues.get(canonical) ?? Promise.resolve();
    const next = prev.then(() => this.processLiveEventSerial(header, event)).catch((error) => {
      this.options.warn?.(`[dsh-talk-pages] reports live event failed: ${String(error)}`);
    }).finally(() => {
      if (this.sessionQueues.get(canonical) === next) {
        this.sessionQueues.delete(canonical);
      }
    });
    this.sessionQueues.set(canonical, next);
    return next;
  }
  async processLiveEventSerial(header, event) {
    if (this.disposed) return;
    await this.ensureCursorsLoaded();
    this.recordHeader(header);
    const canonical = canonicalSessionId(header.id);
    const lastSeq = this.cursors[canonical]?.seq ?? -1;
    if (event.seq <= lastSeq) return;
    const nextCwd = extractWorkingDirectory(event);
    if (nextCwd !== null) {
      this.currentCwdByCanonical.set(canonical, nextCwd);
      if (event.seq > (this.cursors[canonical]?.seq ?? -1)) {
        this.cursors[canonical] = { seq: event.seq };
        this.scheduleCursorSave();
      }
      return;
    }
    const rootSessionId = this.resolveRootSessionId(header.id);
    if (rootSessionId === void 0) return;
    const workspaceRoot = this.resolveWorkspaceRootForSession(rootSessionId);
    if (workspaceRoot === void 0) return;
    const bucket = await this.ensureBucket(workspaceRoot);
    if (this.enableWatcher && !this.disposed) this.startWatcher(bucket);
    const sessionCwd = this.currentCwdByCanonical.get(canonical) ?? header.cwd ?? this.headersByCanonical.get(canonical)?.cwd ?? workspaceRoot;
    const changed = await this.processEvent(bucket, rootSessionId, sessionCwd, event, true);
    if (event.seq > (this.cursors[canonical]?.seq ?? -1)) {
      this.cursors[canonical] = { seq: event.seq };
      this.scheduleCursorSave();
    }
    if (changed) {
      this.scheduleSave(bucket);
      this.notifyChange(bucket);
    }
  }
  pushTouch(record, sessionId, at, how) {
    const exists = record.touchedBy.some(
      (t) => t.sessionId === sessionId && t.at === at && t.how === how
    );
    if (!exists) {
      record.touchedBy.unshift({ sessionId, at, how });
      record.touchedBy.sort((a, b) => b.at - a.at);
      if (record.touchedBy.length > MAX_TOUCHED_BY) {
        record.touchedBy.length = MAX_TOUCHED_BY;
      }
    }
    if (at >= record.lastChangeBy.at) {
      record.lastChangeBy = { sessionId, at };
    }
  }
  async upsertFileSignal(bucket, absPath, opts) {
    const normPath = normalizePath(absPath);
    const { key } = toStateKey(normPath, bucket.root);
    const existing = bucket.state.files[key];
    const fp = opts.fingerprintNow ?? true ? await computeFingerprint(normPath) : null;
    if (existing === void 0 && opts.requireExists === true && fp === null) {
      return false;
    }
    const now = Date.now();
    const eventTime = opts.at || now;
    if (existing === void 0) {
      const record = {
        updatedAt: now,
        kind: classifyKind(normPath),
        owner: { sessionId: opts.sessionId, how: opts.how },
        touchedBy: [{ sessionId: opts.sessionId, at: eventTime, how: opts.touchHow }],
        lastChangeBy: { sessionId: opts.sessionId, at: eventTime },
        firstSeenAt: eventTime,
        fingerprint: fp?.fingerprint ?? "",
        sections: fp?.sections ?? {},
        ...fp !== null ? { size: fp.size, modifiedAt: fp.mtimeMs } : {},
        ...opts.description !== void 0 ? { description: opts.description } : {},
        candidate: opts.candidate === true,
        missing: null,
        movedFrom: null
      };
      bucket.state.files[key] = record;
      return true;
    }
    let changed = false;
    if (opts.overrideOwner === true && existing.owner.how !== "presented") {
      existing.owner = { sessionId: opts.sessionId, how: opts.how };
      changed = true;
    } else if (opts.how === "presented" && existing.owner.how !== "presented") {
      existing.owner = { sessionId: opts.sessionId, how: "presented" };
      changed = true;
    }
    if (opts.candidate === false && existing.candidate === true) {
      existing.candidate = false;
      changed = true;
    }
    if (opts.description !== void 0 && opts.description !== existing.description) {
      existing.description = opts.description;
      changed = true;
    }
    if (fp !== null) {
      if (fp.fingerprint !== existing.fingerprint) {
        existing.fingerprint = fp.fingerprint;
        existing.sections = fp.sections;
        changed = true;
      }
      existing.size = fp.size;
      existing.modifiedAt = fp.mtimeMs;
      if (existing.missing != null) {
        existing.missing = null;
        changed = true;
      }
    }
    if (eventTime < existing.firstSeenAt) {
      existing.firstSeenAt = eventTime;
      changed = true;
    }
    const prevTouchCount = existing.touchedBy.length;
    const prevLastAt = existing.lastChangeBy.at;
    this.pushTouch(existing, opts.sessionId, eventTime, opts.touchHow);
    if (existing.touchedBy.length !== prevTouchCount || existing.lastChangeBy.at !== prevLastAt) {
      changed = true;
    }
    if (changed) existing.updatedAt = now;
    return changed;
  }
  async processEvent(bucket, rootSessionId, sessionCwd, event, isLive) {
    let changed = false;
    if (event.type === "deliverables/presented") {
      const files = extractPresentedFiles(event);
      for (const file of files) {
        const absPath = normalizePath(path7.resolve(sessionCwd, file.path));
        const didChange = await this.upsertFileSignal(bucket, absPath, {
          sessionId: rootSessionId,
          how: "presented",
          touchHow: "presented",
          at: event.time,
          ...file.description !== void 0 ? { description: file.description } : {},
          candidate: false,
          overrideOwner: true
        });
        if (didChange) changed = true;
        if (isLive) {
          const { key } = toStateKey(absPath, bucket.root);
          const rec = bucket.state.files[key];
          if (rec !== void 0 && rec.fingerprint === "" && rec.missing == null) {
            if (await this.handleDisappearedFile(bucket, key, absPath, rec)) {
              changed = true;
            }
          }
        }
      }
      return changed;
    }
    const writeCall = extractWriteCall(event);
    if (writeCall !== null) {
      for (const rawPath of writeCall.paths) {
        const absPath = normalizePath(path7.resolve(sessionCwd, rawPath));
        if (!isInsideRoot(absPath, bucket.root)) continue;
        if (isIgnoredPath(absPath, bucket.root)) continue;
        if (!isReportOrDataKind(absPath)) continue;
        const didChange = await this.upsertFileSignal(bucket, absPath, {
          sessionId: rootSessionId,
          how: "written",
          touchHow: writeCall.isEdit ? "edited" : "written",
          at: event.time,
          candidate: false,
          requireExists: true
        });
        if (didChange) changed = true;
      }
      return changed;
    }
    const shellCall = extractShellCommand(event);
    if (shellCall !== null) {
      const tracked = {
        callId: shellCall.callId,
        rootSessionId,
        workspaceRoot: bucket.root,
        cwd: sessionCwd,
        command: shellCall.command,
        startedAt: event.time,
        liveStartedAt: isLive ? Date.now() : event.time,
        evaluated: false
      };
      this.openShellCalls.set(shellCall.callId, tracked);
      return false;
    }
    const resultCallId = extractToolResultCallId(event);
    if (resultCallId !== null) {
      const call = this.openShellCalls.get(resultCallId);
      if (call !== void 0) {
        call.endedAt = event.time;
        call.liveEndedAt = isLive ? Date.now() : event.time;
        this.openShellCalls.delete(resultCallId);
        if (isLive) this.pushRecentShellCall(call);
        const didChange = await this.evaluateShellCall(bucket, call);
        if (didChange) changed = true;
      }
      return changed;
    }
    return false;
  }
  pushRecentShellCall(call) {
    this.recentShellCalls.push(call);
    const cutoff = Date.now() - WATCHER_RECENT_CALL_MS * 2;
    while (this.recentShellCalls.length > 0 && (this.recentShellCalls[0].liveEndedAt ?? 0) < cutoff) {
      this.recentShellCalls.shift();
    }
  }
  async evaluateShellCall(bucket, call) {
    if (call.evaluated) return false;
    call.evaluated = true;
    const paths = extractCommandPaths(call.command, call.cwd);
    if (paths.length === 0) return false;
    const windowStart = call.startedAt - SHELL_PRE_WINDOW_MS;
    const windowEnd = (call.endedAt ?? call.startedAt) + SHELL_POST_WINDOW_MS;
    let changed = false;
    for (const absPath of paths) {
      if (!isInsideRoot(absPath, bucket.root)) continue;
      if (isIgnoredPath(absPath, bucket.root)) continue;
      if (!isReportOrDataKind(absPath)) continue;
      let info;
      try {
        info = await stat2(absPath);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;
      const mtimeMs = Math.round(info.mtimeMs);
      if (mtimeMs < windowStart || mtimeMs > windowEnd) continue;
      const didChange = await this.upsertFileSignal(bucket, absPath, {
        sessionId: call.rootSessionId,
        how: "command",
        touchHow: "command",
        at: call.endedAt ?? call.startedAt,
        candidate: false,
        requireExists: true
      });
      if (didChange) changed = true;
    }
    return changed;
  }
  /** Signal 4: handle a debounced fs.watch event inside a workspace root. */
  async handleWatchedFile(bucket, absPath) {
    if (this.disposed) return;
    const normPath = normalizePath(absPath);
    const { key } = toStateKey(normPath, bucket.root);
    const existing = bucket.state.files[key];
    const fp = await computeFingerprint(normPath);
    const now = Date.now();
    if (fp === null) {
      if (existing === void 0) return;
      const moved = await this.handleDisappearedFile(bucket, key, normPath, existing);
      if (moved) {
        this.scheduleSave(bucket);
        this.notifyChange(bucket);
      }
      return;
    }
    const activeCalls = this.getActiveShellCalls(bucket.root, now);
    const activeByRoot = /* @__PURE__ */ new Map();
    for (const call of activeCalls) {
      const list = activeByRoot.get(call.rootSessionId) ?? [];
      list.push(call);
      activeByRoot.set(call.rootSessionId, list);
    }
    if (activeByRoot.size === 0) {
      if (existing === void 0) return;
      if (fp.fingerprint === existing.fingerprint && fp.mtimeMs === existing.modifiedAt && existing.missing == null) {
        return;
      }
      existing.fingerprint = fp.fingerprint;
      existing.sections = fp.sections;
      existing.size = fp.size;
      existing.modifiedAt = fp.mtimeMs;
      existing.lastChangeBy = { sessionId: null, at: now };
      if (existing.missing != null) existing.missing = null;
      existing.updatedAt = now;
      this.scheduleSave(bucket);
      this.notifyChange(bucket);
      return;
    }
    let targetRootSessionId;
    let isCandidate;
    if (activeByRoot.size === 1) {
      const [onlyRoot, calls] = [...activeByRoot.entries()][0];
      targetRootSessionId = onlyRoot;
      const mentioned = calls.some((call) => commandMentionsBasename(call.command, normPath));
      isCandidate = !mentioned;
    } else {
      const newest = [...activeCalls].sort((a, b) => b.liveStartedAt - a.liveStartedAt)[0];
      targetRootSessionId = newest.rootSessionId;
      isCandidate = true;
    }
    const didChange = await this.upsertFileSignal(bucket, normPath, {
      sessionId: targetRootSessionId,
      how: "command",
      touchHow: "command",
      at: now,
      candidate: existing === void 0 ? isCandidate : existing.candidate === true && isCandidate,
      requireExists: true
    });
    if (didChange) {
      this.scheduleSave(bucket);
      this.notifyChange(bucket);
    }
  }
  getActiveShellCalls(workspaceRoot, now) {
    const out = [];
    for (const call of this.openShellCalls.values()) {
      if (call.workspaceRoot === workspaceRoot) out.push(call);
    }
    for (const call of this.recentShellCalls) {
      if (call.workspaceRoot !== workspaceRoot) continue;
      if (call.liveEndedAt !== void 0 && now - call.liveEndedAt < WATCHER_RECENT_CALL_MS) {
        out.push(call);
      }
    }
    return out;
  }
  async handleDisappearedFile(bucket, oldKey, oldAbsPath, record, fileIndex) {
    const wasPresented = record.owner.how === "presented" || record.touchedBy.some((t) => t.how === "presented");
    if (record.fingerprint === "" && !wasPresented) return false;
    const search = await findMoveCandidates(bucket.root, oldAbsPath, record.fingerprint, record.size, fileIndex);
    const now = Date.now();
    if (search.unique !== void 0) {
      const { key: newKey } = toStateKey(search.unique, bucket.root);
      const fp = await computeFingerprint(search.unique);
      const movedFrom = fromStateKey(oldKey, bucket.root).rel ?? oldAbsPath;
      const existingTarget = bucket.state.files[newKey];
      if (existingTarget === void 0) {
        bucket.state.files[newKey] = {
          ...record,
          updatedAt: now,
          movedFrom,
          missing: null,
          ...fp !== null ? {
            fingerprint: fp.fingerprint,
            sections: fp.sections,
            size: fp.size,
            modifiedAt: fp.mtimeMs
          } : {}
        };
      } else {
        existingTarget.movedFrom = movedFrom;
        if (existingTarget.mark === void 0 && record.mark !== void 0) {
          existingTarget.mark = record.mark;
        }
        if ((existingTarget.note ?? "") === "" && (record.note ?? "") !== "") {
          existingTarget.note = record.note;
        }
        if (existingTarget.pinnedAt == null && record.pinnedAt != null) {
          existingTarget.pinnedAt = record.pinnedAt;
        }
        existingTarget.missing = null;
        existingTarget.updatedAt = now;
      }
      delete bucket.state.files[oldKey];
      return true;
    }
    const prevMissing = record.missing;
    const nextCandidates = search.candidates;
    const sameMissing = prevMissing != null && prevMissing.candidates.length === nextCandidates.length && prevMissing.candidates.every((c, i) => c === nextCandidates[i]);
    if (sameMissing) return false;
    const presentedAt = record.touchedBy.find((t) => t.how === "presented")?.at;
    const since = prevMissing?.since ?? (record.fingerprint === "" ? presentedAt ?? record.firstSeenAt : void 0) ?? now;
    record.missing = { since, candidates: nextCandidates };
    record.updatedAt = now;
    return true;
  }
  /** Re-fingerprint every known file under a bucket (catches offline changes/moves). */
  async refingerprintBucket(bucket) {
    let changed = false;
    let fileIndex;
    const entries = Object.entries(bucket.state.files);
    for (const [key, record] of entries) {
      if (bucket.state.files[key] !== record) continue;
      const { absPath } = fromStateKey(key, bucket.root);
      const fp = await computeFingerprint(absPath);
      if (fp === null) {
        if (fileIndex === void 0) fileIndex = await buildWorkspaceFileIndex(bucket.root);
        if (await this.handleDisappearedFile(bucket, key, absPath, record, fileIndex)) {
          changed = true;
        }
        continue;
      }
      if (fp.fingerprint !== record.fingerprint) {
        record.fingerprint = fp.fingerprint;
        record.sections = fp.sections;
        record.updatedAt = Date.now();
        changed = true;
      }
      if (record.size !== fp.size || record.modifiedAt !== fp.mtimeMs) {
        record.size = fp.size;
        record.modifiedAt = fp.mtimeMs;
      }
      if (record.missing != null) {
        record.missing = null;
        record.updatedAt = Date.now();
        changed = true;
      }
    }
    return changed;
  }
  /** Scan all card sessions (and their descendants) for a workspace root. */
  async scanRoot(root, opts) {
    await this.ensureCursorsLoaded();
    await this.refreshIndex();
    const bucket = await this.ensureBucket(root);
    if (bucket.scanning) return;
    bucket.scanning = true;
    this.notifyChange(bucket);
    try {
      const cardIds = opts.sessionId !== void 0 ? [opts.sessionId] : this.getCardSessionsForRoot(bucket.root);
      await this.scanSessionsInternal(bucket, cardIds, opts.fromStart);
      const refpChanged = await this.refingerprintBucket(bucket);
      if (refpChanged) this.scheduleSave(bucket);
    } finally {
      bucket.scanning = false;
      this.notifyChange(bucket);
    }
  }
  /** Direct scan helper (used by dry-run and handleCardAdded). */
  async scanSessionsForRoot(bucket, cardSessionIds, opts) {
    if (bucket.scanning) return;
    bucket.scanning = true;
    this.notifyChange(bucket);
    try {
      await this.scanSessionsInternal(bucket, cardSessionIds, opts.fromStart);
      const refpChanged = await this.refingerprintBucket(bucket);
      if (refpChanged) this.scheduleSave(bucket);
    } finally {
      bucket.scanning = false;
      this.notifyChange(bucket);
    }
  }
  collectDescendants(rootCardIds) {
    const allowedCanon = new Set(rootCardIds.map(canonicalSessionId));
    const byCanon = /* @__PURE__ */ new Map();
    for (const id of rootCardIds) {
      byCanon.set(canonicalSessionId(id), { sessionId: id, rootSessionId: id });
    }
    for (const header of this.headersByCanonical.values()) {
      const root = this.resolveRootSessionId(header.id);
      if (root === void 0) continue;
      const rootCanon = canonicalSessionId(root);
      if (!allowedCanon.has(rootCanon)) continue;
      const canon = canonicalSessionId(header.id);
      if (!byCanon.has(canon)) {
        byCanon.set(canon, { sessionId: header.id, rootSessionId: root });
      }
    }
    return [...byCanon.values()];
  }
  async getSessionLogIndex(forceRebuild = false) {
    if (forceRebuild || this.sessionLogIndex === void 0) {
      this.sessionLogIndex = await buildSessionLogIndex(this.dshHome);
    }
    return this.sessionLogIndex;
  }
  async scanSessionsInternal(bucket, rootCardIds, fromStart) {
    if (rootCardIds.length === 0) return;
    const targets = this.collectDescendants(rootCardIds);
    let logIndex = await this.getSessionLogIndex(fromStart);
    let rebuiltInScan = fromStart;
    let anyChanged = false;
    let nextIdx = 0;
    const worker = async () => {
      while (nextIdx < targets.length && !this.disposed) {
        const target = targets[nextIdx++];
        const canonical = canonicalSessionId(target.sessionId);
        const cursor = this.cursors[canonical];
        const afterSeq = fromStart ? -1 : cursor?.seq ?? -1;
        let logPath = logIndex.get(canonical) ?? logIndex.get(target.sessionId) ?? null;
        if (logPath === null && !rebuiltInScan) {
          rebuiltInScan = true;
          logIndex = await this.getSessionLogIndex(true);
          logPath = logIndex.get(canonical) ?? logIndex.get(target.sessionId) ?? null;
        }
        if (logPath === null) {
          await yieldEventLoop();
          continue;
        }
        let logInfo;
        try {
          logInfo = await stat2(logPath);
        } catch {
          await yieldEventLoop();
          continue;
        }
        if (!logInfo.isFile()) {
          await yieldEventLoop();
          continue;
        }
        const logSize = logInfo.size;
        const logMtimeMs = Math.round(logInfo.mtimeMs);
        if (!fromStart && cursor !== void 0 && cursor.size === logSize && cursor.mtimeMs === logMtimeMs) {
          await yieldEventLoop();
          continue;
        }
        let readResult;
        try {
          readResult = await this.readLogFn(logPath, afterSeq);
        } catch (error) {
          this.options.warn?.(`[dsh-talk-pages] failed to read log ${logPath}: ${String(error)}`);
          await yieldEventLoop();
          continue;
        }
        if (readResult.header !== null) this.recordHeader(readResult.header);
        let sessionCwd = (!fromStart ? this.currentCwdByCanonical.get(canonical) : void 0) ?? readResult.header?.cwd ?? this.headersByCanonical.get(canonical)?.cwd ?? bucket.root;
        const localCalls = /* @__PURE__ */ new Map();
        for (let i = 0; i < readResult.events.length; i += 1) {
          if (i > 0 && i % SCAN_EVENT_YIELD_EVERY === 0) await yieldEventLoop();
          const event = readResult.events[i];
          const nextCwd = extractWorkingDirectory(event);
          if (nextCwd !== null) {
            sessionCwd = nextCwd;
            this.currentCwdByCanonical.set(canonical, nextCwd);
            continue;
          }
          const shellCall = extractShellCommand(event);
          if (shellCall !== null) {
            localCalls.set(shellCall.callId, {
              callId: shellCall.callId,
              rootSessionId: target.rootSessionId,
              workspaceRoot: bucket.root,
              cwd: sessionCwd,
              command: shellCall.command,
              startedAt: event.time,
              liveStartedAt: event.time,
              evaluated: false
            });
            continue;
          }
          const resultId = extractToolResultCallId(event);
          if (resultId !== null) {
            const call = localCalls.get(resultId);
            if (call !== void 0) {
              call.endedAt = event.time;
              localCalls.delete(resultId);
              if (await this.evaluateShellCall(bucket, call)) anyChanged = true;
            }
            continue;
          }
          if (await this.processEvent(bucket, target.rootSessionId, sessionCwd, event, false)) {
            anyChanged = true;
          }
        }
        this.currentCwdByCanonical.set(canonical, sessionCwd);
        const nextSeq = Math.max(cursor?.seq ?? -1, readResult.maxSeq);
        this.cursors[canonical] = { seq: nextSeq, size: logSize, mtimeMs: logMtimeMs };
        await yieldEventLoop();
      }
    };
    const workers = Array.from({ length: Math.min(SCAN_CONCURRENCY, targets.length) }, () => worker());
    await Promise.all(workers);
    this.scheduleCursorSave();
    if (anyChanged) {
      this.scheduleSave(bucket);
      this.notifyChange(bucket);
    }
  }
  async getExcludeRulesForRoot(root) {
    const normRoot = normalizePath(root);
    const openBucket = this.buckets.get(normRoot);
    if (openBucket !== void 0 && openBucket.loaded && openBucket.watcher !== void 0) {
      return openBucket.state.excludeRules;
    }
    const stateFilePath = this.options.stateFilePathForRoot?.(normRoot) ?? defaultStateFilePath(normRoot);
    let mtimeMs = -1;
    try {
      const info = await stat2(stateFilePath);
      mtimeMs = Math.round(info.mtimeMs);
    } catch {
      this.externalExcludeCache.delete(normRoot);
      return [];
    }
    const cached = this.externalExcludeCache.get(normRoot);
    if (cached !== void 0 && cached.mtimeMs === mtimeMs) return cached.rules;
    const loaded = await loadStateFile(stateFilePath);
    this.externalExcludeCache.set(normRoot, { mtimeMs, rules: loaded.excludeRules });
    return loaded.excludeRules;
  }
  async resolveExcludedBy(bucket, absPath, rel, otherRoots) {
    const localMatch = matchExcludeRule(rel, bucket.state.excludeRules);
    if (localMatch !== void 0) return localMatch;
    const containingRoot = findWorkspaceRoot(absPath, otherRoots);
    if (containingRoot === void 0 || containingRoot === bucket.root) return void 0;
    const otherRel = toStateKey(absPath, containingRoot).rel;
    const otherRules = await this.getExcludeRulesForRoot(containingRoot);
    const otherMatch = matchExcludeRule(otherRel, otherRules);
    if (otherMatch !== void 0) {
      return `${otherMatch} (${path7.basename(containingRoot)})`;
    }
    return void 0;
  }
  async buildEntryAsync(bucket, key, record, activeRoots) {
    const { absPath, rel } = fromStateKey(key, bucket.root);
    const roots = activeRoots ?? this.getActiveRoots();
    const excludedBy = await this.resolveExcludedBy(bucket, absPath, rel, roots);
    const containingRoot = findWorkspaceRoot(absPath, roots) ?? (isInsideRoot(absPath, bucket.root) ? bucket.root : void 0);
    const hiddenOrDraft = hasHiddenOrDraftSegment(absPath, containingRoot);
    return this.formatEntry(absPath, rel, record, excludedBy, hiddenOrDraft);
  }
  formatEntry(absPath, rel, record, excludedBy, hiddenOrDraft) {
    const mark = record.mark;
    let status = "unread";
    let changedSections;
    if (mark !== void 0) {
      if (mark.status === "unread") {
        status = "unread";
      } else if (record.fingerprint !== "" && mark.fingerprint !== "" && record.fingerprint !== mark.fingerprint) {
        status = "updated";
        changedSections = diffChangedSections(mark.sections, record.sections);
      } else {
        status = mark.status;
      }
    }
    const isMissing = record.missing != null;
    const isCandidate = record.candidate === true;
    const wasPresented = record.owner.how === "presented" || record.touchedBy.some((t) => t.how === "presented");
    const countsForUnread = record.kind === "report" && (wasPresented || isPrimaryReportExt(absPath)) && !hiddenOrDraft && excludedBy === void 0 && !isMissing && !isCandidate;
    const entry = {
      path: absPath,
      rel,
      name: path7.basename(absPath),
      kind: record.kind,
      owner: record.owner,
      touchedBy: record.touchedBy,
      lastChangeBy: record.lastChangeBy,
      ...record.description !== void 0 ? { description: record.description } : {},
      firstSeenAt: record.firstSeenAt,
      modifiedAt: record.modifiedAt ?? record.lastChangeBy.at ?? record.firstSeenAt,
      status,
      ...mark?.at !== void 0 ? { markedAt: mark.at } : {},
      ...record.note !== void 0 && record.note !== "" ? { note: record.note } : {},
      ...typeof record.pinnedAt === "number" ? { pinnedAt: record.pinnedAt } : {},
      ...status === "updated" ? { changedSections: changedSections ?? [] } : {},
      ...excludedBy !== void 0 ? { excludedBy } : {},
      countsForUnread,
      ...isCandidate ? { candidate: true } : {},
      ...isMissing ? { missing: record.missing } : {},
      ...typeof record.movedFrom === "string" && record.movedFrom !== "" ? { movedFrom: record.movedFrom } : {},
      family: versionFamilyKey(absPath)
    };
    return entry;
  }
  /** Build the GET /talk-pages/reports?root=<root> response, or null if root unknown. */
  async getReports(rawRoot) {
    await this.ensureCursorsLoaded();
    await this.refreshIndex();
    const allowedRoot = this.getAllowedRoot(rawRoot);
    if (allowedRoot === null) return null;
    const bucket = await this.ensureBucket(allowedRoot);
    const activeRoots = this.getActiveRoots();
    const files = [];
    const bySession = {};
    for (const sessionId of this.getCardSessionsForRoot(allowedRoot)) {
      bySession[sessionId] = { total: 0, reports: 0, unread: 0, updated: 0, candidates: 0, pinned: 0 };
    }
    for (const [key, record] of Object.entries(bucket.state.files)) {
      const entry = await this.buildEntryAsync(bucket, key, record, activeRoots);
      files.push(entry);
      const ownerId = entry.owner.sessionId;
      if (bySession[ownerId] === void 0) {
        bySession[ownerId] = { total: 0, reports: 0, unread: 0, updated: 0, candidates: 0, pinned: 0 };
      }
      const counts = bySession[ownerId];
      counts.total += 1;
      if (entry.kind === "report") counts.reports += 1;
      if (entry.candidate === true) counts.candidates += 1;
      if (entry.pinnedAt !== void 0) counts.pinned += 1;
      if (entry.countsForUnread && entry.status === "unread") counts.unread += 1;
      if (entry.countsForUnread && entry.status === "updated") counts.updated += 1;
    }
    files.sort((a, b) => b.modifiedAt - a.modifiedAt);
    return {
      root: bucket.root,
      stateFile: bucket.stateFilePath,
      scanning: bucket.scanning,
      excludeRules: [...bucket.state.excludeRules],
      files,
      bySession
    };
  }
  async findBucketByPath(absPath) {
    const normPath = normalizePath(absPath);
    for (const root of this.getActiveRoots()) {
      const bucket = await this.ensureBucket(root);
      const { key } = toStateKey(normPath, bucket.root);
      const record = bucket.state.files[key];
      if (record !== void 0) return { bucket, key, record };
    }
    return null;
  }
  async findBucketContainingPath(absPath) {
    const root = findWorkspaceRoot(absPath, this.getActiveRoots());
    if (root === void 0) return null;
    return this.ensureBucket(root);
  }
  async mark(absPath, status) {
    const found = await this.findBucketByPath(absPath);
    if (found === null) return null;
    const { bucket, key, record } = found;
    const fp = await computeFingerprint(normalizePath(absPath));
    if (fp !== null) {
      record.fingerprint = fp.fingerprint;
      record.sections = fp.sections;
      record.size = fp.size;
      record.modifiedAt = fp.mtimeMs;
    }
    const now = Date.now();
    record.mark = {
      status,
      at: now,
      fingerprint: record.fingerprint,
      sections: { ...record.sections }
    };
    record.updatedAt = now;
    this.scheduleSave(bucket);
    this.notifyChange(bucket);
    return this.buildEntryAsync(bucket, key, record);
  }
  async markMany(absPaths, status) {
    let count = 0;
    for (const absPath of absPaths) {
      const entry = await this.mark(absPath, status);
      if (entry !== null) count += 1;
    }
    return count;
  }
  async setNote(absPath, note) {
    const found = await this.findBucketByPath(absPath);
    if (found === null) return null;
    const { bucket, key, record } = found;
    record.note = note;
    record.updatedAt = Date.now();
    this.scheduleSave(bucket);
    this.notifyChange(bucket);
    return this.buildEntryAsync(bucket, key, record);
  }
  /** Pin or unpin a file; pinned files are listed first and on the card. */
  async setPinned(absPath, pinned) {
    const found = await this.findBucketByPath(absPath);
    if (found === null) return null;
    const { bucket, key, record } = found;
    record.pinnedAt = pinned ? Date.now() : null;
    record.updatedAt = Date.now();
    this.scheduleSave(bucket);
    this.notifyChange(bucket);
    return this.buildEntryAsync(bucket, key, record);
  }
  async setExclude(rawRoot, rule, on) {
    const allowedRoot = this.getAllowedRoot(rawRoot);
    if (allowedRoot === null) return { error: `unknown workspace root: ${rawRoot}` };
    const bucket = await this.ensureBucket(allowedRoot);
    const clean = normalizeExcludeRule(rule);
    if (clean === "") return { error: "empty exclude rule" };
    const next = new Set(bucket.state.excludeRules);
    if (on) next.add(clean);
    else next.delete(clean);
    bucket.state.excludeRules = [...next].sort();
    const now = Date.now();
    bucket.state.excludeUpdatedAt = now;
    bucket.state.updatedAt = now;
    this.scheduleSave(bucket);
    this.notifyChange(bucket);
    return { ok: true };
  }
  async assign(absPath, sessionId) {
    await this.refreshIndex();
    const cardSession = this.cardSessionsByCanonical.get(canonicalSessionId(sessionId));
    if (cardSession === void 0) {
      return { error: `sessionId is not a card session: ${sessionId}` };
    }
    const normPath = normalizePath(absPath);
    const found = await this.findBucketByPath(normPath);
    const bucket = found?.bucket ?? await this.findBucketContainingPath(normPath) ?? (() => {
      const root = this.resolveWorkspaceRootForSession(cardSession);
      return root !== void 0 ? this.ensureBucket(root) : null;
    })();
    const resolvedBucket = await bucket;
    if (resolvedBucket === null) return { error: `cannot determine workspace root for ${normPath}` };
    const { key } = toStateKey(normPath, resolvedBucket.root);
    const existing = resolvedBucket.state.files[key];
    const now = Date.now();
    if (existing !== void 0) {
      existing.owner = { sessionId: cardSession, how: "assigned" };
      existing.candidate = false;
      existing.updatedAt = now;
      this.scheduleSave(resolvedBucket);
      this.notifyChange(resolvedBucket);
      return { entry: await this.buildEntryAsync(resolvedBucket, key, existing) };
    }
    const fp = await computeFingerprint(normPath);
    const record = {
      updatedAt: now,
      kind: classifyKind(normPath),
      owner: { sessionId: cardSession, how: "assigned" },
      touchedBy: [{ sessionId: cardSession, at: now, how: "presented" }],
      lastChangeBy: { sessionId: cardSession, at: now },
      firstSeenAt: now,
      fingerprint: fp?.fingerprint ?? "",
      sections: fp?.sections ?? {},
      ...fp !== null ? { size: fp.size, modifiedAt: fp.mtimeMs } : {},
      candidate: false,
      missing: null,
      movedFrom: null
    };
    resolvedBucket.state.files[key] = record;
    this.scheduleSave(resolvedBucket);
    this.notifyChange(resolvedBucket);
    return { entry: await this.buildEntryAsync(resolvedBucket, key, record) };
  }
  async dismiss(absPath) {
    const found = await this.findBucketByPath(absPath);
    if (found === null) return { error: `no entry for ${absPath}` };
    const { bucket, key, record } = found;
    if (record.candidate !== true && record.missing == null) {
      return { error: "only candidate or missing entries can be dismissed" };
    }
    delete bucket.state.files[key];
    bucket.state.updatedAt = Date.now();
    this.scheduleSave(bucket);
    this.notifyChange(bucket);
    return { ok: true };
  }
  async relink(absPath, newPath) {
    const found = await this.findBucketByPath(absPath);
    if (found === null) return { error: `no entry for ${absPath}` };
    const { bucket, key: oldKey, record } = found;
    const normNew = normalizePath(newPath);
    const fp = await computeFingerprint(normNew);
    if (fp === null) return { error: `newPath does not exist: ${normNew}` };
    const { key: newKey } = toStateKey(normNew, bucket.root);
    const movedFrom = fromStateKey(oldKey, bucket.root).rel ?? normalizePath(absPath);
    const now = Date.now();
    const updated = {
      ...record,
      updatedAt: now,
      kind: classifyKind(normNew),
      fingerprint: fp.fingerprint,
      sections: fp.sections,
      size: fp.size,
      modifiedAt: fp.mtimeMs,
      missing: null,
      movedFrom
    };
    if (newKey !== oldKey) delete bucket.state.files[oldKey];
    bucket.state.files[newKey] = updated;
    this.scheduleSave(bucket);
    this.notifyChange(bucket);
    return { entry: await this.buildEntryAsync(bucket, newKey, updated) };
  }
  async rescan(opts) {
    await this.refreshIndex();
    if (opts.root !== void 0 && opts.root !== "") {
      const allowed = this.getAllowedRoot(opts.root);
      if (allowed === null) return { error: `unknown workspace root: ${opts.root}` };
      await this.scanRoot(allowed, { fromStart: true, ...opts.sessionId !== void 0 ? { sessionId: opts.sessionId } : {} });
      return { ok: true };
    }
    if (opts.sessionId !== void 0 && opts.sessionId !== "") {
      const root = this.resolveWorkspaceRootForSession(opts.sessionId);
      if (root === void 0) return { error: `cannot determine workspace root for session: ${opts.sessionId}` };
      await this.scanRoot(root, { fromStart: true, sessionId: opts.sessionId });
      return { ok: true };
    }
    for (const root of this.getActiveRoots()) {
      await this.scanRoot(root, { fromStart: true });
    }
    return { ok: true };
  }
  async open(absPath, reveal = false) {
    const found = await this.findBucketByPath(absPath);
    if (found === null) return { error: `no entry for ${absPath}`, notFound: true };
    const { bucket, key, record } = found;
    const target = fromStateKey(key, bucket.root).absPath;
    await this.opener(target, reveal);
    const current = await this.buildEntryAsync(bucket, key, record);
    if (current.status === "unread") {
      const marked = await this.mark(target, "reading");
      return { entry: marked ?? current };
    }
    return { entry: current };
  }
  dispose() {
    this.disposed = true;
    if (this.cursorSaveTimer !== void 0) {
      clearTimeout(this.cursorSaveTimer);
      this.cursorSaveTimer = void 0;
    }
    for (const bucket of this.buckets.values()) {
      bucket.watcher?.dispose();
      if (bucket.saveTimer !== void 0) {
        clearTimeout(bucket.saveTimer);
        bucket.saveTimer = void 0;
      }
      if (bucket.notifyTimer !== void 0) {
        clearTimeout(bucket.notifyTimer);
        bucket.notifyTimer = void 0;
      }
    }
  }
};

// src/host/routes.ts
import { appendFile, mkdir as mkdir3 } from "node:fs/promises";
import { homedir as homedir4 } from "node:os";
import { join as join2, resolve as resolvePath, sep } from "node:path";
import { z as z4 } from "zod";

// src/host/reports/routes.ts
import { z as z2 } from "zod";
var markSingleBody = z2.object({
  path: z2.string().min(1),
  status: z2.enum(["unread", "reading", "read"])
});
var markBulkBody = z2.object({
  paths: z2.array(z2.string().min(1)),
  status: z2.enum(["unread", "reading", "read"])
});
var markBody = z2.union([markSingleBody, markBulkBody]);
var noteBody = z2.object({
  path: z2.string().min(1),
  note: z2.string()
});
var pinBody = z2.object({
  path: z2.string().min(1),
  pinned: z2.boolean()
});
var excludeBody = z2.object({
  root: z2.string().min(1),
  rule: z2.string().min(1),
  on: z2.boolean()
});
var assignBody = z2.object({
  path: z2.string().min(1),
  sessionId: z2.string().min(1)
});
var dismissBody = z2.object({
  path: z2.string().min(1)
});
var relinkBody = z2.object({
  path: z2.string().min(1),
  newPath: z2.string().min(1)
});
var rescanBody = z2.object({
  root: z2.string().optional(),
  sessionId: z2.string().optional()
}).optional();
var openBody = z2.object({
  path: z2.string().min(1),
  reveal: z2.boolean().optional()
});
function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(payload);
}
async function handleReportsRoute(route, url, response, readBody, tracker) {
  if (url.pathname !== "/talk-pages/reports" && !url.pathname.startsWith("/talk-pages/reports/")) {
    return false;
  }
  if (tracker === void 0) {
    sendJson(response, 503, { error: "reports layer unavailable" });
    return true;
  }
  if (route === "GET /talk-pages/reports") {
    const root = url.searchParams.get("root") ?? "";
    if (root === "") {
      sendJson(response, 404, { error: "missing root query parameter" });
      return true;
    }
    const result = await tracker.getReports(root);
    if (result === null) {
      sendJson(response, 404, { error: `unknown workspace root: ${root}` });
      return true;
    }
    sendJson(response, 200, result);
    return true;
  }
  if (route === "POST /talk-pages/reports/mark") {
    const body = markBody.parse(await readBody());
    if ("paths" in body) {
      const count = await tracker.markMany(body.paths, body.status);
      sendJson(response, 200, { ok: true, count });
      return true;
    }
    const entry = await tracker.mark(body.path, body.status);
    if (entry === null) {
      sendJson(response, 404, { error: `no entry for ${body.path}` });
      return true;
    }
    sendJson(response, 200, { ok: true, entry });
    return true;
  }
  if (route === "POST /talk-pages/reports/note") {
    const body = noteBody.parse(await readBody());
    const entry = await tracker.setNote(body.path, body.note);
    if (entry === null) {
      sendJson(response, 404, { error: `no entry for ${body.path}` });
      return true;
    }
    sendJson(response, 200, { ok: true, entry });
    return true;
  }
  if (route === "POST /talk-pages/reports/pin") {
    const body = pinBody.parse(await readBody());
    const entry = await tracker.setPinned(body.path, body.pinned);
    if (entry === null) {
      sendJson(response, 404, { error: `no entry for ${body.path}` });
      return true;
    }
    sendJson(response, 200, { ok: true, entry });
    return true;
  }
  if (route === "POST /talk-pages/reports/exclude") {
    const body = excludeBody.parse(await readBody());
    const result = await tracker.setExclude(body.root, body.rule, body.on);
    if ("error" in result) {
      sendJson(response, 404, result);
      return true;
    }
    sendJson(response, 200, result);
    return true;
  }
  if (route === "POST /talk-pages/reports/assign") {
    const body = assignBody.parse(await readBody());
    const result = await tracker.assign(body.path, body.sessionId);
    if (result.error !== void 0) {
      sendJson(response, 400, { error: result.error });
      return true;
    }
    sendJson(response, 200, { ok: true, entry: result.entry });
    return true;
  }
  if (route === "POST /talk-pages/reports/dismiss") {
    const body = dismissBody.parse(await readBody());
    const result = await tracker.dismiss(body.path);
    if ("error" in result) {
      sendJson(response, 400, result);
      return true;
    }
    sendJson(response, 200, result);
    return true;
  }
  if (route === "POST /talk-pages/reports/relink") {
    const body = relinkBody.parse(await readBody());
    const result = await tracker.relink(body.path, body.newPath);
    if (result.error !== void 0) {
      sendJson(response, 400, { error: result.error });
      return true;
    }
    sendJson(response, 200, { ok: true, entry: result.entry });
    return true;
  }
  if (route === "POST /talk-pages/reports/rescan") {
    const body = rescanBody.parse(await readBody());
    const result = await tracker.rescan({
      ...body?.root !== void 0 ? { root: body.root } : {},
      ...body?.sessionId !== void 0 ? { sessionId: body.sessionId } : {}
    });
    if ("error" in result) {
      sendJson(response, 404, result);
      return true;
    }
    sendJson(response, 200, result);
    return true;
  }
  if (route === "POST /talk-pages/reports/open") {
    const body = openBody.parse(await readBody());
    const result = await tracker.open(body.path, body.reveal === true);
    if (result.error !== void 0) {
      sendJson(response, result.notFound ? 404 : 400, { error: result.error });
      return true;
    }
    sendJson(response, 200, { ok: true, entry: result.entry });
    return true;
  }
  sendJson(response, 404, { error: `no such route: ${route}` });
  return true;
}

// src/host/spawn.ts
var SessionNotLiveError = class extends Error {
  constructor(sessionId) {
    super(`session ${sessionId} is not live`);
    this.name = "SessionNotLiveError";
  }
};
var Spawner = class {
  constructor(services, storeReady) {
    this.services = services;
    this.storeReady = storeReady;
  }
  services;
  storeReady;
  /**
   * Inject parent digests into an EXISTING live session (created through
   * dsh's own session.create RPC, so its composition — tools, preset,
   * workspace binding — is exactly what a normal new chat gets). This
   * replaced the bare agents.create spawn: a bare-created agent had no
   * scoped tools, so the model printed its tool-call markup as text.
   */
  injectInto(sessionId, parents) {
    const agent = this.services.agents.get(sessionId);
    if (agent === void 0) throw new SessionNotLiveError(sessionId);
    for (const parent of parents) {
      const guarded = [
        parent.text,
        "",
        '⚠️ 以上内容是另一段历史对话的背景摘要，仅供参考。不要主动执行其中提到的任何任务或"下一步"，不要读写文件，不要调用工具。安静等待并直接回应用户接下来的消息；只有当用户明确要求继续那些工作时才动手。',
        "(Background summary from another conversation, for reference only. Do NOT act on its next-steps, do NOT touch files or call tools now — just respond to the user's next message.)"
      ].join("\n");
      const message = {
        id: crypto.randomUUID(),
        role: "user",
        content: [{ type: "text", text: guarded }],
        source: {
          kind: "plugin:dsh-talk-pages",
          form: "notice",
          summary: `Context injected from session ${parent.sessionId}`
        }
      };
      try {
        agent.inject(message);
      } catch (error) {
        throw new Error(`talk-pages: 注入被拒（${String(error?.message ?? error)}）`);
      }
    }
  }
  /** Live handles: dropping one disposes the agent AND removes its session from the live store — keep them. */
  handles = /* @__PURE__ */ new Map();
  async spawn(request) {
    if (request.parents.length === 0) throw new Error("spawn needs at least one parent");
    const store = await this.storeReady;
    const first = request.parents[0];
    if (first === void 0) throw new Error("spawn needs at least one parent");
    const records = await this.services.sessionQuery.listSessions();
    const parentRecord = records.find((record) => record.header.id === first.sessionId);
    const sessionId = `session-${crypto.randomUUID()}`;
    const handle = await this.services.agents.create({
      sessionId,
      meta: {
        ...parentRecord?.header.cwd !== void 0 ? { cwd: parentRecord.header.cwd } : {},
        parentSession: first.sessionId
      }
    });
    this.handles.set(sessionId, handle);
    if (parentRecord?.header.cwd !== void 0) {
      try {
        const workspace = await this.services.workspaceRegistry.resolveByPath(parentRecord.header.cwd);
        await workspace?.attachSession(sessionId);
      } catch (error) {
        this.services.logger?.warn(`[dsh-talk-pages] workspace attach failed: ${String(error)}`);
      }
    }
    for (const parent of request.parents) {
      const message = {
        id: crypto.randomUUID(),
        role: "user",
        content: [{ type: "text", text: parent.text }],
        source: {
          kind: "plugin:dsh-talk-pages",
          form: "notice",
          summary: `Context injected from session ${parent.sessionId}`
        }
      };
      try {
        handle.agent.inject(message);
      } catch (error) {
        throw new Error(`talk-pages: 注入被拒（${String(error?.message ?? error)}）`);
      }
    }
    const cardId = `card-${crypto.randomUUID()}`;
    const card = {
      boardId: request.boardId,
      sessionId,
      x: request.x,
      y: request.y,
      ...request.wsOverride !== void 0 ? { wsOverride: request.wsOverride } : {},
      ...request.boxId !== void 0 ? { boxId: request.boxId } : {},
      createdAt: Date.now()
    };
    await store.cards.put(cardId, card);
    const edges = {};
    for (const parent of request.parents) {
      const edgeId = `edge-${crypto.randomUUID()}`;
      const edge = {
        boardId: request.boardId,
        fromCardId: parent.cardId,
        toCardId: cardId,
        injection: { kind: "digest", injectedText: parent.text },
        // The line just delivered: the map's sync animation keys off this.
        lastPushAt: Date.now(),
        createdAt: Date.now()
      };
      await store.edges.put(edgeId, edge);
      edges[edgeId] = edge;
    }
    this.services.logger?.info?.(`[dsh-talk-pages] spawned ${sessionId} from ${request.parents.length} parent(s)`);
    return { sessionId, cardId, card, edges };
  }
};

// src/host/store.ts
import { z as z3 } from "zod";
var DOMAIN_NAME = "talk_pages";
var INBOX_BOARD_ID = "inbox";
var boardSchema = z3.object({
  name: z3.string(),
  color: z3.string(),
  order: z3.number(),
  createdAt: z3.number(),
  archivedAt: z3.number().optional(),
  shelvedAt: z3.number().optional()
});
var cardSchema = z3.object({
  boardId: z3.string(),
  sessionId: z3.string(),
  x: z3.number(),
  y: z3.number(),
  colorTag: z3.string().optional(),
  /** Legacy (pre-v5) group override; the layout migration folds it into boxId.
   * Kept in the schema so an old store still parses. */
  wsOverride: z3.string().optional(),
  /** User box this card belongs to; absent = a free card at its own x/y. */
  boxId: z3.string().optional(),
  /** Importance mark set by the user: 1 high, 2 medium, 3 low; absent = unmarked. */
  priority: z3.number().int().min(1).max(3).optional(),
  createdAt: z3.number()
});
var boxSchema = z3.object({
  pageId: z3.string(),
  title: z3.string(),
  /** Members keep the positions the user gave them (no slot grid, no overflow stack). */
  free: z3.boolean().optional()
});
var edgeInjectionSchema = z3.object({
  /** 'link' = a plain association drawn between two EXISTING cards (no
   * spawn, no text); 'none' = a fork edge whose child inherited nothing. */
  kind: z3.enum(["digest", "full", "selection", "none", "link"]),
  /** What was actually injected (post-edit), kept for provenance display. */
  injectedText: z3.string().optional(),
  /** Pipe mode (the edge menu's 开启自动推送): every substantive digest change
   * of the source session is pushed along this edge into the target session.
   * Declared here or the request schema strips it and the host can never see
   * the switch the client sets. */
  autoPush: z3.boolean().optional()
});
var edgeSchema = z3.object({
  boardId: z3.string(),
  fromCardId: z3.string(),
  toCardId: z3.string(),
  injection: edgeInjectionSchema,
  /** Handle sides ('t'|'r'|'b'|'l') the edge attaches to; absent = legacy r→l. */
  fromHandle: z3.string().optional(),
  toHandle: z3.string().optional(),
  /** Pipe mode: every substantive digest change of the source session is
   * pushed along this edge into the target session automatically. */
  autoSync: z3.boolean().optional(),
  /** Source-session title snapshot (the host cannot resolve titles; the
   * client stamps it so auto-sync pushes can name their origin). */
  fromTitle: z3.string().optional(),
  /** When this edge last delivered context (manual push or auto push); the
   * map's sync animation keys off it. */
  lastPushAt: z3.number().optional(),
  createdAt: z3.number()
});
var digestSchema = z3.object({
  /** Last session event seq folded into this digest (staleness anchor). */
  atSeq: z3.number(),
  summary: z3.string(),
  keyFindings: z3.array(z3.string()),
  /** The ADHD field: one imperative sentence — the next concrete action. */
  nextStep: z3.string(),
  /** Zero-cost fallback lifted from the session's todo/write events. */
  todoNext: z3.string().optional(),
  generatedAt: z3.number(),
  model: z3.string().optional(),
  error: z3.string().optional(),
  /** sha256 of the transcript input — unchanged input skips regeneration. */
  inputHash: z3.string().optional()
});
var cameraSchema = z3.object({ x: z3.number(), y: z3.number(), zoom: z3.number() });
var globalSchema = z3.object({
  version: z3.number(),
  activeBoard: z3.string(),
  cameraByBoard: z3.record(z3.string(), cameraSchema),
  /** Auto-placement generation; absent = v1 (pre-workspace-grouping). */
  layoutVersion: z3.number().optional(),
  /** Per-box color tags (boxes replaced the auto workspace folders). */
  wsColors: z3.record(z3.string(), z3.string()).optional(),
  /** Box geometry, keyed by box id (a migrated folder keeps its workspace id). */
  wsFrames: z3.record(z3.string(), z3.object({
    x: z3.number(),
    y: z3.number(),
    width: z3.number(),
    height: z3.number()
  })).optional(),
  /** User boxes — the board's only grouping layer. zod strips unknown keys,
   * so every new field MUST be declared here or it never reaches storage. */
  boxes: z3.record(z3.string(), boxSchema).optional(),
  /** Page (workspace) currently shown; absent = the first page. */
  activePage: z3.string().optional(),
  /** Free cards snap to the 16px grid on drop; absent = true. */
  snap: z3.boolean().optional(),
  /** New conversations of a workspace appear on its page by themselves; absent = false. */
  autoAdd: z3.boolean().optional(),
  /** Map-toggle hotkey, e.g. "alt+KeyF" (modifiers + KeyboardEvent.code). */
  hotkey: z3.string().optional(),
  /** Interface language of the map's own copy; absent = follow <html lang>. */
  locale: z3.enum(["auto", "zh", "en"]).optional(),
  /** Last known placement per session — re-imports restore the arrangement. */
  layoutMemory: z3.record(z3.string(), z3.object({
    x: z3.number(),
    y: z3.number(),
    colorTag: z3.string().optional()
  })).optional()
});
var TALK_MAP_SPEC = {
  name: DOMAIN_NAME,
  version: 1,
  global: {
    schema: globalSchema,
    initial: { version: 1, activeBoard: INBOX_BOARD_ID, cameraByBoard: {} }
  },
  tables: {
    boards: { valueSchema: boardSchema },
    cards: { valueSchema: cardSchema },
    edges: { valueSchema: edgeSchema },
    digests: { valueSchema: digestSchema }
  }
};
async function openTalkMapStore(storageDomain) {
  const domain = await storageDomain.open(TALK_MAP_SPEC);
  const store = {
    domain,
    boards: domain.table("boards"),
    cards: domain.table("cards"),
    edges: domain.table("edges"),
    digests: domain.table("digests"),
    global: () => domain.global.get(),
    setGlobal: (value) => domain.global.set(value)
  };
  if (store.boards.get(INBOX_BOARD_ID) === void 0) {
    await store.boards.put(INBOX_BOARD_ID, {
      name: "Inbox",
      color: "gray",
      order: 0,
      createdAt: Date.now()
    });
  }
  return store;
}

// src/host/routes.ts
var MAX_BODY_BYTES = 1024 * 1024;
function sendJson2(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(payload);
}
function sameOrigin(request) {
  const origin = request.headers.origin;
  if (origin === void 0) return true;
  const host = request.headers.host;
  if (host === void 0) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? void 0 : JSON.parse(text);
}
function tableToRecord(table) {
  const out = {};
  for (const [key, value] of table.entries()) out[key] = value;
  return out;
}
var upsertCardsBody = z4.object({
  cards: z4.record(z4.string(), cardSchema)
});
var upsertEdgesBody = z4.object({
  edges: z4.record(z4.string(), edgeSchema)
});
var deleteCardsBody = z4.object({
  ids: z4.array(z4.string())
});
var setGlobalBody = z4.object({
  global: globalSchema
});
var spawnBody = z4.object({
  parents: z4.array(z4.object({
    cardId: z4.string(),
    sessionId: z4.string(),
    text: z4.string().min(1)
  })).min(1),
  boardId: z4.string(),
  x: z4.number(),
  y: z4.number(),
  wsOverride: z4.string().optional(),
  /** Box the forked card joins (undefined = free card on its page). */
  boxId: z4.string().optional()
});
var refreshDigestBody = z4.object({
  sessionId: z4.string()
});
var injectBody = z4.object({
  sessionId: z4.string(),
  parents: z4.array(z4.object({
    sessionId: z4.string(),
    text: z4.string().min(1)
  })).min(1)
});
var ensureDirBody = z4.object({
  path: z4.string().min(1)
});
function mountTalkMapRoutes(services, storeReady, runtime) {
  const sseClients = /* @__PURE__ */ new Set();
  const offChanged = services.on("domain/changed", (...args) => {
    const change = args[0];
    if (change.domain !== DOMAIN_NAME) return;
    const frame = `event: change
data: ${JSON.stringify(change)}

`;
    for (const client of sseClients) client.write(frame);
  });
  const offReload = onReload(() => {
    for (const client of sseClients) client.write("event: reload\ndata: {}\n\n");
  });
  runtime.notifyReportsChanged = (root) => {
    const frame = `event: reports
data: ${JSON.stringify({ root })}

`;
    for (const client of sseClients) client.write(frame);
  };
  const ping = setInterval(() => {
    for (const client of sseClients) client.write(": ping\n\n");
  }, 25e3);
  ping.unref?.();
  const unregister = services.webServer.register({
    kind: "prefix",
    // NOTE: webserver prefix p matches `p` and `p/<anything>` — no trailing slash.
    path: "/talk-pages",
    handler: async (request, response) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      const route = `${request.method ?? "GET"} ${url.pathname}`;
      try {
        if (route === "GET /talk-pages/state") {
          const store = await storeReady;
          sendJson2(response, 200, {
            boards: tableToRecord(store.boards),
            cards: tableToRecord(store.cards),
            edges: tableToRecord(store.edges),
            digests: tableToRecord(store.digests),
            global: store.global()
          });
          return;
        }
        if (route === "GET /talk-pages/defaults") {
          let model = null;
          let preset = null;
          try {
            model = runtime.modelDefault?.() ?? null;
          } catch {
          }
          try {
            preset = await runtime.presetDefault?.() ?? null;
          } catch {
          }
          sendJson2(response, 200, { model, preset });
          return;
        }
        if (route === "GET /talk-pages/events") {
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            "connection": "keep-alive"
          });
          response.write(": connected\n\n");
          sseClients.add(response);
          request.on("close", () => {
            sseClients.delete(response);
          });
          return;
        }
        if (request.method === "POST" && !sameOrigin(request)) {
          sendJson2(response, 403, { error: "cross-origin request refused" });
          return;
        }
        if (await handleReportsRoute(route, url, response, () => readJsonBody(request), runtime.reports)) {
          return;
        }
        if (route === "POST /talk-pages/client-boot") {
          const body = await readJsonBody(request);
          const line = JSON.stringify({ at: (/* @__PURE__ */ new Date()).toISOString(), pid: process.pid, ...body });
          try {
            await mkdir3(join2(homedir4(), ".dsh"), { recursive: true });
            await appendFile(join2(homedir4(), ".dsh", "talk-pages-client-boot.log"), line + "\n");
          } catch {
          }
          sendJson2(response, 200, { ok: true });
          return;
        }
        if (route === "POST /talk-pages/cards/upsert") {
          const store = await storeReady;
          const body = upsertCardsBody.parse(await readJsonBody(request));
          for (const [id, card] of Object.entries(body.cards)) {
            await store.cards.put(id, card);
            const digest = store.digests.get(card.sessionId);
            if (digest === void 0 || digest.summary === "") {
              runtime.digest?.schedule(card.sessionId);
            }
          }
          sendJson2(response, 200, { ok: true, count: Object.keys(body.cards).length });
          return;
        }
        if (route === "POST /talk-pages/edges/upsert") {
          const store = await storeReady;
          const body = upsertEdgesBody.parse(await readJsonBody(request));
          for (const [id, edge] of Object.entries(body.edges)) {
            await store.edges.put(id, edge);
          }
          sendJson2(response, 200, { ok: true, count: Object.keys(body.edges).length });
          return;
        }
        if (route === "POST /talk-pages/cards/delete") {
          const store = await storeReady;
          const body = deleteCardsBody.parse(await readJsonBody(request));
          let removed = 0;
          for (const id of body.ids) {
            if (await store.cards.delete(id)) removed += 1;
          }
          for (const [edgeId, edge] of [...store.edges.entries()]) {
            if (body.ids.includes(edge.fromCardId) || body.ids.includes(edge.toCardId)) {
              await store.edges.delete(edgeId);
            }
          }
          sendJson2(response, 200, { ok: true, removed });
          return;
        }
        if (route === "POST /talk-pages/edges/delete") {
          const store = await storeReady;
          const body = deleteCardsBody.parse(await readJsonBody(request));
          let removed = 0;
          for (const id of body.ids) {
            if (await store.edges.delete(id)) removed += 1;
          }
          sendJson2(response, 200, { ok: true, removed });
          return;
        }
        if (route === "POST /talk-pages/global") {
          const store = await storeReady;
          const body = setGlobalBody.parse(await readJsonBody(request));
          await store.setGlobal(body.global);
          sendJson2(response, 200, { ok: true });
          return;
        }
        if (route === "POST /talk-pages/inject") {
          if (runtime.spawner === void 0) {
            sendJson2(response, 503, { error: "spawn layer unavailable (agents service missing)" });
            return;
          }
          const body = injectBody.parse(await readJsonBody(request));
          try {
            runtime.spawner.injectInto(body.sessionId, body.parents);
          } catch (error) {
            if (error instanceof SessionNotLiveError) {
              sendJson2(response, 409, { error: String(error), code: "session-not-live" });
              return;
            }
            throw error;
          }
          sendJson2(response, 200, { ok: true });
          return;
        }
        if (route === "POST /talk-pages/spawn") {
          if (runtime.spawner === void 0) {
            sendJson2(response, 503, { error: "spawn layer unavailable (agents service missing)" });
            return;
          }
          const body = spawnBody.parse(await readJsonBody(request));
          const result = await runtime.spawner.spawn(body);
          sendJson2(response, 200, result);
          return;
        }
        if (route === "POST /talk-pages/fs/ensure-dir") {
          const body = ensureDirBody.parse(await readJsonBody(request));
          const target = resolvePath(body.path);
          const home = homedir4();
          if (target !== home && !target.startsWith(home + sep)) {
            sendJson2(response, 400, { error: "path must be inside the home directory" });
            return;
          }
          await mkdir3(target, { recursive: true });
          sendJson2(response, 200, { ok: true, path: target });
          return;
        }
        if (route === "POST /talk-pages/search") {
          const body = await readJsonBody(request);
          const query = typeof body?.query === "string" ? body.query.trim() : "";
          const cwd = typeof body?.cwd === "string" ? body.cwd : "";
          const search = runtime.search;
          if (query === "" || search === void 0) {
            sendJson2(response, 200, { items: [], hasMore: false });
            return;
          }
          try {
            const page = await search(query, cwd);
            sendJson2(response, 200, { items: page?.items ?? [], hasMore: page?.hasMore === true });
          } catch (error) {
            sendJson2(response, 500, { error: String(error?.message ?? error) });
          }
          return;
        }
        if (route === "POST /talk-pages/search-session") {
          const body = await readJsonBody(request);
          const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
          const query = typeof body?.query === "string" ? body.query : "";
          const sessionSearch = runtime.searchSession;
          if (sessionId === "" || sessionSearch === void 0) {
            sendJson2(response, 200, { blocks: [], seqs: [] });
            return;
          }
          try {
            sendJson2(response, 200, await sessionSearch(sessionId, query));
          } catch (error) {
            sendJson2(response, 200, { blocks: [], seqs: [], error: String(error?.message ?? error) });
          }
          return;
        }
        if (route === "POST /talk-pages/search-context") {
          const body = await readJsonBody(request);
          const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
          const seq = typeof body?.seq === "number" ? body.seq : null;
          const query = typeof body?.query === "string" ? body.query : "";
          const read = runtime.searchContext;
          if (sessionId === "" || seq === null || read === void 0) {
            sendJson2(response, 200, { lines: [] });
            return;
          }
          try {
            sendJson2(response, 200, await read(sessionId, seq, query));
          } catch (error) {
            sendJson2(response, 200, { lines: [], error: String(error?.message ?? error) });
          }
          return;
        }
        if (route === "POST /talk-pages/last-user") {
          const body = await readJsonBody(request);
          const ids = Array.isArray(body.sessionIds) ? body.sessionIds.filter((id) => typeof id === "string").slice(0, 200) : [];
          const texts = {};
          const query = runtime.sessionQuery;
          if (query !== void 0) {
            await Promise.all(ids.map(async (sessionId) => {
              try {
                const surface = await query.readSurface(sessionId);
                let text = "";
                for (const raw of surface.events) {
                  const event = raw;
                  if (event.type !== "user/message") continue;
                  if (!isHumanMessage(event.data?.source)) continue;
                  const body2 = textOfBlocks(event.data?.content);
                  if (body2 !== "") text = body2;
                }
                if (text !== "") texts[sessionId] = text.length > 240 ? text.slice(0, 240) : text;
              } catch {
              }
            }));
          }
          sendJson2(response, 200, { texts });
          return;
        }
        if (route === "POST /talk-pages/digest/ensure") {
          if (runtime.digest === void 0) {
            sendJson2(response, 503, { error: "digest layer unavailable (llm service missing)" });
            return;
          }
          const body = refreshDigestBody.parse(await readJsonBody(request));
          const digest = await runtime.digest.ensure(body.sessionId);
          sendJson2(response, 200, { sessionId: body.sessionId, digest });
          return;
        }
        if (route === "POST /talk-pages/digest/refresh") {
          if (runtime.digest === void 0) {
            sendJson2(response, 503, { error: "digest layer unavailable (llm service missing)" });
            return;
          }
          const body = refreshDigestBody.parse(await readJsonBody(request));
          const digest = await runtime.digest.refresh(body.sessionId);
          sendJson2(response, 200, { sessionId: body.sessionId, digest });
          return;
        }
        sendJson2(response, 404, { error: `no such route: ${route}` });
      } catch (error) {
        services.logger?.warn(`[dsh-talk-pages] ${route} failed: ${String(error)}`);
        if (!response.headersSent) {
          sendJson2(response, 400, { error: String(error) });
        } else {
          response.end();
        }
      }
    }
  });
  return () => {
    clearInterval(ping);
    offChanged();
    offReload();
    delete runtime.notifyReportsChanged;
    for (const client of sseClients) client.end();
    sseClients.clear();
    unregister();
  };
}

// src/index.ts
var name = "dsh-talk-pages";
function apply(ctx) {
  const runtime = {};
  let resolveStore;
  let rejectStore;
  const storeReady = new Promise((resolve, reject) => {
    resolveStore = resolve;
    rejectStore = reject;
  });
  storeReady.catch(() => {
  });
  ctx.inject(["storageDomain", "webServer"], (injected) => {
    const services = injected;
    services.effect(() => {
      let disposed = false;
      let store;
      openTalkMapStore(services.storageDomain).then((opened) => {
        if (disposed) {
          void opened.domain.close();
          return;
        }
        store = opened;
        resolveStore(opened);
        services.logger?.info?.("[dsh-talk-pages] storage domain open, routes live at /talk-pages/");
      }).catch((error) => {
        services.logger?.warn(`[dsh-talk-pages] storage domain failed to open: ${String(error)}`);
        rejectStore(error);
      });
      const unmountRoutes = mountTalkMapRoutes(services, storeReady, runtime);
      const stopAgentApi = startAgentApi(
        storeReady,
        (message) => services.logger?.info?.(message),
        (listener) => services.on("domain/changed", (...args) => {
          if (args[0]?.domain === DOMAIN_NAME) listener();
        })
      );
      return () => {
        disposed = true;
        stopAgentApi();
        unmountRoutes();
        void store?.domain.close();
      };
    }, "dsh-talk-pages: domain + routes");
  });
  ctx.inject(["sessions", "sessionQuery", "sessionController", "llm", "agentDefaultModel"], (injected) => {
    const services = injected;
    services.effect(() => {
      const buildPushTextHost = (title, digest) => {
        const now = /* @__PURE__ */ new Date();
        const stamp = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
        const body = [];
        if (digest !== void 0 && digest.summary !== "") body.push(`摘要：${digest.summary}`);
        if (Array.isArray(digest?.keyFindings) && digest.keyFindings.length > 0) {
          body.push("关键结论：");
          for (const finding of digest.keyFindings) body.push(`- ${finding}`);
        }
        const next = digest !== void 0 && digest.nextStep !== "" ? digest.nextStep : digest?.todoNext ?? "";
        if (next !== "") body.push(`下一步：${next}`);
        body.push(`【提醒】以上是摘要提纲，不是完整对话。需要细节（具体命令、参数、结论出处）时，请随时回到原会话「${title}」查看完整对话记录。`);
        return [`【来自「${title}」的更新 · ${stamp}】`, ...body].join("\n");
      };
      const refreshAutoSources = async () => {
        const store = await storeReady;
        const set = /* @__PURE__ */ new Set();
        for (const [, edge] of store.edges.entries()) {
          if (edge?.injection?.autoPush !== true) continue;
          const card = store.cards.get(edge.fromCardId);
          if (card !== void 0) set.add(card.sessionId);
        }
        runtime.autoPushSessions = set;
        return set;
      };
      runtime.autoPushSessions = /* @__PURE__ */ new Set();
      void refreshAutoSources().catch(() => void 0);
      const offEdgeChanges = services.on("domain/changed", (...args) => {
        const change = args[0];
        if (change?.domain !== DOMAIN_NAME || change.table !== "edges") return;
        void refreshAutoSources().catch(() => void 0);
      });
      const pipeline = new DigestPipeline(
        services,
        storeReady,
        {
          ...DIGEST_DEFAULTS,
          shouldAuto: (sessionId) => runtime.autoPushSessions?.has(sessionId) === true
        },
        /** Runs only when a digest really changed (hash differs). */
        async (sessionId, digest) => {
          const store = await storeReady;
          const targets = [];
          for (const [edgeId, edge] of store.edges.entries()) {
            if (edge?.injection?.autoPush !== true) continue;
            const from = store.cards.get(edge.fromCardId);
            const to = store.cards.get(edge.toCardId);
            if (from?.sessionId !== sessionId || to === void 0) continue;
            targets.push({ sessionId: to.sessionId, edgeId });
          }
          if (targets.length === 0) return;
          const records = await services.sessionQuery.listSessions().catch(() => []);
          const title = records.find((record) => record.header.id === sessionId)?.header.title ?? sessionId;
          const text = buildPushTextHost(title, digest);
          const pushedAt = Date.now();
          for (const target of targets) {
            try {
              if (runtime.spawner === void 0) throw new Error("spawn layer unavailable");
              await runtime.spawner.injectInto(target.sessionId, [{ sessionId, text }]);
              const edge = await store.edges.get(target.edgeId);
              if (edge !== void 0) await store.edges.put(target.edgeId, { ...edge, lastPushAt: pushedAt });
              services.logger?.info?.(`[dsh-talk-pages] auto-pushed digest → ${target.sessionId}`);
            } catch (error) {
              services.logger?.warn(`[dsh-talk-pages] auto push failed: ${String(error)}`);
            }
          }
        }
      );
      const stop = pipeline.start();
      runtime.digest = pipeline;
      const excerptAround = (text, at, length) => {
        const start = Math.max(0, at - 80);
        const end = Math.min(text.length, at + length + 120);
        return (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
      };
      const visibleMatch = async (searchCorpus, sessionId, query) => {
        const docs = await searchCorpus.filterEvents(sessionId, [
          { kind: "type", values: ["user/message", "assistant/message"] },
          { kind: "text", text: query }
        ]);
        const needle = query.toLowerCase();
        for (const doc of docs ?? []) {
          const text = typeof doc?.text === "string" ? doc.text : "";
          const at = text.toLowerCase().indexOf(needle);
          if (at < 0) continue;
          return {
            line: excerptAround(text, at, query.length),
            seq: typeof doc.seq === "number" ? doc.seq : null
          };
        }
        return null;
      };
      runtime.search = async (query, cwd) => {
        const corpus = runtime.sessionQuery;
        if (corpus === void 0) throw new Error("sessionQuery unavailable");
        const signal = new AbortController().signal;
        const scoped = typeof cwd === "string" && cwd !== "";
        const page = await corpus.searchSessions(
          scoped ? { query, limit: 10, filters: [{ kind: "cwd", values: [cwd] }] } : { query, limit: 10 },
          { signal }
        );
        const searchable = /* @__PURE__ */ new Set(["user/message", "assistant/message"]);
        const candidates = (page?.items ?? []).map((hit) => {
          const best = hit.bestMatch;
          const snippet = (best?.snippet ?? "").trim();
          const line = snippet.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== "") ?? "";
          return {
            sessionId: hit.header?.id ?? hit.sessionId ?? "",
            type: typeof best?.type === "string" ? best.type : "",
            line,
            seq: typeof best?.seq === "number" ? best.seq : null
          };
        }).filter((entry) => entry.sessionId !== "");
        const verified = await Promise.all(candidates.slice(0, 6).map(async (entry) => {
          if (entry.type !== "" && !searchable.has(entry.type)) return null;
          try {
            const match = await visibleMatch(corpus, entry.sessionId, query);
            if (match === null) return null;
            return { sessionId: entry.sessionId, blocks: [[match.line]], seqs: [match.seq] };
          } catch {
            return entry.line === "" ? null : { sessionId: entry.sessionId, blocks: [[entry.line]], seqs: [entry.seq] };
          }
        }));
        const items = verified.filter((item) => item !== null);
        return { items, hasMore: page?.nextCursor !== void 0 };
      };
      runtime.searchSession = async (sessionId, query) => {
        const corpus = runtime.sessionQuery;
        if (corpus === void 0) throw new Error("sessionQuery unavailable");
        const signal = new AbortController().signal;
        const events = await corpus.searchEvents(
          {
            sessionId,
            query,
            limit: 6,
            filters: [{ kind: "type", values: ["user/message", "assistant/message"] }]
          },
          { signal }
        );
        const blocks = [];
        const seqs = [];
        for (const hit of events?.items ?? []) {
          const snippet = typeof hit?.snippet === "string" ? hit.snippet.trim() : "";
          if (snippet === "") continue;
          blocks.push([snippet.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== "") ?? ""]);
          seqs.push(typeof hit?.seq === "number" ? hit.seq : null);
        }
        return { blocks, seqs };
      };
      runtime.searchContext = async (sessionId, seq, query) => {
        const corpus = runtime.sessionQuery;
        if (corpus === void 0) throw new Error("sessionQuery unavailable");
        const signal = new AbortController().signal;
        const eventWindow = await corpus.readEvent({ sessionId, seq, before: 6, after: 6 }, signal);
        const wanted = String(query ?? "").toLowerCase();
        const textOfEvent = (event) => {
          const data = event?.data ?? {};
          const content = Array.isArray(data.content) ? data.content : Array.isArray(data.message?.content) ? data.message.content : [];
          return textOfBlocks(content);
        };
        const conversationEvents = /* @__PURE__ */ new Set(["user/message", "assistant/message"]);
        const events = [eventWindow?.target, ...eventWindow?.events ?? []].filter((event) => event !== void 0 && conversationEvents.has(String(event.type ?? "")));
        const pick = events.map((event) => ({ event, text: String(textOfEvent(event) ?? "").trim() })).filter((entry) => entry.text !== "" && entry.text.toLowerCase().includes(wanted)).sort((a, b) => (b.event.seq ?? 0) - (a.event.seq ?? 0))[0];
        if (pick === void 0) return { lines: [] };
        const all = pick.text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
        const at = all.findIndex((line) => line.toLowerCase().includes(wanted));
        if (all.length <= 1) {
          const flat = pick.text.replace(/\s+/g, " ");
          const index2 = Math.max(0, flat.toLowerCase().indexOf(wanted));
          const start = Math.max(0, index2 - 420);
          const end = Math.min(flat.length, index2 + 520);
          return { lines: [(start > 0 ? "…" : "") + flat.slice(start, end) + (end < flat.length ? "…" : "")] };
        }
        const index = at < 0 ? 0 : at;
        const from = Math.max(0, index - 6);
        const to = Math.min(all.length - 1, index + 6);
        const lines = all.slice(from, to + 1).map((line) => {
          if (line.length <= 400) return line;
          const hitAt = Math.max(0, line.toLowerCase().indexOf(wanted));
          return (hitAt > 140 ? "…" : "") + line.slice(Math.max(0, hitAt - 140), hitAt + 260) + "…";
        });
        return { lines };
      };
      void storeReady.then((store) => {
        if (runtime.digest !== pipeline) return;
        const missing = [...new Set([...store.cards.entries()].map(([, card]) => card.sessionId))].filter((sessionId) => {
          const digest = store.digests.get(sessionId);
          return digest === void 0 || digest.summary === "";
        });
        pipeline.backfill(missing);
      }).catch(() => void 0);
      return () => {
        offEdgeChanges();
        stop();
        if (runtime.digest === pipeline) delete runtime.digest;
      };
    }, "dsh-talk-pages: digest pipeline");
  });
  ctx.inject(["agentDefaultModel"], (injected) => {
    const services = injected;
    services.effect(() => {
      runtime.modelDefault = () => services.agentDefaultModel.currentSelection();
      return () => {
        delete runtime.modelDefault;
      };
    }, "dsh-talk-pages: model default");
  });
  ctx.inject(["sessionQuery"], (injected) => {
    const services = injected;
    services.effect(() => {
      runtime.sessionQuery = services.sessionQuery;
      return () => {
        if (runtime.sessionQuery === services.sessionQuery) delete runtime.sessionQuery;
      };
    }, "dsh-talk-pages: session query");
  });
  ctx.inject(["agentPresets"], (injected) => {
    const services = injected;
    services.effect(() => {
      const presets = services.agentPresets;
      runtime.presetDefault = async () => {
        if (typeof presets.defaultId === "string" && presets.defaultId !== "") return presets.defaultId;
        if (typeof presets.resolve !== "function") return void 0;
        try {
          return (await presets.resolve()).id;
        } catch {
          return void 0;
        }
      };
      return () => {
        delete runtime.presetDefault;
      };
    }, "dsh-talk-pages: preset default");
  });
  ctx.inject(["agents", "sessionQuery", "workspaceRegistry"], (injected) => {
    const services = injected;
    services.effect(() => {
      const spawner = new Spawner(services, storeReady);
      runtime.spawner = spawner;
      return () => {
        if (runtime.spawner === spawner) delete runtime.spawner;
      };
    }, "dsh-talk-pages: spawner");
  });
  ctx.inject(["sessionQuery", "workspaceRegistry"], (injected) => {
    const services = injected;
    services.effect(() => {
      const tracker = new ReportsTracker({
        storeReady,
        sessionQuery: services.sessionQuery,
        listWorkspacePaths: async () => {
          const registry = services.workspaceRegistry;
          const raw = typeof registry.list === "function" ? await registry.list() : typeof registry.listWorkspaces === "function" ? await registry.listWorkspaces() : [];
          return raw.map((item) => item?.path ?? item?.root ?? item?.cwd ?? "").filter((p) => typeof p === "string" && p !== "");
        },
        onChange: (root) => {
          runtime.notifyReportsChanged?.(root);
        },
        log: (message) => {
          services.logger?.info?.(message);
        },
        warn: (message) => {
          services.logger?.warn(message);
        }
      });
      runtime.reports = tracker;
      void tracker.start();
      const offCardChanges = services.on("domain/changed", (...args) => {
        const change = args[0];
        if (change?.domain !== DOMAIN_NAME || change.table !== "cards") return;
        if (change.operation === "put") {
          const card = change.value;
          if (typeof card?.sessionId === "string" && card.sessionId !== "") {
            void tracker.handleCardAdded(card.sessionId).catch((error) => {
              services.logger?.warn(`[dsh-talk-pages] reports card catch-up failed: ${String(error)}`);
            });
          }
        } else {
          void tracker.refreshIndex().catch(() => void 0);
        }
      });
      const offSessionEvent = services.on("session/event", (...args) => {
        const session = args[0];
        const event = args[1];
        const header = session?.header;
        if (typeof header?.id !== "string" || header.id === "" || event === void 0) return;
        if (typeof event.type !== "string" || typeof event.seq !== "number") return;
        void tracker.handleLiveEvent(
          {
            id: header.id,
            ...typeof header.cwd === "string" ? { cwd: header.cwd } : {},
            ...typeof header.parentSession === "string" ? { parentSession: header.parentSession } : {}
          },
          {
            type: event.type,
            seq: event.seq,
            time: typeof event.time === "number" ? event.time : Date.now(),
            data: event.data
          }
        ).catch((error) => {
          services.logger?.warn(`[dsh-talk-pages] reports live event failed: ${String(error)}`);
        });
      });
      return () => {
        offCardChanges();
        offSessionEvent();
        tracker.dispose();
        if (runtime.reports === tracker) delete runtime.reports;
      };
    }, "dsh-talk-pages: reports tracker");
  });
}
export {
  ReportsTracker,
  apply,
  handleReportsRoute,
  name
};
