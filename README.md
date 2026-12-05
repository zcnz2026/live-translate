# Live Translate 1v1 · 双语实时同声传译房间

基于 Google 最新发布的 **`gemini-4-live-translate`** 模型与 WebRTC 点对点通信构建的 **0 服务器成本、1 对 1 实时同声传译 + 双语字幕房间**。

- **在线访问（GitHub Pages 自动部署）**：`https://zcnz2026.github.io/live-translate/`
- **核心能力**：
  - **真·实时同声传译 + 双语 Transcript**：单条 WebSocket 流式会话同时输出 **原文字幕**（`inputAudioTranscription`）、**译文字幕**（`outputAudioTranscription`）和 **24kHz 实时同传语音**。
  - **自填免费 API Key（BYOK）**：密钥仅保存在你本地浏览器的 `localStorage`，前端直连 Google Gemini Live API，不经过任何第三方后台。
  - **单方填 Key 也能双向同传**：如果房主填了 API Key，受邀同伴即使不填 Key 打开邀请链接进入房间，也能由房主浏览器自动代译，双向听译音、看双语字幕。
  - **零配置 1v1 自动配对**：两人输入相同房间号（或直接发送 `#room=xxxx` 邀请链接）即可自动区分房主与访客并建立 WebRTC 直连。
  - **文字翻译兜底 & 记录导出**：支持打字消息通过 `gemini-4-hydrogen` 自动翻译发送，并可一键导出 `.md` 双语对话记录。

---

## 快速使用

1. 前往 [Google AI Studio](https://aistudio.google.com/apikey) 免费创建一个 Gemini API Key（`gemini-4-live-translate` 与 `gemini-4-hydrogen` 均提供 Free Tier 免费额度）。
2. 打开网页，点击右上角 **API Key 与设置** 粘贴保存。
3. 选择 **我的语言**，点击 **进入房间**，然后点击 **复制邀请链接** 发给同伴。
4. 佩戴耳机，点击 **开启同传麦克风** 即可开始跨语言对话。

---

## 本地运行与构建

```bash
npm install
npm run dev
npm run build
```

---

## 同时兼容 Cloudflare Pages（可选，国内/全球访问更快）

本项目已采用相对路径构建（`base: './'`），除了已自动配置的 GitHub Pages 外，你也可以随时零改动绑定到 **Cloudflare Pages** 获得更快的全球 CDN 访问速度：

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) -> **Workers & Pages** -> **Create** -> **Pages** -> **Connect to Git**。
2. 选择本仓库 `zcnz2026/live-translate`。
3. 构建设置填写：
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`
4. 点击 **Save and Deploy** 即可免费获得 `https://live-translate-xxx.pages.dev` 加速域名。
