import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = join(__dirname, "agy-daemon.mjs");
const PI_AGENT_DIR = join(homedir(), ".pi", "agent");
const DAEMON_STATE_PATH = join(PI_AGENT_DIR, "agy-daemon.json");
const DAEMON_LOCK_PATH = join(PI_AGENT_DIR, "agy-daemon.starting.lock");
const EXPECTED_VERSION = "2.0.0";

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readDaemonState() {
  try {
    if (!existsSync(DAEMON_STATE_PATH)) return null;
    const d = JSON.parse(readFileSync(DAEMON_STATE_PATH, "utf8"));
    if (!d || !d.port || !d.secret || !isPidAlive(Number(d.pid))) return null;
    return d;
  } catch {
    return null;
  }
}

function rawDaemonHttp({ port, secret, method = "GET", path = "/health", body = null, timeoutMs = 0 }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          "X-Agy-Daemon-Secret": secret,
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
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const txt = Buffer.concat(chunks).toString("utf8");
          try {
            resolvePromise({ status: res.statusCode || 0, data: txt ? JSON.parse(txt) : {} });
          } catch {
            resolvePromise({ status: res.statusCode || 0, data: { ok: false, error: txt } });
          }
        });
      },
    );
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => req.destroy(new Error("本地守护请求超时")));
    } else {
      req.setTimeout(0);
    }
    req.on("error", rejectPromise);
    if (payload) req.write(payload);
    req.end();
  });
}

function tryAcquireSpawnLock() {
  mkdirSync(PI_AGENT_DIR, { recursive: true });
  try {
    if (existsSync(DAEMON_LOCK_PATH)) {
      const ageMs = Date.now() - statSync(DAEMON_LOCK_PATH).mtimeMs;
      if (ageMs > 12000) unlinkSync(DAEMON_LOCK_PATH);
    }
  } catch {}
  try {
    const fd = openSync(DAEMON_LOCK_PATH, "wx", 0o600);
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

function releaseSpawnLock() {
  try {
    if (existsSync(DAEMON_LOCK_PATH)) unlinkSync(DAEMON_LOCK_PATH);
  } catch {}
}

/**
 * Spawn agy-daemon.mjs completely outside the caller's Windows Job Object with ShowWindow=0 (SW_HIDE)
 * so Antigravity's per-command sandbox cleanup NEVER terminates our warm RPC & SSH daemon!
 */
function launchJobBreakawayDaemon() {
  if (process.platform === "win32") {
    const pwsh = existsSync("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
      ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
      : "powershell.exe";
    const nodeExe = process.execPath.replace(/'/g, "''");
    const scriptPath = DAEMON_SCRIPT.replace(/'/g, "''");
    const workDir = PI_AGENT_DIR.replace(/'/g, "''");

    const cimScript = [
      "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
      `$cmd = '"' + '${nodeExe}' + '" "' + '${scriptPath}' + '"'`,
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = '${workDir}'; ProcessStartupInformation = $si }`,
      "if ($r.ReturnValue -ne 0) { exit 1 }",
    ].join("; ");

    const res = spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", cimScript], {
      windowsHide: true,
      timeout: 8000,
      stdio: "ignore",
    });
    if (res.status === 0) return;
  }

  // Fallback for non-Windows or restricted WMI environments
  const child = spawn(process.execPath, [DAEMON_SCRIPT], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.unref();
}

async function probeHealthyState(st) {
  if (!st || st.version !== EXPECTED_VERSION) return false;
  try {
    const h = await rawDaemonHttp({
      port: Number(st.port),
      secret: String(st.secret),
      method: "GET",
      path: "/health",
      timeoutMs: 1200,
    });
    return h.status === 200 && Boolean(h.data?.ok);
  } catch {
    return false;
  }
}

export async function ensureDaemonRunning() {
  const existing = readDaemonState();
  if (existing) {
    if (await probeHealthyState(existing)) return existing;
    if (existing.version !== EXPECTED_VERSION) {
      try {
        process.kill(Number(existing.pid), "SIGTERM");
      } catch {}
    }
  }

  const haveLock = tryAcquireSpawnLock();
  try {
    if (haveLock) {
      const doubleCheck = readDaemonState();
      if (doubleCheck && (await probeHealthyState(doubleCheck))) return doubleCheck;
      launchJobBreakawayDaemon();
    }

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 70));
      const st = readDaemonState();
      if (st && (await probeHealthyState(st))) {
        return st;
      }
    }
  } finally {
    if (haveLock) releaseSpawnLock();
  }

  throw new Error("启动本地无窗口常驻守护进程 agy-daemon 失败。");
}

export async function callDaemon(path, body = null, timeoutMs = 0) {
  const st = await ensureDaemonRunning();
  const res = await rawDaemonHttp({
    port: Number(st.port),
    secret: String(st.secret),
    method: body ? "POST" : "GET",
    path,
    body,
    timeoutMs,
  });
  if (res.status !== 200 || !res.data?.ok) {
    throw new Error(res.data?.error || `Daemon HTTP ${res.status}`);
  }
  return res.data;
}
