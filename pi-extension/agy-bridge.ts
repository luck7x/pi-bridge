import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";

interface RegistryInstance {
	pid: number;
	port: number;
	secret: string;
	cwd: string;
	sessionId: string;
	sessionFile: string;
	startedAt: number;
	updatedAt: number;
}

interface RegistryFile {
	version: 1;
	instances: RegistryInstance[];
}

interface ToolTrace {
	toolName: string;
	target: string;
}

interface PendingDispatch {
	id: string;
	started: boolean;
	tools: ToolTrace[];
	assistantTexts: string[];
	lastStopReason: string;
	lastErrorMessage: string;
	fallbackTimer?: ReturnType<typeof setTimeout>;
	resolve: (payload: Record<string, unknown>) => void;
}

const PI_AGENT_DIR = join(homedir(), ".pi", "agent");
const REGISTRY_PATH = join(PI_AGENT_DIR, "agy-bridge-registry.json");
const REPORTS_DIR = join(PI_AGENT_DIR, "agy-reports");
const MAX_BODY_BYTES = 512 * 1024;
const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function cwdKey(cwd: string): string {
	const norm = normalize(cwd).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	return createHash("sha1").update(norm).digest("hex").slice(0, 16);
}

function saveReport(cwd: string, report: Record<string, unknown>): string {
	mkdirSync(REPORTS_DIR, { recursive: true });
	const file = join(REPORTS_DIR, `${cwdKey(cwd)}.json`);
	let list: Array<Record<string, unknown>> = [];
	try {
		if (existsSync(file)) {
			const parsed = JSON.parse(readFileSync(file, "utf8"));
			if (Array.isArray(parsed)) list = parsed;
		}
	} catch {
		list = [];
	}
	list.push(report);
	if (list.length > 20) list = list.slice(-20);
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(list, null, 2), { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, file);
	return file;
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		return err?.code === "EPERM";
	}
}

function readRegistry(): RegistryFile {
	try {
		if (!existsSync(REGISTRY_PATH)) return { version: 1, instances: [] };
		const parsed = JSON.parse(readFileSync(REGISTRY_PATH, "utf8"));
		if (parsed && Array.isArray(parsed.instances)) {
			return {
				version: 1,
				instances: parsed.instances.filter((item: any) => item && isPidAlive(Number(item.pid))),
			};
		}
	} catch {
		// Ignore corrupted registry and rebuild cleanly
	}
	return { version: 1, instances: [] };
}

function writeRegistry(data: RegistryFile): void {
	const dir = dirname(REGISTRY_PATH);
	mkdirSync(dir, { recursive: true });
	const tmp = `${REGISTRY_PATH}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, REGISTRY_PATH);
}

function upsertInstance(entry: RegistryInstance): void {
	const reg = readRegistry();
	const filtered = reg.instances.filter((item) => item.pid !== entry.pid);
	filtered.push(entry);
	writeRegistry({ version: 1, instances: filtered });
}

function removeInstance(pid: number): void {
	try {
		if (!existsSync(REGISTRY_PATH)) return;
		const reg = readRegistry();
		const filtered = reg.instances.filter((item) => item.pid !== pid);
		writeRegistry({ version: 1, instances: filtered });
	} catch {
		// Best-effort cleanup on exit
	}
}

function summarizeArgs(_toolName: string, args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const rec = args as Record<string, unknown>;
	const raw =
		rec.path ??
		rec.file_path ??
		rec.command ??
		rec.pattern ??
		rec.query ??
		rec.url ??
		rec.summary ??
		"";
	const text = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
	return text.length > 96 ? `${text.slice(0, 93)}...` : text;
}

function extractMessageText(msg: any): string {
	if (!msg) return "";
	if (typeof msg.content === "string") return msg.content.trim();
	if (Array.isArray(msg.content)) {
		const parts: string[] = [];
		for (const block of msg.content) {
			if (!block || typeof block !== "object") continue;
			if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
				parts.push(block.text.trim());
			} else if (block.type === "toolCall" && typeof block.name === "string") {
				const argHint = summarizeArgs(block.name, block.arguments);
				parts.push(`[调用工具: ${block.name}${argHint ? `(${argHint})` : ""}]`);
			}
		}
		return parts.join("\n");
	}
	return "";
}

function readBranchHistory(ctx: ExtensionContext, limit = 10): Array<Record<string, unknown>> {
	const entries = ctx.sessionManager?.getBranch?.() || [];
	const items: Array<Record<string, unknown>> = [];
	let pendingToolCalls = 0;
	for (const entry of entries as any[]) {
		if (!entry || entry.type !== "message" || !entry.message) continue;
		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;
		if (role === "assistant" && Array.isArray(entry.message.content)) {
			const hasText = entry.message.content.some(
				(b: any) => b && b.type === "text" && typeof b.text === "string" && b.text.trim(),
			);
			const toolCount = entry.message.content.filter((b: any) => b && b.type === "toolCall").length;
			if (!hasText && toolCount > 0) {
				pendingToolCalls += toolCount;
				continue;
			}
			pendingToolCalls += toolCount;
		}
		const rawText =
			role === "assistant" && Array.isArray(entry.message.content)
				? entry.message.content
						.filter((b: any) => b && b.type === "text" && typeof b.text === "string")
						.map((b: any) => b.text.trim())
						.filter(Boolean)
						.join("\n")
				: extractMessageText(entry.message);
		if (!rawText) continue;
		const prefix = role === "assistant" && pendingToolCalls > 0 ? `[本轮共调用 ${pendingToolCalls} 次工具]\n` : "";
		if (role === "assistant") pendingToolCalls = 0;
		const full = `${prefix}${rawText}`;
		items.push({
			id: entry.id || "",
			role,
			timestamp: entry.timestamp || entry.message.timestamp || "",
			text: full.length > 2400 ? `${full.slice(0, 2397)}...` : full,
		});
	}
	return items.slice(-Math.max(1, Math.min(50, limit)));
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > MAX_BODY_BYTES) {
				reject(new Error("Payload too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8").trim();
			if (!raw) {
				resolve({});
				return;
			}
			try {
				const parsed = JSON.parse(raw);
				resolve(parsed && typeof parsed === "object" ? parsed : {});
			} catch {
				reject(new Error("Invalid JSON body"));
			}
		});
		req.on("error", reject);
	});
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(payload));
}

function formatModelRef(model: any): string {
	if (!model) return "";
	return model.provider ? `${model.provider}/${model.id}` : String(model.id || "");
}

function detectHostTerminal(): { hostTerminal: string; hostPaneId: string } {
	const env = process.env;
	if (env.AGY_SPAWNED_WINDOW === "1") {
		return { hostTerminal: "AGY 专属终端", hostPaneId: env.WT_SESSION ? env.WT_SESSION.slice(0, 8) : "" };
	}
	if (
		env.TERM_PROGRAM === "pebrel" ||
		env.PEBREL_PANE_ID ||
		env.PEBREL_CLI ||
		env.NEBULA_PANE_ID ||
		env.NEBULA_CLI
	) {
		return {
			hostTerminal: "Pebrel",
			hostPaneId: String(env.PEBREL_PANE_ID || env.NEBULA_PANE_ID || ""),
		};
	}
	if (
		env.ANTIGRAVITY_CLI_ALIAS ||
		(env.VSCODE_GIT_ASKPASS_MAIN || "").toLowerCase().includes("antigravity")
	) {
		return { hostTerminal: "Antigravity 内置终端", hostPaneId: "" };
	}
	if (env.TERM_PROGRAM === "vscode" || env.VSCODE_PID) {
		return { hostTerminal: "IDE 内置终端", hostPaneId: "" };
	}
	if (env.WT_SESSION) {
		return { hostTerminal: "Windows Terminal", hostPaneId: env.WT_SESSION.slice(0, 8) };
	}
	return { hostTerminal: "独立终端", hostPaneId: "" };
}

function cleanTopicSnippet(raw: string): string {
	const stripped = raw
		.replace(/^\[Antigravity 派单\]\s*/i, "")
		.replace(/\s+/g, " ")
		.trim();
	return stripped.length > 64 ? `${stripped.slice(0, 61)}...` : stripped;
}

function summarizeSessionTopic(ctx: ExtensionContext | null): { messageCount: number; topicPreview: string } {
	if (!ctx) return { messageCount: 0, topicPreview: "空会话（尚无对话）" };
	const entries = ctx.sessionManager?.getBranch?.() || [];
	let count = 0;
	let firstUser = "";
	let latestUser = "";
	for (const entry of entries as any[]) {
		if (!entry || entry.type !== "message" || !entry.message) continue;
		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;
		count++;
		if (role === "user") {
			const txt = cleanTopicSnippet(extractMessageText(entry.message));
			if (txt) {
				if (!firstUser) firstUser = txt;
				latestUser = txt;
			}
		}
	}
	if (count === 0) return { messageCount: 0, topicPreview: "空会话（尚无对话）" };
	const title = pi_safeName(latestUser || firstUser);
	return {
		messageCount: count,
		topicPreview: title || `已有 ${count} 条消息`,
	};
}

function pi_safeName(s: string): string {
	return s.replace(/[\r\n\t]+/g, " ").trim();
}

export default function (pi: ExtensionAPI) {
	let activeCtx: ExtensionContext | null = null;
	let server: Server | null = null;
	let boundPort = 0;
	const secret = randomBytes(24).toString("hex");
	const startedAt = Date.now();
	const pendingQueue: PendingDispatch[] = [];
	const settleHooks: Array<(aborted: boolean) => void> = [];
	const startHooks: Array<() => void> = [];

	// Register tool so Pi itself knows how to proactively file a structured report back to Antigravity
	pi.registerTool({
		name: "report_to_antigravity",
		label: "向 Antigravity 汇报结果",
		description:
			"将当前讨论结论、进展摘要或改动清单主动写入 Antigravity 桥接收件箱，供左侧 Antigravity 会话直接读取验收。",
		promptSnippet: "Submit a structured summary/handoff report to the Antigravity bridge inbox",
		promptGuidelines: [
			"Use report_to_antigravity when the user asks you to report findings, progress, or decisions back to Antigravity.",
		],
		parameters: Type.Object({
			summary: Type.String({ description: "核心结论摘要（一两句话）" }),
			details: Type.Optional(Type.String({ description: "详细说明、关键数据或待确认事项" })),
			filesChanged: Type.Optional(Type.Array(Type.String(), { description: "新增或修改的文件相对路径列表" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const cwd = normalize(ctx.cwd || process.cwd());
			const record = {
				timestamp: new Date().toISOString(),
				cwd,
				sessionId: ctx.sessionManager?.getSessionId?.() || "",
				summary: params.summary,
				details: params.details || "",
				filesChanged: params.filesChanged || [],
				unread: true,
			};
			const savedPath = saveReport(cwd, record);
			if (ctx.hasUI) {
				ctx.ui.notify("已将汇报写入 Antigravity 桥接收件箱", "info");
			}
			return {
				content: [
					{
						type: "text",
						text: `已成功写入 Antigravity 协同收件箱 (${savedPath})。用户回到左侧 Antigravity 窗口后可直接读取该汇报。`,
					},
				],
				details: record,
			};
		},
	});

	pi.registerCommand("report", {
		description: "将文字说明或最新进展放入 Antigravity 桥接收件箱（用法: /report [备注]）",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			const history = readBranchHistory(ctx, 2);
			const lastReply = [...history].reverse().find((m) => m.role === "assistant")?.text || "";
			const summary = args.trim() || String(lastReply).slice(0, 300) || "（无摘要）";
			saveReport(normalize(ctx.cwd || process.cwd()), {
				timestamp: new Date().toISOString(),
				cwd: normalize(ctx.cwd || process.cwd()),
				sessionId: ctx.sessionManager?.getSessionId?.() || "",
				summary,
				details: String(lastReply),
				filesChanged: [],
				unread: true,
			});
			ctx.ui.notify("已将最新回复存入 Antigravity 收件箱", "info");
		},
	});

	function verifySecret(req: IncomingMessage): boolean {
		const header = req.headers["x-agy-bridge-secret"];
		const provided = Array.isArray(header) ? header[0] : header || "";
		const a = Buffer.from(String(provided), "utf8");
		const b = Buffer.from(secret, "utf8");
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	}

	function syncRegistry(): void {
		if (!boundPort || !activeCtx || activeCtx.mode !== "tui") return;
		upsertInstance({
			pid: process.pid,
			port: boundPort,
			secret,
			cwd: normalize(activeCtx.cwd || process.cwd()),
			sessionId: activeCtx.sessionManager?.getSessionId?.() || "",
			sessionFile: activeCtx.sessionManager?.getSessionFile?.() || "",
			startedAt,
			updatedAt: Date.now(),
		});
	}

	function setReadyStatus(ctx: ExtensionContext | null = activeCtx): void {
		if (!ctx || ctx.mode !== "tui") return;
		const busy = !ctx.isIdle() || pendingQueue.length > 0;
		ctx.ui.setStatus("agy-bridge", busy ? "⇄ AGY 执行中" : "⇄ AGY 已就绪");
	}

	function getCandidateModels(ctx: ExtensionContext): any[] {
		const scoped =
			Array.isArray(ctx.scopedModels) && ctx.scopedModels.length > 0
				? ctx.scopedModels.map((entry: any) => entry.model).filter(Boolean)
				: [];
		if (scoped.length > 0) return scoped;
		const avail = ctx.modelRegistry?.getAvailable?.();
		return Array.isArray(avail) ? avail : [];
	}

	function findMatchingModel(ctx: ExtensionContext, query: string): any | null {
		const q = query.trim().toLowerCase();
		if (!q) return null;
		const models = getCandidateModels(ctx);
		const exactFull = models.find((m) => `${m.provider}/${m.id}`.toLowerCase() === q);
		if (exactFull) return exactFull;
		const exactId = models.find((m) => String(m.id).toLowerCase() === q);
		if (exactId) return exactId;
		if (query.includes("/") && ctx.modelRegistry?.find) {
			const idx = query.indexOf("/");
			const found = ctx.modelRegistry.find(query.slice(0, idx), query.slice(idx + 1));
			if (found) return found;
		}
		const sub = models.find(
			(m) =>
				`${m.provider}/${m.id}`.toLowerCase().includes(q) ||
				String(m.name || "").toLowerCase().includes(q),
		);
		return sub || null;
	}

	function waitForNextSettle(timeoutMs = 10000): Promise<boolean> {
		return new Promise((resolve) => {
			if (activeCtx?.isIdle()) {
				resolve(false);
				return;
			}
			let done = false;
			const timer = setTimeout(() => {
				if (done) return;
				done = true;
				resolve(true);
			}, timeoutMs);
			timer.unref?.();
			settleHooks.push((aborted) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve(aborted);
			});
		});
	}

	function waitForAgentStart(timeoutMs = 3000): Promise<boolean> {
		return new Promise((resolve) => {
			let done = false;
			const timer = setTimeout(() => {
				if (done) return;
				done = true;
				resolve(false);
			}, timeoutMs);
			timer.unref?.();
			startHooks.push(() => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve(true);
			});
		});
	}

	async function forceAbortAndWait(): Promise<{ wasBusy: boolean; aborted: boolean }> {
		if (!activeCtx) return { wasBusy: false, aborted: false };
		if (activeCtx.isIdle()) {
			return { wasBusy: false, aborted: false };
		}
		const settlePromise = waitForNextSettle(10000);
		activeCtx.abort();
		const aborted = await settlePromise;
		await new Promise((r) => setTimeout(r, 80));
		return { wasBusy: true, aborted };
	}

	async function dispatchPromptInternal(opts: {
		rawMessage: string;
		prefixTag: boolean;
		expandPromptTemplates: boolean;
		noWait: boolean;
	}): Promise<{ status: number; payload: Record<string, unknown> }> {
		if (!activeCtx || activeCtx.mode !== "tui") {
			return { status: 503, payload: { ok: false, error: "Pi TUI session is not ready" } };
		}
		const formattedMessage = opts.prefixTag ? `[Antigravity 派单]\n${opts.rawMessage}` : opts.rawMessage;

		if (opts.noWait) {
			const startPromise = waitForAgentStart(2500);
			if (activeCtx.isIdle()) {
				activeCtx.ui.notify("收到来自 Antigravity 的异步派单任务", "info");
				pi.sendUserMessage(formattedMessage, { expandPromptTemplates: opts.expandPromptTemplates });
			} else {
				activeCtx.ui.notify("收到 Antigravity 追加派单（已排队）", "info");
				pi.sendUserMessage(formattedMessage, {
					deliverAs: "followUp",
					expandPromptTemplates: opts.expandPromptTemplates,
				});
			}
			const started = await startPromise;
			setReadyStatus();
			return {
				status: 200,
				payload: {
					ok: true,
					asyncStarted: true,
					agentStarted: started,
					idle: activeCtx.isIdle(),
					model: formatModelRef(activeCtx.model),
					thinkingLevel: pi.getThinkingLevel(),
					cwd: normalize(activeCtx.cwd || process.cwd()),
				},
			};
		}

		const resultPromise = new Promise<Record<string, unknown>>((resolve) => {
			const waiter: PendingDispatch = {
				id: `agy-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
				started: false,
				tools: [],
				assistantTexts: [],
				lastStopReason: "",
				lastErrorMessage: "",
				resolve,
			};

			waiter.fallbackTimer = setTimeout(() => {
				if (!waiter.started && activeCtx?.isIdle()) {
					const idx = pendingQueue.indexOf(waiter);
					if (idx !== -1) pendingQueue.splice(idx, 1);
					setReadyStatus();
					resolve({
						ok: true,
						aborted: false,
						stopReason: "handled",
						reply: waiter.assistantTexts.join("\n\n").trim() || "(指令已即时处理，未触发模型轮次)",
						tools: waiter.tools,
						model: formatModelRef(activeCtx?.model),
						thinkingLevel: pi.getThinkingLevel(),
						cwd: normalize(activeCtx?.cwd || process.cwd()),
					});
				}
			}, 2500);
			waiter.fallbackTimer.unref?.();

			pendingQueue.push(waiter);
		});

		try {
			setReadyStatus();
			if (activeCtx.isIdle()) {
				activeCtx.ui.notify("收到来自 Antigravity 的派单任务", "info");
				pi.sendUserMessage(formattedMessage, { expandPromptTemplates: opts.expandPromptTemplates });
			} else {
				activeCtx.ui.notify("收到 Antigravity 追加派单（已排队）", "info");
				pi.sendUserMessage(formattedMessage, {
					deliverAs: "followUp",
					expandPromptTemplates: opts.expandPromptTemplates,
				});
			}
		} catch (err: any) {
			const popped = pendingQueue.pop();
			if (popped?.fallbackTimer) clearTimeout(popped.fallbackTimer);
			setReadyStatus();
			return { status: 500, payload: { ok: false, error: err?.message || "Failed to dispatch message" } };
		}

		const payload = await resultPromise;
		return { status: 200, payload };
	}

	async function shutdownBridge(): Promise<void> {
		removeInstance(process.pid);
		while (pendingQueue.length > 0) {
			const waiter = pendingQueue.shift()!;
			if (waiter.fallbackTimer) clearTimeout(waiter.fallbackTimer);
			waiter.resolve({
				ok: false,
				error: "Pi 会话已关闭或重载",
			});
		}
		if (server) {
			const closing = server;
			server = null;
			boundPort = 0;
			await new Promise<void>((resolve) => closing.close(() => resolve()));
		}
	}

	process.once("exit", () => {
		removeInstance(process.pid);
	});

	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		if (ctx.mode !== "tui") return;

		if (server && boundPort > 0) {
			syncRegistry();
			setReadyStatus(ctx);
			return;
		}

		const srv = createServer(async (req, res) => {
			const url = new URL(req.url || "/", "http://127.0.0.1");

			if (!verifySecret(req)) {
				sendJson(res, 401, { ok: false, error: "Unauthorized" });
				return;
			}

			if (req.method === "GET" && url.pathname === "/status") {
				const hostInfo = detectHostTerminal();
				const topicInfo = summarizeSessionTopic(activeCtx);
				sendJson(res, 200, {
					ok: true,
					bridgeVersion: "1.3.0",
					pid: process.pid,
					port: boundPort,
					cwd: normalize(activeCtx?.cwd || process.cwd()),
					idle: activeCtx ? activeCtx.isIdle() : true,
					model: formatModelRef(activeCtx?.model),
					modelName: activeCtx?.model?.name || "",
					thinkingLevel: pi.getThinkingLevel(),
					sessionId: activeCtx?.sessionManager?.getSessionId?.() || "",
					sessionFile: activeCtx?.sessionManager?.getSessionFile?.() || "",
					leafId: activeCtx?.sessionManager?.getLeafId?.() || "",
					sessionName: pi.getSessionName() || process.env.AGY_TOPIC_NAME || "",
					hostTerminal: hostInfo.hostTerminal,
					hostPaneId: hostInfo.hostPaneId,
					messageCount: topicInfo.messageCount,
					topicPreview: topicInfo.topicPreview,
					pendingDispatches: pendingQueue.length,
				});
				return;
			}

			if (req.method === "GET" && url.pathname === "/history") {
				if (!activeCtx) {
					sendJson(res, 503, { ok: false, error: "Context unavailable" });
					return;
				}
				const limit = Number(url.searchParams.get("limit") || 10);
				sendJson(res, 200, {
					ok: true,
					sessionId: activeCtx.sessionManager?.getSessionId?.() || "",
					sessionFile: activeCtx.sessionManager?.getSessionFile?.() || "",
					leafId: activeCtx.sessionManager?.getLeafId?.() || "",
					messages: readBranchHistory(activeCtx, limit),
				});
				return;
			}

			if (req.method === "GET" && url.pathname === "/models") {
				if (!activeCtx) {
					sendJson(res, 503, { ok: false, error: "Context unavailable" });
					return;
				}
				const models = getCandidateModels(activeCtx).map((m: any) => ({
					ref: formatModelRef(m),
					provider: m.provider,
					id: m.id,
					name: m.name || m.id,
					reasoning: Boolean(m.reasoning),
				}));
				sendJson(res, 200, {
					ok: true,
					currentModel: formatModelRef(activeCtx.model),
					thinkingLevel: pi.getThinkingLevel(),
					models,
				});
				return;
			}

			if (req.method === "POST" && url.pathname === "/control") {
				if (!activeCtx || activeCtx.mode !== "tui") {
					sendJson(res, 503, { ok: false, error: "Pi TUI session is not ready" });
					return;
				}
				let body: Record<string, unknown>;
				try {
					body = await readJsonBody(req);
				} catch (err: any) {
					sendJson(res, 400, { ok: false, error: err?.message || "Bad request" });
					return;
				}

				const action = String(body.action || "");

				if (action === "set_thinking") {
					const level = String(body.level || "").trim().toLowerCase();
					if (!VALID_THINKING_LEVELS.has(level)) {
						sendJson(res, 400, {
							ok: false,
							error: `无效的思考等级 '${level}'，可选值: off, minimal, low, medium, high, xhigh, max`,
						});
						return;
					}
					const previous = pi.getThinkingLevel();
					pi.setThinkingLevel(level as any);
					const updated = pi.getThinkingLevel();
					activeCtx.ui.notify(`[AGY 控制] 思考等级: ${previous} → ${updated}`, "info");
					sendJson(res, 200, {
						ok: true,
						previousThinkingLevel: previous,
						thinkingLevel: updated,
						model: formatModelRef(activeCtx.model),
					});
					return;
				}

				if (action === "set_model" || action === "cycle_model") {
					const previousModel = formatModelRef(activeCtx.model);
					let targetModel: any = null;
					if (action === "cycle_model") {
						const models = getCandidateModels(activeCtx);
						if (models.length === 0) {
							sendJson(res, 400, { ok: false, error: "当前没有可切换的候选模型" });
							return;
						}
						const curIdx = models.findIndex((m) => formatModelRef(m) === previousModel);
						targetModel = models[(curIdx + 1) % models.length];
					} else {
						const query = String(body.model || "").trim();
						targetModel = findMatchingModel(activeCtx, query);
						if (!targetModel) {
							sendJson(res, 404, { ok: false, error: `未找到匹配的可用模型: ${query}` });
							return;
						}
					}

					const success = await pi.setModel(targetModel);
					if (!success) {
						sendJson(res, 400, {
							ok: false,
							error: `切换模型失败（未配置该提供商凭据）: ${formatModelRef(targetModel)}`,
						});
						return;
					}
					const currentModel = formatModelRef(activeCtx.model || targetModel);
					activeCtx.ui.notify(`[AGY 控制] 模型切换: ${previousModel} → ${currentModel}`, "info");
					sendJson(res, 200, {
						ok: true,
						previousModel,
						model: currentModel,
						modelName: targetModel.name || targetModel.id,
						thinkingLevel: pi.getThinkingLevel(),
					});
					return;
				}

				if (action === "abort") {
					activeCtx.ui.notify("[AGY 控制] 收到强行中断指令，正在停止当前任务...", "warning");
					const { wasBusy, aborted } = await forceAbortAndWait();
					setReadyStatus();
					sendJson(res, 200, {
						ok: true,
						wasBusy,
						aborted,
						idle: activeCtx.isIdle(),
						model: formatModelRef(activeCtx.model),
						thinkingLevel: pi.getThinkingLevel(),
					});
					return;
				}

				if (action === "interrupt_and_dispatch") {
					const rawMessage = typeof body.message === "string" ? body.message.trim() : "";
					if (!rawMessage) {
						sendJson(res, 400, { ok: false, error: "Missing 'message' field" });
						return;
					}
					let interruptedPrevious = false;
					if (!activeCtx.isIdle()) {
						interruptedPrevious = true;
						activeCtx.ui.notify("[AGY 控制] 已强行中断旧任务，立即切换新任务！", "warning");
						await forceAbortAndWait();
					}
					const { status, payload } = await dispatchPromptInternal({
						rawMessage,
						prefixTag: body.prefixTag !== false,
						expandPromptTemplates: Boolean(body.expandPromptTemplates),
						noWait: Boolean(body.noWait),
					});
					sendJson(res, status, { ...payload, interruptedPrevious });
					return;
				}

				sendJson(res, 400, { ok: false, error: `Unknown control action: ${action}` });
				return;
			}

			if (req.method === "POST" && url.pathname === "/dispatch") {
				let body: Record<string, unknown>;
				try {
					body = await readJsonBody(req);
				} catch (err: any) {
					sendJson(res, 400, { ok: false, error: err?.message || "Bad request" });
					return;
				}

				const rawMessage = typeof body.message === "string" ? body.message.trim() : "";
				if (!rawMessage) {
					sendJson(res, 400, { ok: false, error: "Missing 'message' field" });
					return;
				}

				const { status, payload } = await dispatchPromptInternal({
					rawMessage,
					prefixTag: body.prefixTag !== false,
					expandPromptTemplates: Boolean(body.expandPromptTemplates),
					noWait: Boolean(body.noWait),
				});
				sendJson(res, status, payload);
				return;
			}

			sendJson(res, 404, { ok: false, error: "Not found" });
		});

		await new Promise<void>((resolve, reject) => {
			srv.once("error", reject);
			srv.listen(0, "127.0.0.1", () => {
				const addr = srv.address();
				boundPort = typeof addr === "object" && addr ? addr.port : 0;
				resolve();
			});
		});

		srv.unref();
		server = srv;
		syncRegistry();
		setReadyStatus(ctx);
	});

	pi.on("agent_start", (_event, ctx) => {
		activeCtx = ctx;
		while (startHooks.length > 0) {
			const fn = startHooks.shift()!;
			fn();
		}
		for (const waiter of pendingQueue) {
			waiter.started = true;
			if (waiter.fallbackTimer) {
				clearTimeout(waiter.fallbackTimer);
				waiter.fallbackTimer = undefined;
			}
		}
		setReadyStatus(ctx);
	});

	pi.on("tool_execution_start", (event, ctx) => {
		activeCtx = ctx;
		if (pendingQueue.length === 0) return;
		const current = pendingQueue[0];
		if (current.tools.length < 60) {
			current.tools.push({
				toolName: event.toolName,
				target: summarizeArgs(event.toolName, event.args),
			});
		}
	});

	pi.on("message_end", (event, ctx) => {
		activeCtx = ctx;
		if (pendingQueue.length === 0) return;
		const msg: any = event.message;
		if (!msg || msg.role !== "assistant") return;

		const current = pendingQueue[0];
		current.lastStopReason = String(msg.stopReason || "");
		if (typeof msg.errorMessage === "string" && msg.errorMessage) {
			current.lastErrorMessage = msg.errorMessage;
		}
		if (Array.isArray(msg.content)) {
			const textBlocks = msg.content
				.filter((block: any) => block && block.type === "text" && typeof block.text === "string")
				.map((block: any) => block.text.trim())
				.filter(Boolean);
			if (textBlocks.length > 0) {
				current.assistantTexts.push(textBlocks.join("\n"));
			}
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		activeCtx = ctx;
		syncRegistry();
		while (settleHooks.length > 0) {
			const fn = settleHooks.shift()!;
			fn(Boolean(event.aborted));
		}
		if (pendingQueue.length === 0) {
			setReadyStatus(ctx);
			return;
		}

		while (pendingQueue.length > 0) {
			const waiter = pendingQueue.shift()!;
			if (waiter.fallbackTimer) clearTimeout(waiter.fallbackTimer);
			const finalReply =
				waiter.assistantTexts.length > 0
					? waiter.assistantTexts[waiter.assistantTexts.length - 1]
					: "";
			waiter.resolve({
				ok: true,
				aborted: Boolean(event.aborted),
				stopReason: waiter.lastStopReason || (event.aborted ? "aborted" : "stop"),
				errorMessage: waiter.lastErrorMessage || undefined,
				reply: finalReply,
				allAssistantTurns: waiter.assistantTexts.length,
				tools: waiter.tools,
				model: formatModelRef(ctx.model),
				thinkingLevel: pi.getThinkingLevel(),
				cwd: normalize(ctx.cwd || process.cwd()),
				sessionId: ctx.sessionManager?.getSessionId?.() || "",
			});
		}
		setReadyStatus(ctx);
	});

	pi.on("session_shutdown", async () => {
		await shutdownBridge();
	});

	pi.registerCommand("agy-bridge", {
		description: "查看当前 Pi 终端与 Antigravity 的本地桥接状态",
		handler: async (_args, ctx) => {
			activeCtx = ctx;
			syncRegistry();
			if (boundPort > 0) {
				ctx.ui.notify(
					`AGY 桥接 v1.2 运行中 (127.0.0.1:${boundPort} | 模型: ${formatModelRef(ctx.model)} | 思考: ${pi.getThinkingLevel()})`,
					"info",
				);
			} else {
				ctx.ui.notify("Antigravity 桥接未激活（仅在交互式终端模式下启动）", "warning");
			}
		},
	});

	pi.registerCommand("agy-reload", {
		description: "热重载 Pi 扩展资源并重新注册 Antigravity 桥接",
		handler: async (_args, ctx) => {
			await ctx.reload();
			return;
		},
	});
}
