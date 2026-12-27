# Pi Terminal Bridge (`pi-bridge`)

将 Antigravity 客户端与后台常驻本机 `pi`（原生 RPC 池，零前台弹窗）及远端 VPS `Claude Code`（持久化 SSH 多路复用 + `tmux`）按会话 ID 一对一打通，同时兼容右侧原生 `Terminal` / Pebrel 中运行中的交互式 `pi` 终端：

1. **零前台弹窗与一对一隔离**：以当前 Antigravity 会话 ID（`--session <Conversation-ID>`）作为唯一绑定键，同会话热复用，不同会话天然隔离。
2. **零 MCP 上下文税**：不注册任何 MCP Server，仅通过规则与技能按需调用。
3. **纯净结果回传**：剥离中间思考与工具噪声，仅回传最终结论。

## 安装

### Windows (PowerShell)

```powershell
git clone https://github.com/luck7x/pi-bridge.git "$HOME\.gemini\config\plugins\pi-bridge"

# （可选）如需连接右侧交互式 Pi 终端（TUI 桥接），同步安装 Pi 侧扩展：
New-Item -ItemType Directory -Force "$HOME\.pi\agent\extensions" | Out-Null
Copy-Item "$HOME\.gemini\config\plugins\pi-bridge\pi-extension\agy-bridge.ts" "$HOME\.pi\agent\extensions\agy-bridge.ts" -Force
```

### macOS / Linux

```bash
git clone https://github.com/luck7x/pi-bridge.git "$HOME/.gemini/config/plugins/pi-bridge"

# （可选）同步安装 Pi 侧 TUI 桥接扩展：
mkdir -p "$HOME/.pi/agent/extensions"
cp "$HOME/.gemini/config/plugins/pi-bridge/pi-extension/agy-bridge.ts" "$HOME/.pi/agent/extensions/agy-bridge.ts"
```

安装后在 Antigravity **Plugins** 页面启用 **Pi Terminal Bridge** 即可生效（如需使用交互式终端桥接，在运行中的 `pi` 内输入 `/reload` 看到底部显示 `⇄ AGY 已就绪` 即可）。
