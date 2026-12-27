# Pi 与 VPS Claude Code 零弹窗一对一常驻协同规则（pi-bridge v2.0）

- 当任务涉及多文件修改、运行本地构建/脚本、调用 `.pi/skills/` 检索文献，或用户希望交由本机 `pi` / 远端 VPS `Claude Code` 执行时，使用 `pi-handoff` 技能（命令严格以 `node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs"` 开头以命中白名单）。
- **一对一静默绑定与零弹窗铁律**：
  - 默认始终传入当前 Antigravity 会话的 `--session <Conversation-ID>`（取自 `<user_information>` 的 `Conversation ID`）：进程全程在后台无窗口常驻运行（`windowsHide: true`），**严禁主动弹出前台终端窗口打扰用户**（仅在用户明确要求弹出终端时才传 `--open-window`）。
  - **同会话自动复用，不同会话彻底隔离**：相同 `Conversation ID` 自动毫秒级热复用同一 `Pi` / `Claude` 会话上下文（跨重启自动恢复）；相同文件夹下的不同 Antigravity 会话拥有不同 `Conversation ID`，天然建立独立干净会话，绝不串台触碰 Pebrel 或其他话题，也无需在新建会话时弹窗打扰询问（仅当用户明确要求连接某个已打开的外部 Pebrel / `tmux` 窗格时，才传 `--pid <PID>` 或 `--claude --pane <%id>`）。
- 派单期间本端保持只读（`read_file`、`grep -rn`、`git diff`），待收回纯净结论后只读验收并汇报。
