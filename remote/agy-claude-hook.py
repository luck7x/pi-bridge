#!/usr/bin/env python3
"""Antigravity <-> Claude Code official lifecycle hook.

Design invariants:
1. ZERO bytes written to stdout or stderr, ALWAYS exit 0 -> zero prompt-cache impact,
   never blocks tools or turns, never interferes with pebrel-hook or kill-dup-session.py.
2. Keyed by ancestor interactive `claude` PID in /tmp/agy-claude/sessions/<pid>.json (0600).
   Skips headless `-p` / `--print` invocations automatically.
3. Captures `last_assistant_message` directly from `Stop` / `StopFailure`, lightweight tool
   counts from `PostToolUse`, subagent counts, and `PermissionRequest` waiting states.
"""
import fcntl
import json
import os
import sys
import time

STATE_ROOT = "/tmp/agy-claude"
SESSIONS_DIR = "/tmp/agy-claude/sessions"
MAX_STDIN = 2 * 1024 * 1024


def find_claude_ancestor():
    """Return (pid, proc_start, is_headless) for the nearest ancestor claude process."""
    pid = os.getppid()
    for _ in range(32):
        if pid <= 1:
            break
        try:
            with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="replace") as f:
                stat_raw = f.read()
            lp = stat_raw.find("(")
            rp = stat_raw.rfind(")")
            if lp < 0 or rp < 0:
                break
            comm = stat_raw[lp + 1 : rp]
            rest = stat_raw[rp + 2 :].split()
            ppid = int(rest[1])
            proc_start = rest[19]
            with open(f"/proc/{pid}/cmdline", "rb") as cf:
                cmd_parts = [p.decode("utf-8", "replace") for p in cf.read().split(b"\x00") if p]
        except Exception:
            break

        head = cmd_parts[:4]
        is_claude = comm == "claude" or any(
            "@anthropic-ai/claude-code" in a or os.path.basename(a) in ("claude", "claude.js")
            for a in head
        )
        if is_claude:
            is_headless = ("-p" in cmd_parts) or ("--print" in cmd_parts)
            return pid, proc_start, is_headless
        if ppid == pid:
            break
        pid = ppid
    return None, None, False


def summarize_tool_target(tool_name, tool_input):
    if not isinstance(tool_input, dict):
        return ""
    for key in ("file_path", "path", "pattern", "command", "url", "query", "prompt", "description"):
        val = tool_input.get(key)
        if isinstance(val, str) and val.strip():
            s = " ".join(val.strip().split())
            return s[:80] + ("..." if len(s) > 80 else "")
    return ""


def extract_reply_from_transcript(transcript_path):
    """Fallback if last_assistant_message is empty on Stop."""
    if not transcript_path or not os.path.isfile(transcript_path):
        return ""
    try:
        size = os.path.getsize(transcript_path)
        with open(transcript_path, "rb") as f:
            if size > 262144:
                f.seek(size - 262144)
            raw = f.read().decode("utf-8", errors="replace")
        lines = [ln for ln in raw.splitlines() if ln.strip()]
        last_text = ""
        for ln in lines:
            try:
                rec = json.loads(ln)
            except Exception:
                continue
            rtype = rec.get("type")
            msg = rec.get("message") or {}
            if rtype == "user":
                content = msg.get("content")
                has_user_text = isinstance(content, str) or (
                    isinstance(content, list)
                    and any(isinstance(b, dict) and b.get("type") == "text" for b in content)
                )
                if has_user_text:
                    last_text = ""
            elif rtype == "assistant":
                content = msg.get("content") or []
                if isinstance(content, list):
                    txt = "\n".join(
                        b.get("text", "").strip()
                        for b in content
                        if isinstance(b, dict) and b.get("type") == "text" and b.get("text", "").strip()
                    )
                    if txt:
                        last_text = txt
        return last_text
    except Exception:
        return ""


def ensure_dirs():
    for d in (STATE_ROOT, SESSIONS_DIR):
        os.makedirs(d, mode=0o700, exist_ok=True)
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass


def main():
    claude_pid, proc_start, is_headless = find_claude_ancestor()
    if not claude_pid or is_headless:
        return

    raw = sys.stdin.buffer.read(MAX_STDIN + 1)
    if not raw or len(raw) > MAX_STDIN:
        return
    try:
        payload = json.loads(raw.decode("utf-8", errors="replace"))
    except Exception:
        return
    if not isinstance(payload, dict):
        return

    ensure_dirs()
    event = str(payload.get("hook_event_name") or "")
    now_ms = int(time.time() * 1000)

    state_file = os.path.join(SESSIONS_DIR, f"{claude_pid}.json")
    lock_file = os.path.join(SESSIONS_DIR, f"{claude_pid}.lock")

    lock_fd = os.open(lock_file, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        state = {}
        if os.path.isfile(state_file):
            try:
                with open(state_file, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict) and loaded.get("procStart") == proc_start:
                    state = loaded
            except Exception:
                state = {}

        state["pid"] = claude_pid
        state["procStart"] = proc_start
        state["updatedAt"] = now_ms
        state["lastEvent"] = event

        tmux_pane = os.environ.get("TMUX_PANE", "")
        if tmux_pane:
            state["tmuxPane"] = tmux_pane
        if payload.get("session_id"):
            state["sessionId"] = payload["session_id"]
        if payload.get("transcript_path"):
            state["transcriptPath"] = payload["transcript_path"]
        if payload.get("cwd"):
            state["cwd"] = payload["cwd"]

        state.setdefault("turnSeq", 0)
        state.setdefault("completedSeq", 0)
        state.setdefault("state", "idle")
        state.setdefault("toolCount", 0)
        state.setdefault("tools", [])
        state.setdefault("subagentCount", 0)
        state.setdefault("activeSubagents", 0)

        if event == "SessionStart":
            state["state"] = "idle"
            state["pendingPermission"] = None
            state["currentTool"] = None
            if payload.get("model"):
                state["model"] = payload["model"]

        elif event == "UserPromptSubmit":
            state["turnSeq"] = int(state.get("turnSeq", 0)) + 1
            state["state"] = "busy"
            state["turnStartedAt"] = now_ms
            state["toolCount"] = 0
            state["tools"] = []
            state["subagentCount"] = 0
            state["activeSubagents"] = 0
            state["pendingPermission"] = None
            state["currentTool"] = None
            state["lastError"] = None
            prompt_text = payload.get("prompt")
            if isinstance(prompt_text, str) and prompt_text.strip():
                state["lastPromptPreview"] = prompt_text.strip()[:200]

        elif event == "PreToolUse":
            state["state"] = "busy"
            state["pendingPermission"] = None
            tname = str(payload.get("tool_name") or "")
            ttarget = summarize_tool_target(tname, payload.get("tool_input"))
            state["currentTool"] = {"toolName": tname, "target": ttarget, "at": now_ms}

        elif event == "PermissionRequest":
            tname = str(payload.get("tool_name") or "")
            ttarget = summarize_tool_target(tname, payload.get("tool_input"))
            state["state"] = "waiting_permission"
            state["pendingPermission"] = {
                "toolName": tname,
                "target": ttarget,
                "at": now_ms,
            }

        elif event == "Notification":
            ntype = str(payload.get("notification_type") or "")
            nmsg = str(payload.get("message") or "")
            state["lastNotification"] = {"type": ntype, "message": nmsg[:300], "at": now_ms}
            if ntype == "permission_prompt" or "permission" in ntype.lower():
                state["state"] = "waiting_permission"
                if not state.get("pendingPermission"):
                    state["pendingPermission"] = {"toolName": "", "target": nmsg[:120], "at": now_ms}

        elif event in ("PostToolUse", "PostToolUseFailure"):
            state["state"] = "busy"
            state["pendingPermission"] = None
            state["currentTool"] = None
            state["toolCount"] = int(state.get("toolCount", 0)) + 1
            tname = str(payload.get("tool_name") or "tool")
            ttarget = summarize_tool_target(tname, payload.get("tool_input"))
            tools = list(state.get("tools") or [])
            if len(tools) < 50:
                tools.append({"toolName": tname, "target": ttarget, "ok": event == "PostToolUse"})
            state["tools"] = tools

        elif event == "SubagentStart":
            state["subagentCount"] = int(state.get("subagentCount", 0)) + 1
            state["activeSubagents"] = int(state.get("activeSubagents", 0)) + 1

        elif event == "SubagentStop":
            state["activeSubagents"] = max(0, int(state.get("activeSubagents", 0)) - 1)

        elif event == "PreCompact":
            state["lastCompact"] = {"trigger": str(payload.get("trigger") or ""), "at": now_ms}

        elif event == "Stop":
            reply = payload.get("last_assistant_message")
            reply_text = reply.strip() if isinstance(reply, str) else ""
            if not reply_text:
                reply_text = extract_reply_from_transcript(state.get("transcriptPath", ""))
            next_seq = max(int(state.get("turnSeq", 0)), int(state.get("completedSeq", 0)) + 1)
            state["turnSeq"] = next_seq
            state["completedSeq"] = next_seq
            state["state"] = "idle"
            state["pendingPermission"] = None
            state["currentTool"] = None
            state["activeSubagents"] = 0
            state["lastReply"] = reply_text
            state["stopReason"] = "end_turn"
            state["lastError"] = None
            state["stoppedAt"] = now_ms

        elif event == "StopFailure":
            reply = payload.get("last_assistant_message")
            reply_text = reply.strip() if isinstance(reply, str) else ""
            err = payload.get("error") or payload.get("message") or payload.get("reason") or "StopFailure"
            next_seq = max(int(state.get("turnSeq", 0)), int(state.get("completedSeq", 0)) + 1)
            state["turnSeq"] = next_seq
            state["completedSeq"] = next_seq
            state["state"] = "idle"
            state["pendingPermission"] = None
            state["currentTool"] = None
            state["activeSubagents"] = 0
            state["lastReply"] = reply_text
            state["stopReason"] = "error"
            state["lastError"] = str(err)[:500]
            state["stoppedAt"] = now_ms

        elif event == "SessionEnd":
            try:
                os.unlink(state_file)
            except OSError:
                pass
            return

        tmp_file = f"{state_file}.tmp.{os.getpid()}"
        fd = os.open(tmp_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as wf:
            json.dump(state, wf, ensure_ascii=False)
        os.replace(tmp_file, state_file)
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(lock_fd)
        if event == "SessionEnd":
            try:
                os.unlink(lock_file)
            except OSError:
                pass


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
