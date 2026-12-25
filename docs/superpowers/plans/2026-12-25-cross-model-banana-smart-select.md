# 跨模型香蕉编辑与智能点选 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 任意普通栅格结果可在明确选择 full-tier Nano Banana 节点/模型后做分层、4K 重绘、局部重绘、换色；换色面板提供按需懒加载的本地点选自动蒙版。

**Architecture:** 结果只提供源图，编辑请求使用调用方显式传入的 `BananaEditTarget`，并记录实际调用的节点/模型。智能点选模型只在用户第一次点击时从本地静态资源加载，在 Web Worker 中生成可编辑蒙版，失败回退手感更好的手动画笔/矩形。

**Tech Stack:** Next.js 16 / React 19 / TypeScript strict / Vitest / Playwright；分割模型评估后选择浏览器端 ONNX 方案。

**Spec:** 增量约束来自 2026-12-25 对话；旧流程见 `docs/superpowers/specs/2026-12-24-result-editing-upgrade-design.md`，其中按源模型 gate 的规则由本计划替代。


## 实现结果（2026-12-25）

- 已完成：`BananaEditTarget` / `availableBananaEditTargets`、source-model-independent gate、显式目标贯穿 upscale/repaint/layer、新结果记录实际香蕉节点与模型；旧的无 target 内部调用保留 fallback。
- 已完成：四个结果编辑入口对普通位图开放；操作面板/4K 确认/分层确认显示 `节点 · 模型` 选择器；重绘/换色对话框显示 `将使用模型`；无目标时显示配置提示。
- 已完成：SlimSAM（`Xenova/slimsam-77-uniform`, Apache-2.0）q8 权重自托管于 `public/models/Xenova/slimsam-77-uniform/`；Transformers.js 4.3.2 浏览器包与 onnxruntime-web 1.31 wasm 自托管于 `public/smart-select/`。只在点击「智能点选」后创建 `/smart-select/worker.js`；同图后续点击复用图像 embedding。
- 智能点选仅放在「指定色值换色」：点画面位置生成最多 640px 的蒙版位图并加入 `MaskDraft`，可撤销/清空，可继续用画笔/矩形加选或提交。当前没有减选/橡皮擦；自动区域过大时可撤销后重选。
- 本次采用兼容性优先的 Web Worker + 单线程 WASM（未启用 WebGPU）。本机 Chromium（360×801 测试图）模型加载约 2.0 秒、首次点选到蒙版约 11.4 秒、同图第二点约 0.37 秒（缓存 embedding）。生产 VPS 直连拉模型权重很慢，因此生产 Worker 优先用固定提交 `a42db24` 的 jsDelivr CDN 权重、失败再回退本站文件；2026-12-25 公网 origin 实测加载 27.9 秒、首点 10.7 秒；手机和真实网络需再实测。
- 验证：`npm run check` 通过；`npm run build` 通过；原有 30 条 Playwright E2E 全部通过；新增 2 条 E2E（gpt-image 的显式香蕉节点 4K、懒加载真实 SlimSAM 点选换色）通过。
- LOC：总预算 20,572 保持不变，仅重新分配模块配额（components 7,232 / core 1,509 / client 7,954）。

## 约束

- 不自动切节点/路由；每个编辑请求必须带用户在本轮操作弹窗中见到的目标。
- 不因源图 `model` 拦住编辑；SVG 仍禁用；没有可用 full-tier 香蕉目标时明确提示而不是只剩下载。
- 新结果 `model`/`nodeId` 为实际香蕉目标；分层、取消、恢复、层组 UI 沿用。
- 智能点选默认不加载任何模型/权重；只有点「智能点选」才加载。失败或超时回退手动并在界面说明，不调用付费 API。
- 不修改/提交 `AGENTS.md`，临时文件放 `.tmp-deploy/`，不放宽 LOC 总预算。

## Task 1：编辑目标 helper 与 gate
- Create `lib/core/banana-edit-target.ts`：`BananaEditTarget { nodeId, nodeName, model, modelName }`，纯函数列出 catalog 中 full-tier、节点有 Key/Base URL 的去重候选，可用节点优先；生成稳定 key/显示名。
- Modify `lib/core/result-edit.ts`：`resultEditGate({ mime, hasBananaTarget })` 只返回 `ready` / `unsupported-format` / `needs-banana-target`。
- Tests: 候选筛选/去重/无 Key、gate 对 gpt-image 源无 source-model 限制。

## Task 2：引擎显式目标
- Modify `lib/client/engine.ts`：`upscale/repaint/layerResult` 接受可选 `BananaEditTarget`；有目标时不再调用 `derivedNode(source)`/读取 `source.model`，显式找节点并要求 full-tier、Key；validation、表单、新结果、上下文都用目标模型/节点。无目标保留旧行为以兼容已有内部调用与测试。
- 源图仍然只提供 blob/source mime；分层数量规则保持。
- Tests: gpt-image 源 + gemini full 节点 -> 请求模型/节点/密钥正确、源节点未被调用；无 Key/非 full 拒绝；记录结果实际目标；旧 banana 路径不回退。

## Task 3：UI 目标选择
- Modify `components/app/ResultPanel.tsx`、`components/results/ResultGrid.tsx`、`ResultCard.tsx`、`ResultActionMenu.tsx`：从 catalog+profiles 计算 targets；任何栅格 gate 可用；确认弹窗与操作菜单显示 `节点 · 模型` 选择器，默认第一个候选；操作回调把选中目标带到登记/确认/重绘/换色。
- Modify `lib/client/state.ts`、`components/app/StudioOverlays.tsx`：`openRepaint/openRecolor` 保存并传递目标，关闭清理；对话框显示将调用目标。
- Tests: gpt-image 结果渲染四类编辑；切换节点/模型后调用对应 target；无目标显示配置提示；不触发现有层组折叠/ZIP。

## Task 4：智能点选自动蒙版
- 评估并锁定浏览器端轻量分割模型（ONNX 优先；许可允许随本项目分发），模型/ONNX runtime 文件放可缓存静态资源，不进入首页 bundle。
- 新增懒加载 worker 模块与一个 hook/客户端 helper；第一次点「智能点选」才下载模型并显示进度/可取消；点选图片位置 -> 输出原图尺寸的二值 mask -> 合并进现有 MaskDraft（可撤销、可继续画笔/矩形补擦）。
- 在 HexRecolorDialog 的蒙版工具栏增加「智能点选」；WebGPU 不支持或加载/推理失败时明确提示并回退手动。
- Tests: 未点击不加载/不请求权重；点选产生非空蒙版；失败回退且不提交；纯函数坐标/蒙版换算单测。

## Task 5：验证与交付
- 全套 `npm run check` / `npm run build`；补关键 Playwright 流程。
- 仅在本机验证通过后按 RUNBOOK 部署；更新部署记录并保留回滚。
