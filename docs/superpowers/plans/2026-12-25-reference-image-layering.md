# 上传参考图分层 Implementation Plan

**Goal:** 在香蕉 full-tier 下直接对上传参考图做 2–5 层分层；原图留在参考图条，结果按实际张数分组；同时收尾已确认的香蕉视觉调整（参数区恢复浅背景）。

**Spec:** `docs/superpowers/specs/2026-12-25-reference-image-layering-design.md`

## Steps

- [x] 入口与选图：`ReferenceRepaintPicker` 支持层模式，沿用选图/上传表单。按后续用户截图，「局部重绘…」「分层…」原从参考图条临时移入右侧生成列：在「生成」按钮上方，橙描边 + 橙实心区分，`data-slot="generate-column"`，参考图条不再显示它们。
- [x] 确认体验：提取共享 `LayerConfirm`，复用 2–5 层选择、默认设置层数、实际 `节点 · 模型` 文案、额外费用提示；确认后立即关闭，错误 toast 保留参考图。
- [x] 单张限制（2026-12-25 用户选择 A）：普通生图仍可多张参考图；只要模式/模型/Key 满足，两个按钮始终显示；0 张时也禁用置灰并提示「请先上传 1 张参考图」，超过 1 张时显示删除多余参考图提示（`aria-describedby`）；恰好 1 张时恢复可用，局部重绘直接打开蒙版编辑器、分层直接进入确认弹窗，不再先选图。
- [x] 引擎：新增 `ReferenceLayerInput` / `engine.layerReference`；抽出 `runLayer` 与 `referenceSource`，复用现有透明静图 banana 请求、sha256 和 `layerGroup`，不改结果卡分层调用。
- [x] 按参考图推荐分层清晰度（长边 ≥3000→4K、≥1900→2K、其余→1K），只能选推荐档或更低档，高于推荐档的选项置灰；显示实际尺寸、压缩提醒和 4K 上限提示；`layerReference` 显式接收并发送所选 quality，画幅仍 `auto`。
- [x] 香蕉模式参考图清晰度默认原图直传（未手动选择时），参考图条下方提示；显式选择通过 `refQualityManual` 持久化，不被模式默认覆盖。
- [x] 分层确认显示动态预计耗时：唯一实测为 3 层 1K 约 105 秒；其他组合按 35 秒/层 × 层数 × 档位系数（2K=1.6、4K=2.5）给出不同区间（如 1K 4 层约 2–3 分钟、4K 5 层约 6–10 分钟），标注未实测、粗略估算、以上游实际为准；结果图分层也传递 `result.quality`。
- [x] 测试：补 UI（入口、选图、确认、取消、关闭、错误、门控）、引擎（请求、分组、不改参考图、拒绝）和 E2E（上传 → 3 层 → 展开 → 请求校验 → 原图仍在）。
- [x] 视觉：移除香蕉专属参数区淡暖色底并恢复 `space-y-1.5`；保留其余 `🍌` 装饰与状态栏标记；重出预览确认浅背景。
- [x] 完整验证（`npm run check`、`npm run build`、全量 Playwright）、提交推送，记录上线与回滚版本。

## 验证结果（2026-12-25 18:37 CST）

- `npm run check`：77 文件 / 1381 测试通过，覆盖率、lint、typecheck、LOC total 20558 / 20572。
- `npm run build` 成功；全量 Playwright 36/36 通过（含上传参考图分层 E2E、按钮位于生成列且 y 坐标在「生成」上方）。
- 最终提交 `6514751`（前序功能提交 `0cc44fa`），均推送 GitHub。
- VPS：Build `33GP-RLUjy-bCsTVt0oxG`；回滚 `uITma-mOGHhWBs6goFvNF`（`0cc44fa`）。Worker：Version `9494700a-fce2-4ed0-a9a3-9d26c767d6df`、Build `9XneO4ebUt5C_Iz86OX2F`（100%）；回滚 `010f6161-f778-4851-a9b6-186063aa0bed`（`0cc44fa`）。所有自动验证均使用 mock 上游。

## 单张参考图限制验证结果（2026-12-25 19:15 CST）

- 用户选择 A：普通生图仍可多张参考图；>1 张时两个入口按钮 disabled 置灰并显示提示，恰好 1 张时局部重绘直接打开蒙版编辑器、分层直接进入确认。
- `npm run check`：77 文件 / 1384 测试通过，覆盖率、lint、typecheck、LOC total 20562 / 20572。
- `npm run build` 成功；全量 Playwright 36/36 通过（E2E 覆盖 2 张→置灰/提示→删到 1 张恢复橙色并直达分层确认）。
- 提交 `714b568` 已推送。VPS Build `n9QOaUmcmJx0NaUbZD8O8`，回滚 `33GP-RLUjy-bCsTVt0oxG`（`6514751`）；Worker Version `c727ce57-9154-4625-af56-6ea847296a5f`、Build `N38GAMm2yXFs7O0sT3sHk`（100%），回滚 `9494700a-fce2-4ed0-a9a3-9d26c767d6df`（`6514751`）。


## 空参考图也显示置灰按钮验证结果（2026-12-25 20:17 CST）

- 用户补充：未上传参考图时仍显示「局部重绘…」「分层…」，与多参考图时一样置灰并提示。实现为 `canEditReference` 时始终显示按钮；0 张提示「重绘 / 分层一次只支持 1 张参考图，请先上传 1 张参考图。」，2 张及以上沿用删除多余参考图提示，恰好 1 张恢复。
- `npm run check`：77 文件 / 1385 测试通过，覆盖率、lint、typecheck、LOC total 20563 / 20572。
- `npm run build` 成功；全量 Playwright 36/36 通过（E2E 覆盖 0 张禁用提示 → 2 张禁用提示 → 删到 1 张恢复并直达分层确认）。
- 提交 `02377cd` 已推送。VPS Build `Hiiial5p6apcar4mZlK3K`，回滚 `n9QOaUmcmJx0NaUbZD8O8`（`714b568`）；Worker Version `09eef227-35ef-4a2e-997f-0687c3d7487f`、Build `vDOPQy2Baj1GmFHrrsF3t`（100%），回滚 `c727ce57-9154-4625-af56-6ea847296a5f`（`714b568`）。

## 按原图推荐清晰度、默认原图直传与预计耗时验证结果（2026-12-25 22:12 CST）

- 用户确认：上传参考图分层按参考图实际尺寸推荐 4K/2K/1K，可手动降档；香蕉模式参考图清晰度默认原图直传并在参考图条下方提示；手动选择持久化；分层确认显示动态预计耗时。
- 实测依据：2026-12-24 真实上游 3 层 1K、auto 画幅的分层请求约 104.7 秒（从点击到全部 4 张约 125.8 秒）；2/4/5 层与 2K/4K 未实测。确认文案只在 3 层 1K 显示约 2 分钟实测参考；其余组合显示约 2–5 分钟并明确标注未实测、以上游实际为准。本轮未重新调用真实付费上游，自动测试与 E2E 均为 mock。
- `npm run check`：77 文件 / 1391 测试通过，覆盖率、lint、typecheck、LOC total 20572 / 20572。
- `npm run build` 成功；全量 Playwright 36/36 通过（E2E 覆盖香蕉模式默认原图直传与提示、2480×3508 推荐 4K、手动 2K 降档、动态预计耗时、最终 `imageSize=2K` 且上传字节为原图）。首轮、二轮曾分别偶发 v4 历史迁移和 mobile 布局 502，相关路径未在本轮改动；单独重跑及最终全量均通过。
- 提交 `fbe8b6e` 已推送。VPS Build `DAMIx-LeHBpBzJS-1sSQV`，回滚 `Hiiial5p6apcar4mZlK3K`（`02377cd`）；Worker Version `b53f749e-1675-40bb-8865-1ab323d2edf3`、Build `CD56tXvw27HyyeQUzfXvZ`（100%），回滚 `09eef227-35ef-4a2e-997f-0687c3d7487f`（`02377cd`，Build `vDOPQy2Baj1GmFHrrsF3t`）。VPS 环境备份 `/root/image-gen.env.before-fbe8b6e`。

## 档位上限与分档预计耗时验证结果（2026-12-25 22:57 CST）

- 用户补充：1K 参考图不能手动选 4K；耗时不能所有非 3 层 1K 都写 2–5 分钟。实现为高于推荐档的选项禁用（1K→1K，2K→2K/1K，4K→4K/2K/1K），picker 将 `layerQuality` 夹到推荐档并在说明中写最高可选推荐档。
- 预计耗时改为 `35 秒/层 × 层数 × 档位系数`（2K=1.6、4K=2.5），0.8–1.25 倍范围向上取整到分钟；仅 3 层 1K 使用实测约 105 秒→约 2 分钟。示例：1K 4 层约 2–3 分钟，4K 5 层约 6–10 分钟，两者不再相同；所有非实测组合仍标注未实测、粗略估算、可能更久、以上游实际为准。本轮未重新调用真实付费上游。
- `npm run check`：77 文件 / 1392 测试通过，覆盖率、lint、typecheck、LOC total 20572 / 20572。
- `npm run build` 成功；全量 Playwright 37/37 通过（新增 E2E：1024×1024 图 4K/2K 选项禁用，确认后请求 `imageSize=1K`；4K 5 层=6–10 分钟，1K 4 层=2–3 分钟，3 层 1K 实测文案）。
- 提交 `60afeea` 已推送。VPS Build `EDw-nGBBI6p3QX23u3O3F`，回滚 `DAMIx-LeHBpBzJS-1sSQV`（`fbe8b6e`）；Worker Version `7881d1ad-e29c-4d11-98f3-1f2814abe1ef`、Build `ClgciQtkyW7a4eNshvL8z`（100%），回滚 `b53f749e-1675-40bb-8865-1ab323d2edf3`（`fbe8b6e`，Build `CD56tXvw27HyyeQUzfXvZ`）。VPS 环境备份 `/root/image-gen.env.before-60afeea`。
