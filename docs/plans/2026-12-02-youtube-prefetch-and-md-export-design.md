# YouTube 智能分级预译与知识库 Markdown 文稿导出设计

日期：2026-12-02

## 1. 背景与目标

当前 YouTube 双语字幕引擎存在两个明确短板：

1. **字幕翻译容易落后于播放进度**：
   - `content/content-main.js` 目前以单布尔锁 `ytTranslationBusy` 限制同时仅 1 个在途批次；
   - 提前翻译窗口固定为 `currentTime + 75s`，单批仅 3–10 条；
   - 预译调用绑在 `if (activeCue)` 内部，视频暂停于无台词间隙或已译完前方 75 秒时不会继续向前预译。
2. **缺少面向本地知识库的整篇文稿导出能力**：
   - 现有时间轴仅导出零碎的时间码 `.txt / .srt` 行，且只包含已经播放/触发过的译文，未播放到的后半段字幕译文为空。

本次迭代聚焦 **YouTube 场景**，达成两个目标：
- **流畅度**：实现「播放提前 3 分钟 + 暂停自动扩展至 10 分钟 + 手动一键预译全片（可随时停止）」的分级预译流水线，并引入冷启动慢启动并发保护（兼容既有 401/503 退避与熔断契约）。
- **知识库归档**：支持一键导出整篇标准 Markdown 文稿（含 YAML Frontmatter、自然语义分段、可点击 YouTube 时间戳锚点、双语对照/仅中文译文/仅原文三种模式），并在检测到未译完时提供「补译剩余后自动导出」或「立即导出当前已译」双选项。

## 2. 架构与模块划分

遵循本项目 Zero-Bundler MV3 规范（classic content scripts + 独立纯函数共享文件）：

1. **`shared/youtube-transcript.js`**（新增，经典脚本 IIFE 挂载 `globalThis.QingJianYoutubeTranscript`，同时供 content script 与 Node 测试使用）：
   - `selectYoutubePrefetchBatch(cues, options)`：统一的预译批次选择算法（紧急播放窗 / 播放 180s / 暂停 600s / 全片环绕回补），并在句末标点与字符上限（1800 字符 / 15 条）处切分稳定批次。
   - `computeYoutubeBufferedUntil(cues, currentTime)`：计算从当前播放点向前连续已译字幕覆盖到的最远时间点，供时间轴进度提示使用。
   - `groupCuesIntoParagraphs(cues, options)`：按停顿间隙（`> 2.5s`）、句末标点与软/硬字符上限将碎片字幕合并成自然阅读段落。
   - `buildYoutubeMarkdownDocument(meta, cues, options)`：生成规范 YAML Frontmatter + 覆盖率提示 + 带可点击 YouTube 时间戳锚点的 Markdown 文稿，支持 `bilingual`、`translation`、`original` 三种模式。
2. **`content/youtube-page-bridge.js`**：
   - 在 `YT_CUES_LOADED` 载荷中附带 `channelName` 与 `durationSeconds`（从 `ytInitialPlayerResponse.videoDetails` 提取，缺失时优雅回退）。
3. **`content/content-main.js` & `content/content.css`**：
   - 将单请求锁升级为 `ytActiveBatchCount` + `ytSessionWarmedUp` 慢启动并发调度器：
     - 会话首次成功前或存在失败计数（`ytFailureCount > 0`）时，并发严格限制为 `1`（确保 401 仅 1 次请求、503 严格维持 3×3 退避）；
     - 首批成功后允许最多 `Math.min(2, Math.max(1, settings.maxConcurrency || 2))` 个并发批次，且紧急窗口（`currentTime ~ currentTime + 15s`）优先抢占。
   - 监听 `video` 的 `pause` 事件并在 `syncYoutubeSubtitlesLoop` 中解耦预译触发与 `activeCue`，确保暂停（含静音间隙）时自动扩展预译至 `currentTime + 600s`。
   - 新增全片预译状态 `ytFullPrefetchActive` 与导出挂起意图 `ytPendingExportAction`：
     - 时间轴头部新增「⚡ 预译全片 / ⏹ 停止」按钮；
     - 导出面板新增「双语对照 / 仅译文 / 仅原文」模式切换、`.md` 下载与 Markdown 复制，同时保留 `.txt`、`.srt` 与纯文本复制；
     - 点击导出/复制 Markdown（非仅原文）且存在未译字幕时，内联展示补译提示条：可一键「⚡ 补译剩余并自动导出」或「立即导出当前已译」；若补译中途取消或遇错暂停，清晰提示并允许随时导出已译部分。
4. **`manifest.json`、`background/service-worker.js`、`popup/popup.js`、`scripts/verify-extension.mjs`**：
   - 将 `shared/youtube-transcript.js` 加入内容脚本列表、动态注入列表与静态语法校验列表。

## 3. 错误处理与安全边界

- 切换视频、SPA 导航、关闭双语字幕或修改模型配置时，立即重置 `ytFullPrefetchActive = false`、`ytPendingExportAction = null`、`ytSessionWarmedUp = false`，取消全部在途请求。
- 页面不可见（`document.hidden`）时暂停后台预译轮询，切回前台自动续传，避免后台静默消耗 API 额度。
- 仅观察到实时字幕或音频切片听译（非完整字幕轨）时，导出文稿诚实标注“仅包含已记录片段”，不触发虚假全片补译。
- 零 `console.warn` / `console.error`，YAML 字符串严格转义引号、反斜杠与换行符，防止畸形标题破坏 Frontmatter。

## 4. 验证计划

- `tests/youtube-transcript.test.mjs`：覆盖分级预译选批（紧急/播放/暂停/全片回补）、冷启动慢启动并发保护、停顿/标点/无标点段落合并、YAML 特殊字符转义及三种 Markdown 导出格式。
- `scripts/verify-content-browser.mjs`：补充真实 Chromium MV3 回归，验证暂停自动扩展预译（超过 75s 窗口）、全片补译自动触发 `.md` 下载以及既有 401/503 退避与 SPA 切换测试零回归。
- 运行 `npm run verify`（全部静态检查 + Node 测试）及真实 Chromium `verifyContentBrowser` 验证。
