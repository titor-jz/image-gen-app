# RUNBOOK — 运行、部署、回滚与冒烟

## 本地开发

1. 安装 Node >= 22.19（`.nvmrc` 为 22）并 `npm ci`。
2. `npm run dev`；`.env.local` 可参考 `.env.example`。
3. 改代码后按需 `npm run lint` / `npm run typecheck` / `npm run test`；合入门禁为 `npm run check`（含 `loc:gate`）。
4. 若个别 API 路由 404 但生产 build 正常：先怀疑 **Turbopack** dev 路由表失效。查 `.next/dev/logs` 是否缺少该 route 的编译记录，然后 `touch` 对应 route 文件或重启 dev（必要时删 `.next`）。

## 构建与部署

- **当前生产部署（2026-12-25 17:05 CST 更新）**：VPS 公网入口为 IP 直连 HTTPS `https://117.72.16.110:8443`（nginx 8443 ssl http2 → `127.0.0.1:3000`，80 端口 301 到该地址），systemd 服务 `image-gen`、`nginx`、`cloudflared-image-gen` 均 active；旧域名 `https://ineedjz.us.ci` / 测试域名 `https://vps.ineedjz.us.ci` 仍由 Cloudflare named tunnel（`--protocol http2`）保留为备用，但延迟高且域名未备案（云商侧对未备案域名的 80/443 拦截、8443 域名 SNI 重置），暂不可作为正常入口。线上 Web 构建对应 `feat/result-editing-upgrade` 的 `4f549b2`（2026-12-25 17:05 CST 部署；含 GPT/香蕉模式严格规则、节点分类及旧节点兼容、图片操作收费说明、生成守卫、切模式自动选兼容节点、设置顶部三个横排标签分栏，以及已分类/新建节点隐藏重复的节点类型选择器；`.next/BUILD_ID=QMZcHJ0jS3GI_-IaUhsLk`；前一版 `ZDzj80HBac8vwcsJXUMrG`（`985ba3b`）保留在 `/opt/image-gen-app.prev`，环境备份在 `/root/image-gen.env.before-4f549b2`；更早环境备份仍在）。运维凭据不在仓库；`wrangler.jsonc` 已移除 custom_domain 并显式 `workers_dev: true`（custom_domain 会报 100117）；Cloudflare 走 workers.dev。前端 `NEXT_PUBLIC_*` 是构建期内联，调整参考图上限等需在 build 前设置并重新构建。
  - 部署步骤：用 `git archive --format=tar.gz --prefix=image-gen/ -o image-gen-latest.tar.gz HEAD` 打包（必须带顶层目录，否则 `--strip-components=1` 会剥掉目录结构、`package-lock.json` 缺失导致 `npm ci` 失败）；新包解压到 `/opt/image-gen-app.new` 并 `chown` 给 `imagegen`；以 `imagegen` 用户执行 `set -a; . /etc/image-gen.env; set +a` 后 `npm ci --include=dev --no-audit --no-fund && npm run build`（`NODE_ENV=production` 下不加 `--include=dev` 会跳过 Tailwind 构建依赖而失败）；`systemctl stop image-gen` → 旧目录改名 `/opt/image-gen-app.prev` → 新目录改名 `/opt/image-gen-app` → `systemctl start image-gen`。回滚：停服务后换回 `.prev` 再启动。
  - 当前 VPS 的 `/etc/image-gen.env` 含 `NEXT_PUBLIC_ORIGINAL_MAX_MB=20`（已内联）与 `GEN_MAX_BODY_MB=80`、`GEN_TIMEOUT_MS=240000`、`BANANA_TIMEOUT_MS=890000`、`TASK_CONTENT_MAX_BYTES=209715200`、`NEXT_PUBLIC_TOTAL_WAIT_MS=900000`（已内联；本轮构建已确认包含）。2026-12-25 部署后核对：公网 HTML 构建 ID 与 VPS 一致，Chromium 加载公网 HTTPS 200、生成按钮可见、无页面报错。9MB 参考图（9,828,045 bytes）+ 自动压缩已两次验证成功：经 SSH 本地转发到部署版 Playwright（30.4s、1254×1254）与经公网 IP HTTPS `https://117.72.16.110:8443` 本机 Playwright（首页生成按钮约 1.6s 可见、生成 38.3s、1254×1254）。TLS 使用 Let's Encrypt IP 证书 `ip-117.72.16.110`（shortlived，6 天有效期），webroot `/var/www/acme`，deploy hook `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh` 执行 `systemctl reload nginx`；`certbot.timer` 每 12 小时触发一次，但 `/etc/systemd/system/certbot.service.d/override.conf` 已将 ExecStart 指向 `/opt/certbot-venv/bin/certbot`（5.12.1，apt 自带 2.9.0 不支持 IP 证书）。手动续期/演练统一用 `/opt/certbot-venv/bin/certbot renew --cert-name ip-117.72.16.110`（dry-run 加 `--dry-run --no-random-sleep-on-renew`），不要用 `/usr/bin/certbot`。2026-12-24 复核：当前 IP 证书 notAfter 2026-12-30 02:34:38 UTC；dry-run 已通过但真实自动续期尚未发生，需在 ARI 窗口（2026-12-26 17:28–20:39Z）后检查新 serial、notAfter、nginx 已 reload 与 HTTPS 200。域名 `ineedjz.xyz` 备案通过后再切正式域名；切换前不要删除旧 Tunnel 配置，以免失去备用入口。

- **智能点选静态资源与性能（2026-12-25）**：`public/models/Xenova/slimsam-77-uniform/`（Apache-2.0 quantized SlimSAM，约 13.8MB）和 `public/smart-select/`（Transformers.js 4.3.2 浏览器包、onnxruntime-web wasm 约 14.3MB、`worker.js`）只会在用户点击「智能点选」后通过 Worker 加载，不进首页 bundle。生产 Worker 优先从 jsDelivr 固定提交 `a42db24` 拉模型文件（`/gh/titor-jz/image-gen-app@a42db24/public/models/`），失败再回退本站静态权重；localhost 直接走本地文件。VPS 直连大模型文件当前出站很慢（实测 14MB WASM 300s 未下完），所以生产不要改回“只走本地”。2026-12-25 公网 origin Chromium 真实 Worker 冒烟：加载 27.9s（首次下载/编译模型 + wasm），第一次点选到蒙版 10.7s，返回 288×640 mask，无页面错误；localhost 首次加载 2.0s、首次推断 11.4s、同图第二点 0.37s（复用 embedding）。当前使用单线程 WASM，未启用 WebGPU。
- **Web 生产构建**：`npm run build`，再 `npm start` 自托管。
- **Vercel**：推送到已连接仓库；`vercel.json` 锁 `hkg1`、API maxDuration 60s。有效生成预算取 `GEN_TIMEOUT_MS` 与平台上限 50s 的较小值。
- **Cloudflare Workers**：`npm run build:cf` → `npm run preview:cf` 本地验证 → `npm run deploy:cf`。2026-12-25 00:49 CST 已用 `npm run deploy:cf` 部署结果编辑升级分支 `fa0261f` 到 Worker（100% 流量，Version ID `87c44b70-dc2c-4af4-aeeb-4c04c9c3eb8c`，Build ID `ZWvoUVdUdnPg_VBgB0nlK`；workers.dev：`https://image-gen-app.492263920.workers.dev`。当前网络到 workers.dev 超时，未做公网页面的浏览器复核；Wrangler 部署状态为 100%。此前生产 Version ID `757617bd-2611-40e5-b511-286e4f584f8a` 可用于回滚）。`ineedjz.us.ci` 的 DNS 仍由 Cloudflare Tunnel 管理；`wrangler.jsonc` 已移除会报 100117 的 custom_domain 声明并显式 `workers_dev: true`。Worker 平台生成上限 90s。

- **Cloudflare Workers 最新同步（2026-12-25 17:07 CST）**：已把 `feat/result-editing-upgrade` 的 `4f549b2` 部署到 Worker（Wrangler 确认 100% 流量，Version ID `c73abf25-9bde-49b2-b842-143afd3bd782`，`.open-next/assets/BUILD_ID=wMyiZm5VVFlWV48vxpBqP`；上传 3 个变更静态资源、共 89 files；workers.dev：`https://image-gen-app.492263920.workers.dev`）。上一版可回滚：Version ID `24124c80-2039-4cb7-a7a7-ec04d04b1962`（`985ba3b`，Build `gvCf2YQd9aTKE91vpUMsG`）。本机访问 workers.dev 仍超时，未做公网页面复核；Wrangler 状态为 100%。发布前验证：`npm run check`（77 文件 / 1375 测试、覆盖率、lint/typecheck、LOC total 20571）、`npm run build`、全部 Playwright 35/35 通过；VPS 公网 HTML 已确认 Build ID `QMZcHJ0jS3GI_-IaUhsLk`，`image-gen`、`nginx`、`cloudflared-image-gen` 均 active。
- **Cloudflare Workers（2026-12-25 16:49 CST）**：已把 `feat/result-editing-upgrade` 的 `985ba3b` 部署到 Worker（Wrangler 确认 100% 流量，Version ID `24124c80-2039-4cb7-a7a7-ec04d04b1962`，`.open-next/assets/BUILD_ID=gvCf2YQd9aTKE91vpUMsG`；上传 3 个变更静态资源、共 89 files；workers.dev：`https://image-gen-app.492263920.workers.dev`）。上一版可回滚：Version ID `b68154db-45bf-40cc-9fb6-21cfc33ecc52`（`ae6ae27`，Build `YkaYEEUfbHRgB4Mg7e2cQ`）。首次 `npm run deploy:cf` 因 Wrangler OAuth token 过期失败（构建完成、上传未执行）；`wrangler whoami` 刷新后仅重试 `opennextjs-cloudflare deploy` 成功。本机访问 workers.dev 仍超时，未做公网页面复核；Wrangler 状态为 100%。发布前验证：`npm run check`（77 文件 / 1375 测试、覆盖率、lint/typecheck、LOC total 20571）、`npm run build`、全部 Playwright 35/35 通过；VPS 公网 HTML 已确认 Build ID `ZDzj80HBac8vwcsJXUMrG`，`image-gen`、`nginx`、`cloudflared-image-gen` 均 active。
- **Cloudflare Workers（2026-12-25 16:14 CST）**：`npm run deploy:cf` 已把 `feat/result-editing-upgrade` 的 `ae6ae27` 部署到 Worker（Wrangler 确认 100% 流量，Version ID `b68154db-45bf-40cc-9fb6-21cfc33ecc52`，`.open-next/assets/BUILD_ID=YkaYEEUfbHRgB4Mg7e2cQ`；上传 3 个变更静态资源、共 89 files；workers.dev：`https://image-gen-app.492263920.workers.dev`）。上一版可回滚：Version ID `cf5552f2-f33e-4292-9f54-8095be35a6ab`（`13515d6`，Build `NLBFPKuwgZqFpJkZphMj3`）。本机访问 workers.dev 仍超时，未做公网页面复核；Wrangler 状态为 100%。发布前验证：`npm run check`（77 文件 / 1373 测试、覆盖率、lint/typecheck、LOC total 20571）、`npm run build`、全部 Playwright 34/34 通过；VPS 公网 HTML 已确认 Build ID `oeCLMTjIsU4NEhhus3r2p`，`image-gen`、`nginx`、`cloudflared-image-gen` 均 active。
- **Cloudflare Workers（2026-12-25 15:51 CST）**：`npm run deploy:cf` 已把 `feat/result-editing-upgrade` 的 `13515d6` 部署到 Worker（Wrangler 确认 100% 流量，Version ID `cf5552f2-f33e-4292-9f54-8095be35a6ab`，`.open-next/assets/BUILD_ID=NLBFPKuwgZqFpJkZphMj3`；上传 10 个变更静态资源，共 89 files，含 GPT/香蕉模式生产 chunk；workers.dev：`https://image-gen-app.492263920.workers.dev`）。上一版仍可回滚：Version ID `8fdac93f-8c04-47c9-a4bf-b629dfd82f6a`（`2e1f9a8`，Build `oC0SwJ7nv8uCgTn62QlVo`）。部署前后本机访问 workers.dev 均超时（curl exit 28），未做 Worker 公网页面复核；VPS 公网 HTML 已确认 Build ID `VeeDlhKwXAaiCNQGFk1N5` 且静态 chunk 包含新规则，`image-gen`、`nginx`、`cloudflared-image-gen` 均 active。发布前验证：`npm run check`（77 文件 / 1371 测试、覆盖率、lint/typecheck、LOC total 20571）、`npm run build`、全部 Playwright 34/34 通过（无真实付费上游调用）。
- **Cloudflare Workers（2026-12-25 13:48 CST）**：`npm run deploy:cf` 已把 `feat/result-editing-upgrade` 的 `2e1f9a8` 部署到 Worker（100% 流量，Version ID `8fdac93f-8c04-47c9-a4bf-b629dfd82f6a`，`.open-next/assets/BUILD_ID=oC0SwJ7nv8uCgTn62QlVo`；模型/worker 静态资源已包含在 75 个 Worker assets 中；本次 manifest 已包含修复后的客户端 chunk `/_next/static/chunks/3utg0-mddxro4.js`；workers.dev：`https://image-gen-app.492263920.workers.dev`）。上一版 Version ID `521fab1f-ec92-4291-8fb9-d41198235317` 可用于回滚。当前网络（本机与 VPS）访问经 DoH 得到的 Cloudflare IP 仍 TCP reset，workers.dev 页面级 HTTP 复核未成功；Wrangler 部署状态为 100%。
- **GPT 模式、香蕉模式与节点类型（2026-12-25）**：界面把原「标准模式」显示为「GPT 模式」（内部 mode 仍为 `standard`，兼容历史/API），只允许 `gpt-image*` / `chatgpt-image*` 图像模型；「香蕉模式」只允许香蕉系模型且只做静图（Gemini `generateContent`）。GIF/SVG 只在当前节点有真正支持的 GPT 模型时可选，不支持时格式收窄并回静图；客户端与服务端都校验模型家族和格式，禁止跨族回退或沿用旧模型。
- **节点分类与旧数据兼容（2026-12-25）**：设置弹窗顶部同一行横排「GPT生图节点」「香蕉生图节点」「提示词优化」三个标签；前两页各自只列对应 typed 节点与旧未分类节点，并只显示自己的添加按钮（旧未分类节点两页都可见，保存时必须选类型）；打开时默认跟随 active 节点类型，切换页时选中该页 active 兼容节点或首个节点。列表徽标、编辑标题、删除确认按类型显示；NodeForm 的「节点类型」选择器只对旧未分类节点显示，已分类节点与新建节点的类型由当前标签固定。`ApiProfile.kind` 可选 `gpt | banana`：升级前的未分类旧节点仍可读并能在两种模式临时使用（模型家族/格式过滤仍严格），但保存时必须显式选类型，不按名称猜测。用户显式选中 typed 节点（含保存/删除后接任）时模式同步到节点类型；显式切模式若当前节点不匹配，按 `profiles` 配置顺序自动选中第一个兼容节点（旧未分类节点也算兼容），没有兼容节点才清空 `activeId`；外部残留的错配状态仍视为未选择并拒绝生成；对比线路 B 也只列当前模式兼容节点和支持当前格式的 GPT 模型。
- **图片操作收费说明（2026-12-25）**：仅在存在图片编辑入口时，面板顶部显示统一说明：以下图片编辑会调用所选香蕉模型并产生额外费用，以你的渠道实际计费为准；下载和移除图片不收费。局部重绘、指定色值换色、分层、4K 重绘的行提示与对话框/确认文案一致；确认文案使用当前实际选中的 `节点 · 模型`（无目标时写「所选香蕉模型」），不再承诺固定 6 积分，只改文案不改计费逻辑。
- **上传参考图分层（2026-12-25）**：香蕉模式 full-tier、有 Key 且存在参考图时，右侧生成列「生成」按钮上方显示两个香蕉橙操作按钮：`🍌 局部重绘…`（橙色描边）与 `🍌 分层…`（橙色实心）。参考图条只保留缩略图、清晰度与上传；两个按钮在「生成」之前（DOM 和视觉），不再放左侧。复用参考图选图弹窗与共享 `LayerConfirm` 确认：2–5 层（默认读取 `bananaLayerCount`）、显示实际 `节点 · 模型`、额外费用提示（无固定积分）；确认后立即关闭并异步调用 `engine.layerReference`，失败 toast「分层失败，参考图已保留」。`layerResult` 与 `layerReference` 共用 `runLayer`：`buildLayerDecomposePrompt`、透明静图 banana 请求、源图 sha256 和 `layerGroup`，上传原图留在参考图条，结果按实际数量显示「分层 · N 张」。旧的结果卡分层和生成时分层语义不变；自动验证全为 mock，未调用真实付费上游。
- **香蕉模式视觉（2026-12-25）**：模式按钮 `🍌 香蕉`、香蕉专属参数说明行、图片操作收费说明、局部重绘/换色模型行和底部 `🍌 香蕉模式` 用 `aria-hidden` 装饰，保持原可访问名称和 GPT 模式原样；按用户要求香蕉专属参数区恢复原来的浅背景（不加淡暖色或深色底），保留原 `space-y-1.5` 排版。
- **Android**：APK 加载站点由 `capacitor.config.ts` 的 `server.url` 决定（当前 `https://117.72.16.110:8443`）；更改后需把 `scripts/generate-cap-assets.js` 的离线重试地址同步改到同一站点并重新构建。`npm run cap:assets`（生成图标并重写 `cap-www/index.html`）→ `npx cap sync android` → Android Studio 构建；CI 的 `android-apk.yml` 在 `workflow_dispatch` 时构建 debug + 签名 release APK 并上传 artifacts；当前公网 release APK 为 `https://117.72.16.110:8443/apk/app-release.apk`（4,158,077 bytes，SHA-256 `4a02638fb22488db719576bae4c0693a3d253fb3c4b4442e89dd74f9fbf5b4c7`，覆盖安装生效）。不要说手改离线页；CI 用 `git diff --exit-code -- cap-www/index.html` 检测漂移。manifest 设置 `allowBackup="false"` / `usesCleartextTraffic="false"`，`fullBackupContent="@xml/backup_rules"`、`dataExtractionRules="@xml/data_extraction_rules"`（Android 资源文件名只能用 `a-z0-9_`，不要改回连字符）；备份规则排除 `app_webview`。返回键由 `BackStackProvider` 管理（先关 overlay，再退）。GitHub 共享 runner 访问 Maven Central 偶发 `429 Too Many Requests`，workflow 已启用 Gradle 缓存并在依赖下载失败时 sleep 20s 重试一次；遇到仍失败先看日志是否 429，不要误判成 Android 代码问题。
- **CI**：`.github/workflows/ci.yml`：`check` job 为 `npm ci` → `npm run check` → `npm run build` → `npm run build:cf`；`e2e` job 依赖 check，缓存 ~/.cache/ms-playwright 后装 chromium，再 `npm run test:e2e`。`android-apk.yml` 在 cap sync 前跑 `npm run cap:assets` 并校验离线页，使用 `actions/setup-java@v4` 的 `cache: gradle`。

## 环境变量

完整说明和默认值见 `README.md` 的「环境变量」表（`GEN_TIMEOUT_MS`、`BANANA_TIMEOUT_MS`、`OPT_*`、`HTTP_*`、`NEXT_PUBLIC_*`、`SSRF_ALLOW_LOOPBACK`、`OPENAI_*` 等）。要点：

- Vercel 环境不设 `OPENAI_API_KEY` 回落值；公开部署也不能设 `OPENAI_BASE_URL` / `OPENAI_PROXY_URL`。
- `SSRF_ALLOW_LOOPBACK` 本地 dev 默认开，自托管生产需显式 `=1`，Vercel / Workers 强制关闭；169.254 / 云元数据永远拒绝。
- 修改 env 后要重启 dev / 重新部署；`NEXT_PUBLIC_*` 是构建期内联。

## 回滚（rollback）

1. 优先在 Vercel / Cloudflare 控制台或 GitHub 回滚到上一个已验证的部署 / commit（重新部署前一版本）。
2. **数据兼容**：新版本的 IndexedDB v5（`image-gen-db-v5`）是从 v4 **移动**迁移而来的记录，不是复制；回滚到旧版本后，旧版本只看 v4，已迁移的记录不会显示。数据仍安全留在 v5；重新升级会再次看到。不要为了回滚删除 v5 或手工清库。
3. 迁移会清空旧 `in_flight` 快照（旧版本不会恢复在途任务）；新版本才认识的 localStorage 设置字段旧版本会忽略；旧版本也不会写坏 v5。
4. 在至少两个稳定版本前不要删除 v4→v5 迁移代码。上线前做一次回滚演练：用旧版构建打开被迁移了一半的 v4 fixture，确认仍可读、不丢数据，再升级确认 v5 可用。
5. 有问题立即停止继续部署，记录 commit SHA 与错误；不要用「清数据」作为回滚方案。

## 上线前真实上游冒烟（手动，需自己 Key，注意费用）

逐项在预览 / 生产界面确认：标准异步生成；无异步端点时 NDJSON 同步回退（看心跳后出结果）；双参考图「第2张=图2」图例；GIF 实际动画；SVG 矢量文本；Banana 透明背景；SVG 图层；4K 局部重绘；本地 mask 重绘流程；中继日志详情 / 余额；失败时统一错误码。要**看画面内容**，不能只看 HTTP 200 / 文件大小 / mime。

当前上游已知限制：

- **mask 上游不遵守**：`/images/edits` 接受 mask 但结果不按 mask 局限（局部范围外的内容也会变）。局部重绘只能在客户端合成兜底，不能指望上游 mask。
- **透明背景**：当前中转忽略透明参数，返回图 alpha≈240 基本不透明；不要当成真透明。
- GIF 依赖模型与提示词（基础版 2.6 只出静图）；SVG 仅纯文生图，SVG + 参考图在官方端点不支持。
- Vercel 请求体约 4.5MB 平台上限；大参考图会直接被平台拒。

## 其他

- `/api/banana/probe` 未鉴权且消耗 credit，公开部署要自行限制。
- BYO 开放中继没有内建鉴权 / 限流；不要用 middleware Basic Auth（Android WebView 401 不可用）。
- 详细架构见 `README.md`；当前 spec / plan 在 `docs/superpowers/`，旧文档在 `docs/archive/2026-12-15-pre-redesign/`。