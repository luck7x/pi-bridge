#!/usr/bin/env python3
"""Persistent multiplexed VPS daemon for Antigravity <-> Claude Code.

Eliminates 10-13s cold SSH + Python startup overhead on every command (~100ms warm RTT),
and provides kernel-level `inotify` 0ms wakeup via libc ctypes when Stop hooks complete.
"""
from concurrent.futures import ThreadPoolExecutor
import ctypes
import importlib.util
import json
import os
import select
import sys
import threading

os.environ.setdefault("LANG", "C.UTF-8")
os.environ.setdefault("LC_ALL", "C.UTF-8")

HOOKS_DIR = os.path.dirname(os.path.abspath(__file__))
CTL_PATH = os.path.join(HOOKS_DIR, "agy-claude-ctl.py")

spec = importlib.util.spec_from_file_location("agy_claude_ctl", CTL_PATH)
ctl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ctl)


class InotifyWaiter:
    """Zero-dependency Linux inotify event hub so multiple concurrent dispatches wake in <0.5ms."""

    IN_MODIFY = 0x00000002
    IN_CLOSE_WRITE = 0x00000008
    IN_MOVED_TO = 0x00000080
    IN_CREATE = 0x00000100
    IN_NONBLOCK = 0x00000800
    IN_CLOEXEC = 0x00080000

    def __init__(self):
        self._cond = threading.Condition()
        self._seq = 0
        self._ok = False
        try:
            libc = ctypes.CDLL("libc.so.6", use_errno=True)
            fd = libc.inotify_init1(self.IN_NONBLOCK | self.IN_CLOEXEC)
            if fd >= 0:
                self._libc = libc
                self._fd = fd
                mask = self.IN_MODIFY | self.IN_CLOSE_WRITE | self.IN_MOVED_TO | self.IN_CREATE
                for d in ("/tmp/agy-claude/sessions", os.path.expanduser("~/.claude/sessions")):
                    os.makedirs(d, exist_ok=True)
                    libc.inotify_add_watch(fd, d.encode("utf-8"), ctypes.c_uint32(mask))
                self._ok = True
                t = threading.Thread(target=self._loop, daemon=True)
                t.start()
        except Exception:
            self._ok = False

    def _loop(self):
        while True:
            try:
                r, _, _ = select.select([self._fd], [], [], 2.0)
                if r:
                    try:
                        os.read(self._fd, 8192)
                    except OSError:
                        pass
                    with self._cond:
                        self._seq += 1
                        self._cond.notify_all()
            except Exception:
                break

    def wait_change(self, timeout=0.25):
        if not self._ok:
            ctl.time.sleep(timeout)
            return
        with self._cond:
            cur = self._seq
            self._cond.wait(timeout=timeout)
            return self._seq != cur


INOTIFY = InotifyWaiter()
ctl.WAIT_STATE_CHANGE = INOTIFY.wait_change

write_lock = threading.Lock()


def emit(obj):
    line = json.dumps(obj, ensure_ascii=False) + "\n"
    with write_lock:
        sys.stdout.write(line)
        sys.stdout.flush()


def handle_one(req_id, payload):
    try:
        if payload.get("action") == "ping":
            res = {"ok": True, "pong": True, "inotify": INOTIFY._ok}
        else:
            res = ctl.execute_request(payload)
    except Exception as exc:
        res = {"ok": False, "error": f"VPS 常驻守护异常: {exc}"}
    emit({"reqId": req_id, "result": res})


def main():
    emit({"type": "ready", "pid": os.getpid(), "inotify": INOTIFY._ok})
    pool = ThreadPoolExecutor(max_workers=12)
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                envelope = json.loads(line)
            except Exception:
                continue
            req_id = envelope.get("reqId")
            payload = envelope.get("payload") or {}
            if not req_id:
                continue
            pool.submit(handle_one, req_id, payload)
    finally:
        pool.shutdown(wait=False)


if __name__ == "__main__":
    main()
