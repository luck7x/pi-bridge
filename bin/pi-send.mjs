#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join, normalize, resolve } from "node:path";
import { runClaudeMode } from "./claude-ssh.mjs";
import { callDaemon } from "./daemon-client.mjs";

const PI_AGENT_DIR = join(homedir(), ".pi", "agent");
const REGISTRY_PATH = join(PI_AGENT_DIR, "agy-bridge-registry.json");
const SESSIONS_DIR = join(PI_AGENT_DIR, "sessions");
const REPORTS_DIR = join(PI_AGENT_DIR, "agy-reports");

function normPath(p) {
  const full = resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function cwdKey(cwd) {
  const norm = normalize(cwd).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return createHash("sha1").update(norm).digest("hex").slice(0, 16);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function loadRegistry() {
  try {
    if (!existsSync(REGISTRY_PATH)) return [];
    const data = JSON.parse(readFileSync(REGISTRY_PATH, "utf8"));
    return Array.isArray(data?.instances) ? data.instances : [];
  } catch {
    return [];
  }
}

function saveRegistry(instances) {
  try {
    const dir = dirname(REGISTRY_PATH);
    if (!existsSync(dir)) return;
    const tmp = `${REGISTRY_PATH}.cli.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, instances }, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, REGISTRY_PATH);
  } catch {}
}

function callTuiBridge({ port, secret, method = "GET", path = "/status", body = null, timeoutMs = 0 }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          "X-Agy-Bridge-Secret": secret,
          ...(payload
            ? {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": String(payload.length),
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolvePromise({ status: res.statusCode || 0, data: text ? JSON.parse(text) : {} });
          } catch {
            resolvePromise({ status: res.statusCode || 0, data: { ok: false, error: text } });
          }
        });
      },
    );
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => req.destroy(new Error("Bridge request timed out")));
    } else {
      req.setTimeout(0);
    }
    req.on("error", rejectPromise);
    if (payload) req.write(payload);
    req.end();
  });
}

async function discoverLiveTuiInstances() {
  const raw = loadRegistry();
  const live = [];
  let changed = false;
  for (const item of raw) {
    if (!item || !isPidAlive(Number(item.pid)) || !item.port || !item.secret) {
      changed = true;
      continue;
    }
    try {
      const res = await callTuiBridge({
        port: Number(item.port),
        secret: String(item.secret),
        method: "GET",
        path: "/status",
        timeoutMs: 1200,
      });
      if (res.status === 200 && res.data?.ok) {
        live.push({
          ...item,
          bridgeVersion: res.data.bridgeVersion || "1.0.0",
          cwd: res.data.cwd || item.cwd,
          idle: Boolean(res.data.idle),
          model: res.data.model || "",
          thinkingLevel: res.data.thinkingLevel || "",
          sessionName: res.data.sessionName || "",
          sessionId: res.data.sessionId || item.sessionId || "",
          sessionFile: res.data.sessionFile || item.sessionFile || "",
          hostTerminal: res.data.hostTerminal || "外部终端",
          hostPaneId: res.data.hostPaneId || "",
          topicPreview: res.data.topicPreview || "",
        });
      } else {
        changed = true;
      }
    } catch {
      changed = true;
    }
  }
  if (changed) {
    saveRegistry(
      live.map(({ pid, port, secret, cwd, sessionId, sessionFile, startedAt, updatedAt }) => ({
        pid,
        port,
        secret,
        cwd,
        sessionId,
        sessionFile: sessionFile || "",
        startedAt,
        updatedAt,
      })),
    );
  }
  return live;
}

function findSessionJsonlOnDisk(targetCwd, sessionId = "") {
  if (!existsSync(SESSIONS_DIR)) return "";
  const candidates = [];
  const walk = (dir, depth = 0) => {
    if (depth > 3) return;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        if (sessionId && ent.name.includes(sessionId)) {
          candidates.unshift({ full, mtimeMs: Number.MAX_SAFE_INTEGER });
        } else if (!sessionId) {
          try {
            candidates.push({ full, mtimeMs: statSync(full).mtimeMs });
          } catch {}
        }
      }
    }
  };
  walk(SESSIONS_DIR, 0);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const want = normPath(targetCwd);
  for (const c of candidates) {
    try {
      const firstNl = readFileSync(c.full, "utf8").split("\n")[0];
      if (!firstNl) continue;
      const hdr = JSON.parse(firstNl);
      if (sessionId && hdr.id === sessionId) return c.full;
      if (!sessionId && hdr.cwd && normPath(hdr.cwd) === want) return c.full;
    } catch {}
  }
  return "";
}

function parseJsonlHistory(filePath, limit = 10) {
  if (!filePath || !existsSync(filePath)) return [];
  const lines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
  const items = [];
  let pendingTools = 0;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry.type !== "message" || !entry.message) continue;
      const role = entry.message.role;
      if (role !== "user" && role !== "assistant") continue;
      if (role === "assistant" && Array.isArray(entry.message.content)) {
        const textOnly = entry.message.content
          .filter((b) => b && b.type === "text" && typeof b.text === "string")
          .map((b) => b.text.trim())
          .filter(Boolean)
          .join("\n");
        const toolCount = entry.message.content.filter((b) => b && b.type === "toolCall").length;
        pendingTools += toolCount;
        if (!textOnly) continue;
        items.push({
          role,
          timestamp: entry.timestamp || "",
          text: (pendingTools > 0 ? `[本轮共调用 ${pendingTools} 次工具]\n` : "") + textOnly.slice(0, 2400),
        });
        pendingTools = 0;
      } else if (role === "user") {
        let text = "";
        if (typeof entry.message.content === "string") text = entry.message.content.trim();
        else if (Array.isArray(entry.message.content)) {
          text = entry.message.content
            .filter((b) => b && b.type === "text" && typeof b.text === "string")
            .map((b) => b.text.trim())
            .filter(Boolean)
            .join("\n");
        }
        if (!text) continue;
        pendingTools = 0;
        items.push({ role, timestamp: entry.timestamp || "", text: text.slice(0, 2400) });
      }
    } catch {}
  }
  return items.slice(-Math.max(1, Math.min(50, limit)));
}

function readInboxReports(cwd, markRead = true) {
  const file = join(REPORTS_DIR, `${cwdKey(cwd)}.json`);
  if (!existsSync(file)) return [];
  try {
    const list = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(list)) return [];
    if (markRead && list.some((r) => r && r.unread)) {
      const updated = list.map((r) => ({ ...r, unread: false }));
      writeFileSync(file, JSON.stringify(updated, null, 2), { encoding: "utf8", mode: 0o600 });
    }
    return list;
  } catch {
    return [];
  }
}

function readStdinText() {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", rejectPromise);
  });
}

function openSessionInTerminalWindow(cwd, sessionId) {
  const fullCwd = resolve(cwd);
  const tabTitle = `Pi · ${basename(fullCwd)} (${sessionId.slice(0, 8)})`;
  const wtPath = join(
    process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
    "Microsoft",
    "WindowsApps",
    "wt.exe",
  );
  const pwshPath = existsSync("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
    ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
    : "pwsh.exe";
  const psScript = `Set-Location -LiteralPath '${fullCwd.replace(/'/g, "''")}'; pi --session '${sessionId.replace(/'/g, "''")}'`;
  const encodedCmd = Buffer.from(psScript, "utf16le").toString("base64");

  if (process.platform === "win32" && existsSync(wtPath)) {
    const child = spawn(
      wtPath,
      ["-w", "agy-pi", "new-tab", "-d", fullCwd, "--title", tabTitle, pwshPath, "-NoLogo", "-NoExit", "-EncodedCommand", encodedCmd],
      { detached: true, stdio: "ignore", windowsHide: false },
    );
    child.unref();
  } else {
    const child = spawn(
      "cmd.exe",
      ["/c", "start", tabTitle, pwshPath, "-NoLogo", "-NoExit", "-EncodedCommand", encodedCmd],
      { detached: true, stdio: "ignore", windowsHide: false },
    );
    child.unref();
  }
}

function parseArgs(argv) {
  const opts = {
    claude: false,
    agySession: process.env.AGY_SESSION_ID || "",
    sshHost: "vps",
    pane: "",
    sessionName: "",
    tmuxSession: "agy-claude",
    newSession: false,
    spawn: false,
    openWindow: false,
    compact: false,
    clear: false,
    fork: false,
    approvePerm: false,
    denyPerm: false,
    installRemote: false,
    status: false,
    models: false,
    history: 0,
    inbox: false,
    verbose: false,
    abort: false,
    interrupt: false,
    noWait: false,
    cycleModel: false,
    setModel: "",
    setThinking: "",
    cwd: process.cwd(),
    pid: 0,
    file: "",
    stdin: false,
    expand: false,
    noPrefix: false,
    messageParts: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--claude") opts.claude = true;
    else if ((arg === "--session" || arg === "--agy-session") && i + 1 < argv.length) {
      opts.agySession = argv[++i].trim();
    } else if (arg === "--new") opts.newSession = true;
    else if (arg === "--open-window") opts.openWindow = true;
    else if (arg === "--ssh" && i + 1 < argv.length) opts.sshHost = argv[++i];
    else if (arg === "--pane" && i + 1 < argv.length) opts.pane = argv[++i];
    else if (arg === "--name" && i + 1 < argv.length) opts.sessionName = argv[++i];
    else if (arg === "--tmux-session" && i + 1 < argv.length) opts.tmuxSession = argv[++i];
    else if (arg === "--spawn") opts.spawn = true;
    else if (arg === "--compact") opts.compact = true;
    else if (arg === "--clear") opts.clear = true;
    else if (arg === "--fork") opts.fork = true;
    else if (arg === "--approve") opts.approvePerm = true;
    else if (arg === "--deny") opts.denyPerm = true;
    else if (arg === "--install-remote") opts.installRemote = true;
    else if (arg === "--status") opts.status = true;
    else if (arg === "--models") opts.models = true;
    else if (arg === "--inbox") opts.inbox = true;
    else if (arg === "--verbose") opts.verbose = true;
    else if (arg === "--history") {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) opts.history = Number(argv[++i]);
      else opts.history = 8;
    } else if (arg === "--abort") opts.abort = true;
    else if (arg === "--interrupt") opts.interrupt = true;
    else if (arg === "--no-wait") opts.noWait = true;
    else if (arg === "--cycle-model") opts.cycleModel = true;
    else if (arg === "--model" && i + 1 < argv.length) opts.setModel = argv[++i];
    else if (arg === "--thinking" && i + 1 < argv.length) opts.setThinking = argv[++i];
    else if (arg === "--stdin") opts.stdin = true;
    else if (arg === "--expand") opts.expand = true;
    else if (arg === "--no-prefix") opts.noPrefix = true;
    else if (arg === "--cwd" && i + 1 < argv.length) opts.cwd = argv[++i];
    else if (arg === "--pid" && i + 1 < argv.length) opts.pid = Number(argv[++i]);
    else if (arg === "--file" && i + 1 < argv.length) opts.file = argv[++i];
    else opts.messageParts.push(arg);
  }
  return opts;
}

function printDispatchResult(d, verbose = false) {
  const modeLabel = d.coldBoot !== undefined ? (d.coldBoot ? `冷启动:${d.bootMs}ms` : `热复用:${d.bootMs}ms`) : "";
  const modeTag = modeLabel ? ` | ${modeLabel}` : "";
  const sidTag = d.sessionId ? ` | Session=${String(d.sessionId).slice(0, 8)}…` : "";

  if (d.asyncStarted) {
    console.log(
      `[Pi 后台异步任务已启动 | PID=${d.pid}${sidTag}${modeTag} | agentStarted=${d.agentStarted} | 模型=${d.model || "默认"} | 思考=${d.thinkingLevel || "默认"}]`,
    );
    return;
  }
  const interruptedNote = d.interruptedPrevious ? " | 已强行中断前序任务" : "";
  const toolCount = Array.isArray(d.tools) ? d.tools.length : 0;
  console.log(
    `[Pi 执行结束 | PID=${d.pid}${sidTag}${modeTag} | 状态=${d.aborted ? "已中止" : d.stopReason || "完成"}${interruptedNote} | 工具调用=${toolCount}次]`,
  );
  if (verbose && toolCount > 0) {
    const summary = d.tools
      .map((t) => (t.target ? `${t.toolName}(${t.target})` : t.toolName))
      .join(" -> ");
    console.log(`[工具轨迹]: ${summary}`);
  }
  if (d.errorMessage) {
    console.log(`[错误详情]: ${d.errorMessage}`);
  }
  console.log("\n=== Pi 回复 ===");
  console.log(d.reply || "(无文本输出)");
}

// Explicit --pid escape hatch for controlling a visible external TUI window (e.g. Pebrel)
async function runExplicitExternalTuiMode(opts, resolveMessage) {
  const live = await discoverLiveTuiInstances();
  const target = live.find((x) => Number(x.pid) === opts.pid);
  if (!target) {
    console.error(`未找到 PID=${opts.pid} 的在线外部 Pi 终端会话。`);
    process.exit(2);
  }
  if (opts.history > 0) {
    const res = await callTuiBridge({
      port: Number(target.port),
      secret: String(target.secret),
      method: "GET",
      path: `/history?limit=${opts.history}`,
      timeoutMs: 3000,
    });
    const msgs = res.data?.messages || [];
    console.log(`=== Pi 最近对话记录 (外部终端 PID=${target.pid}, 最近 ${msgs.length} 条) ===`);
    for (const m of msgs) {
      console.log(`\n${m.role === "user" ? "[用户/输入]" : "[Pi 回复]"}:\n${m.text}`);
    }
    return;
  }
  if (opts.setModel || opts.cycleModel) {
    const res = await callTuiBridge({
      port: Number(target.port),
      secret: String(target.secret),
      method: "POST",
      path: "/control",
      body: opts.cycleModel ? { action: "cycle_model" } : { action: "set_model", model: opts.setModel },
      timeoutMs: 8000,
    });
    if (res.status !== 200 || !res.data?.ok) throw new Error(res.data?.error || "切换模型失败");
    console.log(`[模型切换成功 | PID=${target.pid}] ${res.data.previousModel} -> ${res.data.model}`);
  }
  if (opts.setThinking) {
    const res = await callTuiBridge({
      port: Number(target.port),
      secret: String(target.secret),
      method: "POST",
      path: "/control",
      body: { action: "set_thinking", level: opts.setThinking },
      timeoutMs: 5000,
    });
    if (res.status !== 200 || !res.data?.ok) throw new Error(res.data?.error || "设置思考等级失败");
    console.log(`[思考等级已更新 | PID=${target.pid}] ${res.data.previousThinkingLevel} -> ${res.data.thinkingLevel}`);
  }
  const hasPrompt = opts.messageParts.length > 0 || Boolean(opts.file) || Boolean(opts.stdin);
  if (opts.abort && !hasPrompt) {
    const res = await callTuiBridge({
      port: Number(target.port),
      secret: String(target.secret),
      method: "POST",
      path: "/control",
      body: { action: "abort" },
      timeoutMs: 15000,
    });
    console.log(`[强行中断完成 | PID=${target.pid}] 之前忙碌=${res.data?.wasBusy}`);
    return;
  }
  if (!hasPrompt) return;
  const message = await resolveMessage();
  const res = await callTuiBridge({
    port: Number(target.port),
    secret: String(target.secret),
    method: "POST",
    path: opts.interrupt ? "/control" : "/dispatch",
    body: {
      ...(opts.interrupt ? { action: "interrupt_and_dispatch" } : {}),
      message,
      expandPromptTemplates: opts.expand,
      prefixTag: !opts.noPrefix,
      noWait: opts.noWait,
    },
    timeoutMs: 0,
  });
  if (res.status !== 200 || !res.data?.ok) throw new Error(res.data?.error || "派单失败");
  printDispatchResult({ ...res.data, pid: target.pid }, opts.verbose);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const resolveMessage = async () => {
    let msg = opts.messageParts.join(" ").trim();
    if (opts.file) msg = readFileSync(resolve(opts.file), "utf8").trim();
    else if (opts.stdin) msg = (await readStdinText()).trim();
    return msg;
  };

  if (opts.claude) {
    await runClaudeMode(opts, resolveMessage);
    process.exit(0);
  }

  if (opts.status) {
    const t0 = performance.now();
    const [health, tuiLive] = await Promise.all([
      callDaemon("/health", null, 5000),
      discoverLiveTuiInstances(),
    ]);
    const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
    const bgWorkers = health.workers || [];
    const sshWarm = (health.warmSshHosts || []).length > 0 ? ` | 温热SSH长连接=[${health.warmSshHosts.join(",")}]` : "";
    console.log(
      `[AGY 常驻守护 PID=${health.daemonPid} v${health.version}${sshWarm} | 响应:${elapsedMs}ms]`,
    );
    console.log(`后台无窗口绑定 Pi RPC 会话 (${bgWorkers.length} 个)：`);
    if (bgWorkers.length === 0) {
      console.log("  (当前暂无预热中的后台会话，首次传入 --session <Conversation-ID> 将在后台零弹窗秒级建池)");
    } else {
      for (const w of bgWorkers) {
        console.log(
          `  - [1:1 后台绑定] Session=${w.piSessionId} | PID=${w.pid} | 状态=${w.idle ? "空闲" : "执行中"} | 模型=${w.model} (思考:${w.thinkingLevel || "-"}) | 消息=${w.messageCount}条 | 目录=${w.cwd}`,
        );
      }
    }
    if (tuiLive.length > 0) {
      console.log(`外部独立终端 Pi 会话 (${tuiLive.length} 个，默认互不干扰，仅显式传 --pid 时连接)：`);
      for (const item of tuiLive) {
        console.log(
          `  - [外部终端:${item.hostTerminal}] PID=${item.pid} | 状态=${item.idle ? "空闲" : "执行中"} | 会话名=${item.sessionName || "-"} | 目录=${item.cwd}`,
        );
      }
    }
    process.exit(0);
  }

  // Explicit --pid connects to an external visible TUI Pi session
  if (opts.pid > 0) {
    await runExplicitExternalTuiMode(opts, resolveMessage);
    process.exit(0);
  }

  // Default 1:1 Antigravity Session ID bound headless background RPC mode (ZERO window popups!)
  const boundSessionId = opts.agySession || `agy-bg-${cwdKey(opts.cwd)}`;

  if (opts.openWindow) {
    openSessionInTerminalWindow(opts.cwd, boundSessionId);
    console.log(`[已按请求在终端打开会话视图] Session=${boundSessionId} | 命令: pi --session ${boundSessionId}`);
    process.exit(0);
  }

  if (opts.inbox || opts.history > 0) {
    const reports = readInboxReports(opts.cwd, true);
    if (reports.length > 0) {
      console.log(`=== Pi 汇报收件箱 (共 ${reports.length} 条，展示最新 3 条) ===`);
      for (const r of reports.slice(-3)) {
        console.log(`[${r.timestamp}] 摘要: ${r.summary}`);
        if (r.details) console.log(`详情: ${r.details}`);
        if (Array.isArray(r.filesChanged) && r.filesChanged.length > 0) {
          console.log(`涉及文件: ${r.filesChanged.join(", ")}`);
        }
        console.log("---");
      }
    } else if (opts.inbox && opts.history === 0) {
      console.log("当前项目收件箱暂无主动汇报记录。");
    }

    if (opts.history > 0) {
      let messages = [];
      let sourceLabel = "";
      // Check if worker is already warm in daemon; if not, read persisted .jsonl directly without booting a process!
      const health = await callDaemon("/health", null, 3000);
      const warm = (health.workers || []).find((w) => w.piSessionId === boundSessionId || w.agySessionId === boundSessionId);
      if (warm) {
        const res = await callDaemon(
          "/pi",
          { action: "history", agySessionId: boundSessionId, cwd: opts.cwd, limit: opts.history },
          8000,
        );
        messages = res.messages || [];
        sourceLabel = `后台常驻会话 Session=${boundSessionId} (PID=${res.pid})`;
      } else {
        const diskFile = findSessionJsonlOnDisk(opts.cwd, boundSessionId);
        messages = parseJsonlHistory(diskFile, opts.history);
        sourceLabel = diskFile ? `持久化会话文件 ${basename(diskFile)}` : `Session=${boundSessionId} 尚无历史记录`;
      }
      console.log(`=== Pi 最近对话记录 (${sourceLabel}, 最近 ${messages.length} 条) ===`);
      for (const m of messages) {
        console.log(`\n${m.role === "user" ? "[用户/输入]" : "[Pi 回复]"}:\n${m.text}`);
      }
    }
    process.exit(0);
  }

  const hasPrompt = opts.messageParts.length > 0 || Boolean(opts.file) || Boolean(opts.stdin);

  if ((opts.spawn || opts.newSession) && !hasPrompt && !opts.models && !opts.setModel && !opts.setThinking && !opts.compact) {
    const res = await callDaemon(
      "/pi",
      { action: "ensure", agySessionId: boundSessionId, cwd: opts.cwd, sessionName: opts.sessionName },
      25000,
    );
    console.log(
      `[Pi 后台无窗口常驻会话已就绪 | ${res.coldBoot ? `冷启动:${res.bootMs}ms` : `热复用:${res.bootMs}ms`} | Session=${res.sessionId} | PID=${res.pid} | 模型=${res.model} (思考:${res.thinkingLevel})]`,
    );
    process.exit(0);
  }

  if (opts.models) {
    const res = await callDaemon(
      "/pi",
      { action: "models", agySessionId: boundSessionId, cwd: opts.cwd },
      20000,
    );
    console.log(`当前模型: ${res.currentModel} | 当前思考等级: ${res.thinkingLevel}`);
    console.log(`可用候选模型 (${res.models.length}):`);
    for (const m of res.models) {
      const mark = m.ref === res.currentModel ? " * [当前]" : "";
      console.log(`- ${m.ref} (${m.name}, 推理:${m.reasoning ? "支持" : "无"})${mark}`);
    }
    process.exit(0);
  }

  if (opts.setModel || opts.cycleModel) {
    const res = await callDaemon(
      "/pi",
      {
        action: opts.cycleModel ? "cycle_model" : "set_model",
        agySessionId: boundSessionId,
        cwd: opts.cwd,
        model: opts.setModel,
      },
      20000,
    );
    console.log(
      `[模型切换成功 | Session=${boundSessionId.slice(0, 8)}… | ${res.coldBoot ? `冷启动:${res.bootMs}ms` : `热复用:${res.bootMs}ms`}] ${res.previousModel} -> ${res.model} (${res.modelName}) | 思考:${res.thinkingLevel}`,
    );
    if (!opts.setThinking && !hasPrompt && !opts.abort && !opts.compact) process.exit(0);
  }

  if (opts.setThinking) {
    const res = await callDaemon(
      "/pi",
      {
        action: "set_thinking",
        agySessionId: boundSessionId,
        cwd: opts.cwd,
        level: opts.setThinking,
      },
      15000,
    );
    console.log(
      `[思考等级已更新 | Session=${boundSessionId.slice(0, 8)}… | ${res.coldBoot ? `冷启动:${res.bootMs}ms` : `热复用:${res.bootMs}ms`}] ${res.previousThinkingLevel} -> ${res.thinkingLevel} (模型:${res.model})`,
    );
    if (!hasPrompt && !opts.abort && !opts.compact) process.exit(0);
  }

  if (opts.compact) {
    const instructions = hasPrompt ? await resolveMessage() : "";
    const res = await callDaemon(
      "/pi",
      { action: "compact", agySessionId: boundSessionId, cwd: opts.cwd, instructions },
      120000,
    );
    console.log(
      `[Pi 上下文压缩完成 | Session=${boundSessionId.slice(0, 8)}…] 压缩前≈${res.tokensBefore || "?"} -> 压缩后≈${res.estimatedTokensAfter || "?"} tokens`,
    );
    process.exit(0);
  }

  if (opts.abort && !hasPrompt) {
    const res = await callDaemon(
      "/pi",
      { action: "abort", agySessionId: boundSessionId, cwd: opts.cwd },
      15000,
    );
    console.log(
      `[强行中断完成 | Session=${boundSessionId.slice(0, 8)}… | PID=${res.pid}] 之前忙碌=${res.wasBusy} | 已中止=${res.aborted} | 当前空闲=${res.idle}`,
    );
    process.exit(0);
  }

  const message = await resolveMessage();
  if (!message) {
    console.error("错误：缺少任务内容或控制指令。");
    process.exit(1);
  }

  const res = await callDaemon(
    "/pi",
    {
      action: "dispatch",
      agySessionId: boundSessionId,
      cwd: opts.cwd,
      sessionName: opts.sessionName,
      message,
      interrupt: Boolean(opts.interrupt),
      noWait: Boolean(opts.noWait),
      prefixTag: !opts.noPrefix,
    },
    0,
  );
  printDispatchResult(res, opts.verbose);
}

main().catch((err) => {
  console.error(`桥接通信异常: ${err?.message || err}`);
  process.exit(1);
});
