# Puresoft Chat for Google Antigravity

在 Google Antigravity 右侧边栏或全屏 Plugins 视图收发私聊和群聊消息、发送图文和视频、管理表情包，并在多个工作区之间共享登录状态。

## 一行安装

请先确认已安装 Google Antigravity（终端可运行 `agy`）。核对仓库来源后执行以下命令即可安装至全局插件目录：

```sh
agy plugin install https://github.com/puresoft-org/agy-puresoft-chat
```

如果已将本仓库克隆到本地，也可以直接从本地目录安装：

```sh
agy plugin install ./agy-puresoft-chat
```

仓库已包含 `plugin.json`、`mcp_config.json`、图标、配套技能以及构建好的运行文件（`bundle/server.js` 与 `bundle/app.html`）。安装用户无需克隆其他仓库、无需运行 `npm`，当系统未单独配置全局 Node.js 时会自动回退使用 Antigravity 内置的 Node.js 运行时。

## 打开面板与使用 Personal Key 登录

1. 在 Puresoft Chat 客户端打开「设置 → 账号安全」，生成并复制 Personal Key（`psc_...`）。
2. 在 Google Antigravity App 中通过以下任一方式打开 **Puresoft**：
   - **右侧边栏（推荐）**：点击右侧边栏顶部的 **`+`** 菜单（或 **Overview → Plugins**），选择「**Puresoft**」；
   - **全屏视图**：在左侧边栏打开 **Plugins**，点击「**Puresoft**」进入全屏聊天界面；
   - **对话快捷指令**：在对话中输入 `/puresoft-chat` 或点击插件详情页的预设提示词，让 Agent 自动唤起侧边栏。
3. 默认连接 `https://kr.puresoft.dpdns.org/chat`。使用自建服务时，先在插件数据目录（`PLUGIN_DATA`）下的 `settings.json` 中将 `serverUrl` 设为受信任的 HTTPS 服务地址，并在 **Plugins → Installed → Puresoft → MCP → ⋮ → Restart** 重启服务。
4. 在聊天面板内的 Personal Key 输入框粘贴密钥并点击「登录」。**请勿将密钥发送到与 AI 的聊天对话中。** 可随时在面板右上角点击「退出登录」清除本地凭据与缓存。

## 发送与提及

- 文字、引用、图文、视频和表情包会立即显示在当前会话中。上传或发送期间可以继续输入、发送下一条或切换会话。点击失败消息旁的「重试」或「删除」即可处理该条消息。单独发送表情包会带上当前引用，并保留输入框里的文字和附件。
- 每条消息可附最多 9 张图片，或 1 个 MP4、MOV、WebM 视频。单张图片上限为 15 MiB，视频上限为 200 MiB，表情包上限为 5 MiB，附件配文最多 4000 字。
- 群聊中输入 `@` 可按备注、昵称或用户名搜索，也可点击消息上方的发言人名字提及对方。候选行的灰色用户名用于区分同名成员；选中后显示昵称，发送时自动转换为 `@username`。退格键先删除尾随空格，再整段删除提及。
- 点击输入框工具栏的分支图标可通过 MCP `roots/list` 自动插入当前活跃工作区名称与 Git 分支。
- 面板偏好（原图/缩略模式、Bot 长消息折叠、会话列表收起状态）通过共享本地进程持久化保存在插件数据目录中，跨侧边栏、全屏视图和不同工作区自动同步；未发送草稿与待发队列仅在当前面板实例内保留。

## 本地数据、并发适配与系统通知

- 每个会话或工作区通过标准输入输出连接插件的 MCP 服务；同一 `PLUGIN_DATA` 目录下的所有工作区自动共享同一个本地后台 Broker 进程，统一管理单条 WebSocket 长连接、会话自动续期与本地缓存。
- 聊天交互所需的内部 RPC 工具均声明为 `_meta.ui.visibility: ["app"]`，仅允许沙箱聊天面板调用；在 `agy` CLI 等纯文本非 UI 客户端中自动隐藏内部面板工具，避免污染模型工具列表。
- 宿主适配层针对 Antigravity 单视图最多 4 个并发 `tools/call` 的限制内置了优先级并发调度（保留 1 个实时长轮询通道 + 3 个按交互优先级调度的请求通道），并在宿主不转发 `resources/subscribe` 时自动切换为低延迟长轮询，实现毫秒级消息与流式回复推送。
- Windows 通过命名管道与本地 Broker 通信，使用当前用户的 Windows DPAPI（`dpapi-v1`）加密 `secrets.json` 并通过 `icacls` 收紧目录与文件访问控制列表（ACL）；macOS 和 Linux 通过 Unix 域套接字通信，以 `0700`/`0600` 权限保护凭据文件。
- Windows 下，当所有聊天面板均处于隐藏或关闭状态时，新私聊和群聊 `@` 提及会以 Google Antigravity 应用身份触发系统通知。可在 `PLUGIN_DATA/settings.json` 中配置 `"notifications": false` 关闭后台通知。

## 源码开发与验证

```sh
git clone https://github.com/puresoft-org/agy-puresoft-chat.git
cd agy-puresoft-chat
npm ci
npm run typecheck
npm run build
npm test
npm run verify:browser
npm run validate:agy
```

开发环境使用 Node.js ≥ 22 和 npm：

- `vendor/chat-core/` 复用自 Puresoft Chat 插件核心的聊天界面、交互状态机与用户 SDK；`src/` 包含 Google Antigravity 插件清单、MCP 服务、优先级并发与长轮询宿主适配层、共享本地 Broker、DPAPI 安全存储与 Windows 通知。
- `npm run build` 在仓库根目录生成 `plugin.json`、`mcp_config.json`、`bundle/server.js` 和单文件 `bundle/app.html`（严格校验小于 Antigravity 10 MiB 上限）。更新源码后请一并提交这些构建产物。
- `npm run verify:browser` 使用本机 Google Chrome 或 Microsoft Edge 在禁用 `localStorage` 的 `sandbox="allow-scripts"` 隔离 iframe 中加载 `bundle/app.html`，模拟 Antigravity 的 4 并发上限与长轮询通道测试完整聊天交互，无需登录真实账号。
- `npm run validate:agy` 调用 `agy plugin validate --strict` 对插件目录执行严格规范校验，并启动真实多客户端 MCP 进程验证 UI/CLI 工具隔离、`roots/list` 工作区识别与共享 Broker 实时长轮询唤醒。

## 许可

[MIT](./LICENSE) · Copyright (c) 2026 puresoft-org
