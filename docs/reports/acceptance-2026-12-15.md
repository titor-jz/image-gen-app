# 验收报告（2026-12-15 zero-based redesign）

- 日期：2026-12-24（Asia/Shanghai）；上一版 2026-12-23。
- 最终代码基线：`8ee5f5091f98a6f9879ea218aad4baf8ba0c6e5c`（2026-12-24 独立复审修复）+ `58edfa9`（终态任务行 auto-fade 回归修复，main `dc06a5a`）；前一根 `53b6012ff9536c84716222f0c290f0f599ab04c1`（`fix(input): restore reference drops and clarify timeout resume`）。分支 `redesign/zero-based`；更早 `966cfec` 修结果卡 hover、`71466af` 恢复三栏 composer。
- 线上部署基线：VPS `/opt/image-gen-app` 已于 2026-12-24 17:16:06 CST 部署 `main` `dc06a5a78c313d4a741f2c1458a806ec2b1e25af` 的代码树（含独立复审修复 + 终态任务行 1.5s 自动移除）；`.next/BUILD_ID=B9xeohxx7D6ChzOP3IVQ5`，MainPID 209187，服务自 17:16:06 CST active。`/opt/image-gen-app.prev` 为 15:04 的 `6OtbVxjOChAK3IgACsEE2` 构建（含复审修复，可回滚）。
- 重设计前基线：`wip/pre-redesign-2026-12-15` 快照（旧性能基线 commit `cb09e58b9c261d099bb84f66ae710c081c787f2e`）。
- 结论：**阶段性收口、有条件通过，不是原定所有目标全部达成**。零基重构、兼容性修复与 S4 默认行为变更已实现并上线；按用户签核口径（S1 放宽 LOC、S2 性能指标尽力即可、S4 接受三项默认行为变更）交付。原定「砍 90% / ≤3,200 行」和「100× 锚点」并未全部实现：当前总量 19,551 行，比实测旧基线 11,769 行增加 7,782 行（+66.12%）；P-12 构造次数 50→1 只有 50×，性能夹具也有口径差距。事实均保留在下文。

2026-12-24 补充：用户于 12:28 CST 签核 S4，接受 `/api/models` 统一错误信封、`BANANA_TIMEOUT_MS` 未设时用平台预算（Node 55s / Workers 95s）、ColorPicker→原生 ColorField。S4 不含 S8/S9。独立复审（T24a/T33b/T38/T39/T40/T41）结果与处置见 §8。

## 1. 命令与结果（2026-12-24 复审修复工作树；提交 `8ee5f5091f98a6f9879ea218aad4baf8ba0c6e5c`）

| 命令 / 检查 | 退出码 | 结果 / 说明 |
| --- | --- | --- |
| `npm run check` | 0 | 2026-12-24 17:04 在终态任务行修复后的工作树上复跑通过（提交 `58edfa9`；main `dc06a5a`）：lint + typecheck + test:coverage + loc:gate；**73 test files / 1295 tests**；coverage 92.55% statements / 87.74% branch / 92.78% functions / 95.04% lines；`loc:gate` 通过；全量 174.38s。 |
| `npx vitest run tests/traceability.test.ts` | 0 | 4 passed；§6 的 137 个 Bug ID 与 P-01..P-12 全部被测试标题 `[ID]` 引用（0 缺失），§5 的 32 个测试路径均存在。 |
| `npm run loc:gate` | 0 | 92 files / **19,553 code 行**（预算 19,555）；最大 `lib/client/engine.ts` 1,775（上限 1,775）；余量与模块数见 §3。 |
| `npm run build` | 0 | 2026-12-24 复审修复后本机重跑通过（用于 E2E）；53b 的 CI run `51380183162` check job 也通过，本轮新 CI 结果见 §11。 |
| `npm run build:cf` | 0 | 2026-12-24 15:31 本地 `npm run deploy:cf` 的 OpenNext Cloudflare build 通过（之后以移除 custom_domain 的 config 再次 `npx wrangler deploy`，exit 0）；53b 的 CI check job 也通过。 |
| `npm run test:e2e` | 0 | 2026-12-24 复审修复后本机重跑：**23 passed / 39.3s**（chromium 18 + mobile-360 5）；53b 的 CI run `51380183162` e2e job 也通过。 |
| GitHub Actions CI / Android APK | success | 53b：CI run `51380183162` success（check、e2e），Android APK run `51380183143` success（PR 触发仅 Debug），Vercel 与 Workers Builds rollup 也 success。本轮复审修复的新 CI 结果见 §11。 |
| `npm run perf` / `perf:ci` | 0 | 上一次终测 2026-12-22T15:57:20Z @ `efc2c5f` 的 `final.json`：`perf:ci PASS (12 metrics)`；**未在 53b 或本次复审修复提交重跑 perf**。 |
| `npm audit --omit=dev` | 0 | 2026-12-23 复跑 0 vulnerabilities；未曾新增生产依赖。 |

CI 的 check job 实际顺序：`npm ci` → `npm run check` → `npm run build` → `npm run build:cf`；e2e 依赖 check，执行 `npm run build` → 缓存/安装 Playwright chromium → `npm run test:e2e`（本轮补了 `actions/cache@v4` 的 `~/.cache/ms-playwright` 缓存）。本地和历史记录中的 966cfec 数据仅作回归修复说明，不再作为最新数量。

## 2. 覆盖率（2026-12-24 复审修复工作树 `8ee5f5091f98a6f9879ea218aad4baf8ba0c6e5c`；v8 插桩）

| 范围 | lines | branches | functions | statements | 结果 |
| --- | --- | --- | --- | --- | --- |
| 全部产品代码（All files） | **95.04%** | **87.74%** | **92.78%** | **92.55%** | 全部阈值通过 |
| app | 100% | 100% | 100% | 100% | 达标 |
| lib/core | 98.43% | 96.06% | 100% | 98.37% | 达标 |
| lib/server | 93.55% | 87.03% | 94.84% | 90.98% | 达标 |
| lib/client | 96.82% | 90.30% | 96.27% | 94.43% | 达标 |

`vitest.config.ts` 的 thresholds 未调低；`--coverage` 下用 `PERF_INSTRUMENTED=1` 将延迟阈值放宽 5× 作为 sane ceiling，正常 `npm test` / `perf` 仍用严格阈值。以上为 2026-12-24 13:30 复审修复后 `npm run check` 的 test:coverage 输出。

## 3. 代码量与 S1 签核

- **实测旧基线**（`docs/reports/loc-baseline.json`）：**88 文件，11,769 code 行**（app 2,423 / components 4,525 / hooks 1,867 / lib 2,954）。旧稿写的「81 文件 / 11,319 行 / 14,513 物理行」是早期估算，已被工具实测取代；旧稿的「+8,220 / +73%」也据此更正。
- **当前**：**92 文件，19,553 code 行**，比 11,769 增加 **7,784 行（+66.14%）**。原始「砍 90%」（≤约 1,132 行）与 ≤3,200 行目标未达到，已由用户 2026-12-23 按 S1 签核豁免：功能保留优先，LOC 预算固定为实测实际规模，`tools/loc.mjs` 作为防增长门禁。
- 当前模块 / 预算：app 133/133；components 6,478/6,480；hooks 0/100；core 1,456/1,456；server 3,664/3,664；client 7,703/7,703；libOther 119（含在 lib subtotal 12,942/12,942）；total 19,553/19,555；单文件预算 1,775。
- 最大文件：`lib/client/engine.ts` 1,773、`lib/client/db.ts` 1,317、`lib/client/svg.ts` 738、`lib/server/generate.ts` 699、`lib/client/state.ts` 682。它们均已纳入签核后的 1,775 单文件上限。
- 原因：新分层（Zustand stores、无 React 任务引擎、恢复/能力/图层/迁移/错误契约）与测试接线增加代码量；按 S1 决定不靠删功能、删测试、压行或放宽 gate 来凑数。

## 4. 性能与 100× 锚点（终测仍是 2026-12-22 @ `efc2c5f`）

详见 `docs/reports/PERF-REPORT.md` 与 `docs/reports/perf/final.json`（2026-12-22T15:57:20Z，测量时工作树含未提交的测试稳定化改动）。本轮复审修复（含 `routingHint` memo）及之前的输入恢复/超时文案、hover 修复之后，**仍未重跑 perf**，不能把下列结果称为最新提交的新测量。

- `perf:ci` 12/12 通过；P-01 11.51×（≤150ms 且 ≥5×）；P-02 读取字节 615,998,080 → 18,293（约 **33,674×**，100× 读取锚点达标；时间 34.21×）；P-09 26.57×；P-07 pointermove 73.35× 等。
- **P-12 构造次数 50 → 1 只有 50×**，未达到「100× 锚点全部 ≥100×」的字面要求（`perf:ci` 的该锚点只要求 old≥50、new==1）。
- **P-10 result 帧 0.375 ms 略慢于旧 0.27 ms**（均远低于 50 ms SLO）。
- **夹具/口径差距**：UI 项在 Vitest + happy-dom（旧基线为真实 Chromium）；P-07 源图是占位 blob 且 `renderMaskToPngBlob` 被 mock；P-08 仅 2 层约 1 KB SVG（非 1 MB / 40 层）；P-09/P-10 直接调 handler 而非经 Next；P-11 首字节 49.932 ms 对 50 ms 仅余 0.068 ms，且 attempts=2（首轮 55.76 ms 失败）。
- 2026-12-23 用户以 S2 签核「各项指标尽力了即可」：接受 12/12 SLO 通过，P-12 50× 和夹具差距如实记录在案、不作为发布阻塞。不能对外宣称实现了「100×」或「代码砍 90%」。

## 5. Traceability

`tests/traceability.test.ts` 4 项通过：spec §6 的 137 个 Bug ID 与 §7 P-01..P-12 均被其他测试标题中的 `[ID]` 引用（0 缺失），§5 的 32 个测试路径均存在；`tests/**` 无 `.only`、无理由 `.skip`；源文件无 `console.log` / `debugger` / `any` 注解 / 旧 import。

## 6. Spec §10 安全与隐私证据

- SSRF/guard：`lib/server/guard.ts` 统一词法 + Node DNS 解析/pin、重定向逐跳校验；`tests/server/guard.test.ts`、`tests/server/http.test.ts`、`tests/server/probe.test.ts` 覆盖私网/元数据/回环/映射 IPv6/NAT64/6to4 等；probe 对 `first.url` 私网阻断（[SRV-02]）。
- 凭据零存储：服务端不持久化；`tests/server/upstream.test.ts`、`models.test.ts` 校验客户端头透传、env 回退及无 key 错误；in-flight 快照不含 API Key。
- 响应头：`/api/task/:id/content` 设置 `x-content-type-options: nosniff`、`Cache-Control: private`，嗅探 512B 后流式转发并受字节上限约束。
- 输入/输出：zod strict schema、大小上限、SVG 消毒/外部引用剔除、图层上限显式报错、`sniffImageMime` 严格魔数，均有对应测试。
- Android：`allowBackup="false"`、`fullBackupContent="@xml/backup_rules"`、`dataExtractionRules="@xml/data_extraction_rules"`；资源文件名为下划线；`tests/config/project-config.test.ts` 断言通过。
- 2026-12-23 `npm audit --omit=dev` 为 0 vulnerabilities；2026-12-24 未新增依赖。2026-12-24 对公网首页复验 HTTPS 200（10,508 B），有 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY` 和 CSP 等安全头；HTTP 80 返回 301，APK HEAD 为 200 / 4,158,077 B。

## 7. §12 需签核项（S1–S10）

| 项 | 状态 / 用户决定 |
| --- | --- |
| S1 LOC 90% 与功能保留冲突 | **2026-12-23 已签核：放宽 LOC 预算至实测实际规模**（按 `f249dad` 固定 total 19,555、模块实测值、单文件 1,775；最新 19,553 在预算内）；原始 ≤3,200（90% 约 ≤1,132）目标豁免；未删功能/测试。 |
| S2 100× 仅应用自有开销、按 P 表比值 | **2026-12-23 已签核「各项指标尽力了即可」**：接受 P-01..P-12 SLO 全过；P-02 reading 33,674×，P-12 仅 50× 及夹具/口径差距记录在案，不阻塞。 |
| S3 真实上游 smoke | **2026-12-23 完成去日志子集（日志/余额按用户指示不测）**：标准文生图 1024×1024、参考图 1254×1254、4K 2880×2880、香蕉透明 1024×1024（PNG alpha，72.4% 像素全透明）、香蕉 4K 4096×4096，均看画面并核对。 |
| S4 基线功能与行为变更 | **2026-12-24 已签核：全部接受** —— `/api/models` 统一错误信封；`BANANA_TIMEOUT_MS` 未设时默认平台预算（线上显式 240000，不受影响）；ColorPicker→原生 ColorField。 |
| S5 Workers 无 DNS pin | 文档披露；仅词法 guard + 平台 fetch（残余风险已文档化）。 |
| S6 v5 迁移移动语义 | 已实现并 E2E 验证（迁移后旧库清空、刷新幂等、新增追平）；回滚版本看不到已迁移旧记录。 |
| S7 工具链升级 | 已采用 Node ≥22.19、zod/zustand/react-virtual/vitest/playwright/testing-library/fake-indexeddb。 |
| S8 BYO 开放中继与无鉴权 /banana-probe | 无部署级鉴权（Android WebView 401 考量）；文档披露；未单独记录用户签核。 |
| S9 仓库资产清理 | 未删除旧未跟踪演示资产；`public/apk/app-release.apk` 已更新为 IP HTTPS 新构建（4,158,077 B）；未单独记录用户签核。 |
| S10 无 SW / 无新业务功能 | 遵守：仅重构、性能与可访问性修复。 |

## 8. 未完成项、独立复审与残余风险（不隐藏）

1. **独立复审（2026-12-24，6 个只读子代理）**：Standards 轴 PASS（10 个相关测试文件 210 passed，无发现）；Task 24/33/38/39/40 共发现 2 个中等级生产代码缺陷 + 若干测试/CI 缺口，均已处理：
   - Task 24（中，已修）：坏 NDJSON / error 帧 / 空 images / 流中断时，原代码在 `await consumeNdjson` 前就记住 `async:false`，下一次被 `shouldSkipAsync` 强制 `asyncMode=skip`。现在只有 `consumeNdjson` 成功且 task.status==="success" 后才写能力；`tests/client/engine-core.test.ts` 增加 4 种坏响应回归（能力为 null，下一次仍 auto）。
   - Task 33（低×2，已修）：补 `tests/ui/shell.test.tsx` 的 ResultGrid 稳定性集成断言、`tests/ui/results.test.tsx` 的迟到 load 测试。原「迟到 error」测试在已卸载旧 img 上派发事件，React handler 根本不会触发（空转）；现把两个测试改为把当前 DOM src 改回旧值再派发，并验证去掉 guard 会失败。
   - Task 38（中，已修）：自动路由下 `routingHint` 每次渲染新建对象，击穿 `GenerateOptions` 的 React.memo；已 `useMemo` 稳定引用，新增 `tests/ui/composer-routing-memo.test.tsx`（旧代码下测试失败已反证）。范围外观察（未修、登记为残余）：`listActiveInFlight` 不按 `leaseUntil` 过滤，第二标签可能在租约内接管重复轮询；Web Lock 只覆盖扫描阶段。
   - Task 39（低×3，已修）：e2e job 加 Playwright 浏览器缓存（`actions/cache@v4`）；android-apk 的 paths 补 `capacitor.config.ts`、`assets/**`、workflow 自身；README 的 e2e 提示补 `npm run build`。
   - Task 40（中×3、低×3，已修）：in_flight 断言改读 `image-gen-db-v5` 并断 length=0；pointercancel 测试先填指令、确认画后 enabled→cancel 后 disabled；SVG 图层 mock 按 `task==="SVG_LAYERING"` 条件返回并断言 task/1K/无 background；回填断言 model/size/结果图；dark 首帧用 addInitScript 记录到 `readyState==="loading"` 已有 dark；补进度/恢复任务行与 probe 五步覆盖。计划原写「SVG 角标与透明角标」与 spec:225（SVG 图层强制不透明）冲突，按 spec 为准，已修 plan 措辞。
   - Task 41（文档/真实性与 traceability）复审：FINDINGS（3 条低，无中/高）——旧的版本标签、过时的 git status 句子、spec/plan 旧域名句未标历史；**均已修**（见 §11）。复审另外核实 LOC、traceability(4 passed)、1294 tests 与 coverage、E2E 23 passed、perf caveats 与 PR/CI 现状均一致。
2. **LOC 现实**：按 S1 签核后预算 19,555 / 当前 19,553 通过；原始 90% 削减未实现，当前比实测旧基线 +66.14%；不能写「达标 100×」。
3. **性能残余（S2 已接受）**：P-12 50× 未达 100× 字面锚点；P-10 result 帧略慢旧值；P-07/P-08/P-09/P-10/P-11 有夹具/口径差距；P-11 余量 0.068 ms、attempts=2。上次终测不是 53b，未声称 53b 已重新测量。
4. **未做完整 L7**：双参考图图例对照、GIF 动画、SVG 矢量、SVG 图层、4K 重绘 / 局部重绘、刷新恢复；Android 真机返回键/相册仍未验证（APK 构建成功，但不代替真机）。S3 已做标准文生图/参考图/4K/香蕉透明/香蕉 4K。日志/余额按用户指示不测。
5. **证书自动续期仍需观察**：当前 IP 证书到期 2026-12-30 02:34:38 UTC；已配置 certbot timer + 5.12.1 venv + deploy hook，但真正自动续期尚未发生。2026-12-24 08:05 CST 手动检查仍是 not yet due；需在 12-26 晚至 12-28 的 ARI 窗口后复核新 serial、notAfter、nginx reload 与 HTTPS 200。
6. **S8/S9 未单独签核**；旧 v4 库按 S6 保留作回滚，不删除 v5 或手清库；Workers 仅词法 guard；T22/T23 的透明偏差仅部分受控。
7. **工作区**：本轮复审修复的 16 个修改文件与新增测试 `tests/ui/composer-routing-memo.test.tsx` 已提交；`git status --short` 只剩原有未跟踪 `.tmp-deploy/`（部署脚本、tarball、smoke 日志）；不提交。临时日志按轮次清理。
8. **部署与口径**：最新 VPS 代码为 `dc06a5a` 的代码树（2026-12-24 17:16 CST 部署，含复审修复与终态任务行修复；BUILD_ID `B9xeohxx7D6ChzOP3IVQ5`），`/opt/image-gen-app.prev` 为 15:04 的 `6OtbVxjOChAK3IgACsEE2`（可回滚）；下文 §10 为 2026-12-24 12:08、15:04 与 17:16 复核证据。历史 12-23 的 966cfec/6ab5c9b/19,539/1288 数字已不是最新。
9. **复审范围外残余（未修）**：`listActiveInFlight` 不按 `leaseUntil` 过滤、Web Lock 只覆盖扫描阶段 → 两个标签页可能在 90s 租约内重复轮询同一任务，已登记后续，不在本轮改动范围。

## 9. 后续建议

- PR #1 已合入 `main`：2026-12-24 06:10:49Z MERGED，merge commit `74234b1c9efd5f595796a7e9e898947091035d55`。最终以 `git log -1 main` 与 §11 为准；线上已于 2026-12-24 17:16 CST 部署 `dc06a5a` 的代码树（此前 15:04 部署 `588802d`），含复审修复与终态任务行修复。
- 证书续期窗口后复核；若仍未续上，按 RUNBOOK 用 `/opt/certbot-venv/bin/certbot renew --cert-name ip-117.72.16.110` 查日志与 deploy hook。
- 域名备案通过后按 RUNBOOK 切 `ineedjz.xyz`：DNS → 域名证书（当前 IP 证书不覆盖域名）→ nginx server_name/80 跳转 → `capacitor.config.ts` 与 `scripts/generate-cap-assets.js` 离线页同改 → `npm run cap:assets` → 重 build / APK → 验证。保留 IP fallback；Cloudflare 已另行部署复审修复版并用 workers.dev 子域（见 §10），Vercel 未手动操作。
- 如需继续：按 RUNBOOK 补 L7 清单、Android 真机验证与已登记的残余项；不要为追原 100×/90% 目标造假或删功能。

## 10. 部署现状（2026-12-24 12:08–12:31 CST 复核；15:04 VPS / 15:39 起 Cloudflare 更新）

- 公网入口 `https://117.72.16.110:8443`（IP 直连 HTTPS，nginx → `127.0.0.1:3000`；HTTP 80→301）。`image-gen`、`nginx`、`cloudflared-image-gen` 均 active；旧 Cloudflare tunnel 域名 `ineedjz.us.ci` / `vps.ineedjz.us.ci` 保留备用但不可作正常入口（未备案，80/443 被拦、8443 SNI 重置）。
- VPS Web 构建（2026-12-24 15:04 CST；17:16 CST 更新到 `dc06a5a`，见 §12）：`main` `588802d` 的代码树，BUILD_ID `B9xeohxx7D6ChzOP3IVQ5`，image-gen MainPID 200254，服务自 15:04:14 CST active。构建：15:02:18 解包、15:02:19 npm ci、15:02:57 build 开始、15:03:48 build 完成并停旧服务换目录、15:04:14 新服务启动（BUILD_ID 见上）。`/opt/image-gen-app.prev` 是上一版 53b（BUILD_ID `8C76fOODpi0wh49pv2RhZ`，12-24 00:17:03 CST 启动），可回滚。部署的 `lib/client/engine.ts` sha256 与 main blob 一致（`da8c8f56947623d8a936b0889b729aeaf4474be08e08a596480ce34d1ed46b2f`）；验证：`127.0.0.1:3000` 200、本机 HTTPS 200（10,508 B，0.052 s）、无 key 访问 `/api/models` 返回 401 统一错误信封，image-gen/nginx/cloudflared-image-gen 均 active，新 bundle 含「没有可续查的任务 ID」文案。
- `/etc/image-gen.env`：`NODE_OPTIONS=--max-old-space-size=1400`、`GEN_TIMEOUT_MS=240000`、`BANANA_TIMEOUT_MS=240000`、`GEN_MAX_BODY_MB=80`、`TASK_CONTENT_MAX_BYTES=104857600`、`NEXT_PUBLIC_ORIGINAL_MAX_MB=20`；构建期已内联。部署需要 `git archive --prefix=image-gen/ ...` 的顶层目录且用 `npm ci --include=dev`（`NODE_ENV=production` 下不加 dev 会缺 Tailwind 构建依赖）。
- TLS：Let's Encrypt IP 证书 `ip-117.72.16.110`，序列号 `057231F47FAAAD3561E3B7AC67CE89434FE8`，notBefore 2026-12-23 10:34:39 GMT，**notAfter 2026-12-30 02:34:38 GMT**（北京 10:34）；preferred_profile shortlived，webroot `/var/www/acme`。`certbot.timer` enabled/active，每日 00:00 / 12:00 + 随机延迟；systemd override 用 `/opt/certbot-venv/bin/certbot` 5.12.1（apt 2.9.0 不支持 IP 证书）；deploy hook 执行 `systemctl reload nginx`。2026-12-23 dry-run exit 0 并成功 nginx reload（用 --run-deploy-hooks）。**真实自动续期尚未发生**。ARI window 2026-12-26T17:28:29Z–20:39:18Z。
- APK：`public/apk/app-release.apk` 仍为 `6ab5c9b` 的 release 版本，4,158,077 B，SHA-256 `4a02638fb22488db719576bae4c0693a3d253fb3c4b4442e89dd74f9fbf5b4c7`，公网 HEAD 200；capacitor server.url 与离线重试页均为 `https://117.72.16.110:8443`。53b CI 的 Android APK run `51380183143` 仅 PR 的 Debug 构建 success（未自动替换 release APK）；Android 真机未验证。
- GitHub：分支 `redesign/zero-based`，PR #1（title `refactor: zero-based redesign of AI Image Gen`，base main、head 53b，当时 OPEN/draft，mergeStateStatus CLEAN，https://github.com/titor-jz/image-gen-app/pull/1 ）。主分支 `main` 当时仍 `640e742f107b4e1b38927566556124263878da30`。53b 的 CI run 51380183162 与 Android APK run 51380183143 success；Vercel Preview Comments 与 Workers Builds success。
- Cloudflare Worker `image-gen-app`（2026-12-24 15:39 CST 起部署）：已把复审修复版部署为 100% 流量并启用 workers.dev：`https://image-gen-app.492263920.workers.dev`。首次 `npm run deploy:cf` 在 custom_domain `ineedjz.us.ci` 触发步骤报 100117（该域名已有 Cloudflare Tunnel 的外部 DNS 记录），但版本已上传并成为 100%（当时 Version `52a99b55-9f27-41d7-ae0e-a0329ca18933`）；随后从 `wrangler.jsonc` 移除 custom_domain 声明并显式 `workers_dev: true`，再 `npx wrangler deploy` 成功（exit 0，`Deployed image-gen-app triggers`）。main `c20ca9de` 的 Workers Builds check 随后 success（此后 main 文档提交也会自动重建，版本号以 `wrangler deployments status` 为准）。`ineedjz.us.ci` 仍归 Cloudflare Tunnel；本地 DNS 对 workers.dev 不可达，未从本机验证页面（用户口径：用不用得了不管）。Vercel 未做手动部署操作（既有 GitHub 集成随 main 自动部署 status success）。

## 11. 独立复审修复的提交、CI 与合入（2026-12-24）

- 复审修复提交 `8ee5f5091f98a6f9879ea218aad4baf8ba0c6e5c`（代码/测试/文档）；`30ad01dc6279439f1ad4c01f4ecb79155d220f0f` 记录 Task 41 结论；`497ed2157b06044b84e67f6e0c6aa5bbd977139c` 修正残留占位符并记入 CI 证据（PR #1 最终 head）。
- head 30ad01d 的 CI run `51521745392` success（check + e2e；e2e 已实际走 Playwright 浏览器缓存）；Android APK run `51521745409` success（另一条 `51521737133` 也 success）。
- head 497ed 的 CI run `51523168534` success（check + e2e），Android APK `51523168594` / `51523133809` success；`gh pr ready 1` 后 mergeStateStatus CLEAN。
- **PR #1 已于 2026-12-24 06:10:49Z 合入 `main`**（merge commit `74234b1c9efd5f595796a7e9e898947091035d55`，https://github.com/titor-jz/image-gen-app/pull/1 ）。
- 合入后 `main` 含有上述所有提交；**2026-12-24 15:04 CST 已将 main `588802d` 的代码树部署到 VPS**（BUILD_ID `6OtbVxjOChAK3IgACsEE2`；`/opt/image-gen-app.prev` 为 53b 可回滚，见 §10）。部署后 main 只追加文档更新，不改运行代码。同日 15:39 CST 另将复审修复版部署到 Cloudflare Worker（Version `52a99b55-9f27-41d7-ae0e-a0329ca18933`，100%，见 §10）；Vercel 未手动部署（GitHub 集成自动部署 status success）。
## 12. 2026-12-24 17:16 上线后回归修复（终态任务行滞留）

- 用户线上反馈：生成完成后「完成」任务条持续堆积、不消失。根因：zero-based 重写漏掉了旧 `useImageGeneration.ts` 的 `TERMINAL_FADE_MS=1500` 终态任务行自动移除；`state.tasks` 只增不减（timeout 行仍保留「继续等待」）。
- 修复：`lib/client/engine.ts` 在 `updateTask` 检测到 non-terminal → terminal（success/failed/cancelled）时，1.5s 后 `dismissTask(taskId)`；timeout 不触发。新增 `tests/client/engine-core.test.ts` 回归：1499ms 行仍在、1500ms 行消失，timeout 1500ms 后仍在。
- 修复提交 `58edfa9`（本地）/ main `dc06a5a78c313d4a741f2c1458a806ec2b1e25af`；`npm run check` 73 files / 1295 tests / branch 87.74%；`loc:gate` 19,553 / 19,555（client 7,703/7,703；engine 1,775/1,775）；`npm run build` + E2E 23 passed（41.1s）；CI run `51552496548` success。
- 部署：VPS 17:16:06 CST 启动，BUILD_ID `B9xeohxx7D6ChzOP3IVQ5`，MainPID 209187；`/opt/image-gen-app.prev` 为 15:04 的 `6OtbVxjOChAK3IgACsEE2`。Cloudflare Workers Builds 对 main `dc06a5a` 成功（随后自动重建）。
- 本节数字覆盖前文（前文为 13:30 复审收口时点）；后续以 git log / 部署输出为准。

## 13. 2026-12-24 结果编辑与操作栏升级（`feat/result-editing-upgrade`）

- 基线：本地 main `0788835`；实现分支 `feat/result-editing-upgrade`。**未推送、未合并、未部署**（按计划等用户验收后再按 RUNBOOK 发布 VPS）。
- 提交（按时间顺序，短 SHA）：

  | SHA | 提交 |
  | --- | --- |
  | `2bf3166` | docs: approve result editing upgrade plan |
  | `60d4b64` | chore: re-baseline LOC budget for result editing |
  | `a137bcb` | feat(core): add result edit and relay log gates |
  | `9935833` | feat(ui): consolidate result actions and confirm paid upscale |
  | `17b1b17` | fix(ui): show log entry only with a relay access token |
  | `00c7e37` | feat(ui): zoomable shared mask editor |
  | `0ca0de2` | feat: repaint uploaded reference images |
  | `69474c2` | feat(ui): recolor a masked object by exact hex value |
  | `0706d64` | feat: layer banana generations with selectable 2-5 count |
  | `6da7adc` | test(e2e): cover banana generation-time layers |
  | `5aa34e3` | test(e2e): align result actions and verify visible paths |

- 实现内容：结果卡收敛为单个「图片操作」入口（4K 重绘二次确认且约 6 积分提示、移除确认、无 Key 不显示编辑行、查看日志按该结果节点 `accessToken` 门控）；左下角 `节点 · 模型 · 分辨率` 仍显示；蒙版编辑器支持 50–400% 缩放、适应/移动视图、空格手形与 Ctrl+滚轮，坐标仍按归一化草稿；参考图可直接进入局部重绘（含选择器与现传入口）；指定 HEX 换色复用蒙版编辑器并校验 `#RRGGBB`；香蕉模式增加「生成时分层」开关与 2–5 层选择（默认 5），成功后自动用原图再调一次 Nano Banana 3，按实际张数显示 `分层 · N 张` 分组并保留原图，失败/张数不符 toast 且不丢原图；结果菜单也提供「对这张图分层…」二次确认入口。
- 最终验证（2026-12-24 19:53–20:20 CST）：
  - `npm run check` exit 0：lint 0 errors（17 条既有 warning）、typecheck 通过；**76 test files / 1322 tests passed**；All files coverage **statements 92.01% / branches 87.19% / functions 90.94% / lines 94.56%**；`loc:gate` 通过。
  - `npm run build` exit 0（Next.js 16.5.3，Turbopack 编译成功）。
  - `npx playwright test` exit 0：**28 passed / 37.0s**（chromium 桌面 + mobile-360）。新增/更新的可见路径覆盖：选 3 层→两次上游请求→3 张同组、默认 5 层；4K 确认未点不请求/取消后确认只请求一次；`accessToken` 无则无「查看日志」、配置后有；手机视口打开操作面板且无横向溢出。旧的 `4K 重绘`/`局部重绘`/`查看日志` E2E 选择器已改为先打开「图片操作」。
  - 真实上游分层验证（2026-12-24 20:17:51–20:20:14 CST；用户提供 key，不写入仓库）：上游 `https://kuaiai.69069.xyz/v1`，模型 `gemini-nano-banana-3`；在已构建应用的 UI 开「生成时分层」选 3 层。原图返回后自动发第二请求，共 2 次 `POST /api/generate`（Performance resource：17.87s / 104.73s）；点击到首张约 18.0s，到全部 4 张约 125.8s。结果：原图 JPEG 1344×756 + 3 张层图均 PNG 1344×756，3 张层图同组 `分层 · 3 张`，原图不在组内，无错误 toast。层图透明检测：2 张 `hasAlpha=true`，1 张 `hasAlpha=false`。未取得费用金额（只有生图 key，无日志 accessToken；未查询余额/日志）；发生 2 次生成请求。
  - 最终 LOC：**97 files，total 20,254 / 20,572**；app 133/133、components 7,030/7,030、hooks 0/100、core 1,493/1,500、server 3,664/3,664、client 7,815/8,170、lib subtotal 13,091/13,439、libOther 119；单文件上限 1,900，最大 `lib/client/engine.ts` 1,861。总预算与单文件上限未提高；为容纳新 core 规则与分层 UI，在总上限内把 core 1,456→1,500、components 7,000→7,030、client 8,200→8,170。`tests/tools/loc.test.ts` 的旧 1775/1776 超限夹具同步改为当前 1900/1901。
- 剩余风险与限制：
  1. **真实上游分层结果的使用限制**：实测模型确实返回 3 张同画幅 PNG 层图（均 1344×756）且自动分组正确，但 3 张中只有 2 张检测到透明像素（1 张 `hasAlpha=false`），透明分解并非 3/3 完整；模型语义/遮挡补全/各层内容质量仍取决于上游，不能承诺每次一定返回所选张数或每张透明。此次只在默认 1K/auto 下实测 3 层；未实测 2/4/5 层、2K/4K 与手动分层的真实调用。费用金额未取得（只有生图 key，无日志 accessToken），只记录了 2 次生成请求与耗时。
  2. HEX 是模型按蒙版重涂并保留光影，不承诺结果逐像素等于 `#BB800C`；校验与规范化是精确的，最终颜色仍受上游影响。
  3. 「查看日志」只由既有 `ApiProfile.accessToken` 门控，没有新增本地口令系统；未配置时行不渲染，节点缺失或空 token 不回退到 active 节点。
  4. 分层依赖提示词与上游实际返回张数：不足/超出按实际张数分组并 toast；单张响应不伪造分组；失败保留原图。自动分层不会在刷新/恢复后重试（可用手动入口）；`bananaLayers`/`bananaLayerCount` 与既有 `bananaSvgLayer` 一样是会话内设置，刷新后回到默认（关 / 5 层）。
  5. 未新增 API 路由、生产依赖或服务端存储；全部自动测试的 fetch 均为 mock。分支未推送，因此没有 CI 链接；本次为本地验证。
  6. 未部署（VPS/Cloudflare 仍为上一版 `dc06a5a` 代码树），等待用户验收。
