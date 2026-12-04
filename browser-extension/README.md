# ShowWorker 日报桥接助手（Chrome / Edge 扩展）

用于连接本地 **ShowWorker** 桌面端与浏览器中已登录的 **Gemini** 和 **ChatGPT** 网页端（当你希望在网页端继续追问修改日报时使用；若希望点一下直接生成，可直接在 ShowWorker 内选择本地 Codex / Claude / Gemini CLI 或 API 直连）：

- **Gemini 网页端（`gemini.google.com`）**：自动接收并填入 ShowWorker 推送的脱敏日报 Prompt，生成后一键回传 Markdown 日报。
- **ChatGPT 网页端（`chatgpt.com`）**：自动接收并填入 ShowWorker 推送的脱敏日报 Prompt，生成后一键回传 Markdown 日报。

## 3 步加载安装（Chrome / Edge 通用）

1. 打开浏览器扩展管理页：`chrome://extensions`（Chrome）或 `edge://extensions`（Edge）。
2. 开启 **「开发者模式」**，点击 **「加载已解压的扩展程序」**，选择本 `browser-extension` 文件夹。
3. 点击浏览器工具栏上的 **ShowWorker 日报桥接助手** 图标，粘贴 ShowWorker「AI 日报」界面中的 **配对 Token** 并保存即可。
