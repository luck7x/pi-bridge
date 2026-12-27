#!/usr/bin/env node
/**
 * agy-daemon.mjs (v2.0.0)
 * Invisible background multiplexer hub (`windowsHide: true`, zero foreground windows):
 *  1. Warm in-memory `Pi` RPC worker pool (`rpc-entry.js --approve --session-id <agySessionId>`),
 *     bound 1:1 to Antigravity Conversation IDs with <1ms IPC dispatch & zero TUI rendering overhead.
 *  2. Warm persistent multiplexed SSH pipe to VPS `agy-claude-daemon.py` (eliminates 10-13s cold SSH
 *     handshakes -> ~80-120ms warm round-trip, >100x faster).
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const DAEMON_VERSION = "2.0.0";
const PI_AGENT_DIR = join(homedir(), ".pi", "agent");
const DAEMON_STATE_PATH = join(PI_AGENT_DIR, "agy-daemon.json");
const WORKER_IDLE_TTL_MS = 45 * 60 * 1000; // 45 min per idle Pi worker (persisted on disk via --session-id)
const MAX_WARM_PI_WORKERS = 8;
const DAEMON_IDLE_EXIT_MS = 2 * 60 * 60 * 1000; // 2 hours completely idle

function normPath(p) {
  const full = resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function sanitizePiSessionId(rawId, cwd = "") {
  const cleaned = String(rawId || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
  if (cleaned.length >= 8) return cleaned;
  return `agy-${createHash("sha1").update(`${rawId}:${normPath(cwd)}`).digest("hex").slice(0, 24)}`;
}

function resolvePiRpcEntry() {
  const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  const candidates = [
    join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "rpc-entry.js"),
    join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) {
      return { script: c, isDedicatedRpc: c.endsWith("rpc-entry.js") };
    }
  }
  const piCmd = join(appData, "npm", "pi.cmd");
  if (existsSync(piCmd)) {
    const txt = readFileSync(piCmd, "utf8");
    const m = txt.match(/"([^"]*cli\.js)"/i);
    if (m) {
      const cliPath = m[1].replace(/%dp0%\\/gi, `${join(appData, "npm")}\\`);
      const rpcPath = join(dirname(cliPath), "rpc-entry.js");
      if (existsSync(rpcPath)) return { script: rpcPath, isDedicatedRpc: true };
      if (existsSync(cliPath)) return { script: cliPath, isDedicatedRpc: false };
    }
  }
  throw new Error("未找到 @earendil-works/pi-coding-agent 的 rpc-entry.js 或 cli.js。");
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== "object") return "";
  const raw =
    args.path ??
    args.file_path ??
    args.command ??
    args.pattern ??
    args.query ??
    args.url ??
    args.summary ??
    "";
  const text = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  return text.length > 96 ? `${text.slice(0, 93)}...` : text;
}

function formatModelRef(m) {
  if (!m) return "";
  return m.provider ? `${m.provider}/${m.id}` : String(m.id || "");
}

function collapseMessagesHistory(messages, limit = 10) {
  if (!Array.isArray(messages)) return [];
  const items = [];
  let pendingTools = 0;
  for (const msg of messages) {
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
    if (msg.role === "user") {
      let text = "";
      if (typeof msg.content === "string") text = msg.content.trim();
      else if (Array.isArray(msg.content)) {
        text = msg.content
          .filter((b) => b && b.type === "text" && typeof b.text === "string")
          .map((b) => b.text.trim())
          .filter(Boolean)
          .join("\n");
      }
      if (!text) continue;
      pendingTools = 0;
      items.push({ role: "user", timestamp: msg.timestamp || "", text: text.slice(0, 2400) });
    } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const toolCount = msg.content.filter((b) => b && b.type === "toolCall").length;
      pendingTools += toolCount;
      const textOnly = msg.content
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join("\n");
      if (!textOnly) continue;
      const prefix = pendingTools > 0 ? `[本轮共调用 ${pendingTools} 次工具]\n` : "";
      pendingTools = 0;
      items.push({
        role: "assistant",
        timestamp: msg.timestamp || "",
        text: `${prefix}${textOnly.slice(0, 2400)}`,
      });
    }
  }
  return items.slice(-Math.max(1, Math.min(50, Number(limit) || 8)));
}

// ============================================================================
// 1. High-Speed Headless Pi RPC Worker (`rpc-entry.js`, windowsHide: true)
// ============================================================================

class PiRpcWorker {
  constructor({ key, agySessionId, piSessionId, cwd, sessionName = "" }) {
    this.key = key;
    this.agySessionId = agySessionId;
    this.piSessionId = piSessionId;
    this.cwd = resolve(cwd);
    this.initialName = sessionName;
    this.child = null;
    this.pid = 0;
    this.alive = false;
    this.startedAt = Date.now();
    this.lastActiveAt = Date.now();
    this.reqSeq = 0;
    this.pendingCmds = new Map();
    this.stdoutRemainder = Buffer.alloc(0);
    this.cachedModels = null;

    this.state = {
      model: "",
      modelName: "",
      thinkingLevel: "",
      isStreaming: false,
      sessionId: piSessionId,
      sessionFile: "",
      sessionName: sessionName || "",
      messageCount: 0,
    };

    this.currentRun = null;
    this.readyPromise = null;
  }

  touch() {
    this.lastActiveAt = Date.now();
  }

  start() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this._boot();
    return this.readyPromise;
  }

  async _boot() {
    const { script, isDedicatedRpc } = resolvePiRpcEntry();
    const args = [script];
    if (!isDedicatedRpc) args.push("--mode", "rpc");
    args.push("--approve", "--session-id", this.piSessionId);
    if (this.initialName) args.push("--name", this.initialName);

    const child = spawn(process.execPath, args, {
      cwd: this.cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PI_CODING_AGENT: "true",
        AI_AGENT: "pi",
        AGY_HEADLESS_RPC: "1",
        AGY_CONVERSATION_ID: this.agySessionId,
      },
    });

    this.child = child;
    this.pid = child.pid || 0;
    this.alive = true;

    let stderrTail = "";
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1200);
    });

    child.stdout.on("data", (chunk) => this._onStdoutChunk(chunk));

    child.on("close", (code) => {
      this.alive = false;
      const errMsg = `Pi RPC 后台进程已退出 (code=${code})${stderrTail ? `: ${stderrTail.trim()}` : ""}`;
      for (const [, entry] of this.pendingCmds) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error(errMsg));
      }
      this.pendingCmds.clear();
      if (this.currentRun) {
        const run = this.currentRun;
        this.currentRun = null;
        for (const fn of run.settleWaiters) {
          fn({ ok: false, error: errMsg });
        }
      }
    });

    const st = await this.sendCommand({ type: "get_state" }, 20000);
    this._applyStateData(st);
    return this;
  }

  _applyStateData(d) {
    if (!d || typeof d !== "object") return;
    if (d.model) {
      this.state.model = formatModelRef(d.model);
      this.state.modelName = d.model.name || d.model.id || "";
    }
    if (typeof d.thinkingLevel === "string") this.state.thinkingLevel = d.thinkingLevel;
    if (typeof d.isStreaming === "boolean") this.state.isStreaming = d.isStreaming;
    if (d.sessionId) this.state.sessionId = d.sessionId;
    if (d.sessionFile) this.state.sessionFile = d.sessionFile;
    if (typeof d.sessionName === "string") this.state.sessionName = d.sessionName;
    if (typeof d.messageCount === "number") this.state.messageCount = d.messageCount;
  }

  _onStdoutChunk(chunk) {
    const buf =
      this.stdoutRemainder.length > 0 ? Buffer.concat([this.stdoutRemainder, chunk]) : chunk;
    let start = 0;
    let nl = buf.indexOf(0x0a, start);
    while (nl !== -1) {
      let end = nl;
      if (end > start && buf[end - 1] === 0x0d) end--;
      if (end > start) {
        const line = buf.toString("utf8", start, end);
        // Zero-parse fast-path: skip thousands of delta records completely!
        if (
          !line.startsWith('{"type":"message_update"') &&
          !line.startsWith('{"type":"tool_execution_update"')
        ) {
          this._handleRecordLine(line);
        }
      }
      start = nl + 1;
      nl = buf.indexOf(0x0a, start);
    }
    this.stdoutRemainder = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
  }

  _handleRecordLine(line) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      return;
    }
    if (!rec || typeof rec !== "object") return;

    const rtype = rec.type;

    if (rtype === "response") {
      const pending = rec.id ? this.pendingCmds.get(rec.id) : null;
      if (pending) {
        this.pendingCmds.delete(rec.id);
        if (pending.timer) clearTimeout(pending.timer);
        if (rec.success) pending.resolve(rec.data ?? {});
        else pending.reject(new Error(rec.error || `RPC command '${rec.command}' failed`));
      }
      return;
    }

    if (rtype === "extension_ui_request") {
      // Never let an extension dialog hang headless RPC mode
      if (rec.method === "confirm" && !rec.timeout) {
        this._writeRaw({ type: "extension_ui_response", id: rec.id, confirmed: true });
      } else if (
        (rec.method === "select" || rec.method === "input" || rec.method === "editor") &&
        !rec.timeout
      ) {
        this._writeRaw({ type: "extension_ui_response", id: rec.id, cancelled: true });
      }
      return;
    }

    if (rtype === "thinking_level_changed" && typeof rec.level === "string") {
      this.state.thinkingLevel = rec.level;
      return;
    }

    if (rtype === "session_info_changed") {
      this.state.sessionName = rec.name || "";
      return;
    }

    if (rtype === "agent_start") {
      this.state.isStreaming = true;
      this.touch();
      if (!this.currentRun) {
        this.currentRun = this._createRunTracker();
      }
      this.currentRun.started = true;
      return;
    }

    if (rtype === "tool_execution_start") {
      this.touch();
      if (this.currentRun && this.currentRun.tools.length < 60) {
        this.currentRun.tools.push({
          toolName: String(rec.toolName || "tool"),
          target: summarizeToolArgs(rec.args),
        });
      }
      return;
    }

    if (rtype === "message_end") {
      this.touch();
      const msg = rec.message;
      if (msg && msg.role === "assistant") {
        this.state.messageCount++;
        if (this.currentRun) {
          this.currentRun.lastStopReason = String(msg.stopReason || "");
          if (typeof msg.errorMessage === "string" && msg.errorMessage) {
            this.currentRun.lastErrorMessage = msg.errorMessage;
          }
          if (Array.isArray(msg.content)) {
            const textBlocks = msg.content
              .filter((b) => b && b.type === "text" && typeof b.text === "string")
              .map((b) => b.text.trim())
              .filter(Boolean);
            if (textBlocks.length > 0) {
              this.currentRun.assistantTexts.push(textBlocks.join("\n"));
            }
          }
        }
      } else if (msg && msg.role === "user") {
        this.state.messageCount++;
      }
      return;
    }

    if (rtype === "agent_settled") {
      this.state.isStreaming = false;
      this.touch();
      const run = this.currentRun;
      this.currentRun = null;
      if (run) {
        const finalReply =
          run.assistantTexts.length > 0 ? run.assistantTexts[run.assistantTexts.length - 1] : "";
        const payload = {
          ok: true,
          aborted: Boolean(rec.aborted),
          stopReason: run.lastStopReason || (rec.aborted ? "aborted" : "stop"),
          errorMessage: run.lastErrorMessage || undefined,
          reply: finalReply,
          tools: run.tools,
          model: this.state.model,
          thinkingLevel: this.state.thinkingLevel,
          cwd: this.cwd,
          sessionId: this.state.sessionId,
          sessionFile: this.state.sessionFile,
          pid: this.pid,
        };
        for (const fn of run.settleWaiters) fn(payload);
      }
    }
  }

  _createRunTracker() {
    return {
      started: false,
      tools: [],
      assistantTexts: [],
      lastStopReason: "",
      lastErrorMessage: "",
      settleWaiters: [],
    };
  }

  _writeRaw(obj) {
    if (!this.alive || !this.child?.stdin?.writable) {
      throw new Error("Pi RPC 后台进程未就绪");
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
  }

  sendCommand(cmdObj, timeoutMs = 15000) {
    this.touch();
    return new Promise((resolvePromise, rejectPromise) => {
      const id = `r-${++this.reqSeq}`;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pendingCmds.delete(id);
          rejectPromise(new Error(`Pi RPC 指令 '${cmdObj.type}' 超时 (${timeoutMs}ms)`));
        }, timeoutMs);
      }
      this.pendingCmds.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        this._writeRaw({ ...cmdObj, id });
      } catch (err) {
        this.pendingCmds.delete(id);
        if (timer) clearTimeout(timer);
        rejectPromise(err);
      }
    });
  }

  async refreshState() {
    const d = await this.sendCommand({ type: "get_state" }, 6000);
    this._applyStateData(d);
    return this.state;
  }

  async getModels() {
    const [mData, stData] = await Promise.all([
      this.sendCommand({ type: "get_available_models" }, 10000),
      this.sendCommand({ type: "get_state" }, 6000),
    ]);
    this._applyStateData(stData);
    const models = Array.isArray(mData.models) ? mData.models : [];
    this.cachedModels = models;
    return {
      ok: true,
      currentModel: this.state.model,
      thinkingLevel: this.state.thinkingLevel,
      models: models.map((m) => ({
        ref: formatModelRef(m),
        provider: m.provider,
        id: m.id,
        name: m.name || m.id,
        reasoning: Boolean(m.reasoning),
      })),
    };
  }

  async setModel(query) {
    const previousModel = this.state.model;
    if (!this.cachedModels) {
      const mData = await this.sendCommand({ type: "get_available_models" }, 10000);
      this.cachedModels = Array.isArray(mData.models) ? mData.models : [];
    }
    const q = String(query || "").trim().toLowerCase();
    const models = this.cachedModels;
    const match =
      models.find((m) => `${m.provider}/${m.id}`.toLowerCase() === q) ||
      models.find((m) => String(m.id).toLowerCase() === q) ||
      models.find(
        (m) =>
          `${m.provider}/${m.id}`.toLowerCase().includes(q) ||
          String(m.name || "").toLowerCase().includes(q),
      );
    if (!match) {
      throw new Error(`未找到匹配的可用模型: ${query}`);
    }
    const updated = await this.sendCommand(
      { type: "set_model", provider: match.provider, modelId: match.id },
      10000,
    );
    this.state.model = formatModelRef(updated) || formatModelRef(match);
    this.state.modelName = updated?.name || match.name || match.id;
    await this.refreshState();
    return {
      ok: true,
      previousModel,
      model: this.state.model,
      modelName: this.state.modelName,
      thinkingLevel: this.state.thinkingLevel,
      pid: this.pid,
    };
  }

  async cycleModel() {
    const previousModel = this.state.model;
    const res = await this.sendCommand({ type: "cycle_model" }, 8000);
    if (res?.model) {
      this.state.model = formatModelRef(res.model);
      this.state.modelName = res.model.name || res.model.id;
    }
    if (res?.thinkingLevel) this.state.thinkingLevel = res.thinkingLevel;
    return {
      ok: true,
      previousModel,
      model: this.state.model,
      modelName: this.state.modelName,
      thinkingLevel: this.state.thinkingLevel,
      pid: this.pid,
    };
  }

  async setThinking(level) {
    const previousThinkingLevel = this.state.thinkingLevel;
    await this.sendCommand({ type: "set_thinking_level", level: String(level).toLowerCase() }, 6000);
    await this.refreshState();
    return {
      ok: true,
      previousThinkingLevel,
      thinkingLevel: this.state.thinkingLevel,
      model: this.state.model,
      pid: this.pid,
    };
  }

  async abort() {
    const wasBusy = this.state.isStreaming || Boolean(this.currentRun);
    try {
      await this.sendCommand({ type: "clear_queue" }, 4000);
    } catch {}
    await this.sendCommand({ type: "abort" }, 15000);
    await this.refreshState();
    return {
      ok: true,
      wasBusy,
      aborted: wasBusy,
      idle: !this.state.isStreaming,
      pid: this.pid,
    };
  }

  async compact(customInstructions = "") {
    const data = await this.sendCommand(
      {
        type: "compact",
        ...(customInstructions ? { customInstructions } : {}),
      },
      120000,
    );
    await this.refreshState();
    return { ok: true, ...data, pid: this.pid };
  }

  async getHistory(limit = 8) {
    const data = await this.sendCommand({ type: "get_messages" }, 8000);
    return {
      ok: true,
      sessionId: this.state.sessionId,
      sessionFile: this.state.sessionFile,
      messages: collapseMessagesHistory(data.messages || [], limit),
      pid: this.pid,
    };
  }

  async dispatch({ message, interrupt = false, noWait = false, prefixTag = true }) {
    let interruptedPrevious = false;
    if (interrupt && (this.state.isStreaming || this.currentRun)) {
      interruptedPrevious = true;
      await this.abort();
    }

    const formatted =
      prefixTag && !message.startsWith("/") ? `[Antigravity 派单]\n${message}` : message;

    // Install tracker BEFORE sending prompt (rpc.md: subscribe before prompt to never miss fast settle)
    if (!this.currentRun) {
      this.currentRun = this._createRunTracker();
    }
    const run = this.currentRun;
    const settlePromise = new Promise((resolvePromise) => {
      run.settleWaiters.push(resolvePromise);
    });

    const cmd = {
      type: "prompt",
      message: formatted,
      ...(this.state.isStreaming ? { streamingBehavior: "followUp" } : {}),
    };

    let resp;
    try {
      resp = await this.sendCommand(cmd, 15000);
    } catch (err) {
      if (this.currentRun === run && !run.started) this.currentRun = null;
      throw err;
    }

    const disposition = resp?.disposition || "started";
    if (disposition === "handled") {
      if (this.currentRun === run && !run.started) this.currentRun = null;
      const lastTxt = await this.sendCommand({ type: "get_last_assistant_text" }, 5000).catch(
        () => ({ text: "" }),
      );
      await this.refreshState();
      return {
        ok: true,
        aborted: false,
        stopReason: "handled",
        reply: lastTxt?.text || "(指令已即时处理)",
        tools: [],
        interruptedPrevious,
        model: this.state.model,
        thinkingLevel: this.state.thinkingLevel,
        sessionId: this.state.sessionId,
        sessionFile: this.state.sessionFile,
        pid: this.pid,
      };
    }

    if (noWait) {
      return {
        ok: true,
        asyncStarted: true,
        agentStarted: disposition === "started" || disposition === "queued",
        interruptedPrevious,
        model: this.state.model,
        thinkingLevel: this.state.thinkingLevel,
        sessionId: this.state.sessionId,
        pid: this.pid,
      };
    }

    const result = await settlePromise;
    if (!result.ok) throw new Error(result.error || "Pi 执行异常中断");
    if (!result.reply) {
      const fb = await this.sendCommand({ type: "get_last_assistant_text" }, 5000).catch(() => null);
      if (fb?.text) result.reply = fb.text;
    }
    if (!this.state.sessionFile) {
      await this.refreshState().catch(() => {});
      result.sessionFile = this.state.sessionFile;
    }
    return { ...result, interruptedPrevious };
  }

  shutdown() {
    if (!this.alive || !this.child) return;
    this.alive = false;
    try {
      this.child.stdin.end();
    } catch {}
    const c = this.child;
    setTimeout(() => {
      try {
        c.kill("SIGTERM");
      } catch {}
    }, 3000).unref?.();
  }
}

// ============================================================================
// 2. Persistent Multiplexed Warm SSH Pipe to VPS (`agy-claude-daemon.py`)
// ============================================================================

function findSshBinary() {
  const gitSsh = "C:\\Program Files\\Git\\usr\\bin\\ssh.exe";
  if (process.platform === "win32" && existsSync(gitSsh)) return gitSsh;
  return "ssh";
}

function buildSshArgs(sshHost = "vps") {
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=20",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "TCPKeepAlive=yes",
    sshHost,
    "LANG=C.UTF-8 LC_ALL=C.UTF-8 exec python3 -I -u /root/.claude/hooks/agy-claude-daemon.py",
  ];
}

class VpsSshMultiplexer {
  constructor() {
    this.connections = new Map(); // sshHost -> conn state
  }

  async request(sshHost, payload, timeoutMs = 0) {
    const conn = await this._ensureConnected(sshHost);
    return this._sendOverConn(conn, payload, timeoutMs);
  }

  drop(sshHost) {
    const conn = this.connections.get(sshHost);
    if (conn) {
      this.connections.delete(sshHost);
      if (conn.pingTimer) clearInterval(conn.pingTimer);
      try {
        conn.child.kill("SIGTERM");
      } catch {}
    }
  }

  _ensureConnected(sshHost) {
    const existing = this.connections.get(sshHost);
    if (existing && existing.alive && existing.readyPromise) {
      return existing.readyPromise;
    }

    const conn = {
      sshHost,
      child: null,
      alive: true,
      reqSeq: 0,
      pending: new Map(),
      remainder: Buffer.alloc(0),
      stderrTail: "",
      pingTimer: null,
      readyPromise: null,
    };
    this.connections.set(sshHost, conn);

    conn.readyPromise = new Promise((resolveReady, rejectReady) => {
      let settledReady = false;
      const child = spawn(findSshBinary(), buildSshArgs(sshHost), {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      conn.child = child;

      const bootTimer = setTimeout(() => {
        if (!settledReady) {
          settledReady = true;
          this.drop(sshHost);
          rejectReady(new Error("VPS 长连接守护握手超时"));
        }
      }, 20000);

      child.stderr.on("data", (c) => {
        conn.stderrTail = (conn.stderrTail + c.toString("utf8")).slice(-1000);
      });

      child.stdout.on("data", (chunk) => {
        const buf = conn.remainder.length > 0 ? Buffer.concat([conn.remainder, chunk]) : chunk;
        let start = 0;
        let nl = buf.indexOf(0x0a, start);
        while (nl !== -1) {
          let end = nl;
          if (end > start && buf[end - 1] === 0x0d) end--;
          if (end > start) {
            const line = buf.toString("utf8", start, end);
            try {
              const msg = JSON.parse(line);
              if (msg.type === "ready" && !settledReady) {
                settledReady = true;
                clearTimeout(bootTimer);
                conn.pingTimer = setInterval(() => {
                  if (conn.alive && conn.child?.stdin?.writable) {
                    this._sendOverConn(conn, { action: "ping" }, 8000).catch(() => {
                      this.drop(sshHost);
                    });
                  }
                }, 25000);
                conn.pingTimer.unref?.();
                resolveReady(conn);
              } else if (msg.reqId && conn.pending.has(msg.reqId)) {
                const p = conn.pending.get(msg.reqId);
                conn.pending.delete(msg.reqId);
                if (p.timer) clearTimeout(p.timer);
                p.resolve(msg.result);
              }
            } catch {}
          }
          start = nl + 1;
          nl = buf.indexOf(0x0a, start);
        }
        conn.remainder = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
      });

      child.on("close", (code) => {
        conn.alive = false;
        if (conn.pingTimer) clearInterval(conn.pingTimer);
        if (this.connections.get(sshHost) === conn) {
          this.connections.delete(sshHost);
        }
        const err = new Error(
          `VPS SSH 长连接断开 (code=${code}): ${conn.stderrTail.trim() || "EOF"}`,
        );
        if (!settledReady) {
          settledReady = true;
          clearTimeout(bootTimer);
          rejectReady(err);
        }
        for (const [, p] of conn.pending) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(err);
        }
        conn.pending.clear();
      });

      child.on("error", (err) => {
        conn.alive = false;
        if (!settledReady) {
          settledReady = true;
          clearTimeout(bootTimer);
          rejectReady(err);
        }
      });
    });

    return conn.readyPromise;
  }

  _sendOverConn(conn, payload, timeoutMs = 0) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (!conn.alive || !conn.child?.stdin?.writable) {
        rejectPromise(new Error("VPS SSH 管道不可写"));
        return;
      }
      const reqId = `v-${++conn.reqSeq}`;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          conn.pending.delete(reqId);
          rejectPromise(new Error(`VPS 请求超时 (${timeoutMs}ms)`));
        }, timeoutMs);
      }
      conn.pending.set(reqId, { resolve: resolvePromise, reject: rejectPromise, timer });
      conn.child.stdin.write(`${JSON.stringify({ reqId, payload })}\n`, "utf8");
    });
  }
}

// ============================================================================
// 3. HTTP Loopback Daemon Server
// ============================================================================

const workers = new Map(); // workerKey -> PiRpcWorker
const vpsMux = new VpsSshMultiplexer();
const secret = randomBytes(24).toString("hex");
let lastDaemonTouch = Date.now();

function workerKeyFor(agySessionId, cwd) {
  return `${normPath(cwd)}::${sanitizePiSessionId(agySessionId, cwd)}`;
}

async function getOrCreatePiWorker({ agySessionId, cwd, sessionName = "" }) {
  const fullCwd = resolve(cwd);
  const piSessionId = sanitizePiSessionId(agySessionId, fullCwd);
  const key = workerKeyFor(agySessionId, fullCwd);

  const existing = workers.get(key);
  if (existing && existing.alive) {
    existing.touch();
    await existing.start();
    return { worker: existing, coldBoot: false };
  }

  // LRU prune if exceeding MAX_WARM_PI_WORKERS
  if (workers.size >= MAX_WARM_PI_WORKERS) {
    const idleList = [...workers.values()]
      .filter((w) => !w.state.isStreaming && !w.currentRun)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    if (idleList.length > 0) {
      const victim = idleList[0];
      workers.delete(victim.key);
      victim.shutdown();
    }
  }

  const worker = new PiRpcWorker({
    key,
    agySessionId: agySessionId || piSessionId,
    piSessionId,
    cwd: fullCwd,
    sessionName,
  });
  workers.set(key, worker);
  try {
    await worker.start();
    return { worker, coldBoot: true };
  } catch (err) {
    workers.delete(key);
    throw err;
  }
}

// Periodic idle reaper
setInterval(() => {
  const now = Date.now();
  for (const [k, w] of workers) {
    if (!w.alive) {
      workers.delete(k);
      continue;
    }
    if (!w.state.isStreaming && !w.currentRun && now - w.lastActiveAt > WORKER_IDLE_TTL_MS) {
      workers.delete(k);
      w.shutdown();
    }
  }
  const anyBusy = [...workers.values()].some((w) => w.state.isStreaming || Boolean(w.currentRun));
  if (!anyBusy && workers.size === 0 && now - lastDaemonTouch > DAEMON_IDLE_EXIT_MS) {
    cleanupStateFile();
    process.exit(0);
  }
}, 60000).unref?.();

function cleanupStateFile() {
  try {
    if (existsSync(DAEMON_STATE_PATH)) {
      const cur = JSON.parse(readFileSync(DAEMON_STATE_PATH, "utf8"));
      if (cur?.pid === process.pid) unlinkSync(DAEMON_STATE_PATH);
    }
  } catch {}
}

process.on("exit", cleanupStateFile);
process.on("SIGTERM", () => {
  for (const w of workers.values()) w.shutdown();
  cleanupStateFile();
  process.exit(0);
});

function verifyAuth(req) {
  const h = req.headers["x-agy-daemon-secret"];
  const provided = Array.isArray(h) ? h[0] : h || "";
  const a = Buffer.from(String(provided), "utf8");
  const b = Buffer.from(secret, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        rejectPromise(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolvePromise(raw ? JSON.parse(raw) : {});
      } catch (err) {
        rejectPromise(err);
      }
    });
    req.on("error", rejectPromise);
  });
}

function sendJson(res, status, obj) {
  const data = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(data.length),
  });
  res.end(data);
}

const server = createServer(async (req, res) => {
  lastDaemonTouch = Date.now();
  if (!verifyAuth(req)) {
    sendJson(res, 401, { ok: false, error: "Unauthorized" });
    return;
  }

  const url = new URL(req.url || "/", "http://127.0.0.1");

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      const list = [];
      for (const w of workers.values()) {
        if (!w.alive) continue;
        list.push({
          pid: w.pid,
          agySessionId: w.agySessionId,
          piSessionId: w.state.sessionId,
          sessionFile: w.state.sessionFile,
          sessionName: w.state.sessionName,
          cwd: w.cwd,
          idle: !w.state.isStreaming,
          model: w.state.model,
          thinkingLevel: w.state.thinkingLevel,
          messageCount: w.state.messageCount,
          lastActiveAt: w.lastActiveAt,
        });
      }
      sendJson(res, 200, {
        ok: true,
        daemonPid: process.pid,
        version: DAEMON_VERSION,
        workers: list,
        warmSshHosts: [...vpsMux.connections.keys()],
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/pi") {
      const body = await readBody(req);
      const action = String(body.action || "");
      const agySessionId = String(body.agySessionId || "");
      const cwd = String(body.cwd || process.cwd());
      const sessionName = String(body.sessionName || "");

      if (action === "list_workers") {
        const list = [...workers.values()]
          .filter((w) => w.alive)
          .map((w) => ({
            pid: w.pid,
            agySessionId: w.agySessionId,
            piSessionId: w.state.sessionId,
            sessionFile: w.state.sessionFile,
            sessionName: w.state.sessionName,
            cwd: w.cwd,
            idle: !w.state.isStreaming,
            model: w.state.model,
            thinkingLevel: w.state.thinkingLevel,
            messageCount: w.state.messageCount,
          }));
        sendJson(res, 200, { ok: true, workers: list });
        return;
      }

      const t0 = performance.now();
      const { worker, coldBoot } = await getOrCreatePiWorker({ agySessionId, cwd, sessionName });
      const bootMs = Math.round((performance.now() - t0) * 10) / 10;

      if (action === "ensure") {
        sendJson(res, 200, {
          ok: true,
          coldBoot,
          bootMs,
          pid: worker.pid,
          agySessionId: worker.agySessionId,
          sessionId: worker.state.sessionId,
          sessionFile: worker.state.sessionFile,
          model: worker.state.model,
          thinkingLevel: worker.state.thinkingLevel,
          cwd: worker.cwd,
        });
        return;
      }

      if (action === "models") {
        sendJson(res, 200, { ...(await worker.getModels()), coldBoot, bootMs });
        return;
      }
      if (action === "set_model") {
        sendJson(res, 200, { ...(await worker.setModel(body.model)), coldBoot, bootMs });
        return;
      }
      if (action === "cycle_model") {
        sendJson(res, 200, { ...(await worker.cycleModel()), coldBoot, bootMs });
        return;
      }
      if (action === "set_thinking") {
        sendJson(res, 200, { ...(await worker.setThinking(body.level)), coldBoot, bootMs });
        return;
      }
      if (action === "abort") {
        sendJson(res, 200, { ...(await worker.abort()), coldBoot, bootMs });
        return;
      }
      if (action === "compact") {
        sendJson(res, 200, { ...(await worker.compact(body.instructions || "")), coldBoot, bootMs });
        return;
      }
      if (action === "history") {
        sendJson(res, 200, { ...(await worker.getHistory(body.limit || 8)), coldBoot, bootMs });
        return;
      }
      if (action === "dispatch") {
        const result = await worker.dispatch({
          message: String(body.message || ""),
          interrupt: Boolean(body.interrupt),
          noWait: Boolean(body.noWait),
          prefixTag: body.prefixTag !== false,
        });
        sendJson(res, 200, { ...result, coldBoot, bootMs });
        return;
      }

      sendJson(res, 400, { ok: false, error: `Unknown /pi action: ${action}` });
      return;
    }

    if (req.method === "POST" && url.pathname === "/claude") {
      const body = await readBody(req);
      const sshHost = String(body.sshHost || "vps");
      if (body.resetConnection) {
        vpsMux.drop(sshHost);
        sendJson(res, 200, { ok: true, dropped: true });
        return;
      }
      const timeoutMs = Number(body.timeoutMs || 0);
      try {
        const result = await vpsMux.request(sshHost, body.payload || {}, timeoutMs);
        sendJson(res, 200, { ok: true, muxResult: result });
      } catch (firstErr) {
        // One automatic reconnect attempt if a previously idle SSH pipe went stale
        vpsMux.drop(sshHost);
        const result = await vpsMux.request(sshHost, body.payload || {}, timeoutMs);
        sendJson(res, 200, { ok: true, muxResult: result, reconnected: true });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || String(err) });
  }
});

server.keepAliveTimeout = 65000;

mkdirSync(PI_AGENT_DIR, { recursive: true });
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const tmp = `${DAEMON_STATE_PATH}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify(
      {
        version: DAEMON_VERSION,
        pid: process.pid,
        port,
        secret,
        startedAt: Date.now(),
      },
      null,
      2,
    ),
    { encoding: "utf8", mode: 0o600 },
  );
  renameSync(tmp, DAEMON_STATE_PATH);
});
