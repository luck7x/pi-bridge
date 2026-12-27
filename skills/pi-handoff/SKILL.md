---
name: pi-handoff
description: 将代码修改、多步命令执行、文献检索或复杂分析任务静默派发给与当前 Antigravity 会话 ID 一对一绑定的后台常驻本机 Pi（原生 RPC 池，零前台弹窗）或远端 VPS Claude Code（持久化 SSH 多路复用 + inotify 唤醒），只收回纯净最终回复。
---

# Pi 与 VPS Claude Code 零弹窗一对一常驻交接（pi-handoff v2.0）

本技能通过无窗口后台常驻多路复用守护进程（`agy-daemon.mjs`），以 **Antigravity 当前会话的 `Conversation ID`（见系统上下文 `<user_information>` 中的 `Conversation ID`）** 作为唯一一对一绑定键（`--session <Conversation-ID>`）：
1. **全程零前台弹窗**：所有本地 `Pi`（`rpc-entry.js` 原生 RPC 管道，`windowsHide: true`）与远端 `Claude Code`（后台 `tmux -d` + 持久化温热 SSH 管道）均在后台静默运行，**绝不弹出任何前台窗口打断用户操作**。
2. **同会话 1:1 毫秒级热复用，不同会话天然隔离**：
   - **同一个 Antigravity 会话**：固定传 `--session <当前 Conversation ID>`，每次调用直接复用内存中已预热的专属 `Pi` / `Claude` 会话（本地热复用 IPC `< 2ms`，远端温热 SSH 往返 `~90ms`，跨重启自动从磁盘恢复同一 `session-id`）。
   - **相同文件夹下的不同 Antigravity 会话（如新建会话 `Ctrl+N`）**：因 `Conversation ID` 不同，自动拥有各自全新的干净上下文——**绝不串台去触碰用户在 Pebrel 或其他窗口已打开的话题，也绝不混入旧会话历史浪费 Token 资源**。
3. **纯净极简回传**：仅返回最后一轮纯文本结论，100% 剥离思维链、工具原始输出与中间过渡轮次。

## 1. 白名单与一对一会话绑定纪律（必守）

1. **白名单免审前缀**：命令**必须严格以 `node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs"` 开头**（前面不加管道、环境变量或 `;`/`&&` 串联）。
2. **固定携带 `--session <Conversation-ID>`**：从当前对话 `<user_information>` 中读取 `Conversation ID`（UUID 格式），在每次调用时传入 `--session <Conversation-ID>`，实现零询问、零弹窗、零串台的 1:1 自动绑定与复用。
3. **显式连接外部已有窗口（仅在用户明确要求时使用）**：仅当用户明确指示“连接我 Pebrel / 右侧已打开的某个特定窗口”时，才用 `--status` 查看外部 `PID` / `Pane=%id`，并传 `--pid <PID>` 或 `--claude --pane <%id>`。若用户明确要求把当前后台 `Pi` 会话弹出可见终端查看，才执行 `--session <Conversation-ID> --open-window`。
4. **本端只读**：派单期间本端仅用 `read_file`、`grep -rn`、`git status`、`git diff` 调研与验收，不并发写同一文件。

---

## 2. 本机 Pi 命令速查（后台无窗口常驻 RPC 池）

```powershell
# 派发任务（自动 1:1 绑定当前 Conversation-ID，后台静默运行，热复用 < 2ms）
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> "任务目标：...；修改范围：...；约束：...；完成后汇报结果。"

# 调控思考等级、切换模型、压缩上下文、强行中断切任务
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> --thinking high
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> --model <provider/id或模糊词>
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> --compact
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> --abort
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> --interrupt "强行中断旧任务后立即执行的新任务..."
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> --no-wait "后台异步启动长任务..."

# 查看常驻池状态、候选模型、当前绑定会话历史对话与汇报收件箱
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --status
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> --models
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> --history 8
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --inbox
```

---

## 3. 远端 VPS Claude Code 命令速查（`--claude` 持久 SSH 管道 + `inotify` 零延迟唤醒）

```powershell
# 1:1 绑定当前 Conversation-ID 静默派单（后台 tmux -d 运行，不抢焦点、不碰其他话题窗格）
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --session <Conversation-ID> "任务目标：...；允许读写目录：/mnt/d/...；完成后汇报结果。"

# 调控思考档位 (low/medium/high/xhigh/max)、切换模型 (opus/sonnet/haiku)、压缩、中断、历史与无痕旁路提问
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --session <Conversation-ID> --thinking xhigh
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --session <Conversation-ID> --model opus
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --session <Conversation-ID> --compact
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --session <Conversation-ID> --interrupt "强行中断旧任务后立即执行的新任务..."
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --session <Conversation-ID> --history 8
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --session <Conversation-ID> --fork "无痕只读旁路提问..."

# 查看 VPS 全部在线窗格与 5h/7d 官方额度（或按用户明确要求用 --pane %id 操作既有特定窗格）
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --status
node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --pane <%id> "任务内容..."
```

---

## 4. 等待与额度红线

1. `run_command` 设置 `WaitMsBeforeAsync: 10000` 与 `NotificationTimeoutSeconds: 180`；转入后台后**不要轮询**，停止工具调用等待系统自动唤醒。
2. **额度红线**：仅当返回 `额度耗尽停止`（`usage limit reached` 或 `5h/7d/Ctx` 实际达 `100%`）时立即停止并报告用户等待重置，不自动重试。
