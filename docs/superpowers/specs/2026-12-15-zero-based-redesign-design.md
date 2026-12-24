# AI Image Gen 零基重设计 Spec

- 日期：2026-12-15
- 状态：已实现并上线（2026-12-24 阶段性收口）；有用户签核的豁免与残余项，最终事实见 `docs/reports/acceptance-2026-12-15.md`
- 基线：仓库 `dev` 分支 `2d02c80` + 当前未提交的香蕉模式/查看器改动（工作树 12 个已改文件 + 香蕉/局部重绘等未跟踪源码）。所有基线数字都来自该工作树，而不是 HEAD。
- 关联计划：`docs/superpowers/plans/2026-12-15-zero-based-redesign.md`
- 2026-12-23 入口变更：生产入口为 IP 直连 HTTPS `https://117.72.16.110:8443`；本文涉及旧域名 `ineedjz.us.ci` 的句子均为历史目标，已由当前 IP HTTPS 入口取代（见 RUNBOOK / acceptance）。

> 本 Spec 是“抛开时间与资源限制、重新设计整套项目”的完整设计契约。实现必须按本 Spec + TDD 计划推进；任何与硬不变量的偏离都需要先改 Spec 并经用户确认。

## 1. 目标、冲突与可验收结果

用户四项诉求（m00001）：
1. 性能提升 100 倍；
2. 代码砍掉 90%，所有功能保留不变；
3. 找出全部潜在 Bug 并提前修复；
4. 抛开时间/资源限制，重新设计整套项目，以顶级工程师标准打磨到极致。

### 1.1 先把三个不可能同时成立的约束说清楚

**（A）100 倍性能提升的边界。** 用户感知的生成时间由上游模型推理（实测 10–60s）、外网传输和 Vercel/Cloudflare 冷启动决定，应用本身无法把这部分变成 1/100。本 Spec 把“100 倍”定义为**应用自有开销**，并把生效范围逐项写死为可测量的 SLO（见 §7）：
- 100× 目标路径：历史抽屉打开/翻页、键入时主线程工作、结果区增删、遮罩绘制、SVG 图层切换、提交前参考图处理、服务端单请求自有开销、历史上传/读取字节数；
- 绝对值 SLO 路径：已经低于 16ms/50ms 的交互不再比比值，改守 p95 预算；
- 明确排除：模型生成墙钟时间、上游首字节、用户网络 RTT、首次加载的浏览器/框架基线。
最终用基线脚本在同一台机器、同一夹具上测量并留存 JSON，不接受“体感更快”作为验收。

**（B）90% 代码削减与“功能保留不变”直接冲突。** 基线最初估算为非空非注释代码 11,319 行（§2；2026-12-15 工具实测修正为 **11,769 行 / 88 文件**，见 §8.1）。砍 90% 意味着约 1,132 行要承载：10 个 API、标准+香蕉两条生成管线、4 档清晰度/画幅/格式、并发任务/对比/恢复、配置与多节点、余额/日志、IndexedDB 历史、SVG 图层查看器、4K 重绘/局部重绘、Android/Capacitor、PWA、可访问性、以及本 Spec 要求的测试接线。顶级工程师可以压掉的是重复、死代码、手写基础设施与无效抽象，**不是产品功能**。本 Spec 建议的硬目标是：
  - **产品运行时代码 ≤ 3,200 行**（较基线削减 ≥ 71.7%），拉伸目标 ≤ 2,800 行（削减 ≥ 75.3%）；
  - 计数规则与基线一致：只算 `app/`、`components/`、`hooks/`、`lib/` 下 `.ts/.tsx` 的非空非注释行，不含测试、脚本、CSS、配置、生成图标与 `docs/`；
  - 若用户在评审时坚持“必须 ≥90%”，则必须显式同意裁剪功能范围（候选：去掉香蕉模式高级能力/诊断页/局部重绘，或把界面收敛为单页命令式 UI）。本计划默认不裁剪任何用户功能；**3,200 行这一目标需要用户签核**。
  - **2026-12-23 用户签核（S1）**：放宽 LOC 预算至实际规模——按 `f249dad`（含 review-runtime 修复的 +64 行）刷新为总量 19,555 行（app 133 / components 6,480 / hooks 100（当前 0）/ core 1,456 / server 3,664 / client 7,703 / libOther 119 / lib 小计 12,942，单文件上限 1,775）；`tools/loc.mjs` 已按实测值固定，作为后续防增长门禁。原始 90% 削减与 ≤3,200 行目标不再作为发布阻塞条件。

**（C）“全部潜在 Bug”的边界。** 我们能把审计发现的每一个缺陷登记、给出复现条件、修复和回归测试，并用类型/契约/CI 防止同类回归；不能证明“宇宙中不存在 Bug”。Bug Register（§6）是验收清单：任何未关闭条目都不算完成，新发现必须补登记。

### 1.2 硬验收门槛（Definition of Done 摘要，详见 §13）
- F 矩阵（§5）所有行有自动化测试或受控手工验收证据；
- B 登记表（§6）所有条目有回归测试并关闭；
- 性能 SLO（§7）全部达标，基准 JSON 与报告入库；
- `npm run check`（lint + typecheck + unit + integration）与 `npm run test:e2e` 全绿，CI 运行；
- 产品代码计数达到 §8 门槛，快照入库；
- 无 P0/P1 已知缺陷，README/AGENTS/离线页与实现一致。

## 2. 基线

### 2.1 代码量（2026-12-15，非空非注释行）

| 区域 | 文件 | code 行 | 物理行 | 最大文件 |
|---|---:|---:|---:|---|
| app | 14 | 2,424 | 2,971 | page.tsx 481；generate/route.ts 389；banana/probe route 304；banana-probe page 291 |
| components | 19 | 4,074 | 4,742 | UnifiedInputCard.tsx 1,025；SettingsDialog 609；ImageViewer 457；RegionRepaintDialog 320；RelayLogDialog 316 |
| hooks | 9 | 1,867 | 2,457 | useImageGeneration.ts 1,353 |
| lib | 39 | 2,954 | 4,343 | api-config-context 313；db.ts 304 |
| **合计** | **81** | **11,319** | **14,513** | |

另有 `components/ui` 7 个生成原语 455 code 行（已含在 components 中）、全局 CSS 634 code 行、`scripts/` 与 `android/`、约 99MB 未跟踪资产、4.16MB 被跟踪 APK。

### 2.2 运行时形态

- Next.js 16.2.12 App Router + React 19.2.4 + TS 5.9 strict + Tailwind v4；无测试运行器、无 Web CI（仅手动 Android 构建）。
- 部署：Vercel（hkg1，API maxDuration 60s）、Cloudflare Workers（OpenNext，边缘约 100s，同步超时设 95s）、自托管、Capacitor Android（WebView，minSdk 24/target 36）。
- 服务端无状态：所有凭据经请求头透传；IndexedDB 存历史/in-flight；localStorage 存配置/能力记忆。

### 2.3 审计确认的根因（不是症状清单）

1. **表单即存储**：`GenerateResult` 同时携带 `b64_json` 与 Blob URL；历史整条 base64 读入内存；每次输入/每次轮询触发整页重渲染；所有层（上游结果、IndexedDB、UI 列表、历史抽屉）都为“全量 base64”设计，这是历史卡死、内存爆炸和 90% 性能问题的共同根因。
2. **编排状态散落三处**：`useImageGeneration` 内的 refs/state、IndexedDB 快照、组件局部 busy ref 各自维护任务生命周期；导致 in-flight 提前释放、恢复竞态、非原子快照更新、跨标签重复扣费。
3. **客户端直接拼上游 URL/参数/密钥**：多处 `headers` 对象、`buildApiHeaders`、重复的 `/api/models` 探测、直接下载上游 `image_url`（可能带出 API Key）；错误路径靠各处 `instanceof` 与字符串判断。
4. **服务端 10 个路由各写一套解析/限额/错误/超时/中止**：chunked 体积绕过、NDJSON 心跳泄漏、超时超出平台上限、ProxyAgent 每请求新建不关闭、10 个错误细节格式漂移。
5. **手写基础组件替代成熟原语**：Dialogs/Listbox/Select/Slider 自己写键盘与焦点，系统性缺少可访问性与 Android 返回键处理；UI 组件 4,074 行中相当比例是重复的交互补丁。
6. **无测试/无基准/无 CI**：三个检查脚本中两个已失效，`.gitignore` 还隐藏 `test-*.js`；性能与 Bug 只能靠用户触发。

## 3. 必须保留的产品硬不变量

以下每条都可能被实现“优化”误伤，必须在测试中显式断言：

1. **无状态服务端**：服务端不存储任何用户数据；Key/BaseURL/代理只来自请求头或部署环境变量。Key 与 BaseURL 同源：有 `x-api-key` 时只信同请求的 `x-base-url`/`x-proxy-url`；无请求头 Key 时只用 `OPENAI_API_KEY`/`OPENAI_BASE_URL`/`OPENAI_PROXY_URL`，忽略客户端 base/proxy。禁止公开部署配 `OPENAI_API_KEY`。
2. **不缓存生成结果**。`prompt_cache` 永不再接回；防重复提交只靠原子 in-flight 抢占。禁止增加定时余额/日志/任务轮询（余额只在挂载/切节点/点击/生成完成刷新）。
3. **错误码契约**：API 只返回稳定 `ErrorCode`；中文文案与 HTTP 状态只在 `lib/core/errors.ts` 映射；新增错误只加一行，UI 不写分支文案。
4. **multipart 文本部件必须带 charset=utf-8**（中文提示词在 NewAPI 系中转会被 latin-1 吞掉）。不得退回 undici `FormData` 发 `/images/edits`。参考图按界面顺序上传，≥2 张必须附「第N张=图N」图例 + 主体声明；提示词长度校验只算用户原文。
5. **GIF**：服务端注入前缀「生成无缝循环的GIF动图：」+ 尾部「，画面包含持续的循环动态动作，帧与帧之间连续变化」，禁止提循环时长/帧率；统一送 1024x1024；UI 仅保留实测可靠模型（2.6 flare/sunburst，2.7+ 全系）。
6. **SVG**：仅纯文生图（禁止参考图、upscale、repaint）；`output_format:"svg"`；mime 必须嗅探为 `image/svg+xml`；画幅可选；香蕉 SVG 图层固定 1K、关透明。
7. **香蕉模式**：`Nano Banana 3`（full tier）才有透明/4K 重绘/SVG 图层/局部重绘；原生 `generateContent`；n 恒 1；4K 重绘=原图参考+固定提示词+quality 4k+size auto+transparent false；局部重绘=原图+mask+quality 按长边 ≥3000→4k/≥1900→2k/否则 1k（无尺寸按图解码尺寸）；无 taskId、无轮询、无恢复的同步 NDJSON 流；其余香蕉模型只做基础生图。
8. **多节点与路由**：激活节点 vs 实际路由节点是两回事。选中模型不在激活节点时自动改派到有该模型的节点（优先级顺序），失败只提示可用渠道、不自动重试；状态行显示实际节点并带“自动路由”；结果卡/日志/余额/重开任务按结果自己的 `nodeId` 或快照节点查凭据，不读激活节点。
9. **每张图日志/余额**：日志用系统访问令牌（`ApiProfile.accessToken`）查 `/api/log/self`，精确按请求 ID 匹配；未匹配时 `matchedBy:"latest"` 必须警告；请求 ID 来自提交那一次响应头 `X-Oneapi-Request-Id`，不能用轮询请求的；`other` 兼容对象/JSON 字符串。余额查询用同一令牌；无令牌不渲染；`quota` 缺失返回 null 而非 0。
10. **历史与 in-flight**：标准 100 条、香蕉 20 条；配额错误先删最旧 20% 重试一次，非配额必须抛 `HISTORY_WRITE_FAILED` 并 toast；写失败不得改回静默。任务终态前不得释放 claim；超时只是可“继续等待”的非终态；恢复只按 taskId 续查、绝不重发 POST；headers 用节点快照、createdAt 用快照时间；恢复幂等；upscale/repaint 也必须抢占与持久化。
11. **参考图**：支持拖拽/粘贴/@提及；压缩档 auto（>512KB 且 ≤1024px JPEG q0.85）、hd（>2MB → ≤2048px JPEG q0.9）、original（不压缩，单文件 ≤4MB，压缩后未变小也回原图；超限明确报错）；最多 8 张；Android HEIC 标错必须解码校验；删除参考图重编号并同步提示词 `@图N`。
12. **尺寸/画质**：`lib/core/rules.ts` 的尺寸表是唯一来源；1k/2k/4k 映射与 `QUALITY_MAP` 保持（含 SVG/GIF 特殊规则）；GIF 尺寸 1024x1024，显示的实际尺寸不能让能力记忆误判 degraded；节点×清晰度能力记忆 7 天 TTL、单调推断必须带 `inferred` 且 UI 与实测分开文案。
13. **节点异步能力**：async/sync 记忆 7 天 TTL；同步节点带 `asyncMode=skip`；同步回退必须是 NDJSON 流（10s 心跳）且在 Vercel 55s / Workers 95s 平台预算内；客户端断开必须中止上游、清心跳。
14. **优化提示词**：独立配置（`image-gen-optimize-config`）留空才回落当前生图节点；服务端候选模型探测顺序与失败分类保持（400/404/422 换模型、401/403 立即报错、连接瞬时错误重试一次、总预算 50s）；客户端失败保留原文 + 可撤销；只有文本框仍等于请求文本才替换；无定时轮询。
15. **SSRF**：上游与下载 URL 走统一守卫；代理单独放宽但仅允许显式启用的回环代理；禁止 169.254/16 等元数据与私网；重定向逐跳重新校验，绝不跨源转发 Authorization/x-api-key/x-goog-api-key；绝不以 `x-api-key` 下载上游返回的任意 `image_url`。
16. **平台预算**：Vercel 请求体 ≤4.5MB、API maxDuration 60s；所有可能长于 50s Node / 90s Workers 的路径必须拆成客户端轮询或提前失败；`GEN_TIMEOUT_MS`/`BANANA_TIMEOUT_MS` 可调但受平台上限硬裁剪。
17. **Android/Capacitor**：返回键按“最上层弹层→查看器→历史→退出”；系统返回只注册一次监听；保存到相册仅 Capacitor 且通过官方 media 插件（albumIdentifier）；离线页重试域名正确，不引用已废弃域名。
18. **PWA/主题**：manifest、theme-color、安全区、`lang="zh-CN"` 保留；主题在首帧前应用（无 FOUC）；toast 主题与页面一致。不引入 Service Worker 离线缓存（非现有功能）。
19. **兼容性**：保留现有 API 路径与主要请求/响应字段（新增可选字段可以）；保留 localStorage/IndexedDB 旧数据并自动迁移；保留环境变量名及默认值（若默认值改变，必须在 §12 明确并经用户签核）。
20. **不碰用户资产**：`.cf-browser-profile`（含登录态）、design-demos 等未跟踪资产、`.env` 内容不删除、不提交、不输出密钥。

## 4. 目标架构

### 4.1 模块图

```
app/
  layout.tsx  page.tsx  error.tsx  globals.css  banana-probe/page.tsx
  api/[[...path]]/route.ts ──▶ lib/server/app.ts (唯一 HTTP 入口)
lib/core/            纯函数，客户端/服务端/测试共用，无 IO
  errors.ts           ErrorCode、ERROR_STATUS、文案、信封解析
  rules.ts            尺寸表、模型分类、GIF/SVG/香蕉能力、轮询节奏、extOf、pixelSizeFor
  schema.ts           zod 唯一运行时 schema（API/配置/历史/in-flight/响应）
  prompts.ts          参考图图例、GIF 包装、优化提示词、4K 重绘/蒙版/品牌注入
  banana.ts           原生 generateContent URL/payload/响应/错误抽取
lib/server/            只用 Web Request/Response + 注入的 HttpClient（可测）
  guard.ts            SSRF 词法 + DNS + 重定向校验，代理策略，部署环境检测
  http.ts             createHttpClient：Node undici 连接池/代理缓存、Workers fetch、限流读取、超时/中止、multipart
  upstream.ts         resolveUpstream、joinUrl、模型探测、任务提交/轮询、内容下载、请求 ID
  generate.ts         标准 async/sync-NDJSON + 香蕉原生 NDJSON + 统一的失败/中止/心跳
  optimize.ts models.ts relay.ts probe.ts
  app.ts              路由表、流式限额读体、zod 校验、ErrorEnvelope、旧端点兼容适配
lib/client/
  db.ts               新库 image-gen-db-v5：history(meta)+images+thumbs+in_flight+meta、原子租约、旧库迁移、配额
  storage.ts          localStorage schema 校验/旧键迁移/跨标签同步
  state.ts            Zustand store：config/settings/tasks/results/ui（selector 细粒度订阅）
  engine.ts           任务编排：claim→submit→(poll|stream)→download→persist→release、恢复、继续等待、对比、重绘
  images.ts           Blob/base64、缩略图、尺寸、alpha、参考图压缩、蒙版渲染、对象 URL 注册表
  svg.ts              SVG 一次性解析、图层模型、安全序列化、缓存
  relay.ts            日志/余额归一化与格式化（从服务端只管取数，纯逻辑共享）
hooks/                 仅保留真正跨组件复用的少量 hooks（防抖、提示词优化、返回键订阅等）
components/            展示与交互；Dialog/Tabs/Switch/Select/Listbox 基于 @base-ui/react 原语
```

依赖策略：新增 `zod`（唯一 schema 库）、`zustand`（客户端状态）、`@tanstack/react-virtual`（历史/长列表）、`@playwright/test`（E2E）、`vitest` + `happy-dom` + `fake-indexeddb` + `@testing-library/react`（测试）。移除 `next-themes`（基本死依赖）、`shadcn` CLI 运行时依赖（生成的原语保留或替换后删除）；不引入 UI 框架/状态框架之外的网络库；`undici` 保留（Node HTTP 连接池/代理）；`@base-ui/react` 保留作为无障碍交互原语。保留 `package.json` 的 `overrides.sharp` 与锁文件一致更新。

### 4.2 服务端架构

#### 4.2.1 单一入口与错误契约
- 所有 API 路径由 `app/api/[[...path]]/route.ts` 捕获并调用 `handleApi(request, path, deps): Promise<Response>`（`deps` 是 env、now、http client、lookup 的可注入集合，测试零网络）。
- handler 抛出的 `ApiError(code, details?)` 由入口统一转成 `{ error: { code, message, details, status } }`；细节字符串统一截到 300 字；绝不返回原始异常或非 JSON 500。未识别异常→`UNKNOWN`（服务端只记录去掉凭据的摘要日志）。
- 响应 schema：
  - 异步提交 `{ task_id, status:"PENDING", request_id? }`；
  - 任务轮询 `{ task_id, status:"PENDING"|"SUCCESS"|"FAILED", image_url:string|null, fail_reason:string|null, request_id? }`；
  - 模型 `{ models: Array<{ id, name, supportedSizes? }>, source:"upstream" }`；
  - 优化 `{ prompt, model }`；验证 key `{ ok:true, message:"API Key 验证通过" }`；日志 `{ log: RelayLogResult }` 形状不变；余额不变；probe 保持每步结果字段（`b64` 字段保留以兼容）；legacy `/api/banana/generate` 保持 NDJSON 帧（成功 `{type:"result",images:[{b64_json,mime}],request_id?}`、失败 `{type:"error",status,error:{code,message,details?,status}}`）。
- **状态码/错误码表**保持现有 `ErrorCode` 列表与 `ERROR_STATUS`（把 `lib/error-messages.ts` 原样迁移到 `lib/core/errors.ts`）；新增 `CLIENT_INTERRUPTED`（500）用于恢复时无法确认的上游提交。`/api/relay-log`、`/api/relay-balance` 的网络错误改用各自域错误（不再返回 `GEN_UPSTREAM_NETWORK`）；香蕉超时用 `TASK_TIMEOUT`（504），网络错误用 `GEN_UPSTREAM_NETWORK`（502）。
- 所有 JSON body 走 zod（`unknown` → `safeParse`）；`null`/数组/错类型→`REQ_BAD_FORMAT`；上传/JSON 请求体一律先走 `readBodyLimited(request, maxBytes)`（流式累计，不信任 `Content-Length`，超限立刻 413；multipart 解析用限流后的字节重建 Request，或手写流式 multipart，不允许整包无上限缓冲）。
- `/api/models` 不再用 200 fallback 掩盖错误：无可用凭据/SSRF/上游失败返回契约错误；客户端保留原兜底行为（图像模型 `gpt-image-2`，聊天无兜底并显示错误可重试）；关键词补 `imagen`。

#### 4.2.2 路由表（路径兼容）

| 方法与路径 | 请求 | 行为摘要 |
|---|---|---|
| `POST /api/generate` | multipart：`meta` JSON + 按顺序的 `image` 文件部件 + 可选 `mask` | 标准/香蕉统一生成。`meta`：`{mode, prompt, model, size, quality, outputFormat, banana?:{transparent,svgLayer,brandColor?,brandFont?}, refLabels:number[], primaryRef:number|null, asyncMode?:"auto"|"skip"}`。标准模式按节点能力走 async 提交（JSON）或同步 NDJSON；404/405/`skip`/同步节点回落同步（同一请求总时长受平台预算约束）。香蕉模式永远原生同步 NDJSON。SVG+参考图、GIF 限制、蒙版仅 banana、prompt>2000、参考图>8 在服务端再校验。 |
| `POST /api/banana/generate` | 旧 JSON `{model,prompt,size?,quality?,transparent?,task?,images?,mask?}` | 兼容别名：服务端忽略客户端 `promptLength`（只按实际 prompt 算），用同一香蕉管线；输出旧/新一致的 NDJSON 帧。 |
| `POST /api/optimize` | JSON `{prompt, model?, size?, hasReference?, avoid?}` | 50s 总预算；模型选择、连接错误重试一次、400/404/422 换模型、401/403 立即失败等语义完全保留；`avoid` 只按固定模板进入系统上下文，拒绝超长。 |
| `GET /api/task/:taskId` | 透传头（key/base/proxy） | 显式状态归一：PENDING/IN_PROGRESS/PROCESSING/QUEUE/QUEUED→PENDING；SUCCESS/COMPLETED→SUCCESS；FAILURE/FAILED/CANCELLED/CANCELED/EXPIRED→FAILED；未知→`TASK_BAD_RESPONSE`（不再永久 PENDING）。`image_url` 固定为自家 `/api/task/:id/content`。 |
| `GET /api/task/:taskId/content` | 透传头；可选 `index` | 以上游 URL 取图；不缓冲整图，流式转发；先嗅探前 512B 设定 `Content-Type`（防伪造），`X-Content-Type-Options: nosniff`，私人缓存；超最大图片字节中止；不把任务凭据发往别的主机。 |
| `GET /api/models?type=image\|chat` | 透传头 | 一次上游 `/models`；图像关键词含 `imagen`；chat 过滤文本模型；成功 `source:"upstream"`；任何失败走错误信封。 |
| `POST /api/test-key` | 透传头 | header key 必须 trim；不回落 env；`/models` 2xx+JSON 才通过；细节统一截断。 |
| `POST /api/banana/probe` | JSON `{step, model?}` + 透传头 | 5 步（models/image/transparent/chat/gemini）语义/提示词/返回字段保持；修 SSRF（url 下载）、Gemini 模型路径逐段编码、每步 55s 且总受平台预算；无鉴权保持文档披露。 |
| `GET /api/relay-log` | `requestIds`（逗号分隔）+ `since` + `x-base-url`/`x-access-token`/`x-proxy-url` | 令牌缺失先于 URL 校验；网络/解析/业务错误分别用 LOG_* 码；`matchedBy` 语义保留；与 currency 请求并行。 |
| `GET /api/relay-balance` | 同上（令牌头） | 额度 + `/api/status` 并行；`quota` 缺失返回 null；currency 失败始终带 `approximate:true`（包括 200 空体/坏体）；域名错误用 BALANCE_*。 |


#### 4.2.3 出站安全与 HTTP 客户端

**URL 校验（`lib/server/guard.ts`）**
- 输入统一先 `new URL()` 词法检查：仅 `http:`/`https:`；拒绝带 userinfo 的 URL、任何空白/控制字符/反斜杠、非唯一 host；host 小写、去尾点。
- 禁止主机名：`localhost`、`*.localhost`、`*.local`、`*.internal`、`metadata.google.internal`、空主机；任何看起来像 IP 但 `net.isIP` 不识别的写法（十进制/八进制/十六进制 IPv4）按非法拒绝，不交给 DNS 猜。
- 禁止 IP 段：`0.0.0.0/8`、`10/8`、`100.64/10`、`127/8`、`169.254/16`、`172.16/12`、`192.0.0/24`、`192.0.2/24`、`192.168/16`、`198.18/15`、`198.51.100/24`、`203.0.113/24`、`224/4`、`240/4`、`255.255.255.255`；IPv6 的 `::`、`::1`、`fc00::/7`、`fe80::/10`、`ff00::/8`、IPv4-mapped/4to6（`::ffff:`/`2002::/16`/`64:ff9b::/96` 等）先解出内嵌 IPv4 再按上表判定。
- 回环例外只通过 `SSRF_ALLOW_LOOPBACK` 显式开启：本地开发（`NODE_ENV==="development"` 且非 Vercel/CF）默认开，自托管生产需显式设为 `1`；Vercel（`process.env.VERCEL`）与 Workers 上该变量被忽略。该例外同时允许 `127/8`/`::1` 与 `localhost`（用于本地代理或本地上游），任何情况下都不允许 169.254/16 与云元数据主机。
- 两类调用方：`upstream`（base URL、图片下载 URL、重定向目标）与 `proxy`（`x-proxy-url`）。两者各自调用同一 `urlRules` 但有独立开关；`proxyUrlError` 不得与 `upstreamUrlError` 合并成一份规则。
- 词法通过后 Node 端必须解析 DNS：`resolve4/resolve6` 的全部地址都要过 IP 规则；空结果失败。`http.request` 的 undici `Agent/ProxyAgent` 连接选项注入 `lookup`，在真正连接时再次校验所选地址（防 DNS rebinding）。Workers 无 DNS API：记录为残余风险（README 安全节明示），仍执行完整词法与重定向校验。
- 重定向：所有出站请求 `redirect:"manual"`，最多跟随 3 跳；每一跳目标重新执行完整 guard；禁止 `https → http` 降级；跨源（scheme/host/port 任一变化）时剥掉 `authorization`、`x-api-key`、`x-goog-api-key`、`cookie` 等凭据头。
- 图片 URL 下载（同步结果 `url`、probe 结果）不携带任何任务 API Key/访问令牌，只带 `accept` 与可选用户代理；校验失败→该结果 `TASK_DOWNLOAD_FAILED`（probe 步骤 `ok:false` 并带错误文本）。
- URL 拼接统一 `upstreamUrl(baseURL, path)`：拒绝 base 带 query/hash/credentials；保留 base 的路径前缀（含 `/v1`），规范单个斜杠；路径段逐段 `encodeURIComponent`；绝不字符串相加。`relayRootOf` 按 URL 解析，只删除末尾精确的 `/v1` 路径段（香蕉原生端点可再删 `/v1beta`），保留站点子路径；查询串不参与。

**HTTP 客户端（`lib/server/http.ts`）**
```ts
export interface HttpRequestInit {
  method: "GET" | "POST"; headers?: Record<string, string>;
  body?: string | Uint8Array;
  proxyUrl?: string; timeoutMs: number; signal?: AbortSignal;
  maxResponseBytes?: number; // 默认 16MB；超限抛 HttpTooLarge
}
export interface HttpResponse { status: number; headers: Record<string, string>; bytes: Uint8Array }
export interface HttpStreamResponse { status: number; headers: Record<string, string>; body: ReadableStream<Uint8Array>; }
export interface HttpClient {
  request(url: string, init: HttpRequestInit): Promise<HttpResponse>;
  stream(url: string, init: Omit<HttpRequestInit, "maxResponseBytes">): Promise<HttpStreamResponse>;
  multipart(url: string, parts: MultipartPart[], init: Omit<HttpRequestInit, "body">): Promise<HttpResponse>;
  close(): Promise<void>;
}
export function createHttpClient(env: Env, deps?: { fetch?: typeof fetch; now?: () => number }): HttpClient;
export interface MultipartPart { name: string; value?: string; filename?: string; contentType?: string; data?: Uint8Array; }
```
- Node/Vercel 分支：懒加载 `undici`；共享一个 `Agent({connect:{timeout:30_000, lookup: guardedLookup}})`；每个 `proxyUrl` 一个 `ProxyAgent`，按 LRU 最多缓存 8 个，淘汰时 `close()`，进程退出/`close()` 时全部关闭；绝不再每请求 new 不关。`dispatcher` 按请求选择。
- Workers 分支：使用全局 `fetch`，`IS_WORKERS` 只用 `navigator.userAgent === "Cloudflare-Workers"` 判定；忽略 `proxyUrl`（设置界面已注明）；不使用 `WorkerGlobalScope`/Process API。
- 读响应：流式 `getReader()` 累计，超过 `maxResponseBytes` 立即取消并报错；JSON 才 `TextDecoder` 解码，二进制保持 `Uint8Array` 不做 utf8 往返。`stream()` 直接把上游 `ReadableStream` 经 `TransformStream` 传回（含取消传播到上游 abort）。
- 超时/中止：每次调用用独立 `AbortController` 合并外部 signal 与 `timeoutMs` 定时器，`finally` 清除定时器并移除监听器；区分 `TIMEOUT`（上游超时）与 `ABORTED`（调用方/客户端断开）。超时时间取 `min(调用值, 调用方剩余预算)`。
- multipart 仍手写编码（禁用 undici `FormData`）：边界随机、字段/文件名转义引号与换行；文本字段默认 `Content-Type: text/plain; charset=utf-8`；文件部件显式 `Content-Type` + `Content-Disposition: form-data; name=...; filename="image_N.png"`；`Uint8Array` 分块写入不重复拼接整包。
- 所有路由从 `request.signal` 与响应流 `cancel()` 得到同一个 abort；上游请求、心跳 interval、定时器都在 `finally` 中清理。

#### 4.2.4 生成管线（标准 + 香蕉）

`lib/server/generate.ts` 暴露：
```ts
export interface GenerateMeta {
  mode: "standard" | "banana"; prompt: string; model: string;
  size: string; quality: "1k" | "2k" | "4k";
  outputFormat: "static" | "gif" | "svg";
  refLabels: number[]; primaryRef: number | null; asyncMode: "auto" | "skip";
  banana?: { transparent?: boolean; svgLayer?: boolean; brandColor?: string; brandFont?: string };
}
export interface GenerateInput { meta: GenerateMeta; images: Array<{ filename: string; mime: string; bytes: Uint8Array }>; mask?: { mime: string; bytes: Uint8Array } }
export type UpstreamCall = (url: string, init: HttpRequestInit) => Promise<HttpResponse>;
export function runStandardGeneration(input: GenerateInput, ctx: GenerationContext): Promise<StandardOutcome>;
export function runBananaGeneration(input: GenerateInput, ctx: GenerationContext): Promise<BananaOutcome>;
}
// GenerationContext: { upstream, http, env, now, signal, onHeartbeat?, emit }
// Outcome: { kind:"async", taskId, requestId? } | { kind:"images", images: Array<{b64_json, mime}>, requestId? }
```
**校验（两条管线共用，顺序固定）**：multipart 解析失败/字段缺失→`REQ_BAD_FORMAT`；`prompt.trim()` 为空→`REQ_MISSING_PROMPT`；用户原文长度（UTF-16 `length`，不含服务端拼接前缀）> 2000 →`REQ_PROMPT_TOO_LONG`；标准模式 `outputFormat==="svg"` 且 images>0 →`REQ_BAD_FORMAT`（“SVG 仅支持纯文生图，不能带参考图”）；参考图 > 8→`REQ_BAD_FORMAT`；单图非 `image/(png|jpeg|webp|gif)` 或空文件→`REQ_BAD_FORMAT`；`mask` 仅在 banana 且恰有 1 张参考图时合法，否则 `REQ_BAD_FORMAT`；`refLabels` 必须为 1..N 的正整数且与图片数一致（不一致时图例不生成，不报错——保留现兼容）；`primaryRef` 必须出现在 `refLabels` 中否则忽略。

**提示词组装（`lib/core/prompts.ts`，服务端唯一实现）**
- 标准图例（≥2 张图且标签数匹配）：`参考图按上传顺序编号：第1张=图{a1}，第2张=图{a2}。提示词中的「图N」即指编号为图N的那张参考图。` 主体规则：`primaryRef` 优先；否则若用户原文中「图N」只提到一个且 N 在 1..图片数，则取它；若主体位置 >0 追加 `本次只需要修改图{n}（第{m}张），其余参考图只作参考，保持原样不要修改。`（与现实现逐字一致）。
- 标准 GIF 包装（仅 `outputFormat==="gif"`）：前缀 `生成无缝循环的GIF动图：`，尾部 `，画面包含持续的循环动态动作，帧与帧之间连续变化`；`refLegend + formatPrompt`；不做任何时长/帧率措辞。
- 香蕉模式：只要 refs≥1 就加 `参考图共{n}张，按顺序编号：第1张=图{a1}，…。提示词里的「图N」指第N张图。\n\n`（保留现香蕉格式）；品牌前缀当主色匹配 `/^#[0-9a-f]{6}$/i`（输出大写）或字体 `trim()` 非空时生成 `品牌规范：{主色 #XXXXXX；字体 X}；所有元素与文字必须严格遵循该规范。\n\n`；有 mask 时再在提示词正文前加 `只修改蒙版白色区域覆盖的部分；蒙版黑色区域必须与原图完全一致。`。**长度校验只看用户原文**；`/api/banana/generate` 旧 JSON 的 `promptLength` 字段被忽略。
- SVG 图层模式强制 `imageSize:"1K"`、不透明、`task:"SVG_LAYERING"`；GIF 强制 `size` 送 1024x1024；其余尺寸用 `upstreamSizeFor(size,quality,outputFormat)`（1K/2K/4K 三表见 `lib/core/rules.ts` 原样迁移：1K `1:1 1024x1024`、`16:9 2048x1152`、`9:16 1152x2048`、`4:3 2048x1536`、`3:4 1536x2048`、`3:2 1536x1024`、`2:3 1024x1536`、`21:9 2048x878`、`3:1 2048x683`；2K `1:1 2048x2048`、`16:9 2560x1440`、`9:16 1440x2560`、`4:3 2560x1920`、`3:4 1920x2560`、`3:2 2544x1696`、`2:3 1696x2544`、`21:9 2520x1080`、`3:1 2520x840`；4K `1:1 3072x3072`、`16:9 3840x2160`、`9:16 2160x3840`、`4:3 3840x2880`、`3:4 2880x3840`、`3:2 3840x2560`、`2:3 2560x3840`、`21:9 3840x1646`、`3:1 3840x1280`；`auto→auto`；quality 映射 1k→low、2k→medium、4k→high）。

**标准链路**
1. 预算：`startedAt = now()`；`budget = min(configuredTimeout(GEN_TIMEOUT_MS || 55_000), platformCap)`，`platformCap`：Vercel 50_000、Workers 90_000、自托管不设平台 cap。所有上游调用共享 `startedAt + budget` 截止时间。
2. 先试异步（`asyncMode !== "skip"`）：图生图 POST `{base}/images/generations/async` 手写 multipart（字段 `model`、`prompt`（charset utf-8，组装后的 upstream prompt）、`size`、`quality`、`response_format:"url"`、SVG 时 `output_format:"svg"`、按顺序文件 `image_N.png`）；文生图 POST 同前缀 JSON `{model,prompt,size,quality,response_format:"url", ...(svg?{output_format:"svg"})}`。响应 2xx 解析 task_id（`data.task_id || task_id`）与请求 ID 头（`X-Oneapi-Request-Id` 等，`relayRequestIdFromHeaders`），返回 `{task_id,status:"PENDING",request_id?}`；404/405 或无 task_id 且无 images 时若可回落同步则回落（404/405 一定回落；其他 2xx 既无 task 也无图→`GEN_UPSTREAM_NO_TASK_ID`）。
3. 同步（`skip`、同步型节点或异步 404/405 回落）：复用已组装的上游请求体字节（仅把路径从 `/async` 换成 `/generations` 或 `/edits`），不重读客户端上传。文生图 JSON（**必须带 quality**）；图生图 multipart `/images/edits`（带 quality、size、SVG `output_format`、按序 images）。响应 2xx 取 `data[0].b64_json`；否则取 `data[0].url`，经 guard 校验后由服务端无凭据下载（不转发任务 Key），sniff MIME 后转 base64；下载失败/非 2xx→`TASK_DOWNLOAD_FAILED`；`url` 未通过 guard→`GEN_UPSTREAM_BAD_RESPONSE`（detail 不泄露内部信息）。2xx 无图→`GEN_UPSTREAM_NO_TASK_ID`。`sniffImageMime(bytes)` 判定真实 MIME（SVG 去 BOM/前导空白后识别 `<?xml`/`<svg`；PNG/JPEG/GIF87a/89a/WebP `RIFF....WEBP`；否则按上游 `content-type: image/*` 兜底，再无→`GEN_UPSTREAM_BAD_RESPONSE`）。
4. 错误映射：上游 401→`AUTH_INVALID_KEY`；403→`AUTH_FORBIDDEN`；请求体过大 413→`REQ_BODY_TOO_LARGE`；其他非 2xx→`GEN_UPSTREAM_FAILED`（detail 形如 `{status} {errMsg} {hint}`，统一截 300）；超时→`TASK_TIMEOUT`；调用方中止→不写错误（连接已断）；网络异常→`GEN_UPSTREAM_NETWORK`；422 等原文提取 `error.message`/`message`/纯文本压空白截断。
5. 流式返回（`streamSyncGeneration`）：响应 `Content-Type: application/x-ndjson; charset=utf-8`、`Cache-Control: no-store`、`X-Accel-Buffering: no`；每 10 秒写 `{"type":"heartbeat"}\n`；成功一行 `{"type":"result","images":[{"b64_json":"…","mime":"image/png"}],"request_id":"…"?}\n`；失败一行 `{"type":"error","status":N,"error":{...ErrorBody}}\n`。无论客户端中断、超时还是成功都 `clearInterval` 并 abort 上游（同步上游出图会扣费，必须及时止损）。

**香蕉链路**
1. 永远同步流（无 async/无 poll/无 timeout 重连），预算 `min(BANANA_TIMEOUT_MS || 55_000, platformCap)`（Vercel 50s / Workers 90s）；超时帧 `TASK_TIMEOUT` detail `上游超过 {秒}s 未返回，请重试或调大 BANANA_TIMEOUT_MS`；网络错误 `GEN_UPSTREAM_NETWORK`（不再是 504）；401/403/其他非 2xx 映射同标准；上限 8 参考图（+mask，总数>8 报错）。
2. 请求：`POST {root}/v1beta/models/{model逐段encode}:generateContent`，`root = relayRootOf(baseURL)` 再剥末尾 `/v1beta`；头 `Authorization: Bearer {key}`、`x-goog-api-key: {key}`、`Content-Type: application/json`；body 按现有 `buildBananaPayload`：`contents:[{role:"user",parts:[{text:prompt}, ...refs {inlineData:{mimeType,data:b64}}, mask {inlineData:{mimeType,data:b64}, imageMetadata:{referenceType:"MASK"}}]}]`、`generationConfig:{responseModalities:["IMAGE"], imageConfig:{imageSize:"1K"|"2K"|"4K", aspectRatio?:白名单值, background?:"TRANSPARENT", task?:"SVG_LAYERING"}}`；aspectRatio 只下发 1:1/2:3/3:2/3:4/4:3/4:5/5:4/9:16/16:9/21:9 中的值（auto 不下发）；SVG 图层时 `background` 不传、`task` 传、imageSize 强制 1K；transparent 仅在非 SVG 图层时为 true。
3. 响应解析：`candidates[].content.parts[].inlineData|inline_data.data` 全部收集（SVG 图层会回 svg+png 两个 part），每张用 `sniffImageMime` 校验后取 MIME；`inline.mimeType` 仅作辅助且必须与嗅探结果一致或嗅探成功时以嗅探为准（不信任上游 mime）；无图→`GEN_UPSTREAM_BAD_RESPONSE` detail `上游返回成功但没有图片（promptFeedback 可能拦截了这次请求）`。失败原文从 `error.message`/`error.detail`/纯文本提取并压空白截 300；保留 `X-Oneapi-Request-Id` 为 `request_id`。
4. 帧格式与心跳、中止清理同标准链路；同时保留旧端点 `/api/banana/generate` 的请求 JSON 接受与相同帧结构。

#### 4.2.5 优化 / 模型 / 中转站 / 探测
- **optimize**：并发安全、无共享可变状态。`OPT_TIMEOUT_MS` 默认 45s、总预算 `OPT_TOTAL_BUDGET_MS` 默认 50s（再受平台 cap 约束）、`/models` 探测 8s；候选：请求 model → `OPT_MODEL` → `/models` 中 `pickChatModel` → `FALLBACK_CHAT_MODELS=[gpt-4o-mini,gpt-4.1-mini,deepseek-chat,gpt-3.5-turbo]`；连接未建立错误重试一次；400/404/422 换下一个候选，其他非 2xx 终止为 `OPT_UPSTREAM_FAILED`；401/403→`AUTH_*`；空内容/坏 JSON→继续下一候选（最终 `OPT_BAD_RESPONSE`）；全无才 `OPT_NO_CHAT_MODEL`；成功返回 `{prompt: sanitizeOptimizedPrompt(content), model}`。`buildOptimizeMessages` 的行为逐字保留（`scripts/check-prompt-optimizer.mts` 更新为无 variant 的新断言并全过）。请求 JSON 必须对象，`prompt` 必须字符串；`avoid` 只允许字符串且截断到 `MAX_INPUT_CHARS=2000` 后进入固定避免重复模板，不直接拼进 system 指令区。
- **models**：一次 `/models`、无缓存、`?type=chat` 时只返回 `{id,name:id}` 并过滤聊天模型（非 image 家族）；image 模式支持数组/`{data}`/`{models}` 形状并去重，关键词集合补 `imagen`，`supportedSizes` 仍返回固定 6 个。失败/SSRF/无凭据→错误信封（不再 200 fallback）。
- **relay-log / relay-balance**：`resolveRelayTarget` 的校验顺序保持（token 缺失→URL guard）；业务错误→`LOG_*`/`BALANCE_*`；网络错误也用各自域码；日志解析函数按原样迁移（`normalizeRelayLogItem`、`pickRelayLog`、`formatRelayCost` 等）；`readRelayCurrency` 任何失败路径（网络、非 2xx、坏 JSON、200 空体）都返回 `approximate:true` 的默认口径；日志与 currency、余额与 status 并行请求；响应字段/`matchedBy` 语义不变。
- **probe**：5 步语义不变（models、image、transparent、chat、gemini），只把上游访问换成统一 `http`/guard，`first.url` 必须过 guard 且无凭据下载；Gemini 模型路径逐段编码；每步 55s 且整体不超平台 cap；错误详情统一截 400；web 页面的重复点击并发 guard 与中止清理（可读取 `AbortController`）。


### 4.3 客户端架构

#### 4.3.1 存储（`lib/client/db.ts` / `storage.ts`）
- **新建独立 IndexedDB 库 `image-gen-db-v5`（version 1）**，不升级、不破坏旧库 `image-gen-db`（v4）。回滚旧版本时旧库仍可打开。v5 对象仓库：
  - `history`（keyPath `id`；索引 `createdAt`、`byModeCreated ["mode","createdAt"]`）：只存 `HistoryRecordV5 = {id, params, results: ResultMeta[], createdAt, mode:"standard"|"banana"}`；`ResultMeta` 保留原 `GenerateResult` 除 `b64_json`/`imageUrl` 外的所有字段，并新增 `imageId`、`thumbId?`。
  - `images`（keyPath `id`）：`{id, blob: Blob, mime, createdAt}`。`thumbs`（keyPath `id`）：同结构，最长边 320 的缩略图（alpha 图用 PNG 或 WebP 保透明）。
  - `in_flight`（keyPath `id`，索引 `promptHash`）：`{id, promptHash, promptPreview, status:"active"|"abandoned", leaseOwner, leaseUntil, startedAt, updatedAt, historyId?, tasks: InFlightTask[]}`。**不存 API Key**；任务快照存 `nodeId`、`nodeName`、`baseUrl`、`proxyUrl`（无 key，恢复时按 `nodeId` 现查配置，查不到则失败且绝不回退激活节点）。
  - `meta`（keyPath `key`）：`{key, value}`，存迁移标记 `legacyMigration` 与 schema 版本。
  - 不复制死数据 `prompt_cache`；不创建未用索引。`getDB()` 单例 promise，处理 `blocked`/`versionchange`（关闭连接并提示刷新），关闭时重置单例。
- `migrateLegacyData(onProgress)`：启动时单飞（`navigator.locks` + 模块 promise），只读打开旧库 `image-gen-db`（不指定版本；库不存在则直接记完成）。**逐条游标**读取旧 `history`：每条旧记录解码 b64 为 Blob + 生成缩略图，在一个 v5 事务写 `history/images/thumbs`（`mode` 缺失按 `"standard"`，旧香蕉记录按 `record.mode` 归入索引），提交成功后在同一流程删除旧库这条记录（**移动语义**，避免新旧两库同时占满配额；中断后重跑时若目标 id 已存在则只删旧记录，幂等）。旧 `in_flight`：`pending/polling` 且未超过 5 分钟的转入 v5（丢弃 `node.apiKey` 等密钥字段，`leaseOwner=null` 待恢复流程接管，保留 `taskId/requestId/createdAt`），其余丢弃；随后清空旧库 `in_flight` 防止回滚版本重复恢复。旧 `prompt_cache` 不读不迁移。历史页迁移期间显示「正在迁移旧记录 n/m」并可继续新生成；配额不足时暂停并 toast「存储空间不足，旧历史迁移暂停（n/m）」、保留旧库未迁移记录，下次启动或用户删除部分历史后继续。全部完成后写迁移标记，旧库保留供回滚（已迁移记录不再在旧版显示）。迁移代码在稳定发布两个版本后单独任务删除。
- 历史 API：`listHistoryPage({mode, offset, limit})` 用 `byModeCreated` 倒序游标只读元数据；`getHistoryRecord(id)` 读元数据；`getImageBlob(id)`/`getThumbBlob(id)`；`deleteHistory(id)` 在同一事务删 meta+images+thumbs（参考 in-flight 保留）；`clearHistory()` 分批游标删除；`addHistoryBatch(record, blobs)` 单事务（meta+images+thumbs），id 用批次 id 幂等覆盖；容量：标准 100 / banana 20，用索引游标驱逐最旧并同时删对应图；配额错误（`QuotaExceededError`，含 Firefox `code 1014`）先删最旧 20% 再重试一次；非配额错误抛 `HISTORY_WRITE_FAILED`；IndexedDB 不可用（打开失败）降级为内存历史并 toast，不崩溃。
- in-flight API（全部单事务、条件于 leaseOwner）：`claimInFlight(input, tx)`（同一 promptHash 任一 active→`{busy:true, startedAt, promptPreview}`，不覆盖也不自动回收；否则插入新租约）、`renewLease(id, owner, now)`、`updateInFlight(id, owner, patchOrFn)`、`releaseInFlight(id, owner, historyId)`、`listActiveInFlight(maxAge)`、`markStaleAbandoned(now)`。同批 `tasks` 更新原子，不丢 `taskId`；租约 90s、心跳 30s；租约失效不删除记录，只允许其他拥有者接管（用于恢复）。
- localStorage 键和形状保持兼容：`image-gen-api-profiles`、`image-gen-api-active`、`image-gen-optimize-config`、`image-gen-settings`、`image-gen-node-capabilities`、`image-gen-node-size-capabilities`、`image-gen-theme`；全部用 zod `safeParse`，解析失败回退默认并移除坏键，并 toast 一次；写入失败抛出并 toast（不静默）。旧键迁移：`image-gen-api-key/base-url/proxy-url`→创建默认 profile 并设为激活，`image-gen-optimize-node`→迁移到 optimize-config（仅当 profile 存在且字段非空），迁移后删旧键。`storage` 事件跨标签同步 profile/settings/capability；读改写在同 tab 内以 store 为唯一真相并合并最新 localStorage 值，避免丢更新。
- capability 记忆键：`profileId + ":" + sha256(baseUrl + "\n" + apiKey)[:16]`（不存明文 Key，换 Key/地址自动失效）；7 天 TTL；只有生成成功且实际像素小于请求才记 degraded/unsupported；401/403/429/网络/超时/坏响应不记任何结论，不强制 `asyncMode=skip`；推断值保留 `inferred` 并区分展示。`probeMaxTier` 可中止、总超时 60s、探测结果写入同 key。

#### 4.3.2 状态与任务引擎（`state.ts` / `engine.ts`）
- Zustand store 分 slice：`configStore`（profiles、activeId、optimizeConfig、catalog、nodeStatus）、`settingsStore`（输入参数，zod 持久化）、`taskStore`（tasks、loading、error、results meta、viewer/repaint/log UI）。组件只订阅需要的字段（`useStore(s => ...)` / `useShallow`）；`prompt` 高频输入只订阅输入卡，结果区不随之重渲染。
- `EngineDeps = { fetch, db, storage, now, sleep, locks?: LockManager, random, reportError }`；`createEngine(deps): Engine` 暴露 `generate(req)`, `cancelTask(id)`, `resumeTask(id)`, `dismissTask(id)`, `recover()`, `upscale(resultId)`, `repaint(resultId, maskBlob, instruction)`, `removeResult(id)`, `dispose()`。engine 不依赖 React；React 通过薄 hook 绑定并在 `useEffect` 卸载时只取消本页请求，不删除持久化的 in-flight（刷新后仍可恢复）。
- `generate`：a) 校验/规范化参数；b) 构建批次（对比：`isCompare = mode==="standard" && compareMode && ((modelB非空&&modelB!==model)||跨节点)`；`taskCount = isCompare ? 2 : mode==="banana" ? 1 : n`；A 槽 = 选中模型+路由节点，B 槽 = modelB+nodeB（仅跨节点才用 nodeB）；香蕉强制 static、SVG 图层 quality 1k/透明关闭）；c) 计算 `requestKey = sha256(canonicalJson(...))`（见 §3 不变量，参考图 hash 在添加时算一次并缓存，crypto.subtle 不可用用 JS SHA-256 回退）；d) `claimInFlight`（busy→toast「{N} 秒前已发起相同任务」并终止，不发请求）；e) 每任务提交：标准 async → 发布任务 taskId/requestId → 轮询；同步流/香蕉 → 读 NDJSON，逐帧更新 task 进度/心跳/结果；f) 成功后下载/解码成 Blob（不保留 base64），写历史（单事务，成功才写；历史失败 toast `HISTORY_WRITE_FAILED`，任务仍展示结果，记录标记未持久化不重试写）。g) 全部任务进入终态（success/failed/cancelled；**timeout 不是终态**）且历史已完成时 `releaseInFlight`；`dismiss` 才终止 timeout 任务并释放。
- 轮询：指数退避从 1.5s 起、×1.5、上限 8s，单次请求 20s 超时；服务器 `PENDING/SUCCESS/FAILED` 映射；`SUCCESS` 后经 `/api/task/:id/content` 下载（携带任务节点凭据给自家 API，由服务端找上游）；5 分钟（300s）未完成→任务 `status:"timeout"`，保留 `taskId/requestId/node/createdAt`，不释放 claim、不标 failed、不再自动轮询；`resumeTask(id)` 可重入且单飞：重置 `polling/progress=0/elapsedSec=0/error`，以原 `taskId` 继续轮询（**绝不重新 POST**），遇到 timeout 继续等待。`recover()` 同样只用 taskId，无 taskId 的 submitting/polling 任务标记 `failed`（错误码 `CLIENT_INTERRUPTED`，文案说明无法确认是否已扣费，不要自动重发）；恢复单飞（模块级 promise），用 `navigator.locks.request("image-gen-recover",{ifAvailable:true})` 防 StrictMode 双跑/多标签重复恢复；恢复期间用快照 headers/createdAt，结果幂等入库、按原批入库后 release；恢复 toast「已恢复 N 个生成中的任务」，有记录无 taskId 时 toast 提示结果无法自动找回、不引导重新提交。
- 取消：abort 本任务 controller；进行中任务标 `cancelled`（服务端不取消上游，文案保持现状）；同步流取消会 abort 连接使服务端停止上游。`dismissTask` 额外 abort 并移出列表（timeout 任务可忽略）；unmount 不取消持久化任务。
- 香蕉 upscale：仅 `bananaModelTier(source.model)==="full"` 且非 SVG；固定提示词 `将这张图重绘为 4K 超高清版本：构图、内容、颜色与风格必须与原图完全一致，只提升分辨率与细节清晰度。`，`size:"auto"`、`quality:"4k"`、`transparent:false`、原图作参考；结果 `quality:"4k"`、`size:source.size`、`mode:"banana"`、`model` 同源；同源进行中互斥（持久 claim: key 含 sourceResultId+kind，reload/多标签也拦重复扣费）。repaint：仅 full 且非 SVG；instruction trim 非空；蒙版重新编码为 PNG Blob；`quality` 按原图长边 ≥3000→4k、≥1900→2k、否则 1k（缺尺寸按 1k）；body `{model, prompt:instruction, size:"auto", quality, transparent:false, images:[source], mask}`；提示词由服务端加蒙版前缀；结果 `prompt` 保留 `source.prompt`、`size:source.size`、入历史 banana、成功 toast「{note}已替换」（note 记录选区信息）；同样使用独立持久 claim。
- 结果以 `ResultMeta + imageId` 存在 taskStore，Blob 通过 `imageCache`（内存 LRU 30 张）或 IDB 异步取；对象 URL 由 `useObjectUrl(blob)` 在组件层创建/回收（StrictMode 安全），绝不把 object URL 存入全局或历史。

#### 4.3.3 图片、蒙版、SVG、下载（`images.ts` / `svg.ts` / `relay.ts`）
- 参考图添加：选择/拖拽/粘贴得到 File→校验类型（JPG/PNG/WEBP）+ 真实可解码（`createImageBitmap` 后立即 close，避免 FileReader+Image 双份）→按档位压缩（auto：>512KB 压到长边 ≤1024，JPEG q0.85；hd：>2MB 压到长边 ≤2048，JPEG q0.9；original：>4MB 拒收提示换档；压缩后反而更大保留原图，但若结果仍超过单文件上限则报错而非上传；阈值/上限可用 NEXT_PUBLIC_* 覆盖，语义保持不变）→保留 Blob 和添加时计算的 `contentHash`，不做 base64 往返。提交时 FormData 直接 append File（浏览器处理编码）。
- 生成结果：同步/香蕉 NDJSON 的 b64_json 用分块 `atob` 解码成 Uint8Array→Blob（不逐字符拼大字符串、不保留 base64）；图片尺寸通过 `createImageBitmap` 一次获取；透明检测只对允许格式（PNG/WebP/GIF）全图分条读取（OffscreenCanvas 优先，回退 canvas），JPEG 直接 false，采样不再漏小区域但用 256px 降采样快速路径（透明判定用阈值 alpha<250 任一像素/占比 0.5%，并对角落/边缘保留全分辨率抽检）；`imageHasAlphaFromB64` 删除。
- 蒙版：`RegionRepaintDialog` 在归一化坐标系维护笔画/矩形（Canvas 只按 DPR 绘制，pointermove 用 rAF 合帧），撤销栈上限 30，pointercancel 结束当前笔画；提交时创建 ≤2048 长边离屏 canvas 渲染白底黑蒙版，`toBlob("image/png")` 得 Blob 并校验非空；取消/关闭中止。
- 下载：`extOf(mime)` 先 `split(";")[0].trim().toLowerCase()`；`downloadBlob(blob, name)` 用 `<a download>` + 延迟 10s 回收的 object URL（不 1s 过早 revoke）；批量下载/保存逐张 await，失败收集后汇总 toast（成功 n，失败 m 及原因）；Capacitor 保存相册走 `@capacitor-community/media`，传 Blob→base64 分块（不传巨型 data URL 整串），需 `albumIdentifier`，失败明确 toast。
- SVG：`parseSvg(text)` 用 DOMParser 一次（检测 parsererror），生成 `SvgDocument {root, layers: {id,label,elementIndex}[], defs/style 保留}`；图层包含根 svg 的**全部直接子元素**（不仅是 `<g>`；根级 defs/style/gradient 不单独作为图层但完整保留），id 冲突时重命名并同步更新引用（`url(#id)`/`href`/`xlink:href`），重名/无 id 自动生成稳定 id；图层数 >40 时明确报错/提示（不静默截断）；隐藏图层只在克隆文档上移除对应元素后序列化，**复用已解析文档**，只在 hidden 集合变化时重序列化；导出/下载前消毒：删除 `script`、`foreignObject`、事件属性 `on*`、`javascript:`/外部 http(s) 引用的 `href`/`src`/`url()`（保留 data: 与内部 #id、xmlns）；SVG 查看器使用 `img src=blob` 或已消毒的 blob，禁止直接 innerHTML 注入原始 SVG；`buildSvgLayerOnly` 保持图层导出行为并包含所需 defs/style。
- 中转站纯逻辑（`normalizeRelayLogItem`/`pickRelayLog`/`formatRelayCost`/`parseOther`/currency 归一）迁到 `lib/core/relay.ts`，服务器路由与客户端共用（可被单测直接验证）；客户端网络调用在 `lib/client/relay.ts`，仍走自家 `/api/relay-log`、`/api/relay-balance`；请求带 `AbortController` 与序号，防止慢响应覆盖新结果；卸载后不 setState。

#### 4.3.4 UI 结构与无障碍
- 组件树：`AppShell`（Header、SettingsDialog、HistoryDrawer、主区）→ `UnifiedInputCard` 拆成 `PromptEditor`（textarea/@提及/优化/拖拽粘贴）、`ReferenceStrip`（缩略图/主体/清晰度/计数）、`GenerateOptions`（模式/张数/尺寸/质量/格式/模型/对比/香蕉选项/路由提示/生成按钮）、`TaskList`、`ResultGrid`（`ResultCard`）、`ImageViewer`（含 `SvgLayerPanel`）、`RegionRepaintDialog`、`RelayLogDialog`、`SettingsDialog`（真实 Tabs）、`HistoryDrawer`（虚拟列表）、`PromptGuide`、`ColorField`（原生 color 输入 + hex 校验，删除 300 行手写 HSV ColorPicker）、`NodeSwitcher`、`BalanceChip`、`ThemeScript`。
- 交互全部用 `@base-ui/react` 原语或带完整键盘语义的自定义控件：Dialog 有焦点陷阱/恢复/`aria-modal`/Esc、嵌套对话框用 `z-index` 分层并正确恢复焦点；Tabs `role=tablist/tab/tabpanel` + 方向键；Switch 用 base-ui；SelectChip 用 Listbox（↑↓/Home/End/Enter/Space/Esc/typeahead）；NodeSwitcher 同；ColorField；所有可点击卡片/历史行是 `<button>` 或带 `role/tabIndex/Enter/Space`；图标按钮均有 `aria-label`（复制字段的 label 带具体字段名）；@提及弹层在 IME `compositionstart/end` 期间不响应 Enter/Tab，滚动/resize 时关闭或重定位，点击外部关闭。
- 返回键：`BackStackProvider` 维护模态栈（settings、history、viewer、repaint、relay log、select、mention），Android `App.addListener("backButton")` 只注册一次，按栈顶逐层关闭，空栈才 `App.exitApp()`；组件卸载从栈移除。
- 主题：`layout.tsx` 内联阻塞脚本在首屏读取 `image-gen-theme` 并设置 `html.dark`（默认 light，含 Capacitor 状态栏样式在客户端 effect 设置）；移除 `next-themes`，sonner 显式传 `theme`；`ColorField` 与 `@custom-variant dark` 修复 html 自身 class 选择器。
- 历史抽屉：虚拟列表（@tanstack/react-virtual）+ 缩略图 Blob 懒加载，逐条不再解码全尺寸 base64；行内首图缩略图、短日期、删除（二次确认内联或 toast 撤销保留「删除」）、容量提示（≥80% 显示已存/上限/自动删最旧）、迁移进度；空态原文案；3 秒二次确认清空保留；打开时只分页读元数据。历史回填：切到记录 mode，恢复完整参数（model/modelB/nodeBName/size/quality/n/outputFormat/compareMode/refQuality/banana 选项），结果按原顺序展示并重建 Blob URL、清空参考图并 toast 提示；结果所属节点以 `result.nodeId` 为准（日志/余额查看按该节点）。
- 导航/布局：Header 保持品牌、历史、NodeSwitcher、余额（仅激活 profile 有 baseUrl+accessToken 才渲染）、KEY 就绪、主题、设置；移动 360×640 不横向溢出（Header 可换行/折叠、Viewer 顶栏分组），安全区适配保留；删除底部 Sheet/PickerSheet 死码，Settings/Repaint 在窄屏用可滚动 Dialog。
- 渐变出现图片 `FadeInImage` 带 `key={src}` 派生状态或 effect 重置 fail；重对话组件（Viewer/Settings/Repaint/RelayLog）`next/dynamic` 懒加载；图片 `loading="lazy"` `decoding="async"`；CSS 删除 backdrop-blur 滥用与每卡 group-hover blur，减少大面积动画层。
- 其他行为保持：`generate` 按钮 disabled 规则（空 prompt/提交中对应任务）；`isCapacitor` 才显示保存相册；`@prompt=` URL 预填；balance 仅挂载/切节点/点击/生成完成刷新（保持派发事件机制，改由统一 store 触发，**不轮询**）；错误提示用 `error-messages` + `suggestPromptFixes`/`classifyErrorCode` 保留；PROMPT_GUIDE 文案逐字保留；`/banana-probe` 页面保留但加并发守卫与卸载中止、复制反馈，Web 页面不要求鉴权（文档披露）。

### 4.4 依赖与构建
- `package.json` 增补脚本：`test`、`test:coverage`、`test:e2e`、`typecheck`、`loc`、`loc:gate`、`perf`、`perf:ci`、`check`（= lint + typecheck + test:coverage + loc:gate，§8/§9）；新增 `engines >=22.19`、`.nvmrc`（22）与 `packageManager`。`tsconfig` 保持 strict，新增 `noUncheckedIndexedAccess`（若迁移成本高可第二阶段）与 `exactOptionalPropertyTypes` 评估；保留 `@/*`。
- 运行时新增直接依赖：`zod`、`zustand`、`@tanstack/react-virtual`；继续使用 `idb`、`@base-ui/react`、`sonner`、`undici`。开发依赖新增：`vitest`、`@vitest/coverage-v8`、`happy-dom`、`@testing-library/react`、`@testing-library/user-event`、`fake-indexeddb`、`@playwright/test`。移除 `next-themes` 与运行时 `shadcn`（图标 `lucide-react` 等现有依赖保留）。
- Next `next.config.ts` 保持最小并加 §10 的安全响应头；`sharp` override 保留；按 Next 16 文档配置 `serverExternalPackages` 保证 Node 产物正常；CF 的 `open-next` 配置不引入 Node-only 静态 import（DNS/CJS 只在 Node 分支动态 import）。
- `scripts/**` 保持 CommonJS（`require`）；旧 `check-prompt-optimizer.mts` 重写为 vitest 单测，坏掉的 `check-prompt-enhancer.mts` 删除（对应实现已不存在）；新测试放 `tests/`，`.gitignore` 不再忽略 `tests/**` 及 `test-*.{js,json}`（旧忽略规则删除）。


## 5. 功能等价矩阵（Feature Parity）

每一项都是「旧版已有行为 → 新版验收方式」。测试文件路径为计划中的命名，具体任务在 plan 中映射。

| 领域 | 必须保留的行为 | 新版归宿（§4） | 验收（自动化） |
|---|---|---|---|
| 输入 | 提示词输入、2000 字上限、字数提示、清空、Ctrl/Cmd+Enter 提交、IME 合成期间不误提交 | PromptEditor | tests/ui/prompt-editor.test.tsx |
| 输入 | 拖拽/粘贴/选择添加参考图；JPG/PNG/WEBP；最多 8 张；解码验证；删除重编号并改写提示词中的「图N」（shift/warn 语义保留） | ReferenceStrip + images.ts | tests/client/reference-image.test.ts |
| 输入 | @提及弹层：缩略图、图N、文件名、↑↓/Enter/Tab 插入「@图N 」、点击插入、按钮触发 | PromptEditor | tests/ui/mention.test.tsx |
| 输入 | 参考图三档：auto（>512KB→≤1024 JPEG .85）、hd（>2MB→≤2048 JPEG .9）、original（>4MB 拒收）；压缩失败保留原图；环境变量覆盖 | images.ts | tests/client/reference-image.test.ts |
| 输入 | 多图主体声明（primaryRef，两图以上）、角标/环、上传顺序=界面顺序、refLabels 图例、主体推断与追加句 | ReferenceStrip + prompts.ts | tests/core/prompts.test.ts、tests/server/generate.test.ts |
| 模型 | 每节点 /api/models 并行探测（8s 超时）、超时/失败有状态、自定义模型合并、兜底图像模型 `gpt-image-2`、选中模型不可用回退、加载中不切换、聊天模型无兜底 | useModelCatalog/state + /api/models | tests/server/models.test.ts、tests/client/state.test.ts |
| 路由 | 模型优先路由：激活节点没有该模型时改派到有该模型的节点并显示路由提示；状态行显示实际节点并带「自动路由」；日志/余额按 `result.nodeId`；恢复按快照节点 | state + RelayLog + engine | tests/client/routing.test.ts、tests/client/engine.test.ts |
| 模型 | 节点异步/同步能力记忆 7 天 TTL、跳过 async、size 能力记忆 7 天 TTL、单调推断带 inferred、点「探测档位」二次确认最多 3 次、失败不误记 | state + probe-size + capability stores | tests/client/capabilities.test.ts |
| 生成 | 标准链路：async 提交→指数退避轮询（1.5s 起 ×1.5 上限 8s）→SUCCESS 下载；无 async 端点/404/405/同步节点回落同步；同步 NDJSON 10s 心跳；图片 URL 服务端代取 | server/generate + engine | tests/server/generate.test.ts、tests/client/engine.test.ts |
| 生成 | 并发 1–4 张、按槽位展示进度/耗时/等待、单张取消、超时（300s）→「继续等待」/「忽略第 N 张」、不重复提交、刷新恢复、StrictMode 幂等、无 taskId 恢复报错不重发 | engine + TaskList | tests/client/engine-core.test.ts |
| 生成 | 参数完全相同且未完成任务被 in-flight 拦截并提示「N 秒前已发起相同任务」；key 覆盖 mode/format/primaryRef/n/modelB/完整节点；租约/单事务/多标签原子 | db + engine | tests/client/db.test.ts、tests/client/engine-core.test.ts |
| 生成 | 对比模式：标准模式两模型或跨节点对比（A/B 槽）、B 模型/B 线路选择、`compareGroup`/`groupKey`/`groupLabel`、结果组横幅「模型对比 / 线路对比」；香蕉模式禁用对比 | engine + ResultGrid | tests/client/engine.test.ts、tests/ui/result-group.test.tsx |
| 生成 | GIF：格式选择限制支持动画的模型（2.6 flare/sunburst 等）、注入两段指令、统一送 1024x1024、无时长/帧率词、尺寸选择禁用并说明 | rules + prompts + server/generate | tests/core/rules.test.ts、tests/core/prompts.test.ts |
| 生成 | SVG：模型过滤 ≥2.6、纯文生图（带参考图报错）、`output_format:"svg"`、嗅探 image/svg+xml、SVG 角标、无尺寸/质量限制、下载 .svg | rules + server/generate | tests/core/rules.test.ts、tests/server/generate.test.ts |
| 生成 | 1K/2K/4K 尺寸表与 quality 映射逐值一致；2K 不再落回 1K；界面显示实际像素；4K 方形 3072 | rules.ts | tests/core/rules.test.ts |
| 香蕉 | 原生 generateContent：模型路径、aspectRatio 白名单、imageSize、transparent（非 SVG）、SVG 图层返回多 part 并成独立结果组（≤40 层不截断、含 defs/style）、品牌色/字体前缀（#RRGGBB 校验）、参考图图例、串行 n=1 | banana.ts + engine + SvgLayerPanel | tests/core/banana.test.ts、tests/client/engine.test.ts、tests/client/svg.test.ts |
| 香蕉 | 透明背景开关仅非 SVG、SVG 图层强制 1K 且互斥、仅 full 模型（Nano Banana 3）开放 4K 重绘/局部重绘/SVG 图层、basic 提示特性、无 Gemini 模型提示 | state + UI + rules | tests/core/rules.test.ts、tests/ui/banana-options.test.tsx |
| 香蕉 | 4K 重绘固定提示词/size auto/quality 4k/不透明/结果 quality 4k、size 继承、仅 full 非 SVG、同源互斥、失败提示；局部重绘：画笔/矩形/粗细/撤销/清空/选区百分比与笔数/instruction 空拒绝/蒙版 PNG/quality 按长边 3000/1900 分档/结果保留原提示词/可后台关闭窗口/成功 toast「已替换」 | engine + RegionRepaintDialog + mask | tests/client/engine.test.ts、tests/ui/repaint.test.tsx |
| 结果 | 网格、新图在前、多图自适应、空态、生成中；GIF/SVG/透明角标；节点/模型/实际尺寸；FadeInImage 失败态随 src 重置；点击打开查看器；移除；下载/保存；全部下载/保存；分组横幅 | ResultGrid/Card + images | tests/ui/results.test.tsx、tests/ui/image-viewer.test.tsx |
| 查看器 | 窗口级 portal、缩放 0.25–4、拖拽/滚动、单指滑动 >60px 切换、下滑 >90px 关闭、←→/Esc/+/-/=/0、计数器、日志、下载/保存、SVG 图层勾选/全部显示/单层下载、移动端底部信息/切换、body 锁滚动、焦点管理 | ImageViewer | tests/ui/image-viewer.test.tsx（happy-dom + Playwright 触摸） |
| 日志/余额 | 按 `result.nodeId` 取节点否则激活节点；系统访问令牌而非 sk-Key；请求 ID 精确匹配；`matchedBy:"latest"` 警告；复制字段；刷新；费用/额度/模型/token/other 展示；余额 chip 仅配置 baseUrl+accessToken 显示、挂载/切节点/点击/完成刷新、无轮询、失败不清零、权限提示 | RelayLogDialog/BalanceChip + server relay | tests/server/relay.test.ts、tests/ui/relay-log.test.tsx |
| 历史 | IndexedDB 标准 100 / banana 20 上限；超限删最旧并删图；配额错误删 20% 重试一次；非配额错误 toast『HISTORY_WRITE_FAILED』；删除、清空二次确认、容量 80% 提示、时间倒序、缩略图、空态；历史回填完整参数+重建图片+不恢复参考图提示；旧 v4 数据迁移不丢失 | db + HistoryDrawer + engine | tests/client/db.test.ts、tests/ui/history.test.tsx |
| 设置 | 节点增删改、多节点、激活节点、名称/baseUrl/key/proxyUrl/accessToken/customModels、密钥显隐/复制、测试连接（/api/test-key）、保存 dirty、删除二次确认、状态徽标；提示词优化独立配置（baseUrl/key/model/proxy，留空回落当前节点，保存反馈，聊天模型 datalist）；切节点刷新 catalog/余额 | SettingsDialog + storage + server | tests/client/storage.test.ts、tests/ui/settings.test.tsx、tests/server/models.test.ts |
| 优化 | 独立配置/回落节点；`/api/optimize` 选模型链、/models 探测 8s、连接错重试一次、400/404/422 换模型、401/403 立即失败、失败保留原文（toast 可撤销）、成功替换并 toast 撤销、连续点击换版以原文为基、手动编辑冲突不覆盖、长度上限；本地规则建议（suggestPromptFixes/classifyErrorCode）与 PromptGuide 文案逐字保留 | usePromptOptimize + server optimize + PromptGuide | tests/server/optimize.test.ts、tests/client/optimize.test.ts、tests/ui/prompt-guide.test.tsx |
| 平台 | 主题切换（默认 light，持久化，无 FOUC，Capacitor 状态栏同步）；PWA manifest；`?prompt=` 预填；错误文案与错误码；`/banana-probe` 工具；Android 返回键层面；保存相册仅 Capacitor；离线页重试域名正确；`allowBackup` 风险处理后不暴露密钥 | layout/ThemeScript/BackStack/PRJ | tests/ui/shell.test.tsx、tests/config/project-config.test.ts |
| 部署 | Vercel（hkg1、API maxDuration 60s）、Cloudflare Workers（OpenNext、全局 fetch、忽略 proxyUrl、95s 上限）、自托管 Node；服务端零存储；BYO Key/BaseURL/Proxy 头透传；env Key 模式忽略客户端 base/proxy；不配置 OPENAI_API_KEY 的公开部署；所有 env 变量文档化 | lib/server + docs | tests/server/upstream.test.ts、tests/server/http.test.ts |


## 6. 缺陷登记表（审计合并，全部在重设计里消除）

优先级：P0=资金/安全/数据丢失/核心功能错误；P1=明显错误或体验故障；P2=卫生/可维护/边缘。每条给出旧位置、根因与修复落点；计划任务按 ID 引用。

### 6.1 服务端 / 上游 / API

- **SRV-01 (P0)** `app/api/generate/route.ts`、`app/api/banana/generate/route.ts`、`app/api/banana/probe/route.ts`、`lib/http-client.ts` — 请求体上限只查 `Content-Length`，chunked 可绕过；banana/probe 完全不限；参考图数量无上限 → 流式 `readBodyLimited` 统一先限额再解析（§4.2.1）。
- **SRV-02 (P0)** `app/api/banana/probe/route.ts` `imageFromOpenAI` — `first.url` 未经 SSRF 校验即下载 → 走 guard(http) 且不带凭据（§4.2.3）。
- **SRV-03 (P0)** `lib/url-guard.ts` — 不做 DNS 解析/不查重定向；放行 `localhost.`、`*.localdomain`、`metadata.google.internal.`；放行 IPv4-mapped/compatible/NAT64/6to4 与多个保留段 → 全新 `guard.ts`（§4.2.3）。
- **SRV-04 (P0)** `lib/url-guard.ts` `hostOf` 正则写坏（`replace(/^[/, "")...`）导致 `[::1]` 代理地址被误拒；回环策略正被写反 → 正确 URL 解析 + `SSRF_ALLOW_LOOPBACK` 显式开关，代理与上游各自规则（§4.2.3）。
- **SRV-05 (P0)** `app/api/generate/route.ts` `streamSyncGeneration` — 客户端断开后心跳 interval 不清、上游请求不 abort → 继续扣费；全部路由传递 `request.signal` 并在 response cancel 时中止（§4.2.4）。
- **SRV-06 (P0)** 各路由 timeout 与平台限制不对齐：generate async+sync 可 110/190s、banana 180s（>Vercel 60s / CF ~100s 截断）、probe 85s、relay 60s；`request.signal` 除香蕉外未传递 → 全链路共享 deadline 并 clamp 平台预算（50s/90s），超时统一契约（§4.2.4）。
- **SRV-07 (P0)** `app/api/banana/generate/route.ts` — 信任客户端 `promptLength`（可传 0 绕过 2000 字限制）；图例/品牌/蒙版前缀在客户端拼接，服务端只量全文或不可信长度 → prompt 只从真值构造，长度只量用户原文，前缀服务端生成（§4.2.4）。
- **SRV-08 (P0)** `app/api/banana/generate/route.ts` — 未检查 `AUTH_MISSING_KEY`，`resolveUpstream` 失败被忽略后继续请求上游 → 统一 `resolveUpstream` + 校验顺序（§4.2.2）。
- **SRV-09 (P1)** `banana/generate`、`optimize`、`relayParseJson` — 请求体是 `null`/数组/错类型时读到属性抛 TypeError，变成无契约 500/非 JSON → zod safeParse 统一 `REQ_BAD_FORMAT`（§4.2.1）。
- **SRV-10 (P1)** `lib/relay-server.ts` `readRelayCurrency` — 200 空体/坏体/`normalizeRelayCurrency` 失败时丢失 `approximate:true`，近似汇率被当准数 → 任何失败路径都返回带标记默认口径（§4.2.5）。
- **SRV-11 (P0)** `app/api/generate/route.ts` 同步文生图 JSON — 未传 `quality`，2K/4K 档对文生图无效 → 同步/异步都带 `quality`（§4.2.4）。
- **SRV-12 (P1)** `app/api/task/[taskId]/route.ts` — 未知状态永远映射 PENDING，任务永不结束；taskId 只校验长度、URL 拼接未对 `image_url` 编码；未知状态应 `TASK_BAD_RESPONSE`，`image_url` 固定自家 content 路径（§4.2.2）。
- **SRV-13 (P1)** `generate`、`banana/generate` NDJSON — 外层帧 status 与内层 `error.status` 可能不一致；banana 网络错误统称 504；`statusToCode` 扁平丢弃细节 → 统一帧格式与错误映射表（§4.2.4）。
- **SRV-14 (P0)** `lib/http-client.ts` `combineSignals` — 手动 `addEventListener` 不清理；外部 signal 未贯穿多数路由；`httpMultipartRequest` 无 signal 参数 → 新 HttpClient 统一 abort/清理（§4.2.3）。
- **SRV-15 (P1)** `app/api/generate/route.ts`、`lib/relay-server.ts`、`lib/banana/native.ts`、`app/api/banana/probe/route.ts` — 字符串拼接 URL：尾斜杠双斜杠、query/hash 处理、`/v1` 与 `/v1beta` 剥离漂移、probe 把整个模型路径 `encodeURIComponent` → `upstreamUrl`/`relayRootOf` 唯一实现（§4.2.3）。
- **SRV-16 (P1)** `app/api/models/route.ts` — env 模式/SSRF 失败/上游失败都伪装 200 fallback 掩盖故障；图片关键词漏 `imagen`；聊天成功缺 `source`；supportedSizes 全硬编码 → 错误信封 + 客户端兜底；关键词补充；成功 source 统一（§4.2.2/4.2.5）。
- **SRV-17 (P1)** `scripts/check-prompt-optimizer.mts`（86/89 失败，仍按 variant 旧契约断言）、`scripts/check-prompt-enhancer.mts`（import 已删除的 `lib/prompt-enhancer.ts`）— 坏检查脚本会误导 → 重写为 vitest，删除失效脚本；更新 npm scripts（§4.4）。
- **SRV-18 (P0)** `app/api/task/[taskId]/content/route.ts` — 直接透传上游 Content-Type、无 `nosniff`/嗅探/大小上限、整包缓冲 → 流式转发 + 字节上限 + 嗅探 MIME + nosniff（§4.2.2）。
- **SRV-19 (P1)** `app/api/test-key/route.ts` — `x-api-key` 未 trim，空白 key 可过；resolveUpstream 同样未规范化 baseURL/key → 统一 trim/校验（§4.2.2）。
- **SRV-20 (P1)** `app/api/generate/route.ts` — 表单字段类型混淆（数组/重复字段）、`refLabels` 宽松 parseInt 接受负/乱序/长度不匹配、非法枚举静默 fallback → zod 严格解析 + 规则校验（§4.2.4）。
- **SRV-21 (P0)** `lib/http-client.ts` `buildMultipart` — 部件 Content-Type 未转义引号/换行（header 注入）；必须保留手写 charset=utf-8 文本部件（不能退回 undici FormData，否则中文提示词静默失效）→ 安全转义的新 builder（§4.2.3）。
- **SRV-22 (P1)** 各路由 — 错误细节截断长度不一（不截/120/200/400）、relay 硬编码消息、把上游原文/内部细节直接暴露给用户；日志打印完整错误 body → 统一 300 字截断与脱敏日志（§4.2.1）。
- **SRV-23 (P1)** `lib/image-mime.ts` — `sniffImageMime` 对前导空白/大写 SVG、过松的 PNG/GIF/WebP 头会误判；banana 直接信任上游 mime → 严格魔数嗅探，上游 mime 仅辅助（§4.2.4）。
- **SRV-24 (P1)** `lib/reference-image.ts` — 压缩结果没变小就回原图，可 >4MB 直接打到平台 413，用户看到模糊网络错误 → 客户端检查最终单文件上限并明确报错；服务端仍保底（§4.3.3）。
- **SRV-25 (P1)** `app/api/optimize/route.ts`、`banana/generate/route.ts`、`lib/relay-log.ts` — `avoid` 文案直接进入上下文可注入；请求体过大被归类为 prompt 问题；banana 状态扁平化；currency 负值/非有限数未拒绝 → 固定模板包裹 avoid、正确错误码、负数归零（§4.2.5）。
- **SRV-26 (P1)** `lib/http-client.ts` — 每个代理请求 `new ProxyAgent` 从不 `close()`（句柄/内存泄漏），默认 Agent 连接超时固定；请求级读取全部缓冲后转 utf8 字符串再返回（二进制图片二次拷贝）→ 连接池 + 代理 LRU 关闭 + 字节直传（§4.2.3）。
- **SRV-27 (P1)** `generate`/`banana` — async 404/405 后同步分支把参考图重新上传/重新解析；multipart 整个块拼接再复制；NDJSON 大行多次拷贝 → 复用请求体字节、分块编码、流式解析（§4.2.3/4.2.4）。
- **SRV-28 (P2)** `app/api/relay-log/route.ts`、`relay-balance/route.ts` — 日志与 currency、余额与 `/api/status` 串行请求；网络错误用 `GEN_UPSTREAM_NETWORK` 而非域错误码 → 并行 + 域错误码（§4.2.5）。
- **SRV-29 (P2)** 各路由 `console.error` 输出完整上游响应/错误体（可能含提示词、用户数据、凭据片段）→ 仅记录错误码/状态/长度/请求 ID 的脱敏摘要（§4.2.1）。
- **SRV-30 (P1)** `lib/http-client.ts`、`open-next.config.ts` — Workers 分支从未真实验证：`proxyUrl` 仍被传递/校验、undici/Node-only 依赖可能被打进 Worker bundle → 构建产物验证 + Workers 显式忽略 proxy + 动态 import Node 分支（§4.2/§4.4）。
- **SRV-31 (P2)** `lib/optimize-endpoint.ts`/`optimize route` — 未钉模型时每次优化都打一次 `/models`；无合并/超时共享 → 在总预算内复用本次请求已取的模型列表，避免额外上游往返（§4.2.5）。
- **SRV-32 (P1)** `app/api/banana/probe/route.ts` — 步骤失败无统一错误信封；未检查 API key；下载与生成串行且 55s+30s 超平台；Gemini URL 构造与 native 不同 → 复用 guard/http/banana URL 构造，步骤结果保持页面可消费形状（§4.2.5）；页面并发/卸载问题见 UI-24。
- **SRV-33 (P1)** `app/api/banana/generate/route.ts` `parseReferences` — 非法参考图/蒙版被静默跳过（部分上传用户不知情），data URL MIME 不校验 → 任何非法项 `REQ_BAD_FORMAT`；图片/蒙版格式白名单校验（§4.2.4）。
- **SRV-34 (P1)** `app/api/generate/route.ts` 同步分支 — guard 失败/无 task_id 被统一包装为 `GEN_UPSTREAM_NO_TASK_ID`，错误码失真；下载 URL 错误码与 TASK_* 不一致 → 明确区分 `GEN_UPSTREAM_BAD_RESPONSE`/`TASK_DOWNLOAD_FAILED`（§4.2.4）。
- **SRV-35 (P1)** `app/api/generate/route.ts` + `app/api/banana/generate/route.ts` + 客户端 — 同一语义在两套管线/客户端各自实现（图例格式、品牌注入、SVG 强规则、长度校验、GIF 包装），修复容易只改一边 → 全部迁入 `lib/core/prompts.ts` 单实现（§4.2.4）。
- **SRV-36 (P2)** 服务端未强制模型能力规则（SVG+参考图、SVG 仅文生图、GIF 仅标准模式、香蕉 full/size/quality 范围、model 非空）→ 服务端规则校验统一兜底，客户端只做友好提示（§4.2.4）。
- **SRV-37 (P1)** 环境变量模式 — `resolveUpstream` 在 env Key 模式忽略客户端 base/proxy 但未在日志/响应明确标记；`OPENAI_API_KEY` 被公开部署误配时无任何提示 → 保持忽略语义并在 README/启动检查中警告（§4.2/§10）。
- **SRV-38 (P2)** `lib/relay-log.ts` / `app/api/relay-log` — 上游日志字段形态多（snake/camel、other 对象/字符串），旧实现靠宽松取值，缺字段仍当 0 展示；`formatRelayCost` 近似口径没有服务端传输保证 → 归一化 zod/严格取数 + approximate 全链路（§4.2.5）。

### 6.2 生成引擎 / Hooks

- **ENG-01 (P0)** `hooks/useImageGeneration.ts` — `Promise.allSettled` 在轮询超时（保留 `status:"timeout"`）后立即 resolve，`finally` 立即 `releaseInFlight` 删快照 → 上游仍在跑却放锁，同参可重复提交且刷新丢状态 → 任务超时不是终态，claim/快照保留到显式 dismiss 或全部终态（§3/§4.3.2）。
- **ENG-02 (P0)** `useImageGeneration.ts` `resumeTask` — 无并发守卫，直接读 refs 再新建 controller 覆盖 `abortMap`；多个轮询互抢结果/取消失效 → 单飞 resume + 按 taskId 管理控制器（§4.3.2）。
- **ENG-03 (P0)** `useImageGeneration.ts` — `buildCacheKey`/`claimInFlight`/参考图读取等 async 调用没有 `try/catch`（fire-and-forget），失败变未处理拒绝或卡 loading → 统一入口校验/错误处理（§4.3.2）。
- **ENG-04 (P1)** `useImageGeneration.ts` — `updateInFlightStatus` 等 IndexedDB 写入在生成 try 块内 await，IDB 故障被当成生成失败并取消任务 → 持久化失败不终止上游任务，独立 toast（§4.3.2）。
- **ENG-05 (P0)** `useImageGeneration.ts` `resolveSourceNode` — 找不到 `source.nodeId` 时回退激活节点凭据，4K 重绘/局部重绘可能用别的账号扣费 → 找不到源节点就失败（`GEN_UPSTREAM_FAILED`/明确错误），绝不回退（§3/§4.3.2）。
- **ENG-06 (P1)** `useImageGeneration.ts` — 非 `ApiError` 被映射为 `UNKNOWN` 且带英文异常文本；错误码→中文文案不统一 → 统一 `toApiError` + `getErrorMessage`（§4.2.1）。
- **ENG-07 (P0)** `useImageGeneration.ts` 去重 key — 缺 `outputFormat`/`primaryRefNumber`/`n`/`mode`/模型B/完整对比参数，`nodeKey` 只用 baseUrl 不区分 Key/节点；对比只 hash A 侧 → 规范化全参数 `requestKey`（§4.3.2）。
- **ENG-08 (P1)** `useImageGeneration.ts` — 输入校验/错误路径使用激活节点而非 `overrideNode`，可能给出错误提示或泄漏错误账号；对比模式 modelB 为空时 `task.model` 为 undefined → 任务显式绑定节点快照（§4.3.2）。
- **ENG-09 (P1)** `useImageGeneration.ts` — 香蕉 `taskCount=1` 丢 `n`（需在服务端/UI 明确 n 恒 1 的语义）；`readBananaStream` 不处理无换行尾行/flush/裸 JSON，流结束可能丢结果；两份 NDJSON 解析重复 → 单一流解析器（§4.3.2）。
- **ENG-10 (P0)** `useImageGeneration.ts` 轮询 — 单次轮询 fetch 无超时，挂起后整个批次卡死；下载上游 `image_url` 时带了 `x-api-key` 等凭据头 → 泄漏 API Key 给第三方 → 轮询超时 + 下载仅由自家服务端完成或同源无凭据（§4.2.3/4.3.2）。
- **ENG-11 (P1)** `useImageGeneration.ts` `revokeAwareSetResults` — 在 setState updater 内 `revokeObjectURL`（StrictMode 双调用导致图片失效）；浅拷贝共享 URL；多 part 部分失败泄漏 URL；卸载时未覆盖 `tasks[].result`；`markTerminal` 定时器不清 → object URL 生命周期组件化（§4.3.2/4.3.3）。
- **ENG-12 (P1)** `useImageGeneration.ts` upscale/repaint — 失败只 toast 不写任务错误；busy 时静默；只取 `images[0]` 可能丢多 part；`actionBusyRef` 仅内存，reload/多标签可重复扣费；`source.nodeId` 缺失回退（ENG-05）→ 统一 engine + 持久 claim（§4.3.2）。
- **ENG-13 (P0)** `app/page.tsx` + `useImageGeneration` — 恢复在 `ApiConfigProvider` hydrate 之前/以空 headers 发起，恢复请求缺凭据导致失败；StrictMode effect 双跑 → 等配置 ready + 恢复单飞/锁（§4.3.2）。
- **ENG-14 (P1)** 恢复写历史 — 固定 `n:1`、丢 `mode`/`modelB`，`.catch(()=>{})` 吞掉历史失败 → 用快照完整参数恢复并报告 `HISTORY_WRITE_FAILED`（§4.3.2）。
- **ENG-15 (P2)** `useImageGeneration.ts` — 结果 id `gen-${Date.now()}-${slot}` 多标签/快速提交冲突；mime 未剥参数导致后缀/嗅探错 → crypto.randomUUID/单调 id + 规范化 MIME（§4.3.2/4.3.3）。
- **ENG-16 (P1)** 客户端拼接图例/品牌/蒙版前缀（`UnifiedInputCard`、`useImageGeneration`）→ 服务端长度/安全校验不可信、两条链路文案漂移；改为服务端统一组装（SRV-07/35）。
- **ENG-17 (P1)** `lib/size-map.ts` `pixelSizeFor` 不支持 format — GIF 固定 1024 被误记 degraded；`sizeWarnedRef` 不复位；repaint 缺 dims 默认 1k → 显式 format 参数 + 正确默认（§4.2.4/§4.3.2）。
- **ENG-18 (P1)** `hooks/useNodeBModels.ts` — deps 含 `modelB`/回调，每次选 B 重拉模型；自动校正值来回 ping-pong、无 abort → 按节点/激活 profile 记忆并取消过期请求（§4.3.2）。
- **ENG-19 (P1)** `hooks/useModelCatalog.ts` — 空模型分支不 bump `runId`/不结束 loading，旧响应可覆盖新状态；未检查 `res.ok`；`profileSignature` 漏 `customModels`/`name` → 世代序号 + 完整签名 + 校验响应（§4.3.2）。
- **ENG-20 (P1)** `hooks/usePromptOptimize.ts` — 撤销无条件写回 `baseRef`，覆盖期间用户手动编辑；请求无超时/abort，卸载后 toast/setState → 撤销前校验文本未变 + 可中止（§4.3.2/§4.2.5）。
- **ENG-21 (P0)** `useInFlightRecovery.ts` + `recoverInFlight` — 无 cleanup，StrictMode 挂载两次；`recoverInFlight` 无去重且恢复后立刻 release；恢复期间重复建轮询 → 恢复单飞 + Web Locks + 保持 claim 到终态（§4.3.2）。
- **ENG-22 (P1)** `hooks/useHistoryRecords.ts` — 每次删除/加载都 `getAllHistory` 读全量 base64；异常未捕获，删除失败静默 → 分页/单条操作/错误 toast（§4.3.1）。
- **ENG-23 (P1)** `useImageGeneration.ts`、`UnifiedInputCard` — 参考图 base64→fetch→Blob、香蕉 Blob→ArrayBuffer→base64 往返；每次点击对完整 dataURL 做 SHA-256；恢复时两次 getAll → Blob 一等公民 + 内容哈希缓存（§4.3.2/4.3.3）。
- **ENG-24 (P1)** `app/page.tsx` + hook — 轮询每次更新都替换整个 tasks 数组触发全页重渲染；`overrideNode`/`nodeB` 每次新建对象导致回调/effect 抖动 → 细粒度 selector + 稳定化依赖（§4.3.2/4.3.4）。
- **ENG-25 (P2)** `useTheme`/`sonner` 无共享 Provider、主题状态分裂；`useAutoGrowTextarea` 无 ResizeObserver；`useModels.ts` 全文件死码且 catch 不设错误 → 删除/合并（§4.3.4）。
- **ENG-26 (P1)** 恢复/回填时不回填全部参数（n/outputFormat/compareMode/refQuality/banana 字段），见 UI-09；历史记录 `quality`/`mode`/`n` 对香蕉旧记录丢失（DATA-23）→ 完整参数快照（§4.3.2）。
- **ENG-27 (P1)** in-flight 快照包含 API Key（整个 node 对象），持久化敏感凭据；快照存储每次重写整批 → 快照仅存 nodeId/baseUrl/proxyUrl，按 nodeId 现查 key（§4.3.1）。


### 6.3 客户端数据层 / 通用库

- **DATA-01 (P0)** `lib/db.ts` in-flight — 5 分钟 TTL 只看 `startedAt`、无心跳/`updatedAt`，边界 `<`/`<=`/`>` 也不一致 → 租约 + 心跳 + 单事务（§4.3.1）。
- **DATA-02 (P0)** `lib/db.ts` `updateInFlightStatus`/`updateInFlightTasks` — 非原子 get+put，并发更新会丢 `taskId`/`tasks` → 单事务 readwrite 原子更新。
- **DATA-03 (P0)** `lib/probe-size.ts` `probeMaxTier` — 任何失败（401/429/网络/坏 NDJSON）都被记 unsupported 并强制 asyncMode=skip；无 abort/超时 → 仅成功但像素偏小才记 degraded；失败不记结论、不强制 skip、可中止（§4.3.1）。
- **DATA-04 (P1)** `lib/size-map.ts` `pixelSizeFor` — 未接受 format，GIF 固定 1024 与请求尺寸不符，生成后被误记 degraded → format 参数（§4.2.4/4.3.2）。
- **DATA-05 (P0)** `lib/svg-layers.ts` `buildSvgLayerOnly` — 丢根级 `defs`/`style`/`gradient`，单层导出内容缺资源 → 保留资源闭包（§4.3.3）。
- **DATA-06 (P0)** `lib/svg-layers.ts` — 图层 id 重复/冲突、`MAX_LAYERS=40` 静默截断、有 `<g>` 时忽略其他直接子元素 → 全直接子元素、id 唯一化、超限显式提示（§4.3.3）。
- **DATA-07 (P0)** `lib/mask-image.ts` — 蒙版全尺寸 canvas + 同步 `toDataURL`，空串不校验；大图卡主线程/上传失败 → ≤2048 离屏 + `toBlob` + 校验非空（§4.3.3）。
- **DATA-08 (P1)** `lib/db.ts` `getDB` — 并发首次 `openDB` 竞争；未处理 `blocked`/`versionchange`（多标签升级挂死）→ 单例 promise + 事件处理（§4.3.1）。
- **DATA-09 (P0)** `lib/node-capability.ts`、`lib/node-size-capability.ts`、`lib/user-settings.ts` — localStorage JSON.parse 无校验，存了 `null`/坏值就崩溃（`getNodeCapability` 在 try 外调用、`readAll()[nodeId]`、`"null"`）→ zod 校验 + 坏键清理（§4.3.1）。
- **DATA-10 (P1)** capability 键只按 profile id，不按 baseUrl/Key/模型指纹，换节点/换 Key 沿用旧能力结论 → 指纹键（§4.3.1）。
- **DATA-11 (P1)** `lib/cache-key.ts` — key 缺 outputFormat/n/mode/primaryRef/香蕉选项，nodeKey 只用 baseUrl；`crypto.subtle` 失败无 catch；每次点击对全量 dataURL 重新哈希 → 全参数规范 key + 添加时缓存 hash（§4.3.2）。
- **DATA-12 (P1)** `lib/api-config-context.tsx` — 不处理 `storage.clear`（key=null）同步；跨标签读改写丢更新；写入失败静默 → store 集中管理 + 事件同步 + 写失败提示（§4.3.1）。
- **DATA-13 (P2)** `lib/api-config-context.tsx` / `user-settings.ts` — `writeStorage`/saveSettings 失败静默（用户设置看似保存其实没存）→ toast 并暴露错误（§4.3.1）。
- **DATA-14 (P1)** `lib/probe-size.ts` — NDJSON 解析不认普通 JSON 响应、错误字段不统一、`res.text()` 整包读取 → 共用流解析器 + 大小上限（§4.2.4/4.3.1）。
- **DATA-15 (P1)** `lib/image-actions.ts` — `extOf` 对带参数 MIME 判错；下载失败仅 console；object URL 1s 过早 revoke；相册保存传巨型 dataURL；批量失败无汇总 toast → 修 extOf、10s 延迟回收、分块 base64、汇总 toast（§4.3.3）。
- **DATA-16 (P0)** `lib/svg-layers.ts` / SVG 导出 — 不消毒活动内容（脚本/事件/外链/foreignObject），下载或直开可执行脚本 → 输出消毒（§4.3.3）。
- **DATA-17 (P1)** `lib/db.ts` `isQuotaError` — 漏 Firefox `code 1014`，配额错误被当普通错误 → 补全判定（§4.3.1）。
- **DATA-18 (P1)** `lib/image-alpha.ts` — `imageHasAlphaFromB64` 未 `try/finally` 关 bitmap；只查 PNG/WebP；64×64 采样漏小透明区 → 全图分条/采样+边角抽检 + 正确释放（§4.3.3）。
- **DATA-19 (P1)** `lib/error-origin.ts`、`lib/prompt-fix-suggestions.ts` — 错误分类顺序/关键词误判，把网络错归成提示词问题 → 先按错误码/域分类再文本规则（§4.2.1/4.3.4）。
- **DATA-20 (P1)** `lib/size-map.ts` — 用对象直接 `map[size]` 会命中原型链（`constructor`/`toString`）；导出表可变 → `Map`/`Object.create(null)` + `Object.freeze`（§4.2.4）。
- **DATA-21 (P1)** `lib/result-groups.ts` — 结果组只看首个 label；`compareGroup` 与普通 `groupKey` 成员互相抢占/错分组 → 显式分组规则与测试（§4.3.2）。
- **DATA-22 (P1)** `lib/api-config-context.tsx` 旧键迁移 — profile 不存在时仍删除旧 `optimize-node`；共享可变 `EMPTY_OPTIMIZE_CONFIG`；时钟排序在时钟偏移下不稳定；旧 bananas 记录未进 `byModeCreated` 索引 → 迁移修复 + 显式排序字段（§4.3.1）。
- **DATA-23 (P0)** `lib/db.ts` 性能 — `getAllHistory`/`dropOldestHistory` 全量读 base64；启动 `cleanExpiredCache` 扫死 store；恢复两次 getAll；能力 map 每次全量序列化；历史页每条全尺寸图 → v5 元数据/Blob 分离 + 游标/分页（§4.3.1）。
- **DATA-24 (P2)** 死代码 — `db.ts` 的 `getHistory/deleteHistoryBatch/updateHistory/getPromptCache/setPromptCache/clearPromptCache`、`prompt_cache` store、`hooks/useModels.ts`、`ui/bottom-sheet.tsx`、`ui/picker-sheet.tsx`、`next-themes`、`shadcn` 运行时依赖、`.trae` 等 → 删除（§4.4/PRJ）。
- **DATA-25 (P1)** 历史记录以 base64 存储（每条全尺寸）是历史膨胀根因；删除/清空时未级联清理图片/缩略图（新模型设计）→ images/thumbs 独立 store + 同事务级联（§4.3.1）。

### 6.4 UI / 交互 / 可访问性

- **UI-01 (P0)** `components/HistoryDrawer.tsx`/`HistoryList.tsx` — 抽屉渲染每条全尺寸 base64（无懒加载/虚拟化），叠加 `getAllHistory` 全量读取，数百 MB 直接卡死 → 虚拟列表 + 缩略图 + 分页（§4.3.4）。
- **UI-02 (P0)** `app/page.tsx`/`UnifiedInputCard`/`ColorPicker`/`RegionRepaintDialog` — 每次敲 prompt 全页重渲染（页面持有 prompt 与 results，卡片未 memo）；ColorPicker 每个 pointermove 重渲整张输入卡；重绘每个 pointermove 重设 canvas 尺寸并复制全部笔画重画 → 拆组件/细粒度订阅/rAF 合帧/draft 层（§4.3.2/4.3.4）。
- **UI-03 (P1)** `ResultCard`、`HistoryList`、`SettingsDialog` 节点行 — 可点击 `div` 无 `role`/`tabIndex`/键盘激活；对话框无 focus trap/restore/inert → base-ui 原语/原生按钮 + 焦点管理（§4.3.4）。
- **UI-04 (P1)** `SettingsDialog` — 假 tablist（无 role=tab/aria-selected/tabpanel/方向键）；`ColorPicker` 的 `role=slider` 无键盘；`NodeSwitcher` listbox 无键盘/Esc；`SelectChip` 无方向键/Enter/typeahead → base-ui Tabs/Slider/Listbox（§4.3.4）。
- **UI-05 (P1)** `UnifiedInputCard` @提及弹层 — 无 IME composition 守卫（中文输入 Enter/Tab 误选）；无 listbox/option 语义；无点击外部关闭；滚动后不跟随 → 修正（§4.3.4）。
- **UI-06 (P1)** `app/page.tsx` 返回键 — 只处理查看器/历史/退出，Settings/RegionRepaint/RelayLog/SelectChip/提及弹层打开时按返回直接退出 App → `BackStackProvider` 全模态入栈（§4.3.4）。
- **UI-07 (P1)** 对话框 body scroll lock — 嵌套弹窗（Viewer→RelayLog 等）各自恢复 overflow，关闭一个可能提前解锁/永久锁死 → 统一引用计数锁管理（§4.3.4）。
- **UI-08 (P1)** `ImageViewer` — `aria-modal` 但背景未 inert、无焦点陷阱/恢复；全局 `keydown` 在其它弹窗打开时仍抢箭头/缩放 → 仅顶层模态响应 + 焦点管理（§4.3.4）。
- **UI-09 (P1)** `app/page.tsx` `handleSelectRecord` — 回填只恢复 prompt/model/modelB/size/quality/mode/results，丢 n/outputFormat/compareMode/refQuality/banana 选项/primaryRef/nodeB → 完整参数恢复（§4.3.4）。
- **UI-10 (P1)** `HistoryDrawer`/`HistoryList` — 删除/清空失败未捕获、无错误提示；清除失败仍关闭确认态 → 错误 toast + 状态正确（§4.3.4）。
- **UI-11 (P1)** `RegionRepaintDialog` — 无 dialog 语义/Esc/滚动锁/焦点管理；`onSubmit` rejection 未捕获；pointercancel 留半笔；busy 关闭后仍可能继续提交 → 统一 Dialog + 状态机（§4.3.3/4.3.4）。
- **UI-12 (P1)** `SettingsDialog` — 提示词优化 tab 的聊天模型列表每次击键都请求 `/api/models`，无防抖/abort，慢响应可覆盖新输入 → 防抖 300ms + AbortController + 序号（§4.3.4）。
- **UI-14 (P1)** `app/layout.tsx`/`useTheme`/`sonner` — 主题脚本缺失导致 FOUC；sonner 使用 `next-themes` 但无 Provider，toast 主题与页面分裂 → ThemeScript + 显式 theme + 移除 next-themes（§4.3.4）。
- **UI-15 (P1)** `ImageViewer` SVG 图层 — 每次切换都重新 fetch/parse/序列化全部 SVG，并新建 blob URL + key remount 导致整图重载闪烁 → 解析一次缓存 + 仅 hidden 变化时序列化（§4.3.3/4.3.4）。
- **UI-16 (P2)** `ImageViewer` — SVG fetch 无 abort，关闭查看器后仍占请求 → AbortController（§4.3.4）。
- **UI-17 (P1)** `FadeInImage` — 加载失败态不随 `src` 变化重置，换图后仍显示失败占位 → 状态由 src 派生/effect 重置（§4.3.4）。
- **UI-18 (P2)** `SecretInput`/复制按钮 — 定时器（1.5s/1.2s 复制反馈、focus setTimeout）未清理，卸载后 setState → 清理函数（§4.3.4）。
- **UI-19 (P1)** `RelayLogDialog` — 无请求序号/取消，打开 A 后切 B 时 A 的慢响应覆盖 B → AbortController + 序号守卫（§4.3.4）。
- **UI-20 (P1)** `BalanceChip` — 请求失败不清旧值、卸载后 setState；刷新与切换节点竞态 → 取消/序号 + 挂载检查 + 错误态展示（§4.3.4）。
- **UI-21 (P2)** `SettingsDialog` — 测试连接状态在 accessToken 被修改后不清除，显示与当前输入不符的「已通过」→ 输入变化即重置测试状态（§4.3.4）。
- **UI-22 (P2)** `NodeSwitcher` — 无 Esc/键盘关闭；配置节点被清空后仍显示旧选中 → 统一 Listbox + 空态校正（§4.3.4）。
- **UI-23 (P2)** `app/page.tsx` `handleProbeSize` — 无 try/catch，异常后 running 状态卡死 → finally 复位 + 可中止（§4.3.4）。
- **UI-24 (P1)** `app/banana-probe/page.tsx` — 步骤按钮仅按 running 禁用，已跑过的步骤可并发重复点击重复扣费；卸载不 abort；alpha 全像素主线程扫描；「复制报告」无反馈 → 按步骤状态禁用/单飞 + 卸载中止 + 降采样/worker 或异步 + 复制 toast（§4.3.4）。
- **UI-25 (P2)** 全局多层 `z-index`（viewer 70、relay 75、chip 60、repaint 50）硬编码，嵌套/新弹窗易覆盖错乱 → 统一层级常量 + 顶层模态栈（§4.3.4）。
- **UI-26 (P1)** Header/ImageViewer 顶栏窄屏（360px）溢出；Settings/Repaint 移动端无适配 → 响应式布局 + 可滚动窄屏 Dialog（§4.3.4）。
- **UI-27 (P2)** `app/globals.css` `@custom-variant dark (&:is(.dark *))` 不匹配 `html.dark` 自身，根元素暗色样式失效 → 修正选择器（§4.3.4）。
- **UI-28 (P2)** `ImageViewer` 触摸 — 无 pinch zoom（只看第一指），touchend 偏移可能沿用旧值 → 双指缩放/状态重置（§4.3.4）。
- **UI-29 (P2)** `SecretInput` — 各复制按钮 `aria-label` 全是「复制 API Key」，屏幕阅读器无法区分 → 传入字段名（§4.3.4）。
- **UI-30 (P2)** @提及弹层 — 页面滚动后不关闭/不重定位（仅 resize 处理）→ scroll 关闭或重定位（§4.3.4）。
- **UI-31 (P2)** 结果/历史渲染性能 — `buildResultRenderItems` O(n²) `findIndex`；TaskList 每次 reduce 全量；HistoryList 每次 `toLocaleString`；InputCard 整体重渲 →  Map 索引/记忆化/抽离（§4.3.4）。
- **UI-32 (P2)** 重型组件静态导入（Viewer/Repaint/RelayLog/ColorPicker）加大首屏包；每卡动画/backdrop-blur/group-hover blur 造成移动端掉帧 → dynamic import + CSS 精简（§4.3.4）。
- **UI-33 (P2)** `SettingsDialog` — 无 `<form>`，Enter 不保存；新建/保存缺少错误呈现路径 → 表单语义 + 保存结果反馈（§4.3.4）。
- **UI-34 (P2)** `ColorPicker` fallback `#BB800C` 未校验、hex 输入无反馈；替换为原生 `input type=color` + hex 字段后删除 300 行手写 HSV → ColorField（§4.3.4）。

### 6.5 项目工程 / 平台 / 运维

- **PRJ-01 (P0)** 无自动化测试/CI：`tsc`/lint 未在 CI 跑；`.github/workflows/android-apk.yml` 仅 workflow_dispatch 且只构建 APK；`.gitignore` 的 `test-*.js/json/generate-*.js` 规则会隐藏真测试 → vitest/Playwright + CI（lint/typecheck/test/build）+ `.gitignore` 修正（§4.4/§9）。
- **PRJ-02 (P0)** `cap-www/index.html` 离线重试跳到错误域名 `image-gen-app-rho.vercel.app`（应为 `ineedjz.us.ci`；旧域名目标，2026-12-23 起已改 IP HTTPS `https://117.72.16.110:8443`），Android 内置副本同步错误 → 修正源与生成流程（§4.3.4）。
- **PRJ-03 (P0)** `android/app/src/main/AndroidManifest.xml` `allowBackup=true` 可备份 localStorage（含 API Key/访问令牌）→ 设 `allowBackup=false`/备份规则排除 WebView 数据（§4.3.4/§10）。
- **PRJ-04 (P1)** `public/apk/app-release.apk`（4.16MB）被仓库跟踪且未被引用；188 个未跟踪文件约 99MB（`design-demos/` 90MB、`archify`、`shots-tmp`、临时图）；`.cf-browser-profile` 296MB 已忽略但含登录态严禁提交；工作树脏（12 改 +1366/-107 香蕉未提交）→ 先提交/备份当前工作，重设计分支隔离；清理不必要资产（§11）。
- **PRJ-05 (P1)** 文档漂移：`docs/archify` 仍写 60s 缓存、`/api/balance`、Electron；README env 列表缺 `OPENAI_*` 与 `BANANA_TIMEOUT_MS`；本地 `.env` 的 `IMAGE_GEN_*` 全未使用；`docs/review-2026-09/REVIEW.md` 的 A-6/A-7/A-10/A-11/S-* 问题在重设计中逐项关闭 → 重写文档/README/环境变量表并保留历史决策（§11）。
- **PRJ-06 (P1)** 运行时未钉：无 `engines`/`.nvmrc`/`packageManager`，undici/wrangler/capacitor 实际要求 Node ≥22.19；仅 `package-lock.json` → 加 engines + .nvmrc + packageManager（§4.4）。
- **PRJ-07 (P2)** 依赖卫生：`shadcn` 在 runtime deps、`next-themes` 基本未用、`@types/node` 20 配 Node 22、lockfile 有 119 个重名重复条目；`overrides.sharp` 保持不动 → 清理并更新锁文件（§4.4）。
- **PRJ-08 (P1)** `/api/banana/probe` 与页面无鉴权/无限流，公开部署可被他人消耗额度（BYO 架构固有，但探测页更暴露）→ 保留工具但文档披露、页内并发守卫/中止，必要时仅本地启用（§10）。
- **PRJ-09 (P1)** 仓库卫生/脚手架：`.trae/`、旧 `scripts/` 坏脚本、过期 `.env` 变量、未引用的 `public/apk` 应清理；`.github` 只含 APK 工作流 → 新增 CI 工作流（§4.4/§11）。
- **PRJ-10 (P2)** `cap-www` 由 `generate-cap-assets.js` 手工生成，与 Android 资源、离线页容易漂移；release 未纳入 CI 校验 → 加入构建/同步检查（§4.3.4）。
- **PRJ-11 (P1)** 部署安全基线仅文档约束：公开部署若误配 `OPENAI_API_KEY` 等于开放额度，且 BYO 端点是开放中继（x-base-url 任意上游）无鉴权/限流；README 禁止自写 Basic Auth（Android WebView 401 体验）→ 保持架构，补部署自检清单/code review 项（§10）。
- **PRJ-12 (P2)** 基准缺失：没有可复现的旧实现基线（历史打开、键入、提交前处理、服务端自有耗时/字节），删除旧实现后无法证明 100× → 第一阶段先建基准并留档（§7）。
- **PRJ-13 (P2)** `docs/superpowers/plans` 旧计划与 spec 未更新，后续执行易被旧契约误导 → 本 spec/plan 落盘并标注旧计划已归档（§11）。
- **PRJ-14 (P1)** dev server 路由表失效的已知坑（Turbopack watcher 漏注册 route.ts）与校验方法只在 AGENTS.md → 写入 RUNBOOK/README，避免误判新路由 404（§11）。

## 7. 性能工程：把“100 倍”变成可测门槛

### 7.1 夹具与测量口径
- 所有测量使用同一台机器、同一 Node/Chromium 版本、关闭节流与扩展、独立临时浏览器 profile（**不得使用 `.cf-browser-profile`**）。上游一律本地 mock、零延迟，结果只反映应用自有开销；模型推理时间、外网 RTT、平台冷启动只记录在报告备注，不计入性能判定。
- 固定夹具由 `tools/perf/fixtures.ts` 在运行时确定性生成，不入库大文件：
  - **H1 历史小夹具**：20 条标准记录 × 4 张 1024×1024 PNG（伪随机灰度噪声保证不可压缩；新版夹具实现实测 H1 旧库 base64 约 112MB，低于原估算 150MB，已在基线 JSON 注记），另 1 条 banana 记录含 1 张 SVG + 2 张 PNG。
  - **H2 历史上限夹具**：100 条标准记录 × 4 张（旧 base64 总量实测约 616MB）+ 20 条 banana 记录。用于新实现的内存/读取字节/虚拟列表验收；旧实现若 60s 未完成或标签页崩溃，如实记录「超时/崩溃（>60s）」作为下界。
  - **R1 参考图夹具**：4 张 4096×4096 原始 PNG（每张约 4MB）+ 4 张触发 auto 档压缩的大图。
  - **G1 结果夹具**：4 组 × 5 张 = 20 个 1024 PNG 结果。
  - **S1 服务端夹具**：4 张共 4MB 参考图的 multipart `/api/generate` 请求；**S2** 16MB PNG 内容下载；**S3** 50 次顺序代理请求（同一 `proxyUrl`，mock 代理/上游）。
- 工具：浏览器路径用 Playwright（`page.evaluate` + PerformanceObserver longtask/measure + React Profiler 渲染计数）；Node 路径用 Vitest bench 函数（预热 5 次、30 次取 p95 `performance.now()`）；内存用 CDP `Runtime.getHeapUsage` 与 Node `process.memoryUsage().heapUsed` 峰值。原始 JSON 存 `docs/reports/perf/2026-12-15-baseline.json` 与 `final.json`，报告 `docs/reports/perf/PERF-REPORT.md` 记录机器信息、命令与对比表。
- **旧基线必须先于任何旧代码删除/改写捕获**：`tools/perf/old/` 按旧 IndexedDB v4 schema 写入 H1/H2，驱动旧页面与旧 API 路由（固定端口 + 本地 mock 上游），结果先提交入库。旧路径崩溃/超时也照实记录。

### 7.2 硬 SLO 与 100× 锚点

| 编号 | 指标（应用自有开销） | 夹具 | 新实现硬 SLO | 100× 锚点 |
|---|---|---|---|---|
| P-01 | 历史抽屉打开到可交互（首屏行已绘制，缩略图可异步补齐） | H1 | p95 ≤ 150ms 且相对旧基线实测值 ≥5× | 否（旧基线实测 756.6ms，无法达到 100×；见基线 JSON 与本表下方说明） |
| P-02 | 历史抽屉打开（上限容量）；本次打开从 IndexedDB 读取的字节数；JS heap 增量 | H2 | p95 ≤ 200ms；读取 ≤ 1MB；heap 增量 ≤ 40MB | 是（读取字节：旧读全部 base64 ≥500MB，新 ≤1MB，≥500×） |
| P-03 | 历史继续滚动一页（20 条元数据 + 20 缩略图） | H2 | p95 ≤ 60ms；不触发全量 `getAll` | 否 |
| P-04 | 键入一个字符（G1 已渲染、无任务）input→React commit | G1 | p95 ≤ 4ms；ResultGrid 重渲染次数 = 0 | 否 |
| P-05 | 进度/状态更新一条任务（20 个并发任务 + G1） | G1 | p95 ≤ 4ms；ResultGrid 重渲染 = 0，其他任务行重渲染 = 0 | 否 |
| P-06 | 点击生成到发出首个 HTTP 请求（R1 已添加完毕） | R1 | p95 ≤ 30ms；不得二次全量哈希/压缩图片 | 否 |
| P-07 | 遮罩 pointermove 事件处理（源图 4096×4096）；提交重绘到发出请求 | R1 源图 | 事件处理 p95 ≤ 2ms 且 rAF 合帧；提交 ≤ 400ms（含 ≤2048 蒙版渲染与 `toBlob`） | 否 |
| P-08 | SVG 图层切换→画面更新（1MB、40 层、首次已解析） | 生成 SVG 夹具 | p95 ≤ 50ms；解析次数 = 1；网络请求 = 0；对象 URL 每次切换最多新建 1 个且旧 URL 被回收 | 否 |
| P-09 | `/api/generate` async 从 handler 入口到向上游发出请求（S1，4MB 上传，mock 上游即时） | S1 | p95 ≤ 30ms；请求体只读 1 遍；无整包再复制 | 否 |
| P-10 | 同步 NDJSON：首个响应字节；上游返回后 result 帧写出延迟；客户端断开后上游中止 | S1 + mock 延迟 2s | 首字节 ≤ 20ms；result 帧 ≤ 50ms；断开后 ≤ 200ms abort 且清空全部计时器 | 否 |
| P-11 | `/api/task/:id/content` 下载 S2（16MB）：首字节；峰值额外内存 | S2 | 首字节 ≤ 50ms；峰值 ≤ 2MB；无 base64；超过 `maxResponseBytes`（默认 16MB）中止 | 否 |
| P-12 | 代理连接复用：S3 50 次顺序请求的 `ProxyAgent` 构造次数；8 个不同 `proxyUrl` 的缓存上限与淘汰关闭 | S3 | 构造次数 = 1（仅首次），其后 0；缓存 ≤ 8 且淘汰即 `close()`；dispose 关闭全部 | 是（旧：每请求 1 个，50 次构造且泄漏） |

- **100× 验收口径**：所有 P 行都达到硬 SLO，且所有「100× 锚点=是」的行（P-02 读取字节、P-12 ProxyAgent 构造次数）在同夹具实测中达到 ≥100× 或旧实现超时/崩溃并记录下界。P-01 旧基线实测 756.6ms（H1 旧实现打开 3 次样本），达不到 100× 锚点假设的 ≥15s，降级为「p95 ≤ 150ms 且 ≥5× 实测比值」，不得在报告里宣称 P-01 为 100×。未列入表的路径不纳入 100× 声明；模型推理时间明确排除。任何一项不达标即未完成。

### 7.3 CI 结构性门槛（不依赖机器速度）
以下断言用 fake timers、注入依赖与 spy 实现，在 CI 中硬失败：
- 历史：打开 H1/H2 时 `getAll` 调用为 0、只读 ≤20 条元数据；history/结果元数据中不含 `b64_json` 或 `data:image`；缩略图尺寸 ≤320；
- 渲染：键入/单任务更新时 ResultGrid 渲染计数为 0；任务更新只重渲目标行；
- 提交前：同一参考图的 `contentHash` 只计算一次（添加时），点击生成时图片解码/压缩调用为 0；
- 遮罩：pointermove 不创建/不重设全尺寸 canvas，渲染只发生在提交或 rAF 合帧；
- SVG：fetch/DOMParser 各 1 次，切换图层不重新 fetch/parse；
- 服务端：请求体读取只发生 1 遍；NDJSON 不在写出前把整个流拼成字符串；content 路由逐块转发；同 proxyUrl 的 Agent 缓存命中且淘汰会 close；
- 存储：in-flight 快照不含 `apiKey`/`accessToken`；历史写入不包含 base64 二次编码。
`npm run perf` 是人工门槛；CI 运行 `npm run perf:ci`（同一脚本的结构性断言 + 放宽 3 倍的时序断言），时序超限在 CI 中记 warning，在 `main` 的 release 检查中记 failure。

### 7.4 性能回归规则
- 任何触及历史、轮询、渲染、遮罩、SVG、服务端流的功能变更都必须同步更新对应结构性测试；触及 P 表指标时重跑 `npm run perf` 并把 diff 附在 PR/提交说明。
- 禁止项由测试或 review 强制：定时轮询、全量读取 base64、store 中保存对象 URL、在 React render 中做解码/哈希、每请求新建 ProxyAgent、非流式整包缓冲大响应。

## 8. 代码预算与度量

### 8.1 计数规则与工具
- 新增 `tools/loc.mjs`：用 TypeScript scanner 统计 `app/`、`components/`、`hooks/`、`lib/` 下 `.ts/.tsx`（排除 `*.test.*`、`*.spec.*`、`*.d.ts`）的**含代码 token 的物理行**。空行、只含注释的行不计；字符串、模板字符串与 JSX 文本计入；行尾注释不改变该行计数。输出分模块/分文件 JSON 与 Markdown 摘要，并校验单文件上限。
- **基线冻结**：工具落地后立即在 WIP 快照（`wip/pre-redesign-2026-12-15`）上运行一次，结果写 `docs/reports/loc-baseline.json` 作为唯一可比基线。工具实测 2026-12-15：**88 个文件、11,769 code 行**（app 2,423 / components 4,525 / hooks 1,867 / lib 2,954），比 §2.1 的 11,319 多 450 行（+3.98%，原先 components 少计 451 行、app 多计 1 行造成）；预算绝对值保持 ≤3,200 不变，削减比例按下表以工具结果重算（-72.8%）。
- 计数只含产品运行时代码：测试（`tests/**` 及同目录测试文件）、`tools/**`、`scripts/**`、CSS、配置、生成的图标与文档一律不计。迁移代码、兼容适配与错误表都计入预算，不能藏到被排除目录。

### 8.2 预算表

| 模块 | 基线 code 行 | 预算 code 行 | 相对基线 |
|---|---:|---:|---:|
| `app/`（页面、layout、error、banana-probe、catch-all API 入口） | 2,423 | ≤ 200 | -91.7% |
| `components/`（含全部 UI 原语，不再生成 shadcn 副本） | 4,525 | ≤ 1,150 | -74.6% |
| `hooks/`（只留 React 薄绑定） | 1,867 | ≤ 100 | -94.6% |
| `lib/core/`（规则、提示词、香蕉、错误、schema） | 新 | ≤ 350 | — |
| `lib/server/`（路由、guard、http、upstream、generate、optimize、models、relay、probe） | 新 | ≤ 800 | — |
| `lib/client/`（db、storage、state、engine、images、svg、relay） | 新 | ≤ 600 | — |
| `lib/` 小计 | 2,954 | ≤ 1,750 | -40.8% |
| **合计** | **11,769** | **≤ 3,200** | **-72.8%** |
| 拉伸目标（报告，不单独硬卡） | — | ≤ 2,800 | -76.2% |

> **2026-12-23 用户签核后的生效预算**：app 133、components 6,480、hooks 100（当前 0）、lib/core 1,456、lib/server 3,664、lib/client 7,703、lib 小计 12,942（含 libOther 119）、合计 19,555、单文件上限 1,775（按 `f249dad` 实测刷新；`f249dad` 之前的签核基线为 19,491）。上表保留原始设计目标作为历史记录。

- **单文件上限**：任何产品 `.ts/.tsx` 文件 ≤ 350 code 行（测试不计）。超过即拆分，避免旧版 1,353 行单文件重现。
- 预算不包含测试；因此测试可以充分大，不能用“省测试”换预算。UI 原语直接使用 `@base-ui/react` 或手写极小封装，禁止把库源码/生成物拷进仓库充数。

### 8.3 门禁与反作弊
- `npm run loc` 输出报告；`npm run loc:gate` 检查总量 ≤ 19,555、模块 ≤ 预算、单文件 ≤ 1,775（2026-12-23 用户签核放宽后的实际规模，按 `f249dad` 刷新），违规时列出文件与超出量并 exit 1。
- 阶段 B–E 期间新旧实现并存，总量必然超出预算；这些阶段的每任务门禁是 lint + typecheck + 相关测试。**最终切换任务**删除旧实现后必须通过 `loc:gate`，从该提交起 `npm run check`（以及 CI）始终包含 `loc:gate`。
- 超出预算时的唯一合法手段：合并重复逻辑、删除死代码/无用户价值的抽象、用已验证的库替代手写基础设施、简化状态派生。禁止：删除功能、删错误处理/安全校验、删测试、压行/代码高尔夫、`any`、动态 `eval`、把代码搬进不计数的目录（测试内嵌实现、脚本生成源码等出现即为违规）。
- **功能保留优先于行数目标（用户 2026-12-15 明确要求现有功能一项不能少）**：若全部功能与测试均已实现而 `loc:gate` 仍超预算，不得为过门禁删功能、藏入口或放宽测试；应停止并报告超出的模块与原因，由用户决定放宽行数预算。
- 用户若坚持 90%（≤1,132 行），必须同步裁剪 §5 功能；在本计划默认假设下不实施该选项（见 §12 S1）。

## 9. 测试策略与完成证据

### 9.1 工具链与目录
- 测试栈：Vitest（Node 与 happy-dom 两个 project）、`@vitest/coverage-v8`、`@testing-library/react`、`@testing-library/user-event`、`fake-indexeddb`、`@playwright/test`（Chromium；移动项目用 360×640 + `hasTouch`）。
- 目录：`tests/core/`、`tests/server/`、`tests/client/`、`tests/ui/`、`tests/e2e/`、`tests/fixtures/`、`tests/helpers/`、`tests/traceability.test.ts`。测试与工具不计入 LOC，也不受 `.gitignore` 中 `test-*` 规则屏蔽（删除这三条忽略规则）。
- 依赖注入让核心可测：`createEngine(deps)`、`handleApi(request, path, deps)`、`createHttpClient(deps)` 的 fetch/DNS/时钟/随机数/锁/存储全部可替换；Node 集成测试另起 `tests/helpers/mockUpstream.ts`（127.0.0.1 随机端口，记录请求并可脚本化响应/断流/延迟/中止），用于真实 undici、NDJSON 保活、中止与 E2E 的本地上游。
- E2E 运行 `next build` 后的生产服务（端口 3100），以 `SSRF_ALLOW_LOOPBACK=1`、`x-base-url=http://127.0.0.1:<mockPort>` 注入设置；不触达真实上游、不花钱。Playwright `addInitScript` 写 localStorage/IndexedDB 夹具。
- TDD：每个任务的测试先写、先运行并确认按预期失败，再写实现；提交信息注明任务号。禁止 `.only`/无说明 `.skip`，CI 用 grep 拒绝。

### 9.2 分层与覆盖要求
- **L1 core 单测**：错误契约与状态表、所有提示词拼装（标准图例/主体句/GIF 包装/香蕉图例/品牌前缀/蒙版前缀，逐字断言）、尺寸/质量/GIF/SVG/香蕉 tier 规则、zod schema 边界。
- **L2 server 测试**：`handleApi` 注入假 HTTP；另有真实 undici 集成测试。逐请求断言路由、方法、鉴权头、BaseURL 拼接（尾斜杠、`/v1`、query、Gemini 路径逐段编码）、multipart 部件及 `charset=utf-8`、错误码/HTTP 状态、细节截断 300、NDJSON 帧顺序与心跳（fake timers）、超时/平台 clamp、客户端 abort 传递、chunked 超限 413、SSRF 大表（IPv4/IPv6 映射/NAT64/6to4/重定向/DNS 注入/代理回环开关）、`/api/models` 错误信封与关键词（含 imagen）、relay 并行取汇率与 `approximate`、probe 复用同一 client、旧端点/旧字段兼容。
- **L3 client 测试**：`fake-indexeddb` 测 v5 CRUD、游标驱逐、配额（含 Firefox 1014）与 20% 重试、非配额报错、降级内存、迁移 fixture（旧 v4 库 + 旧 in_flight，移动语义、中断续跑、幂等、不含密钥、回滚库仍可读）；storage zod/旧键迁移/坏键清理/写失败/跨标签；engine 用 fake timers 与假 fetch 测 async 轮询退避、同步流、取消、300s 超时与继续等待、恢复只续查不 POST、StrictMode 单飞、多标签锁、claim/lease 心跳与 takeover、对比/香蕉/重绘/4K、requestKey 完整参数、历史失败不丢结果、无缓存；images/mask/svg/relay 纯逻辑。
- **L4 UI 测试**：Testing Library 覆盖 §5 中所有 `tests/ui/*` 行；显式断言可访问性（role/name/aria-pressed/焦点陷阱与恢复/Esc/方向键/Home/End/Enter/IME composition、点击目标语义），360×640 无横向溢出，主题首帧 class，返回键栈顺序（mock Capacitor App 插件），历史虚拟列表只渲染可视行。
- **L5 E2E**：mock 上游驱动标准 async 提交流程、同步流回退、刷新后恢复/继续等待（缩短超时不靠真实 5 分钟：用测试参数注入或在页面设置可注入的 engine 时钟/超时；默认生产值不变）、对比、香蕉透明/SVG 图层（多 part 分组）/4K 重绘/局部重绘、历史回填、旧 v4 迁移、余额/日志（mock relay 接口）、键盘操作查看器、移动视口布局。真实 5 分钟超时/10s 心跳只在单元测试与 L2 fake-timer 测试中验证。
- **L6 契约与迁移夹具**：旧版真实请求（multipart 旧字段、香蕉 JSON、旧 NDJSON 帧、旧错误体）在新服务端上得到兼容响应；旧版响应/IndexedDB 记录形状 fixture 供迁移与回填测试。夹具为小型合成文件，提交入库。
- **L7 真实上游手工 smoke（不在 CI）**：见 §9.4，必须由用户/授权者用真实 Key 在 preview 环境执行并记入验收报告；上游已知限制（中转不尊重 mask、部分中转忽略透明背景等）只验证流程不承诺画面局部性。
- **覆盖率硬门槛**（`vitest --coverage`，v8）：`lib/core/**`、`lib/server/**`、`lib/client/**` statements/lines ≥ 90%、branches ≥ 85%；`components/**` + `app/**` lines ≥ 80%、branches ≥ 70%。排除项只允许类型声明与纯常量表（在配置中列明并评审）。

### 9.3 可追溯性
- §6 每个 Bug ID 必须至少出现在一个测试标题中，格式 `it("[SRV-01] …")`；§7 每个 SLO 编号必须出现在 `tests/perf` 或结构性测试标题中（`[P-01]`）。
- `tests/traceability.test.ts` 解析本 spec 的 Bug Register 与 SLO 表，扫描 `tests/**` 测试名，缺失任何 ID 即失败；同时解析 §5 验收列列出的 `tests/...` 路径，文件不存在即失败。
- 修复过程中新发现的缺陷先在本 spec §6 增加新 ID（不重用/不复用旧 ID），再写失败测试并修复；未带 ID 的修复不允许合并。

### 9.4 CI、手工验收与完成证据
- `.github/workflows/ci.yml`：push/PR 触发；Node 按 `.nvmrc`；步骤 = `npm ci` → `npm run lint` → `npm run typecheck` → `npm run test -- --coverage` → `npm run loc:gate`（最终切换后生效）→ `npm run build` → `npm run build:cf`（无凭据构建，验证 Workers 产物）→ Playwright 安装 Chromium 后 `npm run test:e2e`。缓存 npm 与 Playwright 浏览器。
- Android workflow 扩展为 push/PR 构建 debug APK 并校验 `cap-www` 离线页域名与资源同步；release 仍手工触发。
- **真实上游 smoke 清单**（每项记录日期、commit、部署 URL、结果）：标准文生图 async；同步回退 NDJSON（含移动网络长请求保活）；双参考图图例正确修改指定图（用红圆/绿方对照素材看画面）；GIF 动画；SVG 矢量；香蕉透明背景（alpha 通道）；SVG 图层（多 part 分组/显隐/单层下载）；4K 重绘；局部重绘流程（知悉上游 mask 限制）；日志详情（请求 ID 精确匹配 + matchedBy 提示）；余额 chip；刷新恢复未完成任务；Android 真机返回键/保存相册。
- **完成证据**：`docs/reports/acceptance-<日期>.md` 记录 commit、CI 链接、四条命令结果摘要、覆盖率表、`loc` 报告结论、性能 final.json 与对比结论、traceability 0 缺失、手工 smoke 勾选表、preview 部署 URL。DoD（§13）只在证据齐全时打勾。

## 10. 安全与隐私

### 10.1 凭据与零存储
- 服务端不持久化、不记录、不回显 API Key / access token / 请求体；所有凭据按请求头透传（`x-api-key`、`x-access-token`、`x-base-url`、`x-proxy-url`）。`OPENAI_*` 环境变量回退保留，但公开部署禁止配置（README、部署清单、验收 checklist 三处声明）。
- 日志只允许记录错误码、HTTP 状态、方法、路径（不含 query 与凭据）；上游错误原文进入用户可见 details 前压空白并截 300 字，服务端日志另做 `sk-…`/`Bearer …` 脱敏。错误响应与 `console.error` 不得包含请求头、完整 URL query 或 base64 图片。
- 客户端：Key/令牌只存 localStorage（现状），**绝不写入 IndexedDB**；in-flight 快照只存 nodeId/name/baseUrl/proxyUrl；历史记录不含参考图与密钥；Relay 查询带 `x-access-token` 只发往自家 API，取图/下载上游返回的 `image_url` 永远不携带任务 Key；复制按钮的 `aria-label` 带具体字段名。
- BYO 端点架构本身的“公开中继”属性保留并在 README 披露；不新增服务端账号体系或 Basic Auth（Android WebView 401 体验已知问题）。`/banana-probe` 保留并披露其无鉴权风险，页面加并发守卫与卸载中止，且不提供默认公开入口链接以外的扩展。

### 10.2 SSRF 与出站 HTTP（以 §4.2.3 为规范）
- 所有出站（任务提交/轮询/取图/模型探测/优化/relay/probe/代理）只经统一 guard + http client；只允许 http/https，拒绝带 userinfo 的 URL；host 小写、去尾点并拒绝 `metadata.google.internal`、`metadata.goog`、`instance-data` 等元数据主机名；IPv4 十进制/十六进制/八进制写法、IPv4 映射/兼容 IPv6、NAT64（`64:ff9b::/96`）、6to4（`2002::/16`）内嵌地址都按阻止网段判定；NAT64/6to4 不允许放行。
- 阻止网段包含但不限于：0.0.0.0/8、10/8、100.64/10、127/8、169.254/16、172.16/12、192.0.0/24、192.0.2/24、192.168/16、198.18/15、198.51.100/24、203.0.113/24、224/4、240/4、::、::1、fc00::/7、fe80::/10、ff00::/8 及上述 IPv6 内嵌形式。`SSRF_ALLOW_LOOPBACK` 只在显式启用时允许回环（本地开发默认开；Vercel/Workers 上强制忽略且视为关闭），绝不放行 169.254/16、元数据主机名与其他私网。代理 URL 与上游 URL 使用同一套规则，但回环豁免只对代理与开启开关时的上游生效；拒绝把二者规则合并。
- Node：在建立连接前解析全部 A/AAAA（注入的 DNS 实现可测），任一地址落在阻止网段即拒绝；把已解析地址 pin 给 undici 的 `lookup` 防 DNS rebinding；重定向 `manual`，最多 3 跳，逐跳重新 URL+IP 校验、禁止 https→http 降级、跨源（scheme/host/port 任一变化）剥除 `Authorization`、`x-api-key`、`x-goog-api-key`、`Cookie`。Workers 用全局 fetch（忽略 proxyUrl），仅做词法 guard，DNS 解析/pin 无法在运行时完成——此残余风险在 README 与 §12 披露，不假装已解决。
- `/api/task/:id/content` 的取图凭据只发往解析后的配置 baseURL；上游返回的图片 URL 下载不带任何用户凭据。

### 10.3 输入、输出与浏览器加固
- 请求体一律用流式限额读取，不信 `Content-Length`（chunked 超限也 413）；multipart 限部件数/单部件大小/总大小；JSON 最大 1MB（generate 4MB，按现有 env）；参考图 ≤8、每张大小上限、prompt ≤2000、mask 仅香蕉、SVG+参考图拒绝、GIF 约束；zod `strict` 校验并拒绝未知/类型错误字段，返回稳定错误码。
- 上游响应：限制最大读取字节（默认 16MB，`HttpTooLarge`）；`sniffImageMime` 严格识别（BOM/空白后的 SVG、PNG 完整签名、JPEG、GIF87a/89a、WebP `RIFF....WEBP`），不信任上游 `Content-Type`；`/content` 先嗅探 512B 定 MIME，加 `X-Content-Type-Options: nosniff`、`Cache-Control: private`，流式转发并在超限时中止；JSON 非对象/null → 契约错误而非 500。
- SVG：客户端解析一次并缓存；只以 `<img>`/离线 Blob 渲染**消毒后**的 SVG；消毒删除 `script`、`foreignObject`、`on*` 事件属性、`javascript:` 协议、所有外部 http(s)/协议相对 `href`/`src`/`url()`，拒绝 `<!DOCTYPE`/实体声明；导出与下载都走消毒版本；解析失败给出明确 toast；图层上限 40 显式报错不截断。
- 安全响应头（`next.config.ts` 的 headers 应用于页面与 API）：`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: strict-origin-when-cross-origin`、`Permissions-Policy: camera=(), microphone=(), geolocation=()`、`Content-Security-Policy` 至少含 `frame-ancestors 'none'; base-uri 'self'; object-src 'none'`。除静态主题脚本外不使用 `dangerouslySetInnerHTML` 渲染外部数据。
- Android：`android:allowBackup="false"`（并配置 dataExtractionRules/fullBackupContent 排除 WebView 数据）；release 禁止明文流量（现有 HTTPS 部署）；离线页重试域名修正为 `https://ineedjz.us.ci` 并与 `capacitor.config.ts` 一致（旧域名目标，2026-12-23 起已改 IP HTTPS `https://117.72.16.110:8443`）；不提交密钥或 `.cf-browser-profile`。
- 隐私：不引入分析/遥测/Cookie；服务端零存储；清理历史时同事务删除 images/thumbs；数据只会发往用户配置的生图/优化节点、中转站（日志与余额）以及需要时的 `OPENAI_*` 服务端目标；README 用一张数据流图标明。

### 10.4 依赖与供应链
- 新依赖锁定在 `package-lock.json`；删除 `next-themes`、运行时 `shadcn` 等未用包；`overrides.sharp` 保持不动；发布前跑 `npm audit`（高危必修，其余记录并评估）。不引入远程脚本/CDN 运行时资源。

## 11. 迁移、发布与回滚

### 11.1 起始快照与隔离（动手前一次性完成）
- 当前工作树含未提交香蕉模式/查看器/局部重绘改动与 188 个未跟踪文件（约 99MB），**全部视为基线功能**（S4）。先创建 WIP 分支并提交所有修改的跟踪文件与属于源码/配置/文档的未跟踪文件（`app/api/banana/`、`app/banana-probe/`、`lib/banana/`、`lib/image-*.ts`、`lib/mask-image.ts`、`lib/svg-layers.ts`、`lib/relay-*.ts` 等实际源码），提交信息 `chore: snapshot WIP before zero-based redesign`。
- 未跟踪的演示资产（`design-demos/`、`archify/`、`shots-tmp/`、临时图）**不加入提交、不删除、不移动**；`.cf-browser-profile/`（296MB 登录态）绝不触碰、绝不提交。用 `git status --porcelain` 列出清单存档到验收报告。
- 从 WIP 提交切出新分支 `redesign/zero-based`；在重构完成前冻结功能开发，避免新旧基线漂移。保留 WIP 分支供对照与回滚。

### 11.2 分阶段实施（每阶段结束必须全绿且可运行）
1. **阶段 A 基线/工具链**：WIP 提交 → 新分支 → 测试工具链与 CI 骨架 → `tools/loc.mjs` 冻结基线 → 捕获旧性能基线 JSON（在任何旧代码改写前完成）。旧产品代码不动。
2. **阶段 B 服务端**：按 §9 的 TDD 写 `lib/core`（rule/errors/schema/prompts/banana）与 `lib/server`（guard/http/upstream/generate/optimize/models/relay/probe/app）。随后一次性加入 `app/api/[[...path]]/route.ts` 并删除旧 `app/api/**` 路由文件；`handleApi` 保留旧请求形状（旧 multipart 字段、香蕉 JSON、旧 NDJSON 帧、旧错误信封）的接受/输出，使旧 UI 在阶段 C/D 期间仍可工作。确认无引用后删除旧服务端库（`http-client.ts`、`url-guard.ts`、`relay-server.ts`、`upstream-*` 等）。`/api/models` 的 fallback→错误信封变化与客户端切换同批在阶段 D 上线，不承诺跨版本混用。
3. **阶段 C 客户端数据/引擎**：写 `lib/client/{db,storage,images,svg,relay,state,engine}` 与单测；新库 `image-gen-db-v5` 只在切换后的新客户端启用迁移；此阶段旧 UI 继续用旧 hooks。
4. **阶段 D UI 切换**：写新 `components` 与页面（Shell/InputCard 拆分/Results/Viewer/Repaint/RelayLog/Settings/History/BackStack/ThemeScript），切换到 `app/page.tsx` 与 `layout.tsx`；启用 v5 迁移与恢复；删除旧组件、旧 hooks、旧 lib 客户端文件；`/api/models` 新语义切换；E2E 全绿。
5. **阶段 E 清理/平台/文档**：删除死代码与依赖（next-themes、shadcn、死 hooks/组件/脚本/旧 .trae）、修正离线页与 Android manifest、更新 README/AGENTS/环境变量表/归档过期文档、补全 CI、通过 `loc:gate`、覆盖率与 traceability。
6. **阶段 F 发布验证**：`npm run check`、`test:e2e`、`build`、`build:cf`、Android CI、`npm run perf` 终测 → preview 部署 → 真实 Key 手工 smoke → 生产发布；回滚演练（见 11.4）。

### 11.3 协议与数据兼容
- **API**：路径保持 `/api/generate`、`/api/banana/generate`（兼容别名）、`/api/task/:id`、`/api/task/:id/content`、`/api/optimize`、`/api/models`、`/api/test-key`、`/api/relay-log`、`/api/relay-balance`、`/api/banana/probe`。旧 `/api/generate` multipart 字段与旧香蕉 JSON 都被新入口接受；旧异步响应 `{task_id,status,request_id}`、轮询响应、NDJSON 帧、prompt 优化响应 `{prompt,model}`、test-key / relay / probe 响应字段保持。错误信封与既有 error code 不变，只新增客户端错误 `CLIENT_INTERRUPTED`。`/api/models` 失败从 200 fallback 改为错误信封（已批准变更，见 §12 S4）。
- **存储**：新库 `image-gen-db-v5`，旧库 `image-gen-db`（v4）只读打开、逐条移动（见 §4.3.1）；localStorage 键与形状保持，旧死键迁移后删除；能力记忆换新键格式后旧值自然失效并重探（7 天短期数据，不迁移）。
- **环境变量**：所有现有名称与默认值保留并补全文档（含 `OPENAI_*`、`BANANA_TIMEOUT_MS`）；新增 `SSRF_ALLOW_LOOPBACK`（默认：非生产开发模式开、Vercel/Workers 强制关）；`BANANA_TIMEOUT_MS` 未设置时由旧 180s 改为与平台预算一致（Node 55s/Workers 95s，可调但受平台 clamp）——属显式行为修订（§12 S4）。

### 11.4 发布、回滚与后续清理
- 发布前打标签；在 preview（Vercel）与本地 `next start` 完成真实 smoke，CF 部署（`npm run deploy:cf`）后做一次生成与日志 smoke；Android 构建后真机验证返回键与保存相册。发布记录写入验收报告。
- **回滚**：重新部署上一版本提交即可；旧版本使用旧 localStorage 键可正常读取，旧 IndexedDB `image-gen-db` 仍存在且未迁移记录可读。代价：已被 v5 迁移并删除的旧记录不会出现在回滚版本中（数据仍在 v5 库，重新升级后可见）；迁移时已清空旧 `in_flight`，回滚版本不会恢复这些任务。localStorage 新写的 settings 字段对旧版本是未知字段（旧版忽略），旧版不会破坏 v5 库。回滚演练在本地用旧构建 + 部分迁移的 v4 fixture 验证。
- 迁移代码在两个稳定版本发布前不得删除；之后由独立后续任务移除 `migrateLegacyData` 与对旧库的读取（本计划范围只要求标记 TODO/文档，不提前删除）。清理未跟踪资产与 `public/apk/app-release.apk` 需要用户确认（§12 S9），默认仅不提交/不删除。

## 12. 风险、开放问题与需签核项

| 编号 | 事项 | 默认方案 | 需用户确认/影响 |
|---|---|---|---|
| S1 | 90% 代码削减与功能保留冲突 | 硬目标 ≤3,200 行（-71.7%），拉伸 2,800；**功能保留是更高优先级的硬约束，若功能全部保留后仍超行数，放宽行数而不是删功能** | **2026-12-23 已签核：放宽至实测实际规模 19,555 行**（按 `f249dad` 刷新，见 §8.2 注）；不裁剪 §5 功能 |
| S2 | “100 倍”只限应用自有开销，且仅 P 表 100× 锚点按比值判定，其余守绝对 SLO | 按 §7 口径验收 | **2026-12-23 已签核：各项指标尽力即可；接受 P-01..P-12 SLO 全过，P-12 的 50× 与夹具差距记录在案**；模型推理耗时不计入 |
| S3 | 真实上游行为与画面正确性无法只靠 mock 证明 | 发布前用真实 Key 手工 smoke（L7） | 需要用户 Key 与少量费用；上游已知限制（mask、部分透明/动图支持）不承诺修复 |
| S4 | 基线功能与显式行为变更 | WIP（香蕉/局部重绘/查看器/ColorPicker 等）全部算现有功能；`/api/models` 改为错误信封；`BANANA_TIMEOUT_MS` 默认改为平台预算；ColorPicker→原生 ColorField | **2026-12-24 已签核：全部接受**（三项默认行为变更） |
| S5 | Workers 运行时无法做 DNS 解析/pin，undici 不可用 | 仅词法 guard + 平台 fetch；README 披露残余风险 | 接受文档化风险；Node/Vercel 做完整 DNS 校验 |
| S6 | v5 迁移采用移动语义以控制配额 | 已迁移记录从旧库删除；回滚版本看不到它们（仍在 v5） | 接受则回滚不丢“新库数据”但旧库记录减少；若要求完全双份需更多磁盘配额 |
| S7 | 工具链升级：Node ≥22.19、新增 zod/zustand/react-virtual/vitest/playwright/testing-library/fake-indexeddb | 接受并在 README/.nvmrc 声明 | 影响本地与 CI 环境；本机 Node 22.21.1 已满足 |
| S8 | BYO 开放中继与无鉴权 `/banana-probe` | 保持架构、文档披露、页面并发守卫 | 如需部署级限制需另立需求（可能影响 Android WebView） |
| S9 | 仓库资产清理 | 不删除任何未跟踪资产；`public/apk/app-release.apk` 是否移出仓库待确认；`.trae` 等纯垃圾可删 | 确认后才删除跟踪文件；演示资产保留在磁盘 |
| S10 | 无 Service Worker、无新业务功能 | 仅修复/重写/性能与无障碍改进；视觉布局与文案保持 | 若希望视觉重设计或新功能，需另行评审（超出本 spec） |

无未决的技术设计问题；上述默认方案若在评审中被否，先修订本 spec 再进入实现。

## 13. Definition of Done

> **2026-12-24 状态**：代码已上线交付，S1/S2/S4 已签核，但未按原字面完成全部 DoD（例如 P-12 仅 50×，未达 100× 字面锚点）。下列复选框保留为原始清单，未逐项回填；验收结论、豁免与残余项以 `docs/reports/acceptance-2026-12-15.md` 为准。

- [ ] 用户签核记录：S1/S2/S4 的最终选择写入验收报告。
- [ ] §5 功能等价矩阵每一行都有通过的自动化测试（`tests/**` 路径存在且绿色）或 §9.4 手工 smoke 勾选记录。
- [ ] §6 缺陷登记表全部 ID 至少被一个带 `[ID]` 的测试标题覆盖，`tests/traceability.test.ts` 通过；没有未关闭 P0/P1；过程中新发现缺陷已补登记并有回归测试。
- [ ] 性能：`npm run perf` 最终 JSON/报告入库，P-01..P-12 全达标，100× 锚点全部满足（含旧基线超时/崩溃下界记录）；CI 结构性性能测试通过。
- [ ] 代码量：`npm run loc:gate` 通过——总量 ≤19,555、各模块 ≤预算、单文件 ≤1,775（2026-12-23 用户签核后的实际规模，按 `f249dad` 刷新）；未用删功能/删测试/搬目录等方式作弊。原始 ≤3,200 目标已因功能保留的更高优先级由用户签核豁免，结果如实记录在验收报告。
- [ ] 质量门禁：`npm run check`（lint、typecheck、unit/integration、coverage、loc gate、traceability）全绿；`npm run test:e2e` 全绿；`npm run build` 与 `npm run build:cf` 成功；CI 两条 workflow 绿；覆盖率达到 §9.2 门槛。
- [ ] 安全：§10 各项有测试或检查证据（SSRF 大表、chunked 上限、headers、脱敏、SVG 消毒、allowBackup=false、离线页域名、无密钥进 IndexedDB/in-flight/logs）；`/api/models` 等契约变更与文档一致。
- [ ] 迁移：旧 v4 IndexedDB + 旧 localStorage fixture 的迁移/续跑/幂等/配额/回滚演练通过；历史回填完整参数；in-flight 恢复无重复提交、无密钥快照。
- [ ] 真实上游 smoke：preview 环境 + 真实 Key 的 §9.4 清单完成并签名（含 Vercel；CF 与 Android 真机若环境可用则勾选并记录版本）；验收报告包含 commit、CI 链接、命令输出摘要、覆盖率/LOC/性能/可追溯性结果与 preview URL。
- [ ] 文档与仓库：README、AGENTS、环境变量表（含 OPENAI_*、BANANA_TIMEOUT_MS、SSRF_ALLOW_LOOPBACK）、RUNBOOK（Turbopack dev 路由表坑）、旧计划/过期 archify 文档归档或标注、离线页域名修正；`.cf-browser-profile` 与演示资产未被提交/删除；无密钥进入 git 历史；`git status` 只剩预期改动。
- [ ] 已知残余项（如 Workers DNS 限制、上游不尊重 mask）在 README/验收报告中显式列出并经用户接受；否则不得标记完成。



