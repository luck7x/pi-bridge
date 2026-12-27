#!/usr/bin/env python3
"""VPS-side controller for Antigravity <-> Claude Code interactive tmux bridge.

Reads a JSON request from stdin, interacts with live Claude Code tmux panes, native
~/.claude/sessions/*.json, /tmp/agy-claude/sessions/*.json, ~/.cache/claude-statusline/,
and session transcripts, and prints a single JSON response on stdout.
"""
import glob
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import time

os.environ.setdefault("LANG", "C.UTF-8")
os.environ.setdefault("LC_ALL", "C.UTF-8")

HOME = os.path.expanduser("~")
CLAUDE_BIN = os.path.join(HOME, ".local", "bin", "claude")
NATIVE_SESSIONS_DIR = os.path.join(HOME, ".claude", "sessions")
PROJECTS_DIR = os.path.join(HOME, ".claude", "projects")
SETTINGS_PATH = os.path.join(HOME, ".claude", "settings.json")
STATUSLINE_DIR = os.path.join(HOME, ".cache", "claude-statusline")
HOOK_SESSIONS_DIR = "/tmp/agy-claude/sessions"
STATE_ROOT = "/tmp/agy-claude"
LOCAL_WORKSPACES_ROOT = os.path.join(HOME, ".agy-workspaces")

HARD_LIMIT_RE = re.compile(
    r"(usage limit reached|hit your (?:usage )?limit|limit will reset)",
    re.IGNORECASE,
)
UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
WAIT_STATE_CHANGE = lambda timeout=0.25: time.sleep(timeout)
_FOOTER_CACHE = {}  # pane_id -> (ts, foot_text)


def ensure_state_root():
    os.makedirs(STATE_ROOT, mode=0o700, exist_ok=True)
    os.makedirs(HOOK_SESSIONS_DIR, mode=0o700, exist_ok=True)


def run_cmd(args, timeout=10, cwd=None, input_text=None):
    try:
        p = subprocess.run(
            args,
            input=input_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            cwd=cwd,
        )
        return p.returncode, p.stdout, p.stderr
    except subprocess.TimeoutExpired:
        return 124, "", "timeout"
    except Exception as exc:
        return 1, "", str(exc)


def proc_stat_start(pid):
    try:
        with open(f"/proc/{int(pid)}/stat", "r", encoding="utf-8", errors="replace") as f:
            data = f.read()
        rp = data.rfind(")")
        if rp < 0:
            return None
        rest = data[rp + 2 :].split()
        if rest[0] in ("Z", "X"):
            return None
        return rest[19]
    except Exception:
        return None


def read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def norm_path(p):
    if not p:
        return ""
    return os.path.normpath(p).rstrip("/") or "/"


def resolve_local_workspace_for_mount(vps_cwd, win_cwd=""):
    """For /mnt/* sshfs paths, prepare a fast local SSD mirror-anchor dir under ~/.agy-workspaces/
    so Claude Code doesn't stall running startup git/ripgrep scans across sshfs."""
    ncwd = norm_path(vps_cwd)
    if not ncwd.startswith("/mnt/"):
        return ncwd, ""
    slug_base = os.path.basename(ncwd) or "workspace"
    slug_base = re.sub(r"[/\\\0\s]+", "_", slug_base)[:32]
    digest = hashlib.sha1(ncwd.encode("utf-8")).hexdigest()[:8]
    ws_dir = os.path.join(LOCAL_WORKSPACES_ROOT, f"{slug_base}-{digest}")
    return ws_dir, ncwd


def ensure_local_workspace_initialized(ws_dir, mount_cwd, win_cwd=""):
    os.makedirs(os.path.join(ws_dir, ".claude"), mode=0o700, exist_ok=True)
    meta_path = os.path.join(ws_dir, ".agy-project.json")
    meta = {"mountCwd": mount_cwd, "winCwd": win_cwd, "localCwd": ws_dir}
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    claude_md = os.path.join(ws_dir, ".claude", "CLAUDE.md")
    md_lines = [
        "# 当前绑定项目目录（Antigravity 桥接工作区）",
        "",
        f"- **VPS 原生挂载路径（直接读写此目录中的文件）**：`{mount_cwd}`",
    ]
    if win_cwd:
        md_lines.append(f"- **对应 Windows 本机路径**：`{win_cwd}`")
    md_lines.extend(
        [
            "- **运行机制说明**：当前 Claude Code 进程驻留在 VPS 本地高速目录以避免 `sshfs` 启动全盘扫描卡顿。操作项目文件时请直接按需读写上述 `/mnt/...` 挂载路径，避免对整个挂载目录执行无过滤的全盘递归遍历。",
            "",
        ]
    )
    with open(claude_md, "w", encoding="utf-8") as f:
        f.write("\n".join(md_lines))


def read_workspace_mount_cwd(cwd):
    if not cwd:
        return ""
    meta = read_json(os.path.join(cwd, ".agy-project.json"))
    if isinstance(meta, dict) and isinstance(meta.get("mountCwd"), str):
        return norm_path(meta["mountCwd"])
    return ""


def list_tmux_panes():
    fmt = "#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_current_path}"
    rc, out, _ = run_cmd(["tmux", "list-panes", "-a", "-F", fmt], timeout=5)
    panes = {}
    if rc != 0:
        return panes
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) < 7:
            continue
        sess, win, pidx, pane_id, pane_pid, cmd, cwd = parts[:7]
        panes[pane_id] = {
            "tmuxSession": sess,
            "windowIndex": win,
            "paneIndex": pidx,
            "paneId": pane_id,
            "tmuxTarget": f"{sess}:{win}.{pidx}",
            "tmuxWindow": f"{sess}:{win}",
            "panePid": int(pane_pid) if pane_pid.isdigit() else 0,
            "paneCommand": cmd,
            "paneCwd": cwd,
        }
    return panes


def read_quota_cache():
    lim = read_json(os.path.join(STATUSLINE_DIR, "limits.json")) or {}
    h5 = lim.get("five_hour") or {}
    d7 = lim.get("seven_day") or {}
    return {
        "fiveHourPct": h5.get("used_percentage"),
        "fiveHourResetsAt": h5.get("resets_at"),
        "sevenDayPct": d7.get("used_percentage"),
        "sevenDayResetsAt": d7.get("resets_at"),
    }


def encode_project_dir(cwd):
    # Claude Code encodes /mnt/d/foo as -mnt-d-foo (non-alnum -> '-')
    return re.sub(r"[^A-Za-z0-9]", "-", norm_path(cwd))


def find_transcript_path(session_id, cwd=""):
    if session_id:
        if cwd:
            cand = os.path.join(PROJECTS_DIR, encode_project_dir(cwd), f"{session_id}.jsonl")
            if os.path.isfile(cand):
                return cand
        matches = glob.glob(os.path.join(PROJECTS_DIR, "*", f"{session_id}.jsonl"))
        if matches:
            return matches[0]
        return ""
    if cwd and os.path.isdir(PROJECTS_DIR):
        pdir = os.path.join(PROJECTS_DIR, encode_project_dir(cwd))
        if os.path.isdir(pdir):
            files = sorted(glob.glob(os.path.join(pdir, "*.jsonl")), key=os.path.getmtime)
            if files:
                return files[-1]
    return ""


def inspect_transcript_tail(transcript_path):
    """Extract latest model, input token count, message count, and latest user topic from session jsonl."""
    info = {"model": "", "approxTokens": 0, "userTurns": 0, "topicPreview": "空会话（尚无对话）"}
    if not transcript_path or not os.path.isfile(transcript_path):
        return info
    try:
        size = os.path.getsize(transcript_path)
        with open(transcript_path, "rb") as f:
            if size > 131072:
                f.seek(size - 131072)
            raw = f.read().decode("utf-8", errors="replace")
        lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
        latest_user = ""
        user_turns = 0
        for ln in lines:
            try:
                rec = json.loads(ln)
            except Exception:
                continue
            if rec.get("type") == "user" and not rec.get("isMeta"):
                msg = rec.get("message") or {}
                content = msg.get("content")
                txt = ""
                if isinstance(content, str):
                    txt = content.strip()
                elif isinstance(content, list):
                    parts = [
                        b.get("text", "").strip()
                        for b in content
                        if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str)
                    ]
                    txt = " ".join(p for p in parts if p)
                if txt and not txt.startswith("<local-command-") and not txt.startswith("<command-name>"):
                    cleaned = re.sub(r"^\[Antigravity 派单\]\s*", "", txt).strip()
                    cleaned = " ".join(cleaned.split())
                    if cleaned:
                        user_turns += 1
                        latest_user = cleaned[:64] + ("..." if len(cleaned) > 64 else "")
        if latest_user:
            info["userTurns"] = user_turns
            info["topicPreview"] = latest_user

        for ln in reversed(lines):
            try:
                rec = json.loads(ln)
            except Exception:
                continue
            if rec.get("type") != "assistant":
                continue
            msg = rec.get("message") or {}
            m = msg.get("model")
            if isinstance(m, str) and m and not m.startswith("<"):
                info["model"] = m
                usage = msg.get("usage") or {}
                tok = (
                    int(usage.get("input_tokens") or 0)
                    + int(usage.get("cache_creation_input_tokens") or 0)
                    + int(usage.get("cache_read_input_tokens") or 0)
                    + int(usage.get("output_tokens") or 0)
                )
                info["approxTokens"] = tok
                break
    except Exception:
        pass
    return info


def discover_sessions():
    panes = list_tmux_panes()
    last_sl = read_json(os.path.join(STATUSLINE_DIR, "last-input.json")) or {}
    settings = read_json(SETTINGS_PATH) or {}
    default_model = settings.get("model") or ""
    model_settings = settings.get("modelSettings") or {}

    # Prune dead hook records
    if os.path.isdir(HOOK_SESSIONS_DIR):
        for hp in glob.glob(os.path.join(HOOK_SESSIONS_DIR, "*.json")):
            base = os.path.basename(hp)[:-5]
            if base.isdigit():
                rec = read_json(hp) or {}
                st = proc_stat_start(int(base))
                if not st or (rec.get("procStart") and rec.get("procStart") != st):
                    try:
                        os.unlink(hp)
                    except OSError:
                        pass

    sessions = []
    seen_pids = set()

    if os.path.isdir(NATIVE_SESSIONS_DIR):
        for np in sorted(glob.glob(os.path.join(NATIVE_SESSIONS_DIR, "*.json"))):
            nrec = read_json(np)
            if not isinstance(nrec, dict):
                continue
            if nrec.get("kind") != "interactive":
                continue
            pid = nrec.get("pid")
            if not isinstance(pid, int):
                continue
            st = proc_stat_start(pid)
            if not st:
                continue
            if nrec.get("procStart") and str(nrec.get("procStart")) != st:
                continue
            seen_pids.add(pid)

            tmux_field = str(nrec.get("tmux") or "")
            m_pane = re.search(r"(%\d+)$", tmux_field)
            pane_id = m_pane.group(1) if m_pane else ""

            hrec = read_json(os.path.join(HOOK_SESSIONS_DIR, f"{pid}.json")) or {}
            if not pane_id and hrec.get("tmuxPane"):
                pane_id = str(hrec["tmuxPane"])

            pinfo = panes.get(pane_id, {})
            sid = str(hrec.get("sessionId") or nrec.get("sessionId") or "")
            cwd = str(hrec.get("cwd") or nrec.get("cwd") or pinfo.get("paneCwd") or "")
            tpath = str(hrec.get("transcriptPath") or "") or find_transcript_path(sid, cwd)

            native_status = str(nrec.get("status") or "idle")
            hook_state = str(hrec.get("state") or "idle")
            if hook_state == "waiting_permission" and native_status != "idle":
                eff_state = "waiting_permission"
            elif native_status != "idle":
                eff_state = "busy"
            elif hook_state == "busy" and (int(time.time() * 1000) - int(hrec.get("updatedAt") or 0) < 600000):
                eff_state = "busy"
            else:
                eff_state = "idle"

            t_info = inspect_transcript_tail(tpath)
            model_id = t_info["model"] or str(hrec.get("model") or "") or default_model
            model_display = ""
            effort = ""
            ctx_pct = None
            cost_usd = None

            if last_sl.get("session_id") == sid:
                sl_m = last_sl.get("model") or {}
                if sl_m.get("id"):
                    model_id = sl_m["id"]
                model_display = sl_m.get("display_name") or ""
                sl_eff = last_sl.get("effort")
                if isinstance(sl_eff, dict):
                    effort = str(sl_eff.get("level") or "")
                elif isinstance(sl_eff, str):
                    effort = sl_eff
                sl_ctx = last_sl.get("context_window") or {}
                ctx_pct = sl_ctx.get("used_percentage")
                sl_cost = last_sl.get("cost") or {}
                cost_usd = sl_cost.get("total_cost_usd")

            if not effort and model_id in model_settings:
                effort = str((model_settings.get(model_id) or {}).get("effortLevel") or "")

            # Also read live footer rendered by statusline.sh in this pane (cached 1.5s for fast daemon status)
            if pane_id:
                now_mono = time.monotonic()
                cached = _FOOTER_CACHE.get(pane_id)
                if cached and (now_mono - cached[0]) < 1.5:
                    foot = cached[1]
                else:
                    foot = capture_pane(pane_id, 6)
                    _FOOTER_CACHE[pane_id] = (now_mono, foot)
                m_ctx = re.search(r"\bctx\b[^0-9%]*(\d+)%", foot, re.IGNORECASE)
                if m_ctx:
                    ctx_pct = int(m_ctx.group(1))
                m_head = re.search(
                    r"^\s*([A-Za-z][A-Za-z0-9 ._-]{1,24}?)\s+[^\w\s|]+\s+(low|medium|high|xhigh|max)\s*\|",
                    foot,
                    re.MULTILINE | re.IGNORECASE,
                )
                if m_head:
                    live_disp = m_head.group(1).strip()
                    live_eff = m_head.group(2).lower()
                    model_display = live_disp
                    effort = live_eff
                    low_d = live_disp.lower()
                    if "sonnet" in low_d and "sonnet" not in model_id:
                        model_id = "claude-sonnet-5-5"
                    elif "opus" in low_d and "opus" not in model_id:
                        model_id = "claude-opus-5-5"
                    elif "haiku" in low_d and "haiku" not in model_id:
                        model_id = "claude-haiku-5-5"

            if ctx_pct is None and t_info["approxTokens"] > 0:
                win_size = 1000000 if ("5-5" in model_id or "opus" in model_id or "sonnet" in model_id) else 200000
                ctx_pct = round(min(100, t_info["approxTokens"] * 100 / win_size))

            mount_cwd = read_workspace_mount_cwd(cwd)

            sessions.append(
                {
                    "pid": pid,
                    "procStart": st,
                    "sessionId": sid,
                    "name": str(nrec.get("name") or ""),
                    "cwd": cwd,
                    "mountCwd": mount_cwd,
                    "paneId": pane_id,
                    "tmuxSession": pinfo.get("tmuxSession") or (tmux_field.split(":")[0] if ":" in tmux_field else ""),
                    "tmuxTarget": pinfo.get("tmuxTarget") or tmux_field,
                    "tmuxWindow": pinfo.get("tmuxWindow") or "",
                    "state": eff_state,
                    "idle": eff_state == "idle",
                    "nativeStatus": native_status,
                    "nativeStatusUpdatedAt": int(nrec.get("statusUpdatedAt") or 0),
                    "hookActive": bool(hrec),
                    "completedSeq": int(hrec.get("completedSeq") or 0),
                    "turnSeq": int(hrec.get("turnSeq") or 0),
                    "toolCount": int(hrec.get("toolCount") or 0),
                    "subagentCount": int(hrec.get("subagentCount") or 0),
                    "pendingPermission": hrec.get("pendingPermission"),
                    "model": model_id,
                    "modelDisplay": model_display,
                    "effort": effort,
                    "ctxPct": ctx_pct,
                    "costUsd": cost_usd,
                    "userTurns": t_info["userTurns"],
                    "topicPreview": t_info["topicPreview"],
                    "transcriptPath": tpath,
                    "updatedAt": max(int(nrec.get("updatedAt") or 0), int(hrec.get("updatedAt") or 0)),
                }
            )

    return sessions


def select_target(sessions, req):
    target_pid = int(req.get("pid") or 0)
    target_pane = str(req.get("pane") or "").strip()
    target_agy_sid = str(req.get("agySessionId") or "").strip().lower()
    target_name = str(req.get("name") or "").strip()
    target_cwd = norm_path(str(req.get("vpsCwd") or ""))

    if target_pid > 0:
        for s in sessions:
            if s["pid"] == target_pid:
                return s, ""
        return None, f"未找到 PID={target_pid} 的在线 Claude Code 会话。"

    if target_pane:
        norm_pane = f"%{target_pane}" if target_pane.isdigit() else target_pane
        for s in sessions:
            if (
                s["paneId"] == norm_pane
                or s["tmuxTarget"] == target_pane
                or s["tmuxWindow"] == target_pane
            ):
                return s, ""
        return None, f"未找到窗格 {target_pane} 对应的在线 Claude Code 会话。"

    if target_agy_sid:
        for s in sessions:
            if str(s.get("sessionId") or "").lower() == target_agy_sid:
                return s, ""
        return None, ""

    if target_name:
        low = target_name.lower()
        exact = [s for s in sessions if s["name"].lower() == low or s["sessionId"].lower().startswith(low)]
        if len(exact) == 1:
            return exact[0], ""
        sub = [
            s
            for s in sessions
            if low in s["name"].lower() or low in s["tmuxSession"].lower()
        ]
        if len(sub) == 1:
            return sub[0], ""
        if len(sub) > 1:
            return None, f"名称 '{target_name}' 匹配到多个会话，请改用 --pane 指定。"
        return None, f"未找到名称包含 '{target_name}' 的在线 Claude Code 会话。"

    if target_cwd:
        mapped_ws, _ = resolve_local_workspace_for_mount(target_cwd)
        exact = [
            s
            for s in sessions
            if norm_path(s["cwd"]) in (target_cwd, mapped_ws)
            or (s.get("mountCwd") and norm_path(s["mountCwd"]) == target_cwd)
        ]
        if exact:
            exact.sort(
                key=lambda s: (
                    1 if s["tmuxSession"] == "agy-claude" else 0,
                    1 if s["idle"] else 0,
                    s["updatedAt"],
                ),
                reverse=True,
            )
            return exact[0], ""

        # Safe parent/child match: only when depth >= 3 (never match /root or /mnt/d root across unrelated projects)
        related = []
        for s in sessions:
            for base_c in (s["cwd"], s.get("mountCwd") or ""):
                scwd = norm_path(base_c)
                if not scwd:
                    continue
                s_depth = len([x for x in scwd.split("/") if x])
                t_depth = len([x for x in target_cwd.split("/") if x])
                if min(s_depth, t_depth) < 3:
                    continue
                if target_cwd.startswith(scwd + "/") or scwd.startswith(target_cwd + "/"):
                    related.append(s)
                    break
        if len(related) == 1:
            return related[0], ""

    return None, ""


def capture_pane(pane_id, lines=25):
    if not pane_id:
        return ""
    rc, out, _ = run_cmd(["tmux", "capture-pane", "-t", pane_id, "-p", "-S", f"-{int(lines)}"], timeout=5)
    return out if rc == 0 else ""


def send_text_to_pane(pane_id, text, press_enter=True):
    ensure_state_root()
    run_cmd(["tmux", "send-keys", "-t", pane_id, "C-u"], timeout=4)
    time.sleep(0.08)

    buf_name = f"agy_{os.getpid()}"
    tmp_path = os.path.join(STATE_ROOT, f"prompt_{os.getpid()}.txt")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as wf:
        wf.write(text)
    try:
        rc1, _, err1 = run_cmd(["tmux", "load-buffer", "-b", buf_name, tmp_path], timeout=5)
        if rc1 != 0:
            return False, f"tmux load-buffer 失败: {err1}"
        # Use bracketed paste (-p) so multi-line prompts paste as one block without premature Enter
        rc2, _, err2 = run_cmd(
            ["tmux", "paste-buffer", "-p", "-b", buf_name, "-t", pane_id, "-d"], timeout=5
        )
        if rc2 != 0:
            return False, f"tmux paste-buffer 失败: {err2}"
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    if press_enter:
        is_multiline = ("\n" in text) or (len(text) > 240)
        time.sleep(0.75 if is_multiline else 0.30)
        run_cmd(["tmux", "send-keys", "-t", pane_id, "C-m"], timeout=4)
    return True, ""


def abort_pane(target, wait_timeout=6.0):
    pane_id = target["paneId"]
    pid = target["pid"]
    was_busy = not target["idle"]
    run_cmd(["tmux", "send-keys", "-t", pane_id, "Escape"], timeout=4)
    deadline = time.monotonic() + wait_timeout
    retried_esc = False
    while time.monotonic() < deadline:
        time.sleep(0.25)
        nrec = read_json(os.path.join(NATIVE_SESSIONS_DIR, f"{pid}.json")) or {}
        hrec = read_json(os.path.join(HOOK_SESSIONS_DIR, f"{pid}.json")) or {}
        n_idle = str(nrec.get("status") or "idle") == "idle"
        h_idle = str(hrec.get("state") or "idle") == "idle"
        if n_idle and (not hrec or h_idle or not was_busy):
            run_cmd(["tmux", "send-keys", "-t", pane_id, "C-u"], timeout=4)
            return True, was_busy
        if not retried_esc and (deadline - time.monotonic()) < (wait_timeout - 1.4):
            run_cmd(["tmux", "send-keys", "-t", pane_id, "Escape"], timeout=4)
            retried_esc = True
    run_cmd(["tmux", "send-keys", "-t", pane_id, "C-u"], timeout=4)
    return False, was_busy


def extract_new_turn_from_jsonl(transcript_path, start_offset):
    if not transcript_path or not os.path.isfile(transcript_path):
        return "", 0, []
    try:
        size = os.path.getsize(transcript_path)
        offset = min(max(0, int(start_offset)), size)
        with open(transcript_path, "rb") as f:
            f.seek(offset)
            raw = f.read().decode("utf-8", errors="replace")
        reply = ""
        tool_count = 0
        tools = []
        for ln in raw.splitlines():
            ln = ln.strip()
            if not ln:
                continue
            try:
                rec = json.loads(ln)
            except Exception:
                continue
            if rec.get("type") != "assistant":
                continue
            msg = rec.get("message") or {}
            content = msg.get("content") or []
            if not isinstance(content, list):
                continue
            texts = []
            for b in content:
                if not isinstance(b, dict):
                    continue
                btype = b.get("type")
                if btype == "text" and isinstance(b.get("text"), str) and b["text"].strip():
                    texts.append(b["text"].strip())
                elif btype == "tool_use":
                    tool_count += 1
                    if len(tools) < 50:
                        tname = str(b.get("name") or "tool")
                        tinp = b.get("input") if isinstance(b.get("input"), dict) else {}
                        ttarget = ""
                        for k in ("file_path", "path", "pattern", "command", "url", "query"):
                            if isinstance(tinp.get(k), str) and tinp[k].strip():
                                ttarget = " ".join(tinp[k].strip().split())[:80]
                                break
                        tools.append({"toolName": tname, "target": ttarget, "ok": True})
            if texts:
                reply = "\n".join(texts)
        return reply, tool_count, tools
    except Exception:
        return "", 0, []


def parse_history(transcript_path, limit=8):
    if not transcript_path or not os.path.isfile(transcript_path):
        return []
    items = []
    pending_tools = 0
    try:
        with open(transcript_path, "r", encoding="utf-8", errors="replace") as f:
            for ln in f:
                ln = ln.strip()
                if not ln:
                    continue
                try:
                    rec = json.loads(ln)
                except Exception:
                    continue
                rtype = rec.get("type")
                if rtype not in ("user", "assistant"):
                    continue
                if rec.get("isMeta"):
                    continue
                msg = rec.get("message") or {}
                content = msg.get("content")
                ts = str(rec.get("timestamp") or "")

                if rtype == "user":
                    text = ""
                    if isinstance(content, str):
                        text = content.strip()
                    elif isinstance(content, list):
                        # Filter out tool_result blocks so giant file reads never pollute history!
                        parts = [
                            b.get("text", "").strip()
                            for b in content
                            if isinstance(b, dict)
                            and b.get("type") == "text"
                            and isinstance(b.get("text"), str)
                            and b.get("text", "").strip()
                        ]
                        text = "\n".join(parts)
                    if not text:
                        continue
                    if text.startswith("<local-command-") or text.startswith("<command-name>"):
                        continue
                    pending_tools = 0
                    items.append({"role": "user", "timestamp": ts, "text": text[:2400]})

                elif rtype == "assistant":
                    if not isinstance(content, list):
                        continue
                    t_count = sum(
                        1 for b in content if isinstance(b, dict) and b.get("type") == "tool_use"
                    )
                    pending_tools += t_count
                    texts = [
                        b.get("text", "").strip()
                        for b in content
                        if isinstance(b, dict)
                        and b.get("type") == "text"
                        and isinstance(b.get("text"), str)
                        and b.get("text", "").strip()
                    ]
                    if not texts:
                        continue
                    joined = "\n".join(texts)
                    prefix = f"[本轮共调用 {pending_tools} 次工具]\n" if pending_tools > 0 else ""
                    pending_tools = 0
                    items.append(
                        {"role": "assistant", "timestamp": ts, "text": prefix + joined[:2400]}
                    )
    except Exception:
        pass
    lim = max(1, min(50, int(limit or 8)))
    return items[-lim:]


def handle_spawn(req, sessions):
    vps_cwd = norm_path(str(req.get("vpsCwd") or HOME))
    win_cwd = str(req.get("winCwd") or "").strip()
    tmux_session = str(req.get("tmuxSession") or "agy-claude").strip() or "agy-claude"
    agy_sid = str(req.get("agySessionId") or "").strip()
    has_valid_uuid = bool(agy_sid and UUID_RE.match(agy_sid))
    force_new = bool(req.get("forceNewWindow", False))
    base_name = str(req.get("name") or os.path.basename(vps_cwd) or "agy").strip()
    model = str(req.get("model") or "").strip()
    effort = str(req.get("effort") or "").strip()

    if not os.path.isdir(vps_cwd):
        return {
            "ok": False,
            "error": f"VPS 上不存在目录 '{vps_cwd}'（若为 /mnt/d 挂载目录，请先确认 Windows 反向挂载在线）。",
        }

    if has_valid_uuid:
        for s in sessions:
            if str(s.get("sessionId") or "").lower() == agy_sid.lower():
                return {
                    "ok": True,
                    "alreadyRunning": True,
                    "target": s,
                    "attachCommand": f'ssh vps -t "tmux attach -t {s["tmuxSession"]}"',
                }

    launch_cwd, mount_cwd = resolve_local_workspace_for_mount(vps_cwd, win_cwd)
    if mount_cwd:
        ensure_local_workspace_initialized(launch_cwd, mount_cwd, win_cwd)

    matching_same_dir = [
        s
        for s in sessions
        if norm_path(s["cwd"]) in (vps_cwd, launch_cwd)
        or (s.get("mountCwd") and norm_path(s["mountCwd"]) == vps_cwd)
    ]

    if not force_new and not has_valid_uuid:
        for s in matching_same_dir:
            if s["tmuxSession"] == tmux_session:
                return {
                    "ok": True,
                    "alreadyRunning": True,
                    "target": s,
                    "attachCommand": f'ssh vps -t "tmux attach -t {s["tmuxSession"]}"',
                }

    win_name = base_name
    if has_valid_uuid and not req.get("name"):
        win_name = f"{base_name[:15]}-{agy_sid[:6]}"
    elif force_new and not req.get("name") and len(matching_same_dir) > 0:
        win_name = f"{base_name}-{len(matching_same_dir) + 1}"

    rc_has, _, _ = run_cmd(["tmux", "has-session", "-t", tmux_session], timeout=4)
    if rc_has != 0:
        rc_new, out_new, err_new = run_cmd(
            [
                "tmux",
                "new-session",
                "-d",
                "-P",
                "-F",
                "#{pane_id}",
                "-s",
                tmux_session,
                "-n",
                win_name[:24],
                "-c",
                launch_cwd,
            ],
            timeout=6,
        )
    else:
        # Always pass -d so creating a background window NEVER steals focus from an attached tmux user!
        rc_new, out_new, err_new = run_cmd(
            [
                "tmux",
                "new-window",
                "-d",
                "-P",
                "-F",
                "#{pane_id}",
                "-t",
                tmux_session,
                "-n",
                win_name[:24],
                "-c",
                launch_cwd,
            ],
            timeout=6,
        )
    if rc_new != 0:
        return {"ok": False, "error": f"创建 tmux 窗格失败: {err_new}"}

    pane_id = out_new.strip().splitlines()[0].strip()
    cmd_parts = [CLAUDE_BIN, "-n", win_name]
    if has_valid_uuid:
        existing_jsonl = find_transcript_path(agy_sid, launch_cwd)
        if existing_jsonl:
            cmd_parts.extend(["--resume", agy_sid])
        else:
            cmd_parts.extend(["--session-id", agy_sid])
    if model:
        cmd_parts.extend(["--model", model])
    if effort:
        cmd_parts.extend(["--effort", effort])
    claude_cmd = " ".join(shlex.quote(p) for p in cmd_parts)
    launch_cmd = f"export LANG=C.UTF-8 LC_ALL=C.UTF-8; cd {shlex.quote(launch_cwd)} && {claude_cmd}"

    run_cmd(["tmux", "send-keys", "-t", pane_id, launch_cmd, "C-m"], timeout=5)

    deadline = time.monotonic() + 38.0
    trust_accepted = False
    while time.monotonic() < deadline:
        WAIT_STATE_CHANGE(0.35)
        cur_sessions = discover_sessions()
        for s in cur_sessions:
            if s["paneId"] == pane_id and s["idle"]:
                win_sel = s.get("tmuxWindow") or tmux_session
                return {
                    "ok": True,
                    "spawned": True,
                    "target": s,
                    "attachCommand": f'ssh vps -t "tmux attach -t {tmux_session} \\; select-window -t {win_sel}"',
                }
        if not trust_accepted:
            snap = capture_pane(pane_id, 24)
            low_snap = snap.lower()
            if "trust the files in this folder" in low_snap or "yes, i trust this folder" in low_snap:
                on_no = any(
                    ("❯" in ln or ">" in ln) and "no, exit" in ln.lower()
                    for ln in snap.splitlines()
                )
                if on_no:
                    run_cmd(["tmux", "send-keys", "-t", pane_id, "Down"], timeout=4)
                    time.sleep(0.25)
                run_cmd(["tmux", "send-keys", "-t", pane_id, "C-m"], timeout=4)
                trust_accepted = True

    snap = capture_pane(pane_id, 20)
    return {
        "ok": False,
        "error": f"已在 {tmux_session} ({pane_id}) 启动 claude，但等待就绪超时。当前画面：\n{snap[-600:]}",
    }


def handle_slash_control(target, slash_cmd, wait_busy_cycle=False, max_wait=30.0):
    pane_id = target["paneId"]
    pid = target["pid"]
    before_ts = int(target.get("nativeStatusUpdatedAt") or 0)

    ok_send, err_send = send_text_to_pane(pane_id, slash_cmd, press_enter=True)
    if not ok_send:
        return {"ok": False, "error": err_send}

    # If a no-arg slash command like /compact or /clear stayed in autocomplete box, press C-m once more
    time.sleep(0.65)
    snap1 = capture_pane(pane_id, 10)
    last_nonempty = [ln.strip() for ln in snap1.splitlines() if ln.strip()]
    if any(ln.endswith(slash_cmd.strip()) and ("❯" in ln or ">" in ln) for ln in last_nonempty[-4:]):
        run_cmd(["tmux", "send-keys", "-t", pane_id, "C-m"], timeout=4)
        time.sleep(0.6)

    if wait_busy_cycle:
        deadline = time.monotonic() + max_wait
        saw_busy = False
        while time.monotonic() < deadline:
            time.sleep(0.35)
            nrec = read_json(os.path.join(NATIVE_SESSIONS_DIR, f"{pid}.json")) or {}
            st = str(nrec.get("status") or "idle")
            ts = int(nrec.get("statusUpdatedAt") or 0)
            if st != "idle":
                saw_busy = True
            elif saw_busy or (ts > before_ts and (time.monotonic() + max_wait - deadline) > 1.5):
                break
        time.sleep(0.5)
    else:
        time.sleep(0.6)

    snap2 = capture_pane(pane_id, 14)
    # Confirm "Switch model?" cache warning dialog automatically when /model <arg> was requested
    if "Switch model?" in snap2 or "Yes, switch to" in snap2:
        run_cmd(["tmux", "send-keys", "-t", pane_id, "C-m"], timeout=4)
        time.sleep(0.9)
        snap2 = capture_pane(pane_id, 14)
    # Close accidental interactive picker if user passed an invalid/empty arg
    elif "Select model" in snap2 or ("Enter to confirm" in snap2 and "Switch model?" not in snap2):
        run_cmd(["tmux", "send-keys", "-t", pane_id, "Escape"], timeout=4)
        time.sleep(0.2)

    _FOOTER_CACHE.pop(pane_id, None)
    refreshed = next((s for s in discover_sessions() if s["pid"] == pid), target)
    tail_lines = "\n".join([ln for ln in snap2.splitlines() if ln.strip()][-6:])
    return {"ok": True, "target": refreshed, "paneSnippet": tail_lines}


def handle_dispatch(target, req):
    pane_id = target["paneId"]
    pid = target["pid"]
    if not pane_id:
        return {"ok": False, "error": f"PID={pid} 未绑定可操作的 tmux 窗格。"}

    hrec_pre = read_json(os.path.join(HOOK_SESSIONS_DIR, f"{pid}.json")) or {}
    is_currently_busy = (not target["idle"]) or (
        str(hrec_pre.get("state") or "idle") in ("busy", "waiting_permission")
    )
    interrupted_prev = False
    if req.get("interrupt") and is_currently_busy:
        target["idle"] = False
        _, was_busy = abort_pane(target, wait_timeout=6.0)
        interrupted_prev = was_busy
        time.sleep(0.35)

    # Refresh baseline before sending
    nrec0 = read_json(os.path.join(NATIVE_SESSIONS_DIR, f"{pid}.json")) or {}
    hrec0 = read_json(os.path.join(HOOK_SESSIONS_DIR, f"{pid}.json")) or {}
    before_completed = int(hrec0.get("completedSeq") or 0)
    before_turn = int(hrec0.get("turnSeq") or 0)
    before_native_ts = int(nrec0.get("statusUpdatedAt") or 0)
    tpath = target.get("transcriptPath") or find_transcript_path(target.get("sessionId"), target.get("cwd"))
    before_size = os.path.getsize(tpath) if (tpath and os.path.isfile(tpath)) else 0

    msg = str(req.get("message") or "").strip()
    if not msg:
        return {"ok": False, "error": "派单内容不能为空。"}

    is_slash = msg.startswith("/")
    prefix_tag = bool(req.get("prefixTag", True)) and not is_slash
    wire_msg = f"[Antigravity 派单] {msg}" if prefix_tag else msg

    ok_send, err_send = send_text_to_pane(pane_id, wire_msg, press_enter=True)
    if not ok_send:
        return {"ok": False, "error": err_send}

    send_time = time.monotonic()
    nudged_enter = False
    saw_busy = False
    no_wait = bool(req.get("noWait", False))
    perm_seen_since = None
    fallback_idle_since = None

    max_wait_sec = float(req.get("timeoutSec") or 1800.0)
    deadline = send_time + max_wait_sec

    while time.monotonic() < deadline:
        WAIT_STATE_CHANGE(0.25)
        now_m = time.monotonic()
        nrec = read_json(os.path.join(NATIVE_SESSIONS_DIR, f"{pid}.json")) or {}
        hrec = read_json(os.path.join(HOOK_SESSIONS_DIR, f"{pid}.json")) or {}

        n_status = str(nrec.get("status") or "idle")
        n_ts = int(nrec.get("statusUpdatedAt") or 0)
        h_state = str(hrec.get("state") or "")
        h_turn = int(hrec.get("turnSeq") or 0)
        h_done = int(hrec.get("completedSeq") or 0)

        if n_status != "idle" or h_state in ("busy", "waiting_permission") or h_turn > before_turn:
            saw_busy = True

        # Watchdog: if after 1.3s turn hasn't started and [Pasted text or prompt is still sitting unsubmitted, press Enter once
        if not saw_busy and not nudged_enter and (now_m - send_time) >= 1.3:
            snap = capture_pane(pane_id, 10)
            if "[Pasted text" in snap or any(
                ("❯" in ln and len(ln.strip()) > 2) for ln in snap.splitlines()[-5:]
            ):
                run_cmd(["tmux", "send-keys", "-t", pane_id, "C-m"], timeout=4)
            nudged_enter = True

        if no_wait:
            if saw_busy or (now_m - send_time) >= 1.8:
                refreshed = next((s for s in discover_sessions() if s["pid"] == pid), target)
                return {
                    "ok": True,
                    "asyncStarted": True,
                    "agentStarted": saw_busy,
                    "interruptedPrevious": interrupted_prev,
                    "target": refreshed,
                }
            continue

        # 1. Primary path: Hook Stop / StopFailure fired!
        if h_done > before_completed and h_state == "idle":
            time.sleep(0.03)
            hrec_final = read_json(os.path.join(HOOK_SESSIONS_DIR, f"{pid}.json")) or hrec
            reply = str(hrec_final.get("lastReply") or "").strip()
            tpath_now = str(hrec_final.get("transcriptPath") or tpath or "")
            if not reply and tpath_now:
                reply, _, _ = extract_new_turn_from_jsonl(tpath_now, before_size)
            refreshed = next((s for s in discover_sessions() if s["pid"] == pid), target)
            return {
                "ok": True,
                "reply": reply,
                "stopReason": str(hrec_final.get("stopReason") or "end_turn"),
                "errorMessage": hrec_final.get("lastError"),
                "toolCount": int(hrec_final.get("toolCount") or 0),
                "tools": hrec_final.get("tools") or [],
                "subagentCount": int(hrec_final.get("subagentCount") or 0),
                "interruptedPrevious": interrupted_prev,
                "target": refreshed,
                "quota": read_quota_cache(),
            }

        # 2. PermissionRequest detection: never hang silently if terminal awaits approval!
        if h_state == "waiting_permission":
            if perm_seen_since is None:
                perm_seen_since = now_m
            elif (now_m - perm_seen_since) >= 1.0:
                refreshed = next((s for s in discover_sessions() if s["pid"] == pid), target)
                return {
                    "ok": True,
                    "waitingPermission": True,
                    "permission": hrec.get("pendingPermission"),
                    "toolCount": int(hrec.get("toolCount") or 0),
                    "tools": hrec.get("tools") or [],
                    "interruptedPrevious": interrupted_prev,
                    "target": refreshed,
                }
        else:
            perm_seen_since = None

        # 3. Fallback path (e.g., pre-existing session opened before hook registration, or slash cmd):
        tpath_now = str(hrec.get("transcriptPath") or tpath or "") or find_transcript_path(
            target.get("sessionId"), target.get("cwd")
        )
        cur_size = os.path.getsize(tpath_now) if (tpath_now and os.path.isfile(tpath_now)) else 0
        if not hrec and n_status == "idle" and (
            (saw_busy and n_ts > before_native_ts) or (cur_size > before_size and (now_m - send_time) > 1.5)
        ):
            if fallback_idle_since is None:
                fallback_idle_since = now_m
            elif (now_m - fallback_idle_since) >= 0.9:
                reply, fb_tool_count, fb_tools = extract_new_turn_from_jsonl(tpath_now, before_size)
                snap = capture_pane(pane_id, 18)
                stop_reason = "end_turn"
                err_msg = None
                if not reply and HARD_LIMIT_RE.search(snap):
                    stop_reason = "usage_limit"
                    err_msg = "检测到额度实际耗尽（usage limit reached），已按额度红线停止。"
                refreshed = next((s for s in discover_sessions() if s["pid"] == pid), target)
                return {
                    "ok": True,
                    "reply": reply,
                    "stopReason": stop_reason,
                    "errorMessage": err_msg,
                    "toolCount": fb_tool_count,
                    "tools": fb_tools,
                    "subagentCount": 0,
                    "interruptedPrevious": interrupted_prev,
                    "target": refreshed,
                    "quota": read_quota_cache(),
                }
        else:
            fallback_idle_since = None

    return {"ok": False, "error": f"等待 Claude Code 响应超时（>{int(max_wait_sec)}s）。"}


def handle_fork_query(target, req):
    sid = target.get("sessionId")
    cwd = target.get("cwd") or HOME
    prompt = str(req.get("message") or "").strip()
    if not sid:
        return {"ok": False, "error": "目标会话缺少 sessionId，无法执行 --fork 旁路查询。"}
    if not prompt:
        return {"ok": False, "error": "--fork 查询内容不能为空。"}

    cmd = [
        CLAUDE_BIN,
        "-p",
        "--resume",
        sid,
        "--fork-session",
        "--no-session-persistence",
        "--output-format",
        "json",
    ]
    if req.get("model"):
        cmd.extend(["--model", str(req["model"])])
    if req.get("effort"):
        cmd.extend(["--effort", str(req["effort"])])
    cmd.append(prompt)

    rc, out, err = run_cmd(cmd, timeout=float(req.get("timeoutSec") or 300.0), cwd=cwd)
    if rc != 0:
        return {"ok": False, "error": f"旁路查询执行失败 (exit {rc}): {(err or out).strip()[:400]}"}
    try:
        data = json.loads(out.strip().splitlines()[-1])
        return {
            "ok": True,
            "forked": True,
            "reply": str(data.get("result") or "").strip(),
            "durationMs": data.get("duration_ms"),
            "costUsd": data.get("total_cost_usd"),
            "target": target,
        }
    except Exception:
        return {"ok": True, "forked": True, "reply": out.strip(), "target": target}


def execute_request(req):
    action = str(req.get("action") or "status")
    sessions = discover_sessions()
    quota = read_quota_cache()

    if action == "status":
        return {"ok": True, "sessions": sessions, "quota": quota}

    if action == "spawn":
        return handle_spawn(req, sessions)

    if action == "history":
        target, err = select_target(sessions, req)
        tpath = ""
        label = ""
        if target:
            tpath = target.get("transcriptPath") or ""
            label = f"在线会话 PID={target['pid']} ({target['tmuxTarget']})"
        elif req.get("agySessionId"):
            tpath = find_transcript_path(str(req.get("agySessionId")), "")
            label = f"绑定会话 {req.get('agySessionId')}" if tpath else "该绑定会话尚无历史对话"
        elif err and (req.get("pid") or req.get("pane") or req.get("name")):
            return {"ok": False, "error": err}
        else:
            tpath = find_transcript_path("", str(req.get("vpsCwd") or ""))
            label = f"会话日志 {os.path.basename(tpath)}" if tpath else "未找到对应目录会话记录"
        msgs = parse_history(tpath, int(req.get("limit") or 8))
        return {"ok": True, "sourceLabel": label, "messages": msgs, "target": target}

    target, err = select_target(sessions, req)
    if not target and req.get("agySessionId") and UUID_RE.match(str(req.get("agySessionId")).strip()):
        sp = handle_spawn(req, sessions)
        if not sp.get("ok"):
            return sp
        target = sp.get("target")

    if not target:
        return {
            "ok": False,
            "code": "NO_TARGET",
            "error": err or "未找到匹配的在线 Claude Code 窗格。",
            "sessions": sessions,
        }

    if action == "abort":
        ok_ab, was_busy = abort_pane(target)
        refreshed = next((s for s in discover_sessions() if s["pid"] == target["pid"]), target)
        return {"ok": True, "aborted": ok_ab, "wasBusy": was_busy, "idle": refreshed["idle"], "target": refreshed}

    if action == "set_model":
        m = str(req.get("model") or "").strip()
        prev = target.get("model") or ""
        res = handle_slash_control(target, f"/model {m}", wait_busy_cycle=False)
        res["previousModel"] = prev
        return res

    if action == "set_thinking":
        lvl = str(req.get("level") or "").strip().lower()
        if lvl in ("minimal", "off"):
            lvl = "low"
        valid = ("low", "medium", "high", "xhigh", "max")
        if lvl not in valid:
            return {"ok": False, "error": f"Claude Code 支持的思考档位为: {', '.join(valid)}（收到 '{lvl}'）"}
        prev = target.get("effort") or ""
        res = handle_slash_control(target, f"/effort {lvl}", wait_busy_cycle=False)
        res["previousEffort"] = prev
        res["requestedEffort"] = lvl
        return res

    if action == "compact":
        instr = str(req.get("instructions") or "").strip()
        cmd = f"/compact {instr}".strip()
        return handle_slash_control(target, cmd, wait_busy_cycle=True, max_wait=90.0)

    if action == "clear":
        return handle_slash_control(target, "/clear", wait_busy_cycle=False)

    if action == "permission_reply":
        allow = bool(req.get("allow", True))
        key = "C-m" if allow else "Escape"
        run_cmd(["tmux", "send-keys", "-t", target["paneId"], key], timeout=4)
        time.sleep(0.4)
        refreshed = next((s for s in discover_sessions() if s["pid"] == target["pid"]), target)
        return {"ok": True, "allowed": allow, "target": refreshed}

    if action == "fork":
        return handle_fork_query(target, req)

    if action == "dispatch":
        return handle_dispatch(target, req)

    return {"ok": False, "error": f"未知操作: {action}"}


def main():
    raw = sys.stdin.read()
    req = json.loads(raw) if raw.strip() else {}
    return execute_request(req)


if __name__ == "__main__":
    try:
        resp = main()
    except Exception as exc:
        resp = {"ok": False, "error": f"VPS 控制端异常: {exc}"}
    sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
    sys.stdout.flush()
