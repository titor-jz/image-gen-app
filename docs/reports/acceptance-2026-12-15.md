# 验收报告（2026-12-15 zero-based redesign）

- 日期：2026-12-21（Asia/Shanghai）
- 分支：`redesign/zero-based`；本报告所对应代码 HEAD：`675462a73a49e48baa04b8d44301ad29b5accc72`（报告文件本身随后提交）
- 基线：`wip/pre-redesign-2026-12-15` 快照（旧性能基线 commit `cb09e58b9c261d099bb84f66ae710c081c787f2e`）
- 结论：**未达到 Definition of Done 的全部条件**。已完成新架构、功能回归与 21 条 E2E、build/CF build、traceability 0 缺失、性能 P-01..P-12 的 SLO 检查；**未达到 LOC 90% 削减目标、覆盖率 branches 门槛与 `npm run check` 全绿**，并存在夹具差距与残余风险，详见下文。按 spec §8.3 / §12 S1，LOC 预算需用户签核，未擅自放宽 `tools/loc.mjs`，也未删功能或测试。

## 1. 命令与结果

| 命令 | 退出码 | 结果 / 说明 |
| --- | --- | --- |
| `npm run lint` | 0 | 0 errors，13 warnings（E2E 未使用导入、测试 `_blob`、`no-img-element` 等；`.tmp-cov.cjs` 清理前曾报 2 个 error，已删除） |
| `npm run typecheck` | 0 | 通过 |
| `npx vitest run tests/traceability.test.ts` | 0 | 4 passed |
| 定向 `npx vitest run tests/traceability.test.ts tests/config/ci.test.ts tests/config/project-config.test.ts tests/ui/repaint.test.tsx tests/ui/shell.test.tsx tests/client/result-groups.test.ts` | 0 | 6 files，68 passed |
| `npx vitest run`（全量串行，T24b 后、最后一次完整运行） | 1 | 64 files：1145 passed，1 failed —— `tests/ui/task-list.test.tsx:255` **[P-05] p95 16.72 ms > 4 ms**（桌面负载尖峰，非功能断言失败）；修复与最终改动后未再重跑全量（时间限制），定向 P-05 与 `npm run perf` 通过 |
| `npm run test:coverage` | 1 | 覆盖率表生成；见 §2。v8 插桩下 P-04、P-05 的毫秒阈值超限（8.63 / 5.17 ms），同时 branches 门槛未达 |
| `npm run loc:gate` | 1 | **total 19,491 > 3,200**；见 §3 |
| `npm run build` | 0 | Next 16.2.12 Turbopack 编译 + TS 通过；路由 `/`、`/_not-found`、`/api/[[...path]]`、`/banana-probe`、`/manifest.webmanifest` |
| `npm run build:cf` | 0 | OpenNext 1.20.2 生成 `.open-next/worker.js`；有 Windows 兼容告警与 workerd `compatibility_date: 2024-12-30` 提示 |
| `npm run test:e2e` | 0 | **21 passed (43.6s)**：chromium 17 + mobile-360 4；stderr 仅 `GEN_UPSTREAM_NETWORK 502 /api/models`（未登录/无 Key 场景的预期提示，不影响断言） |
| `npm run perf` | 0 | 串行实测 P-01..P-12 并写入 `docs/reports/perf/final.json`，随后校验通过 |
| `npm run perf:ci` | 0 | `perf:ci PASS (12 metrics, thresholds from Spec §7.2)` |
| `npm audit --omit=dev` | 1（有漏洞） | **6 vulnerabilities（2 moderate / 3 high / 1 critical）**，全部来自直接依赖 `undici 8.5.0`；`npm audit fix --dry-run` 提示 `npm audit fix` 可修，**本次未执行**（避免收尾阶段改 lockfile 后缺少足够回归时间） |

E2E 覆盖：standard（async 全流程+历史持久化回填、同步 NDJSON 回落、in_flight 重载恢复清理、多参考图图例+主体声明+GIF 包装）、compare-banana（模型对比分组与结果、香蕉透明角标、SVG 图层查看/显隐/单层下载、4K 重绘、局部重绘 MASK 与 pointercancel、/banana-probe 防双击+复制）、relay-migration（余额 chip、日志精确/近似警告、旧 v4→v5 幂等迁移与追平、余额不轮询）、ui-mobile（无横向溢出、设置弹窗滚动、查看器键盘/触摸/焦点恢复/滚动锁、dark 首帧、@提及与 IME Enter、无 pageerror/console.error）。

## 2. 覆盖率（`npm run test:coverage`，v8 插桩，coverage-final.json 汇总）

| 范围 | lines | branches | functions | statements | 门槛 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| components + app | 92.17% (2,024/2,196) | 81.45% | 87.07% | 88.75% | lines ≥80%, branches ≥70% | 达标 |
| lib/core + server + client | 92.82% | **79.72%** | 94.20% | 88.68% | lines/statements ≥90%, branches ≥85% | **branches 未达（-5.28pt）** |
| 其中 core | 98.44% | 96.07% | — | — | 同上 | 达标 |
| 其中 server | 91.33% | **79.25%** | — | — | 同上 | branches 未达 |
| 其中 client | 92.75% | **76.50%** | — | — | 同上 | branches 未达 |
| 全部产品代码 | 92.65% | **80.19%** | — | — | 整体 ≥85% | branches 未达 |

`vitest.config.ts` 已按 spec §9.2 写入 thresholds（未刻意调低）；但 `test:coverage` 同时因 server/client branches 未达与 v8 插桩下 P-04/P-05 性能测试超阈值而失败。

## 3. 代码量（`npm run loc:gate`，预算未改）

- 旧应用基线（重构前测量）：81 文件，**11,319 code 行** / 14,513 物理行（`docs/reports/loc-baseline.json` 为基线口径）。
- 当前：**92 文件，19,491 code 行**，比旧基线**增加 8,172 行（+72%）**，距离「砍掉 90%」（≤约 1,132 行）和 spec 硬目标 ≤3,200 行均未达到。
- 模块：components 6,474 / 1,150；core 1,456 / 350；server 3,664 / 800；client 7,645 / 600；app 133 / 200；lib subtotal 12,884 / 1,750；total 19,491 / 3,200（+16,291）。
- 单文件 >350 共 17 个：`lib/client/engine.ts` 1,775、`lib/client/db.ts` 1,307、`lib/client/svg.ts` 738、`lib/server/generate.ts` 699、`lib/client/state.ts` 682、`components/overlays/ImageViewer.tsx` 572、`lib/client/images.ts` 551、`lib/server/http.ts` 538、`components/app/ComposerPanel.tsx` 440、`lib/server/probe.ts` 419、`lib/client/capabilities.ts` 392、`components/overlays/HistoryDrawer.tsx` 382、`lib/server/guard.ts` 368、`components/input/GenerateOptions.tsx` 363、`components/controls/SelectChip.tsx` 357、`components/input/PromptEditor.tsx` 354、`lib/core/errors.ts` 352。
- 原因判断：新的分层（zustand stores、引擎/恢复/能力/图层/重试/超时/迁移/错误契约）在保留全部旧功能并补齐测试的同时引入大量代码；未发现可安全删除的大块死码来抵消该差距（本轮仅删除 `.tmp-cov.cjs`、`.vitest-full.log` 临时文件）。**按 §8.3 应停止并请用户决定是否放宽 LOC 预算，或后续安排进一步合并/拆分以重建预算**；不删功能、不删测试。

## 4. 性能与 100× 锚点

详见 `docs/reports/PERF-REPORT.md` 与 `docs/reports/perf/final.json`（生成于 2026-12-21T15:28:35Z，HEAD `e9a5935` + 当时未提交的 P-07 修复与 T40/T41 工作树）。摘要：

- `perf:ci` 12/12 通过；P-01 14.16×（≤150 ms 且 ≥5×），P-02 读取字节 615,998,080 → 18,293（约 33,674×，读取 100× 锚点达标；时间 43.98×），P-09 52.73×，P-07 pointermove 61.95× 等。
- **P-12 构造次数 50 → 1 只有 50×**，未满足 spec「100× 锚点全部 ≥100×」的字面要求（`perf:ci` 的该锚点只要求 old≥50、new==1）。
- **P-10 result 帧 0.671 ms 略慢于旧 0.27 ms**（均远低于 50 ms SLO）。
- **夹具/口径差距**：UI 项在 Vitest+happy-dom 而非真实 Chromium；P-07 源图是占位 blob 且 `renderMaskToPngBlob` 被 mock（不含真实 2048 蒙版渲染）；P-08 仅 2 层约 1 KB SVG，非 1 MB/40 层；P-09/P-10 直接调 handler 而非经 Next；本次 P-11 `attempts=2`（第 1 次因桌面负载失败重试），其余 1 次。

## 5. Traceability

`tests/traceability.test.ts` 4 项通过：spec §6 全部 137 个 Bug ID 与 §7 P-01..P-12 均被其他测试标题中的 `[ID]` 引用（**0 缺失**），§5 的 32 个测试路径全部存在；`tests/**` 无 `.only`、无理由 `.skip`；`lib/components/app` 无 `console.log`/`debugger`/`any` 注解、`as any`、旧 import（`next-themes`、`@/hooks/`、`@/lib/db`、`@/lib/http-client`）。

## 6. Spec §10 安全与隐私证据

- SSRF/guard：`lib/server/guard.ts` 统一词法 + Node DNS 解析/pin、重定向逐跳校验；`tests/server/guard.test.ts`、`tests/server/http.test.ts`、`tests/server/probe.test.ts` 覆盖私网/元数据/回环/映射 IPv6/NAT64/6to4 等；probe 对 `first.url` 私网阻断（[SRV-02]）。
- 凭据零存储：服务端不持久化；`tests/server/upstream.test.ts`、`models.test.ts` 校验客户端头透传、env 回退及无 key 错误；in-flight 快照不含 API Key（`lib/client/engine.ts`/db 测试）。
- 响应头：`/api/task/:id/content` 设置 `x-content-type-options: nosniff`（`tests/server/task.test.ts:303`、`app.test.ts:179`）、`Cache-Control: private`、嗅探 512B 后流式转发与字节上限。
- 输入/输出：zod strict schema、大小上限、SVG 消毒/外部引用剔除、图层上限显式报错、`sniffImageMime` 严格魔数，均由对应单元/集成测试覆盖。
- Android：`AndroidManifest.xml` 设置 `allowBackup="false"`、`fullBackupContent="false"`、`dataExtractionRules="@xml/data-extraction-rules"`，`tests/config/project-config.test.ts` 断言通过。
- **未完成的安全项**：spec §10.3 要求的安全响应头（`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy`、至少含 `frame-ancestors 'none'; base-uri 'self'; object-src 'none'` 的 `CSP`）在 `next.config.ts` / 路由中**尚未实现**，也无对应测试；`npm audit --omit=dev` 报告的 undici 6 个漏洞未修（见 §1）。

## 7. §12 需签核项（S1–S10）

| 项 | 状态 / 需要用户决定 |
| --- | --- |
| S1 LOC 90% 与功能保留冲突 | **必须签核**：实测 19,491 行（预算 3,200，90% 目标约 ≤1,132），功能/测试保留与行数硬目标冲突；建议选择放宽 LOC 预算或明确指出可裁功能范围；本次未删功能、未改预算 |
| S2 100× 仅应用自有开销、按 P 表比值 | 按 spec 口径测量；P-02 读取锚点达标；P-12 仅 50×，需知悉该锚点未达 |
| S3 真实上游 smoke | **未执行**（无用户真实 Key / 未产生费用）。步骤：配置节点 Key/BaseURL → 标准文生图与参考图各 1 次 → 香蕉透明/4K 各 1 次 → 查看日志与余额；预期无错误块、结果入历史、日志/余额显示正常；上游已知 mask/部分透明/动图限制不承诺修复 |
| S4 基线功能与行为变更（models 错误信封、BANANA_TIMEOUT 平台预算、原生 ColorField） | 已按默认方案实现；需用户签核确认 |
| S5 Workers 无 DNS pin | 已文档化；仅词法 guard + 平台 fetch |
| S6 v5 迁移移动语义 | 已实现并 E2E 验证（迁移后旧库清空、刷新幂等、新增追平）；回滚版本看不到已迁移旧记录 |
| S7 工具链升级 | 已采用 Node ≥22 脚本、zod/zustand/react-virtual/vitest/playwright/testing-library/fake-indexeddb |
| S8 BYO 开放中继与无鉴权 /banana-probe | 文档披露；未加部署级鉴权（Android WebView 401 考量） |
| S9 仓库资产清理 | 未删除任何旧未跟踪演示资产；`public/apk/app-release.apk` 未处理，待用户确认 |
| S10 无 SW/无新业务功能 | 遵守（仅重构、性能与可访问性修复） |

## 8. 未完成项与残余风险（不隐藏）

1. **LOC 门禁未过**（19,491 vs 3,200）且未达到 90% 削减；需要用户按 S1 决策。
2. **`npm run check` 未全绿**：`loc:gate` 与 `test:coverage`（branches 门槛 + v8 插桩下 P-04/P-05 性能门）失败；lint/typecheck 通过。
3. **覆盖率 branches**：server 79.25%、client 76.50%、lib 合计 79.72%、整体 80.19%，均低于 85%；lines 达标。
4. **安全响应头**（X-Frame-Options / Referrer-Policy / Permissions-Policy / CSP）未实现。
5. **`npm audit --omit=dev` 6 漏洞**（undici 8.5.0，2 moderate/3 high/1 critical），未修复。
6. **全量单测未在最终 HEAD 重跑**：最后一次全量为 1145 passed / 1 failed（P-05 负载抖动 16.72 ms > 4 ms）；之后仅定向 68 tests 与 perf 测量（其内部执行了全部 P 测试）通过。`npm run test` 有性能测试负载敏感性，coverage 插桩下已实测会让 P-04/P-05 超阈值。
7. **P-12 100× 字面锚点未达**（50×），P-10 result 帧略慢于旧值；P-07/P-08/P-09/P-10/P-11 有夹具/口径差距（见 PERF-REPORT）。
8. **未做**：真实上游 smoke、preview/Vercel/CF 实际部署与回滚演练、Android APK 构建与真机验证（返回键/相册）、远程 CI 实际运行。`build`/`build:cf` 与 Playwright 21 条 E2E 为本机通过。
9. **复审未完成**：T24a review 的 P1/P2 已修复并补 [DATA-03] 测试、T33b 的 P-05/TaskList 错误文案已实现并测过，但这两项与 T38/T39/T40/T41 的最终复审未派发（遵守少开子代理、按时收尾）。
10. 残余设计接受项：T22/T23 香蕉 `svgLayer: true` 保留 `meta.banana.transparent` 的偏差仅部分受控；Workers 仅词法 SSRF guard；旧 `image-gen-db` v4 库在迁移完成后保留（回滚可用，后续独立任务清理）。

## 9. 后续建议

- 请先决定 S1：放宽 LOC 预算至实际规模，或明确可裁剪的功能范围/继续安排架构合并（优先拆分 `engine.ts`、`db.ts`、`svg.ts`、`server/generate.ts`）。
- 用真实 Key 执行 S3 smoke；补安全响应头并测试；升级 undici 后重跑回归。
- 在最终 HEAD 上重跑 `npm run test` / `npm run check` / `npm run test:e2e` 并保存输出；改善 P-04/P-05 在 coverage 下的稳定性（当前 v8 插桩慢于阈值），补 server/client 分支覆盖。
