# AI Image Gen（智能生图）

个人 AI 生图工具（BYO Key）：输入提示词（可附参考图），由用户自己配置的上游图像 API 异步生图。同一套 Next.js 16 App Router + React 19 + TypeScript strict 代码部署为 Web 与 Capacitor Android 壳。

## 功能概览

- 文生图 / 参考图生图，任意多节点、模型与 API 配置；提示词优化可走独立接口。
- 异步任务提交与轮询；中转没有异步端点时回退 NDJSON 流式同步保活（10s 心跳）。
- GIF 动图、SVG 矢图、SVG 图层、局部重绘流程、多参考图编号图例。
- 浏览器 IndexedDB 历史、结果查看、中继日志 / 余额、主题与提示词指南。
- Android Capacitor 壳打开远程 HTTPS 应用，离线时显示可重试的本地兜底页。

## 架构（2026-12-15 zero-based 改版）

```
浏览器 (Next.js App Router)
  app/                    页面与布局
  app/api/[[...path]]/route.ts   唯一 Node runtime API 适配器
       └─ lib/server/app.ts handleApi(request, path, deps)  路由/方法分发、错误信封
            ├─ lib/server/*    纯 handler：generate/optimize/models/task/probe/relay/guard/env/http/upstream
            └─ lib/core/*      跨运行时的纯规则、schema、错误与协议（无 I/O）
  lib/client/*             浏览器状态、IndexedDB、生成引擎、图片 / 蒙版 / SVG 工具、运行时
  components/app/         页面壳与 Provider
  components/input/       输入区、参数与参考图
  components/results/     结果与任务列表
  components/overlays/    弹层、查看器、设置与日志
  components/controls/    通用输入控件
  components/history/     历史记录行
  components/settings/    节点与优化配置表单
  components/probe/       Banana 探测页
  components/ui/          基础 UI 原语
```

- `lib/core` 只放可单测的纯规则与接口契约；`lib/server` 负责 Node 侧 HTTP、SSRF 与上游调用（`handleApi` 是唯一入口，不新增零散 route 文件）；`lib/client` 只管浏览器状态与数据。
- 服务端无状态、不存任何用户数据。API Key / Base URL / 代理仅存浏览器 localStorage，经 `x-api-key` / `x-base-url` / `x-proxy-url` 请求头透传。
- 历史图片存浏览器 IndexedDB（v5，`image-gen-db-v5`）；首次打开会从 v4 迁移（移动记录，不是复制）。迁移代码要保留到至少两个稳定版本之后。
- 错误契约：路由只返回稳定 error code，用户文案统一由 `lib/core` / 客户端错误映射；不要在路由里拼用户文案。
- 详细设计与任务历史在 `docs/superpowers/specs/2026-12-15-zero-based-redesign-design.md`、`docs/superpowers/plans/2026-12-15-zero-based-redesign.md`；旧版文档在 `docs/archive/2026-12-15-pre-redesign/`。

## 本地开发

要求 Node >= 22.19（`.nvmrc` 为 22）。先 `npm ci`，再 `npm run dev`。

```bash
npm run dev             # 本地开发
npm run lint            # ESLint flat config
npm run typecheck       # tsc --noEmit
npm run test            # Vitest 单元 / 集成测试（tests/**）
npm run test:coverage   # 覆盖率
npm run test:e2e        # Playwright 端到端（先 npm run build，再 npx playwright install chromium）
npm run loc             # 行数统计
npm run loc:gate        # 行数预算门禁；不得为通过而删功能或放宽预算
npm run perf            # 性能探测
npm run perf:ci
npm run check           # npm run lint && npm run typecheck && npm run test:coverage && npm run loc:gate
npm run build           # Next 生产构建
npm run build:cf        # OpenNext Cloudflare 构建
npm run deploy:cf       # 部署到 Cloudflare Workers
npm run cap:assets      # 生成 Android 图标 / 启动图并重写 cap-www/index.html
```

`npm run check` 是唯一 CI 本地等价门禁。`tests/` 是源代码，必须保持追踪，不要用 gitignore 排除测试文件。

## 部署形态

- **Vercel**：`vercel.json` 固定 `hkg1`，API 函数 maxDuration 60s。平台有效生成超时上限 50s。
- **Cloudflare Workers**：OpenNext（`wrangler.jsonc`，`workers_dev: true`）；已启用 https://image-gen-app.492263920.workers.dev ；`ineedjz.us.ci` 仍由 Cloudflare Tunnel 提供。Worker 平台生成上限 90s。
- **自托管 Node**：`npm run build && npm start`。生产环境不要设置 `OPENAI_API_KEY` 等回落变量。
- **Android**：`npm run cap:assets` → `npx cap sync android` → 用 Android Studio 构建。应用打开 https://117.72.16.110:8443；离线页 `cap-www/index.html` 的唯一来源是 `scripts/generate-cap-assets.js`，不要手改。Manifest 已关闭 `allowBackup` / `usesCleartextTraffic`，并通过 `dataExtractionRules` 排除 `app_webview`。
- **CI**：`.github/workflows/ci.yml` 的 `check` job 跑 `npm run check`、`npm run build`、`npm run build:cf`；`e2e` job（needs check）安装 Chromium 后跑 `npm run test:e2e` 并在失败时上传 Playwright trace。`.github/workflows/android-apk.yml` 在 cap sync 前执行 `npm run cap:assets`，并用 `git diff --exit-code -- cap-www/index.html` 防止离线页漂移。

## 环境变量

只列出当前代码会读取或有约定的变量。**公开部署禁止设置 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_PROXY_URL` 服务端回落值**，否则等于把额度开放给所有人。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `GEN_TIMEOUT_MS` | 55000 | 普通生成整体预算；再与平台上限取小（Vercel 50s / Workers 90s） |
| `BANANA_TIMEOUT_MS` | 55000 | Banana 生成整体预算 |
| `OPT_TOTAL_BUDGET_MS` | 50000 | 提示词优化总预算 |
| `OPT_TIMEOUT_MS` | 45000 | 单次优化请求超时 |
| `OPT_MODEL` | 空 | 提示词优化默认模型（请求未指定时） |
| `HTTP_GET_TIMEOUT_MS` | 30000 | models / task 轮询 GET 超时 |
| `HTTP_CONNECT_TIMEOUT_MS` | 目前不读取 | 旧名保留；新传输层 undici connect timeout 当前硬编码 30s（`lib/server/http.ts`） |
| `GEN_MAX_BODY_MB` | 4 | generate 请求体上限（MB） |
| `OPT_MAX_BODY_MB` | 1 | optimize 请求体上限（MB） |
| `RELAY_TIMEOUT_MS` | 30000 | 中继日志 / 余额查询超时 |
| `TASK_CONTENT_MAX_BYTES` | 16 MiB | 任务内容与 banana 原生 JSON 响应最大字节数（4K 多图响应更大，可设 100–200MB） |
| `NEXT_PUBLIC_REF_COMPRESS_THRESHOLD_KB` | 512 | 参考图自动压缩阈值（前端构建期） |
| `NEXT_PUBLIC_REF_COMPRESS_MAX_EDGE` | 1024 | 参考图压缩最长边（前端构建期） |
| `NEXT_PUBLIC_ORIGINAL_MAX_MB` | 4 | 原图上传上限（前端构建期） |
| `NEXT_PUBLIC_TOTAL_WAIT_MS` | 300000 | 客户端单任务总等待上限（前端构建期）；长任务本地调试可调大，如 900000 |
| `OPENAI_API_KEY` | 空 | 服务端回落 key；公开部署不要设 |
| `OPENAI_BASE_URL` | 内置默认 | 服务端回落上游 Base URL |
| `OPENAI_PROXY_URL` | 空 | 服务端回落上游代理 |
| `SSRF_ALLOW_LOOPBACK` | dev 默认开 / prod 默认关 | 仅本地开发放行 localhost、127/8、::1；自托管生产须显式 `=1`，Vercel / Workers 强制关闭。169.254/16、云元数据始终拒绝 |

## 安全边界与已知风险

本项目是 **BYO（Bring Your Own Key）开放中继**：API 基址由浏览器请求头提供，服务端没有鉴权、没有限流。公开部署前请自行加访问控制；不要反向代理成任何人都能用的免费生成入口。

- **禁止**用 middleware Basic Auth 保护：Android WebView 不保留 401 响应里的凭据，会导致原生壳无法使用。要加访问控制请用 WebView 可正常工作的方案。
- `POST /api/banana/probe`（banana-probe）**未鉴权**且会消耗上游额度 / credit；公开部署必须自己限制访问或关闭。
- 绝不要在 Vercel / CF 公开环境里设置 `OPENAI_API_KEY`；用户 Key 只存在浏览器 localStorage，经 `x-api-key` 头传，服务端不落盘。图片下载不携带 key。
- SSRF 基线：上游 URL 不能是内网 / 169.254 / 云元数据地址；只有本地开发的 `SSRF_ALLOW_LOOPBACK` 显式放行回环（例如本机 127.0.0.1:7897 代理），代理规则与上游 URL 规则不能合并放宽。
- 服务端只返回稳定 error code，不把原始上游报错或 key 泄漏给客户端；日志只打摘要。
- 生成结果不缓存；防重复提交靠批次 in-flight 抢占。余额 / 日志查询不得改为轮询定时器。

## 文档

- `docs/RUNBOOK.md`：运行、部署、回滚、真实上游冒烟与已知上游限制（mask、透明背景等）。
- `docs/superpowers/specs/2026-12-15-zero-based-redesign-design.md`：当前设计规范。
- `docs/superpowers/plans/2026-12-15-zero-based-redesign.md`：实施计划。
- `docs/archive/2026-12-15-pre-redesign/`：改版前文档、旧 plans / specs、旧架构图；仅供追溯，不代表当前架构。
