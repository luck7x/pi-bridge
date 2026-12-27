import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { callDaemon } from "./daemon-client.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, "..");
const REMOTE_HOOK_LOCAL = join(PLUGIN_ROOT, "remote", "agy-claude-hook.py");
const REMOTE_CTL_LOCAL = join(PLUGIN_ROOT, "remote", "agy-claude-ctl.py");
const REMOTE_DAEMON_LOCAL = join(PLUGIN_ROOT, "remote", "agy-claude-daemon.py");

const DEFAULT_MOUNTS = [
  { winPrefix: join(homedir()).replace(/\\/g, "/"), vpsPrefix: "/mnt/c-users" },
  { winPrefix: "D:", vpsPrefix: "/mnt/d" },
  { winPrefix: "E:", vpsPrefix: "/mnt/e" },
];

function findSshBinary() {
  const gitSsh = "C:\\Program Files\\Git\\usr\\bin\\ssh.exe";
  if (process.platform === "win32" && existsSync(gitSsh)) return gitSsh;
  return "ssh";
}

function loadVpsStorageFallback() {
  try {
    const storagePtr =
      process.env.VPS_CLAUDE_STORAGE ||
      (() => {
        const p = join(homedir(), ".pi", "agent", "skills", "vps-claude-code", "storage.txt");
        return existsSync(p) ? readFileSync(p, "utf8").trim() : "";
      })();
    if (!storagePtr || !existsSync(storagePtr)) return null;
    const confFile = join(storagePtr, "vps.conf.psd1");
    if (!existsSync(confFile)) return null;
    const raw = readFileSync(confFile, "utf8");
    const pick = (key) => {
      const m = raw.match(new RegExp(`\\b${key}\\s*=\\s*['"]([^'"]+)['"]`));
      return m ? m[1] : "";
    };
    const pickNum = (key) => {
      const m = raw.match(new RegExp(`\\b${key}\\s*=\\s*(\\d+)`));
      return m ? Number(m[1]) : 0;
    };
    const host = pick("Host");
    const port = pickNum("Port") || 22;
    const user = pick("User") || "root";
    const relKey = pick("SshKeyFile");
    const keyPath = relKey ? resolve(storagePtr, relKey) : "";
    const khPath = resolve(storagePtr, "ssh", "known_hosts");
    if (!host || !keyPath || !existsSync(keyPath)) return null;
    return { host, port, user, keyPath, khPath: existsSync(khPath) ? khPath : "" };
  } catch {
    return null;
  }
}

function buildSshTargetArgs(sshHost = "vps") {
  const sshConfigPath = join(homedir(), ".ssh", "config");
  const hasAlias =
    existsSync(sshConfigPath) &&
    new RegExp(`^Host\\s+${sshHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "m").test(
      readFileSync(sshConfigPath, "utf8"),
    );

  if (hasAlias || sshHost !== "vps") {
    return ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", sshHost];
  }

  const fb = loadVpsStorageFallback();
  if (fb) {
    const args = [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "IdentitiesOnly=yes",
      "-i",
      fb.keyPath,
    ];
    if (fb.khPath) {
      args.push("-o", `UserKnownHostsFile=${fb.khPath}`);
    }
    args.push("-p", String(fb.port), `${fb.user}@${fb.host}`);
    return args;
  }

  return ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", sshHost];
}

export function winToVpsPath(inputPath) {
  if (!inputPath) return "";
  const trimmed = String(inputPath).trim();
  if (trimmed.startsWith("/")) return trimmed.replace(/\/+$/, "") || "/";
  const norm = resolve(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
  for (const { winPrefix, vpsPrefix } of DEFAULT_MOUNTS) {
    const wp = winPrefix.replace(/\/+$/, "");
    if (norm.toLowerCase() === wp.toLowerCase()) return vpsPrefix;
    if (norm.toLowerCase().startsWith(`${wp.toLowerCase()}/`)) {
      return `${vpsPrefix}${norm.slice(wp.length)}`;
    }
  }
  return norm;
}

function execSsh(sshHost, remoteCmd, stdinText = "", timeoutMs = 0) {
  return new Promise((resolvePromise, rejectPromise) => {
    const sshBin = findSshBinary();
    const args = [...buildSshTargetArgs(sshHost), remoteCmd];
    const child = spawn(sshBin, args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const outChunks = [];
    const errChunks = [];
    let timer = null;

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        rejectPromise(new Error(`SSH 请求超时 (${timeoutMs}ms)`));
      }, timeoutMs);
    }

    child.stdout.on("data", (c) => outChunks.push(c));
    child.stderr.on("data", (c) => errChunks.push(c));
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });

    if (stdinText) child.stdin.write(stdinText, "utf8");
    child.stdin.end();
  });
}

export async function installRemoteClaudeBridge(sshHost = "vps") {
  const hookB64 = readFileSync(REMOTE_HOOK_LOCAL).toString("base64");
  const ctlB64 = readFileSync(REMOTE_CTL_LOCAL).toString("base64");
  const daemonB64 = readFileSync(REMOTE_DAEMON_LOCAL).toString("base64");

  const pyInstaller = `
import base64, json, os, shutil

home = os.path.expanduser("~")
hooks_dir = os.path.join(home, ".claude", "hooks")
os.makedirs(hooks_dir, mode=0o755, exist_ok=True)
os.makedirs("/tmp/agy-claude/sessions", mode=0o700, exist_ok=True)

hook_path = os.path.join(hooks_dir, "agy-claude-hook.py")
ctl_path = os.path.join(hooks_dir, "agy-claude-ctl.py")
daemon_path = os.path.join(hooks_dir, "agy-claude-daemon.py")

for path, b64 in ((hook_path, "${hookB64}"), (ctl_path, "${ctlB64}"), (daemon_path, "${daemonB64}")):
    with open(path, "wb") as f:
        f.write(base64.b64decode(b64))
    os.chmod(path, 0o700)

settings_path = os.path.join(home, ".claude", "settings.json")
bak_path = settings_path + ".bak-20261207-agy"
if os.path.isfile(settings_path) and not os.path.isfile(bak_path):
    shutil.copy2(settings_path, bak_path)

settings = {}
if os.path.isfile(settings_path):
    with open(settings_path, "r", encoding="utf-8") as f:
        settings = json.load(f)

hooks_cfg = settings.setdefault("hooks", {})
hook_cmd = "python3 -I /root/.claude/hooks/agy-claude-hook.py"
events = [
    "SessionStart",
    "UserPromptSubmit",
    "Notification",
    "PermissionRequest",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "SubagentStart",
    "SubagentStop",
    "PreCompact",
    "Stop",
    "StopFailure",
    "SessionEnd",
]
added = 0
for ev in events:
    arr = hooks_cfg.setdefault(ev, [])
    exists = any(
        isinstance(item, dict)
        and any(
            isinstance(h, dict) and "agy-claude-hook.py" in str(h.get("command") or "")
            for h in (item.get("hooks") or [])
        )
        for item in arr
    )
    if not exists:
        arr.append({
            "matcher": "",
            "hooks": [{"type": "command", "command": hook_cmd, "timeout": 5}],
        })
        added += 1

if added > 0 or not os.path.isfile(settings_path):
    tmp_s = settings_path + ".tmp.agy"
    with open(tmp_s, "w", encoding="utf-8") as f:
        json.dump(settings, f, ensure_ascii=False, indent=2)
        f.write("\\n")
    os.replace(tmp_s, settings_path)

print(json.dumps({"ok": True, "hookPath": hook_path, "ctlPath": ctl_path, "daemonPath": daemon_path, "backupPath": bak_path, "eventsAdded": added}))
`.trim();

  const res = await execSsh(sshHost, "LANG=C.UTF-8 LC_ALL=C.UTF-8 python3 -I -", pyInstaller, 25000);
  if (res.code !== 0) {
    throw new Error(`部署 VPS Hook 失败 (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`);
  }
  // Reset local warm SSH mux so next call connects cleanly to the new remote daemon
  await callDaemon("/claude", { sshHost, resetConnection: true }, 4000).catch(() => {});
  return JSON.parse(res.stdout.trim().split("\n").pop());
}

async function callRemoteCtl(sshHost, payload, timeoutMs = 0) {
  // Primary path: Warm multiplexed SSH pipe inside agy-daemon (~80-120ms RTT vs 12s cold SSH!)
  try {
    const muxRes = await callDaemon("/claude", { sshHost, payload, timeoutMs }, timeoutMs);
    if (muxRes?.muxResult) return muxRes.muxResult;
  } catch (err) {
    const msg = String(err?.message || "");
    if (msg.includes("No such file or directory") || msg.includes("agy-claude-daemon.py")) {
      await installRemoteClaudeBridge(sshHost);
      const muxRes2 = await callDaemon("/claude", { sshHost, payload, timeoutMs }, timeoutMs);
      if (muxRes2?.muxResult) return muxRes2.muxResult;
    }
    // Fallback to direct one-off SSH if daemon mux failed
    const cmd = "LANG=C.UTF-8 LC_ALL=C.UTF-8 python3 -I /root/.claude/hooks/agy-claude-ctl.py";
    const res = await execSsh(sshHost, cmd, JSON.stringify(payload), timeoutMs);
    if (res.code !== 0 && !res.stdout.trim()) {
      throw new Error(`VPS SSH 执行失败 (exit ${res.code}): ${res.stderr.trim() || msg}`);
    }
    const lastLine = res.stdout.trim().split("\n").filter(Boolean).pop() || "";
    return JSON.parse(lastLine);
  }
  throw new Error("未收到有效的 VPS 返回结果");
}

function formatModelMeta(s) {
  if (!s) return "";
  const parts = [];
  if (s.model) parts.push(`模型=${s.modelDisplay ? `${s.modelDisplay}(${s.model})` : s.model}`);
  const sub = [];
  if (s.effort) sub.push(`思考:${s.effort}`);
  if (s.ctxPct !== null && s.ctxPct !== undefined) sub.push(`Ctx:${s.ctxPct}%`);
  if (sub.length > 0) parts.push(`(${sub.join(", ")})`);
  return parts.length > 0 ? ` | ${parts.join(" ")}` : "";
}

function formatStateLabel(state) {
  if (state === "waiting_permission") return "等待权限确认";
  if (state === "busy") return "执行中";
  return "空闲";
}

function isSameProjectSession(s, vpsCwd) {
  const effDir = (s.mountCwd || s.cwd || "").replace(/\/+$/, "");
  const want = (vpsCwd || "").replace(/\/+$/, "");
  return Boolean(want && effDir === want);
}

function formatClaudeSessionLine(s, vpsCwd = "") {
  const scopeTag = vpsCwd
    ? isSameProjectSession(s, vpsCwd)
      ? "[同项目目录] "
      : "[其他目录]   "
    : "";
  const nameTag = s.name ? ` | 名称=${s.name}` : "";
  const sidTag = s.sessionId ? ` | SID=${s.sessionId.slice(0, 8)}…` : "";
  const permTag =
    s.state === "waiting_permission" && s.pendingPermission
      ? ` [待确认:${s.pendingPermission.toolName}(${s.pendingPermission.target || ""})]`
      : "";
  const topicTag = s.topicPreview ? ` | 话题="${s.topicPreview}"` : "";
  const dirTag = s.mountCwd ? `${s.mountCwd} (本地锚点:${s.cwd})` : s.cwd;
  return `${scopeTag}Pane=${s.paneId || "-"} (${s.tmuxTarget}) | PID=${s.pid}${nameTag}${sidTag} | 状态=${formatStateLabel(s.state)}${permTag}${formatModelMeta(s)}${topicTag} | 目录=${dirTag}`;
}

function printNoTargetAndExit(data, vpsCwd) {
  console.error(data.error || `未找到指定的在线 Claude Code 终端窗格。`);
  const list = Array.isArray(data.sessions) ? data.sessions : [];
  if (list.length > 0) {
    console.error("当前 VPS 在线的交互式 Claude Code 窗格如下：");
    for (const s of list) {
      console.error(`  - ${formatClaudeSessionLine(s, vpsCwd)}`);
    }
  }
  process.exit(2);
}

export async function runClaudeMode(opts, resolveMessageFn) {
  const sshHost = opts.sshHost || "vps";
  const vpsCwd = winToVpsPath(opts.cwd);
  const winCwd = resolve(opts.cwd).replace(/\\/g, "/");

  if (opts.installRemote) {
    const r = await installRemoteClaudeBridge(sshHost);
    console.log(
      `[VPS Claude 桥接部署完成] Hook=${r.hookPath} | 守护=${r.daemonPath} | 新增事件绑定=${r.eventsAdded}项 | 备份=${r.backupPath}`,
    );
    return;
  }

  if (opts.status) {
    const t0 = performance.now();
    const data = await callRemoteCtl(sshHost, { action: "status" }, 15000);
    const rttMs = Math.round(performance.now() - t0);
    if (!data.ok) {
      console.error(`查询状态失败: ${data.error}`);
      process.exit(1);
    }
    const list = data.sessions || [];
    const q = data.quota || {};
    const qNote =
      q.fiveHourPct !== null && q.fiveHourPct !== undefined
        ? `（官方额度 5h:${q.fiveHourPct}% | 7d:${q.sevenDayPct ?? "-"}% | 耗时:${rttMs}ms）`
        : `（耗时:${rttMs}ms）`;
    if (list.length === 0) {
      console.log(`VPS 上当前没有运行中的交互式 Claude Code 会话${qNote}。`);
      return;
    }
    console.log(`检测到 ${list.length} 个在线交互式 Claude Code 终端${qNote}：`);
    for (const s of list) {
      console.log(`- ${formatClaudeSessionLine(s, vpsCwd)}`);
    }
    return;
  }

  if (opts.models) {
    console.log(
      "Claude Code 支持常用模型别名与完整 ID: opus (claude-opus-5-5), sonnet (claude-sonnet-5-5), haiku (claude-haiku-5-5)；思考档位 (--thinking): low, medium, high, xhigh, max。",
    );
    return;
  }

  if (opts.history > 0 && !opts.newSession && !opts.spawn) {
    const data = await callRemoteCtl(
      sshHost,
      {
        pid: opts.pid || 0,
        pane: opts.pane || "",
        agySessionId: opts.agySession || "",
        name: opts.sessionName || "",
        vpsCwd,
        action: "history",
        limit: opts.history,
      },
      15000,
    );
    if (!data.ok) {
      console.error(`读取历史对话失败: ${data.error}`);
      process.exit(1);
    }
    const msgs = data.messages || [];
    console.log(`=== Claude 最近对话记录 (${data.sourceLabel}, 最近 ${msgs.length} 条) ===`);
    for (const m of msgs) {
      const who = m.role === "user" ? "[用户/输入]" : "[Claude 回复]";
      console.log(`\n${who}:\n${m.text}`);
    }
    return;
  }

  const hasPrompt = opts.messageParts.length > 0 || Boolean(opts.file) || Boolean(opts.stdin);
  const hasFollowupAction =
    hasPrompt ||
    opts.compact ||
    opts.clear ||
    opts.abort ||
    opts.approvePerm ||
    opts.denyPerm ||
    opts.fork;

  // 1:1 Antigravity Session ID binding (`--session <Conversation-ID>`) OR explicit `--pane` / `--pid`
  const hasExplicitLock =
    Boolean(opts.pane) || Number(opts.pid) > 0 || Boolean(opts.agySession);

  if (!hasExplicitLock) {
    if (opts.newSession || opts.spawn) {
      const data = await callRemoteCtl(
        sshHost,
        {
          action: "spawn",
          vpsCwd,
          winCwd,
          tmuxSession: opts.tmuxSession || "agy-claude",
          name: opts.sessionName || "",
          model: opts.setModel || "",
          effort: opts.setThinking || "",
          forceNewWindow: true,
        },
        50000,
      );
      if (!data.ok) {
        console.error(`新建 Claude Code 话题窗格失败: ${data.error}`);
        process.exit(1);
      }
      const t = data.target;
      const dirLabel = t.mountCwd ? `${t.mountCwd} (本地锚点:${t.cwd})` : t.cwd;
      console.log(
        `[已静默新建独立 Claude 话题窗格 | Pane=${t.paneId} (${t.tmuxTarget}) | PID=${t.pid}${t.name ? ` | 名称=${t.name}` : ""}${formatModelMeta(t)} | 目录=${dirLabel}]`,
      );
      console.log(`按需观看命令: ${data.attachCommand}`);
      if (!hasFollowupAction) return;
      opts.pane = t.paneId;
      opts.setModel = "";
      opts.setThinking = "";
    } else {
      const st = await callRemoteCtl(sshHost, { action: "status" }, 15000);
      if (!st.ok) {
        console.error(`检查 VPS Claude 会话状态失败: ${st.error}`);
        process.exit(1);
      }
      const list = st.sessions || [];
      if (list.length > 0) {
        console.error(
          `[未传入 --session <Conversation-ID> 或 --pane <%id>] VPS 上当前有 ${list.length} 个已打开的 Claude Code 窗格：`,
        );
        list.forEach((s, idx) => console.error(`  ${idx + 1}) ${formatClaudeSessionLine(s, vpsCwd)}`));
        console.error(
          "\n提示：请传入 `--session <Antigravity-Conversation-ID>` 自动按当前会话 1:1 静默绑定隔离，或询问用户指定 `--pane <%id>` 复用已有窗格。",
        );
        process.exit(3);
      }
    }
  } else if ((opts.spawn || opts.newSession) && !hasFollowupAction && opts.agySession) {
    const data = await callRemoteCtl(
      sshHost,
      {
        action: "spawn",
        agySessionId: opts.agySession,
        vpsCwd,
        winCwd,
        tmuxSession: opts.tmuxSession || "agy-claude",
        name: opts.sessionName || "",
        model: opts.setModel || "",
        effort: opts.setThinking || "",
      },
      50000,
    );
    if (!data.ok) {
      console.error(`绑定 Claude 会话失败: ${data.error}`);
      process.exit(1);
    }
    const t = data.target;
    console.log(
      `[Claude 1:1 会话已就绪 (${data.alreadyRunning ? "直接复用" : "后台新建"}) | Session=${t.sessionId} | Pane=${t.paneId} (${t.tmuxTarget}) | PID=${t.pid}${formatModelMeta(t)}]`,
    );
    return;
  }

  const baseSelector = {
    pid: opts.pid || 0,
    pane: opts.pane || "",
    agySessionId: opts.pane || opts.pid ? "" : opts.agySession || "",
    name: opts.sessionName || "",
    vpsCwd,
    winCwd,
    tmuxSession: opts.tmuxSession || "agy-claude",
  };

  if (opts.approvePerm || opts.denyPerm) {
    const data = await callRemoteCtl(
      sshHost,
      { ...baseSelector, action: "permission_reply", allow: Boolean(opts.approvePerm) },
      10000,
    );
    if (!data.ok) {
      if (data.code === "NO_TARGET") printNoTargetAndExit(data, vpsCwd);
      console.error(`权限响应失败: ${data.error}`);
      process.exit(1);
    }
    console.log(
      `[Claude 权限确认已发送] 动作=${opts.approvePerm ? "允许(Enter)" : "拒绝(Escape)"} | Pane=${data.target?.paneId} | 当前状态=${formatStateLabel(data.target?.state)}`,
    );
    return;
  }

  if (opts.setModel && !opts.fork) {
    const data = await callRemoteCtl(
      sshHost,
      { ...baseSelector, action: "set_model", model: opts.setModel },
      45000,
    );
    if (!data.ok) {
      if (data.code === "NO_TARGET") printNoTargetAndExit(data, vpsCwd);
      console.error(`切换模型失败: ${data.error}`);
      process.exit(1);
    }
    console.log(
      `[Claude 模型切换指令已执行] 请求模型=${opts.setModel} | Pane=${data.target?.paneId}${formatModelMeta(data.target)}`,
    );
    if (!opts.setThinking && !hasPrompt && !opts.compact && !opts.clear && !opts.abort) return;
  }

  if (opts.setThinking && !opts.fork) {
    const data = await callRemoteCtl(
      sshHost,
      { ...baseSelector, action: "set_thinking", level: opts.setThinking },
      45000,
    );
    if (!data.ok) {
      if (data.code === "NO_TARGET") printNoTargetAndExit(data, vpsCwd);
      console.error(`设置思考档位失败: ${data.error}`);
      process.exit(1);
    }
    console.log(
      `[Claude 思考档位已更新] 档位=${data.requestedEffort} | Pane=${data.target?.paneId}${formatModelMeta(data.target)}`,
    );
    if (!hasPrompt && !opts.compact && !opts.clear && !opts.abort) return;
  }

  if (opts.compact) {
    const msg = hasPrompt ? await resolveMessageFn() : "";
    const data = await callRemoteCtl(
      sshHost,
      { ...baseSelector, action: "compact", instructions: msg },
      120000,
    );
    if (!data.ok) {
      if (data.code === "NO_TARGET") printNoTargetAndExit(data, vpsCwd);
      console.error(`上下文压缩失败: ${data.error}`);
      process.exit(1);
    }
    console.log(
      `[Claude 上下文压缩完成] Pane=${data.target?.paneId}${formatModelMeta(data.target)}`,
    );
    return;
  }

  if (opts.clear) {
    const data = await callRemoteCtl(sshHost, { ...baseSelector, action: "clear" }, 15000);
    if (!data.ok) {
      if (data.code === "NO_TARGET") printNoTargetAndExit(data, vpsCwd);
      console.error(`清空会话失败: ${data.error}`);
      process.exit(1);
    }
    console.log(`[Claude 会话上下文已清空 (/clear)] Pane=${data.target?.paneId}`);
    return;
  }

  if (opts.abort && !hasPrompt) {
    const data = await callRemoteCtl(sshHost, { ...baseSelector, action: "abort" }, 15000);
    if (!data.ok) {
      if (data.code === "NO_TARGET") printNoTargetAndExit(data, vpsCwd);
      console.error(`强行中断失败: ${data.error}`);
      process.exit(1);
    }
    console.log(
      `[Claude 强行中断完成] Pane=${data.target?.paneId} | 之前忙碌=${data.wasBusy} | 当前空闲=${data.idle}`,
    );
    return;
  }

  const message = await resolveMessageFn();
  if (!message) {
    console.error("错误：缺少发往 Claude Code 的任务内容或控制指令。");
    process.exit(1);
  }

  if (opts.fork) {
    const data = await callRemoteCtl(
      sshHost,
      {
        ...baseSelector,
        action: "fork",
        message,
        model: opts.setModel || "",
        effort: opts.setThinking || "",
      },
      0,
    );
    if (!data.ok) {
      if (data.code === "NO_TARGET") printNoTargetAndExit(data, vpsCwd);
      console.error(`无痕旁路提问失败: ${data.error}`);
      process.exit(1);
    }
    console.log(
      `[Claude 无痕旁路回复 (--fork) | 基于会话=${data.target?.sessionId?.slice(0, 8)}… | 主窗格零改动]`,
    );
    console.log("\n=== Claude 回复 ===");
    console.log(data.reply || "(无文本输出)");
    return;
  }

  const data = await callRemoteCtl(
    sshHost,
    {
      ...baseSelector,
      action: "dispatch",
      message,
      model: opts.setModel || "",
      effort: opts.setThinking || "",
      interrupt: Boolean(opts.interrupt),
      noWait: Boolean(opts.noWait),
      prefixTag: !opts.noPrefix,
    },
    0,
  );

  if (!data.ok) {
    if (data.code === "NO_TARGET") printNoTargetAndExit(data, vpsCwd);
    console.error(`Claude 派单失败: ${data.error}`);
    process.exit(1);
  }

  const t = data.target || {};
  if (data.asyncStarted) {
    console.log(
      `[Claude 异步任务已启动 | Pane=${t.paneId} (${t.tmuxTarget}) | PID=${t.pid} | agentStarted=${data.agentStarted}${formatModelMeta(t)}]`,
    );
    return;
  }

  if (data.waitingPermission) {
    const p = data.permission || {};
    console.log(
      `[Claude 等待终端权限确认 | Pane=${t.paneId} (${t.tmuxTarget}) | PID=${t.pid} | 工具=${p.toolName || "未知"}${p.target ? `(${p.target})` : ""}]`,
    );
    console.log(
      `请在终端确认该权限弹窗，或由本端执行 \`--claude --pane ${t.paneId} --approve\`（允许）/ \`--deny\`（拒绝）。`,
    );
    return;
  }

  const intNote = data.interruptedPrevious ? " | 已强行中断前序任务" : "";
  const subNote = data.subagentCount > 0 ? ` | 子代理=${data.subagentCount}次` : "";
  const statusStr =
    data.stopReason === "usage_limit"
      ? "额度耗尽停止"
      : data.stopReason === "error"
        ? "异常结束"
        : "完成";

  console.log(
    `[Claude 执行结束 | Pane=${t.paneId} (${t.tmuxTarget}) | PID=${t.pid} | 状态=${statusStr}${intNote}${formatModelMeta(t)} | 工具调用=${data.toolCount || 0}次${subNote}]`,
  );
  if (opts.verbose && Array.isArray(data.tools) && data.tools.length > 0) {
    const trace = data.tools
      .map((x) => (x.target ? `${x.toolName}(${x.target})` : x.toolName))
      .join(" -> ");
    console.log(`[工具轨迹]: ${trace}`);
  }
  if (data.errorMessage) {
    console.log(`[错误详情]: ${data.errorMessage}`);
  }
  console.log("\n=== Claude 回复 ===");
  console.log(data.reply || "(无文本输出)");
}
