<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# AI Image Gen（智能生图）项目指南

个人 AI 生图工具（BYO Key），Next.js 16 App Router + React 19 + TypeScript strict；Web 部署 Vercel / Cloudflare Workers，并有 Capacitor Android 壳。修改前先读 `README.md` 与当前 spec / plan。

## 常用命令

```bash
npm run dev        # 本地开发
npm run check      # lint && typecheck && test:coverage && loc:gate
npm run lint       # eslint（flat config）
npm run typecheck  # tsc --noEmit
npm run test       # vitest run（tests/**）
npm run loc:gate   # 行数预算门禁，不能放宽预算
npm run build / build:cf / deploy:cf
npm run cap:assets # 生成图标并重写 cap-www/index.html，之后 npx cap sync android
```

## 架构边界（2026-12-15 zero-based）

- `app/api/[[...path]]/route.ts` 是唯一的 API 适配器；它调用 `lib/server/app.ts` 的 `handleApi(request, path, deps)`，由它统一分发和错误信封。不要在 app 下新增零散 route handler。
- `lib/server/*`：Node 侧准 handler 与基础设施（generate / optimize / models / task / probe / relay / guard / env / http / upstream）。不依赖 React。
- `lib/core/*`：纯规则、schema、契约与错误；不得做环境 / 网络 I/O。
- `lib/client/*`：浏览器状态、IndexedDB、生成引擎、图片 / 蒙版 / SVG 处理、运行时；`lib/client/db.ts` 是 IndexedDB v5，并保留 v4 迁移。
- `components/{app,input,results,overlays,controls,history,settings,probe,ui}` 各归其位；不要再把组件放回 `components/` 根目录，也不要在 `lib/` 根目录放旧实现。
- 服务端无状态、不存用户数据。Key / Base URL / 代理只放浏览器 localStorage，经 `x-api-key` / `x-base-url` / `x-proxy-url` 头透传；图片下载不带 key。
- 未经过 `lib/server/guard` 的 SSRF 校验不得直接 fetch 用户给的上游地址；`SSRF_ALLOW_LOOPBACK` 只对本地开发和回环宽限，169.254 / 云元数据始终拒绝，不得与上游规则合并。
- 错误路由只返回稳定 code；不要直接把上游原始错误文本回给客户端。

## 安全红线

- 这是 BYO **开放中继**（BYO Key）：公开部署没有鉴权 / 限流，别把它当成安全的多用户服务。给 Web 加访问控制不要用 middleware Basic Auth（Android WebView 遇 401 不出认证框）。
- `/api/banana/probe`（banana-probe）**未鉴权**且会花上游 credit，公开环境必须限制。
- 公共环境绝不要设 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_PROXY_URL` 回落，否则变成替陌生人付费。
- `OPENAI_API_KEY`、`BANANA_TIMEOUT_MS`、`GEN_TIMEOUT_MS` 等环境变量表见 `README.md`；默认值不要在文档之外再抄一份。
- 不在 IndexedDB 以外存历史；不把 key 写日志；不新增服务端存储。

## 已知坑（改相关代码先读）

- **Turbopack dev 路由表可能失效**：切分支 / 大量改文件后个别 API 404，`.next/dev/logs` 里没有该 route 的编译记录；先 `touch` 对应 route（这里是 catch-all route）或重启 dev / 删 `.next`，别误判代码坏。生产 build 正常就说明是这个。
- **Workers 运行时检测**：用 `navigator.userAgent === "Cloudflare-Workers"`（在 `lib/server/env.ts`），不要用不存在的 `WorkerGlobalScope`。检测错误会让 Worker 误走 undici 路径。
- **中文 multipart 必须 charset**：上游 `/images/edits` 用 FormData 时中文提示词会乱码，必须用手写 multipart（文字部件 `text/plain; charset=utf-8`），不要退回 undici FormData。
- **GIF 需要两段服务端指令**：前缀「生成无缝循环的GIF动图：」+ 尾部「画面包含持续的循环动态动作，帧与帧之间连续变化」；缺尾部会静默回静图。GIF 统一送 1024x1024；不要给提示词加时长 / 帧率字样；只让 `supportsAnimation` 模型选 GIF。
- **多参考图图例**：按界面顺序上传，文件名带 `image_${图N}.png`，客户端把编号清单放进 `refLabels`，路由前缀写明「第1张=图1…」；长度校验只看用户原文。
- **不要加生成结果缓存**：重复提交靠批次 in-flight 抢占；是否调用余额 / 日志接口不得改成定时轮询（碰全局「不开机械循环」红线）。
- **scripts 是 CommonJS**：`scripts/**` 用 `require()`（eslint 已豁免），不要改成 ESM。`scripts/generate-cap-assets.js` 是 `cap-www/index.html` 的唯一来源，跑 `npm run cap:assets` 后 `git diff` 不应有漂移。
- 共享行数预算：`npm run loc:gate` 是 CI 门禁。不要为了过线删功能 / 缩测试 / 改 `tools/loc.mjs` 预算。
- 测试是源代码：`tests/**` 不得 gitignore；提交前跑 `npm run test` / `npm run check`。

## 文档

- 当前 spec：`docs/superpowers/specs/2026-12-15-zero-based-redesign-design.md`；plan：`docs/superpowers/plans/2026-12-15-zero-based-redesign.md`。
- 运行 / 部署 / 回滚 / 真实上游冒烟：`docs/RUNBOOK.md`。
- 2026-12-15 改版前的旧文档归档：`docs/archive/2026-12-15-pre-redesign/`（含 archify 旧架构图，仅追溯）。
