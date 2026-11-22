<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# AI Image Gen（智能生图）

个人 AI 生图工具（BYO Key）：输入提示词（可附参考图），经上游图像 API 异步生图。
同一套 Next.js 16 (App Router) + React 19 + TS strict 代码，部署为 Web 两种形态：

- **Vercel**（`vercel.json` 锁 hkg1、API maxDuration 60s）
- **Cloudflare Workers**（OpenNext 适配，`wrangler.jsonc`）

## 常用命令

```bash
npm run dev            # Web 开发
npm run lint           # eslint（flat config，eslint.config.mjs）
npx tsc --noEmit       # 类型检查（无独立 test 套件）
npm run deploy:cf      # Cloudflare 部署
```

## 架构边界

```
浏览器 → app/api/* 路由（无状态透传代理）→ 上游图像 API
  POST /api/generate          → /images/generations/async 提交任务
  GET  /api/task/[taskId]     → 轮询；/content 取图
  POST /api/optimize          → /chat/completions 提示词改写（可走独立节点）
```

- **服务端不存任何数据**。API Key / Base URL / 代理在浏览器 localStorage，经 `x-api-key` / `x-base-url` / `x-proxy-url` 头透传（`lib/api-headers.ts`）。新增 API 路由也必须走透传模式，不得引入服务端存储。
- **提示词优化是独立接口配置**：设置里「提示词优化接口」自己填 Base URL / Key / 模型 / 代理（`image-gen-optimize-config`），不占用生图节点列表，也不需要「启用」；留空时才回落到当前生图节点。`/api/optimize` 自动挑对话模型（`/models` 为空时按常见型号探测），失败保留原文、不静默降级。
- **历史图存 IndexedDB**（`lib/db.ts`，用 `idb`）；设置存 localStorage（`lib/user-settings.ts`）。
- **历史记录容量策略**（`lib/db.ts`）：每条记录带该批**全尺寸图片的 base64**（1K 一条 n=4 约 14MB，4K 上百 MB）。保留上限 **100 条**，超出后自动删最旧的；写失败若为配额错误（`QuotaExceededError`），先删最旧的 20% 再重试一次；非配额错误向上抛，由调用方 toast 告知（错误码 `HISTORY_WRITE_FAILED`）。**别把这里的失败再改回静默**——曾经的写法是 `.catch(() => {})`，结果用户只看到「刚生成的图不在历史里」，查了很久。
- **上游 HTTP 统一走 `lib/http-client.ts`**（双运行时自适应：Node/Vercel 用 undici——连接池 + ProxyAgent 代理；Cloudflare Workers 用全局 fetch，`proxyUrl` 在该运行时被忽略），不要绕过它自行选 fetch 实现。
- **SVG 矢图输出**：2.6 全家族（基础版/flare 实测均出真矢量）经 `output_format:"svg"` 透传生成，响应为 `<svg>` XML 文本（非位图）。路由 `sniffImageMime` 识别 `<?xml`/`<svg` 文本头返回 `image/svg+xml`；下载后缀经 `extOf` 映射（`svg+xml`→`svg`）；结果卡 SVG 角标。UI「格式」选 SVG：模型过滤 ≥2.6（全家族），画幅可选且有意义（viewBox 跟随请求尺寸），无尺寸/质量限制（与 GIF 相反）。**SVG 仅限纯文生图（官方模型限制，非中转问题）**：官方 edits 端点不支持 SVG 输出、SVG 生成不接受参考图（gpt-image-2.6 无法矢量化已有图片）；中转实测与官方一致（output_format=svg 必现 422 No account completed，去掉参数即成功）。即：SVG+参考图组合在模型层面不可用，422 报错不扣费。另：官方 background=transparent（配 png/webp）在 gpt-image-2 上为 preview 支持——当前中转忽略该参数（实测 alpha≈240 不透明），中转支持后可加「透明背景」开关。
- **动图支持**：gpt-image 2.6 系可返回 GIF 动图，generate 路由按魔数嗅探 `mime`（`sniffImageMime`），下载后缀与结果卡 GIF 角标都依赖它；不要把 mime 写死回 `image/png`。动图由提示词驱动：UI「格式」选 GIF 后模型下拉只留实测能出动画的型号（`supportsAnimation`——**基础版 2.6 实测只出静图，仅 flare/sunburst 可靠**）。服务端注入两段指令（`format` 字段，历史/回填仍存用户原文）：前缀「生成无缝循环的GIF动图：」+ 尾部「，画面包含持续的循环动态动作，帧与帧之间连续变化」——**缺尾部指令时，静态描述类提示词（如「XX形象的卡通图」）模型会回静图（W1/W2 对照实测）**。提示词里写「循环时长/帧率」类字眼实测会让动画失效变静图，均不要加。**上游动图管线对 size 挑剔**：1024x1024 / 2048x1152 实测出动画；"auto" 与 3072x3072（4K 档）静默回退静图（E/F/I/J 组对照）；quality 无关（low/high 均动）。GIF 模式下路由统一送 1024x1024（`upstreamSize`），UI 画幅选择器禁用——动图输出画幅本就由模型自定（请求 2048x1152 实际回 505x337）。官方其实有结构化参数 `output_format="gif"` / `frame_count`（2~64）/ `frame_duration_ms`（20~2000ms），但中转实测忽略（返回默认 9 帧 @200ms）——中转透传该参数后，在格式区加帧数/时长控件并随 form 透传即可（管道已预留）。
- **中转无异步端点时同步生成必须流式保活**：async 404 回落同步后，整个生成期（flare 实测 38~41s）挂住连接，手机蜂窝网络会掐断长请求（报 failed to fetch 但上游已扣费）。generate 路由的同步回退分支返回 ndjson 流（`streamSyncGeneration`）：每 10s 一行心跳保活，最后一行 result/error 是载荷；客户端 `useImageGeneration` 按行解析。Workers 上游超时放宽到 95s（CF 边缘 100s 截断内），Vercel 维持 55s。
- **节点异步能力记忆**：探测结果按节点 id 存 localStorage（`lib/node-capability.ts`，7 天过期自动重探）。同步型节点（无端点/假异步——task_id 超 15s 才返回）生成时带 `asyncMode=skip` 直接走流式同步，省探测往返且免假异步挂死；中转升级出真异步后一周内自动纠正。
- **错误处理契约**：API 路由只返回稳定 error code，用户文案统一在 `lib/error-messages.ts` 映射（命名 `<域>_<场景>`）。新增错误只加一行，不改 UI。
- 任务编排（并发、单张取消、指数退避轮询）在 `hooks/useImageGeneration.ts`；多节点/模型状态在 `lib/api-config-context.tsx`。
- **中转站余额**（`lib/relay-balance.ts` + `app/api/relay-balance/route.ts` + `components/BalanceChip.tsx`）：顶栏常驻「余额 ¥x.xx」，与日志同一个令牌（`ApiProfile.accessToken`），服务端查 `/api/user/self`（额度）+ 公开的 `/api/status`（货币口径，`quota_per_unit=500000` 那套换算）。**没填令牌就不渲染**，对不填的用户顶栏与以前一致。刷新时机只有三种：挂载/切节点、点击、生图完成（`app/page.tsx` 在结果变长时派发 `image-gen-balance-refresh` 事件）——**不要加成定时轮询**，中转站是第三方，没花钱时打它没意义（也踩用户全局 AGENTS 的「不开机械式循环」红线）。`normalizeRelayUser` 在返回里**没有 `quota` 字段时回 null**（而不是 0）：令牌无权限与「余额为 0」必须分开说，否则会把权限问题显示成「你没钱了」。
- **中转站管理接口的公用件**（`lib/relay-server.ts`）：`relayRootOf`（剥结尾 `/v1` 回站点根，只剥字面量、不猜子路径前缀）、`readRelayCurrency`（读 `/api/status`，**读不到时返回带 `approximate:true` 的默认口径**，界面显示成「≈¥0.01」，别把近似值当准数）、`relayJsonError`（按 `error-messages` 契约回错误体）、`resolveRelayTarget`（缺令牌 → SSRF 基线 → 折根地址，校验顺序唯一的实现）、`relayUpstreamGet`（401/403/网络/非 2xx 翻成契约错误码）、`relayParseJson`（非 JSON / `success:false`）。`/api/relay-log` 与 `/api/relay-balance` 共用，别在路由里再各抄一份。
- **中转站日志与余额必须查「这张图真正用过的节点」**：模型优先路由会把请求派到别的节点（见本文件「节点在两处含义不同」），所以 `GenerateResult.nodeId` 随结果存下，`components/RelayLogDialog.tsx` 按它从 `profiles` 里取 baseUrl/令牌（老记录没有 `nodeId` 才退回激活节点）。**别图省事读 `activeProfile`**——那是另一个账号，查出来会把别人的账显示在这张图上。同理，跨会话恢复任务时 `createdAt` 必须用快照里的提交时间（`InFlightTaskSnapshot.createdAt`），否则日志时间窗从「现在」往回算，恢复的任务永远匹配不上。
- **中转站日志详情**（`lib/relay-log.ts` + `app/api/relay-log/route.ts` + `components/RelayLogDialog.tsx`）：生图响应头 `X-Oneapi-Request-Id`（NewAPI 系，免凭据可得）在 `app/api/generate/route.ts` 用 `relayRequestIdFromHeaders` 抓出来，随结果存进 `GenerateResult.requestId`（`startedAtSec` 记提交时刻，日志时间窗用）；点结果卡或查看器里的「日志」按钮 → `/api/relay-log` → 服务端带**系统访问令牌**（`ApiProfile.accessToken`，不是 sk- Key，实测 sk- 一律 401）查 `/api/log/self`，按请求 ID 精确匹配那一条，返回费用/令牌/分组/上游请求 ID/token 明细。三条硬约束：① 请求 ID 必须取自**提交那一次**调用（轮询的 `X-Oneapi-Request-Id` 是另一次计费，别拿轮询的顶替，`app/api/task/[taskId]/route.ts` 因此不需要传）；② 日志异步落库，匹配不上时 `matchedBy:"latest"` 会在弹窗里如实警告「可能不是这一次」，别悄悄当成本次账单；③ `other` 字段不同版本是对象或 JSON 字符串，`parseOther` 两种都认。
- **不要给生成结果加缓存**：曾经有过 60 秒结果缓存（相同提示词+模型+尺寸+画质+节点+参考图直接复用旧图），结果是用户点「生成」想重新出图却秒出同一张，还以为功能坏了 —— 越快再点越容易命中，所以表现为「有时候」正常。防重复提交靠的是批次级 in-flight 抢占（`claimInFlight`：相同参数的任务还在跑时直接拦下并提示"N 秒前已发起相同任务"），它已经覆盖双击/重复提交，不需要结果缓存。`lib/db.ts` 里的 `getPromptCache` / `setPromptCache` 目前无人调用，留着只是为了不为一处死代码去升 IndexedDB 版本，**不要接回去**。

## 已知坑

- **dev server 的路由表会失效（表现为个别 API 路由 404）**：本地开着 `next dev` 时反复 `git checkout` 切分支（工作树被整体重写），Turbopack 的 watcher 可能漏掉几个 `route.ts`——结果是**某几个 API 路由直接 404**，而页面和其它路由都正常（`/api/test-key` 还活着、`/api/task/*` 还回 401），同一份代码 `next build` 与部署也完全没问题。`.next/dev/logs/next-development.log` 里**根本不会出现这些路由的编译记录**，这正是判断依据。修法：`touch` 那几个 route.ts 逼 watcher 重新注册，或重启 dev server（删掉 `.next` 最彻底）。**别误判成路由代码写坏了**——先确认 `POST /api/generate` 是否 405/200，若 404 而线上正常，就是这个问题。
- **Workers 运行时检测勿用 `WorkerGlobalScope`**：workerd 不暴露该构造器（浏览器才有），typeof/instanceof 检测部署后恒为假，http-client 会误走 undici 分支报 `MessagePort is not defined`。用 `navigator.userAgent === "Cloudflare-Workers"`（http-client.ts 的 `IS_WORKERS`）。注意 `/api/models` 失败会静默回落兜底模型列表，测不出这类崩溃——验证上游调用要看 `/api/generate`。
- **禁止在 Vercel/CF 公开部署的环境变量里配 `OPENAI_API_KEY`**：客户端未带 `x-api-key` 时路由会回落到服务端环境变量，等于把额度开放给所有访问者。且 BYO 端点架构本身即开放中继（`x-base-url` 可指向任意上游），公开部署需自行加鉴权/限流。
- `scripts/**` 运行在 Node CommonJS 上下文，必须用 `require()`（已在 eslint 中豁免 no-require-imports），不要改成 ESM。
- **multipart 的中文提示词必须声明 charset，否则被上游吞掉**：NewAPI 系中转对没有 `Content-Type` 的表单字段按 latin-1 解码，中文提示词变乱码 → 模型完全忽略提示词（表现为返回与提示词无关的内容、或多出一个杯子）。**undici 的 `FormData` 给文本字段只发 `Content-Disposition`、不带 charset**，所以图生图（走 multipart `/images/edits`）对中文提示词必然失效。修法是手写 multipart：`lib/http-client.ts` 的 `httpMultipartRequest`（文本部件默认带 `text/plain; charset=utf-8`）。纯文生图走 JSON 不受影响。**改这条链路时不要退回 `FormData`**，否则中文提示词静默失效（RFC 无错、只是语义丢了，最难查）。浏览器 → 自家 `/api/generate` 那一段不受影响：真实浏览器的 FormData 经 Next `request.formData()` 解析中文无损（curl 的 `-F` 反而不行，**用 curl 打在自家路由上测中文会得到假阴性**）。
- **该中转不尊重 `mask`（局部重绘）**：`/images/edits` 接受 mask 并返回 200，但实测完全不按 mask 约束 —— 同一 prompt、互为补集的两张 mask 输出几乎相同（差异 0.0097）；全局提示词配局部 mask 时整张图都变；mask 指定 A 处、提示词说改 B 处时，改的是 B。**局部重绘功能已下线**（2026-11-09，模型重绘立体中文大字质量不达标），但这条事实仍然成立：将来若重做，局部性只能靠客户端合成兜底，不能指望上游。详见 `docs/inpaint/PLAN.md`。
- **多参考图必须显式给出「第几张=图几」的图例，否则上游会改错那张**：`/images/edits` 只拿到图片本体，提示词里的「图2」对它没有任何意义，模型只能按位置猜。实测（`ab-mention2/3.cjs`，素材是红底白圆 / 绿底白方两张，判据只看输出底色）：同一对图、同一句「只修改图2」——**不传图例**时改的是第 1 张（用户眼里的图1，正是「@图2 却改了图1」），**传了图例**时稳定改第 2 张；两张图位置对调后结论不变。所以两件事都不能省：① 客户端按界面顺序（不是提示词出现顺序）上传，文件名带 `image_${图N}.png`；② 客户端把编号清单放进 `refLabels`，路由在图例前缀里写明「第1张=图1…」再拼进 `upstreamPrompt`（长度校验只看用户原文，图例不算配额）。见 `hooks/useImageGeneration.ts` 的 `resolveReferencedImages` 与 `app/api/generate/route.ts` 的 `refLegend`。
- 验证生成结果**必须看画面内容**，不能只看 HTTP 200 / 尺寸 / mime：该中转曾返回与提示词完全无关的图。定量指标（区域 diff）+ 肉眼缩略图两条都要过。
- Vercel serverless 请求体上限约 4.5MB，大参考图可能被平台直接拒。
- **本地代理（127.0.0.1:789x）曾经整条路是废的**：SSRF 基线把 `x-proxy-url` 和 `x-base-url` 用同一套「禁一切内网」规则校验，而桌面代理天然就监听在 127.0.0.1，于是本地开发填了代理反而报「上游地址不合法」。现在 `lib/url-guard.ts` 的 `proxyUrlError()` 对**代理**单独放宽回环地址（localhost / 127/8 / ::1），仍拒绝链路本地与云元数据（169.254/16）和其他私网段。改这块时不要图省事把两者合并回一个函数。另：Clash 系默认端口是 **7897**（不是 7890），端口填错表现为 502「无法连接到上游 API」。
- 尺寸/质量映射在 `lib/size-map.ts`（1K/2K/4K 三档各自的像素表 + `upstreamSizeFor`），**服务端路由与输入卡共用同一份**——改档位只改这一处，别在界面里另抄一份（曾经的 bug：2K 档落回 1K 表，选 2K 仍出 1024×1024；界面也曾硬编码过 GIF 的 1024×1024）。实际像素尺寸显示在输入卡的「画幅」后面，换质量档时跟着变。
- **节点×清晰度档能力记忆**（`lib/node-size-capability.ts`，7 天 TTL）：被动学习每次真实生成的「请求尺寸 vs 实际像素」，标记 supported / degraded（出图偏小）/ unsupported。含**单调推断**——高档可用则低档也标记可用（可覆盖低档那些矛盾的旧实测），低档给不到则高档也标给不到（不覆盖新鲜实测）。推断值一律带 `inferred`，UI 文案必须与实测分开说（「推断可用至 X」vs「实测可用至 X」），否则就是在替上游背书。
- **「节点」在两处含义不同，不要当成同一个值**：页头 `NodeSwitcher` 显示的是**激活节点**（默认线路，用户可点切换）；状态行显示的是**本次实际调用的节点**——`hooks/useModelCatalog.ts` 做模型优先路由，选中模型不在激活节点时 `app/page.tsx` 的 `routedNode` 会改派到有该模型的节点并作为 `overrideNode` 传给生成。两个名字不一样是正常的，**别为了「看起来一致」把状态行改成激活节点**（那会谎报实际线路）。模型行下方有路由提示、状态行有「自动路由」后缀，就是为了解释这件事。

## 文档

- `README.md`：功能、部署、安全注意事项（改部署/安全相关代码前先读）。
- `docs/<任务名>/`：按 6A 工作流沉淀的 ALIGNMENT / CONSENSUS / DESIGN / TASK / ACCEPTANCE / FINAL / TODO 文档。
