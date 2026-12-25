# GPT/香蕉模式与节点分类 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把「标准/香蕉」改成严格隔离的「GPT/香蕉」模式与节点类型，让 GPT 模式只列 GPT 模型和真正受支持的格式，并让图片操作明确显示所调用的香蕉模型与额外费用。

**Architecture:** 模型族、格式能力、模式与节点类型映射集中在 `lib/core/rules.ts`；客户端选择/纠正 helper 在 `lib/client/input-options.ts` 与 `lib/client/routing.ts`；组件只消费这些函数。节点增加可选 `kind` 兼容旧数据，带类型节点与模式双向匹配，服务端对直接请求再做一次 fail-closed 校验。

**Tech Stack:** Next.js 16 / React 19 / TypeScript strict / Zod / Vitest / Playwright；无新增依赖。

**Spec:** `docs/superpowers/specs/2026-12-25-gpt-banana-node-types-design.md`

## 全局约束

- **改显示名，不改协议值**：`GenerateMode` 仍是 `"standard" | "banana"`；历史/API/IndexedDB schema 不改。用户可见的是「GPT 模式」与「香蕉模式」。
- **显式切模式时自动选兼容节点（2026-12-25 用户追加）**：切换模式若当前节点不兼容，按 `profiles` 配置顺序自动选第一个 `profileMatchesMode` 为 true 的节点（旧未分类也算兼容）；没有兼容节点才清空。节点切换、模型选择、B 线路仍显式。带类型节点与模式错配（例如外部残留状态）仍不能生成。
- **设置节点分栏（2026-12-25 用户追加，覆盖后文旧单页示例）**：设置弹窗顶部同一行横排三个标签 `GPT生图节点`、`香蕉生图节点`、`提示词优化`；前两个节点页分别只列对应 typed 节点并提供各自的唯一添加按钮，旧未分类节点在两页都保留；打开时默认跟随 active 节点类型。NodeForm 的类型选择器仅旧未分类节点显示，已分类及新建节点的类型由标签固定。
- **两端都拦**：界面不显示的错误模型/格式，服务端也要用 `REQ_BAD_FORMAT` 拒绝；不新增错误 code。
- **旧数据可读**：旧 profile 没有 `kind` 显示为未分类，仍暂时兼容两种模式；历史记录不迁移、不删除。
- **不改价格**：不写死「约 6 积分」，只写「产生额外费用，以你的渠道实际计费为准」。
- **LOC 预算不增加**：2026-12-25 14:16 CST 基线 `f535790` 是 total 20570/20572、components 7229/7232、core 1509/1509、server 3669/3669、client 7911/7954、app 133/133。不能改 `tools/loc.mjs` 的预算；每个任务用合并重复逻辑/提取公共函数回收行数，使模块和 total 都过 `npm run loc:gate`。
- 不要提交 `AGENTS.md`（Next 自动改写）、`.tmp-deploy/` 或用户录屏；测试不调用真实付费上游。

## Review Focus

- **同节点目录同时有 GPT 与 Gemini**：GPT 模式只能看到 GPT，旧 `settings.model = gemini-...` 不能进入生成请求；香蕉模式反向同理。（Task 1/2）
- **格式当前值已不支持**：节点/模式/目录切换后 `outputFormat = "gif" | "svg"` 而候选模型不支持时，必须变回静图，不得把未过滤模型列表或旧模型发给上游；B 线路也必须按格式过滤。（Task 1/2）
- **旧数据和旧历史**：没有 `kind` 的 profile 不崩、不被按名字猜类型；`mode: "standard"` + Gemini 的旧历史仍能预览，但恢复后不能按新规则生成错误模型；未分类节点在用户分类前仍可用但预览/模型仍按模式过滤。（Task 3/5）
- **节点/模式切换后的瞬态**：改类型、删 active 节点、切 mode、恢复历史后不能沿用旧 `activeId`、旧 `modelB` 或旧格式；没有合适节点时必须提示后再生成。（Task 2/3）
- **结果操作无香蕉目标 vs 有目标**：有编辑入口时必须看到收费说明；确认文字显示所选 `节点 · 模型` 而非固定模型名/固定积分；下载、移除不能被描述成付费。（Task 4/5）

---

### Task 1: 模型族、格式与 reconcile 的纯规则

**Files:**
- Modify: `lib/core/rules.ts`
- Modify: `lib/client/input-options.ts`
- Modify: `lib/client/routing.ts`
- Test: `tests/core/rules.test.ts`, `tests/client/input-options.test.ts`, `tests/client/routing.test.ts`

**Interfaces:**
- Consumes: 现有 `baseName`/`supportsAnimation`/`supportsSvg`/`validateGenerateRules`/`ApiError`；现有 `ModelInfo`、`ModelCatalogEntry`。
- Produces: `type NodeKind = "gpt" | "banana"`；`isGptImageModel(id): boolean`；`supportsOutputFormat(id, format): boolean`；`modeLabel(mode): string`；`modeForNodeKind(kind): GenerateMode`；`nodeKindForMode(mode): NodeKind`；`selectableOutputFormats(models, mode): OutputFormat[]`；新的 `reconcileSelectedModel(catalog, selected, loading, mode, outputFormat = "static")`。

- [ ] **Step 1: 写失败测试（rules）**
  在 `tests/core/rules.test.ts` 增加：
  ```ts
  expect(isGptImageModel("gpt-image-2.7")).toBe(true);
  expect(isGptImageModel("openai/gpt-image-2.6-flare")).toBe(true);
  expect(isGptImageModel("chatgpt-image-latest")).toBe(true);
  expect(isGptImageModel("gemini-3-pro-image-preview")).toBe(false);
  expect(isGptImageModel("nano-banana-3")).toBe(false);
  expect(isGptImageModel("dall-e-3")).toBe(false);
  expect(supportsOutputFormat("gpt-image-2.6", "gif")).toBe(false);
  expect(supportsOutputFormat("gpt-image-2.6-flare", "gif")).toBe(true);
  expect(MODE_OPTIONS.map((option) => option.label)).toEqual(["GPT", "香蕉"]);
  expect(modeLabel("standard")).toBe("GPT 模式");
  expect(modeForNodeKind("gpt")).toBe("standard");
  expect(nodeKindForMode("banana")).toBe("banana");
  ```
  在 `validateGenerateRules` 测试中断言：`mode: "standard"` + `gemini-3-pro-image-preview` 抛 `REQ_BAD_FORMAT` 且消息是 `GPT 模式仅支持 GPT 图像模型`；`mode: "banana"` + `gpt-image-2` 抛 `REQ_BAD_FORMAT` 且消息是 `香蕉模式仅支持香蕉系图像模型`；合法 GPT/香蕉样本不受影响。

- [ ] **Step 2: 写失败测试（input-options / routing）**
  在 `tests/client/input-options.test.ts` 把「standard/static 返回所有模型」改为只返回 GPT；把「格式过滤为空就 fallback」改为 `[]`；断言 `selectableModelsFor([model("gpt-image-2")], "standard", "gif")` 与 `... "svg"` 都是 `[]`。断言当前 `MODELS`：`selectableOutputFormats(MODELS, "standard")` 为 `["static", "gif", "svg"]`，`[model("gpt-image-2")]` 为 `["static"]`，`banana` 为 `["static"]`。`selectableModelsB` 结果只含 GPT，B 列表没有可用格式时返回 `[]`。
  在 `tests/client/routing.test.ts` 用带 GPT 与香蕉条目的 catalog 断言：`reconcileSelectedModel(catalog, "nano-banana-3", false, "standard", "static") === "gpt-image-2"`；香蕉模式保留 `"nano-banana-3"`；`gif` 格式下只有 `gpt-image-2`（不支持 GIF）时返回 `""`；`loading: true` 仍保留旧值。

- [ ] **Step 3: 运行并确认红灯**：`npx vitest run tests/core/rules.test.ts tests/client/input-options.test.ts tests/client/routing.test.ts`。预期失败为新 helper 不存在、旧断言与新行为不符。

- [ ] **Step 4: 实现**
  - 在 `lib/core/rules.ts` 增加 `NodeKind` 与上述 helper；`isGptImageModel` 取 `baseName` 后用 `/^(?:gpt-image|chatgpt-image)(?:$|[-_.])/`；`modeForNodeKind`/`nodeKindForMode` 做双向映射；`MODE_OPTIONS` 标签改 `GPT` / `香蕉`。
  - `validateGenerateRules` 在模型非空检查之后加入两条家族校验，消息逐字按 Step 1；保留现有香蕉非静图、GIF/SVG 能力错误。
  - `selectableModelsFor` 先家族、后格式过滤，直接返回过滤结果；`selectableModelsB` 先只保留 GPT，再按格式过滤，直接返回；`selectableOutputFormats` 只依据所选模式的家族模型计算可用格式。
  - `reconcileSelectedModel` 增加最后一个可选参数 `outputFormat = "static"`（先保持现有调用可编译，Task 2 更新全部调用点传实际格式），先过滤家族与 `supportsOutputFormat`，无候选返回 `""`，香蕉模式优先 full-tier 香蕉。
  - 不改引擎/DB 内部 `standard` 值；不改 `tools/loc.mjs`。

- [ ] **Step 5: 验证绿灯**：同 Step 3 命令全通过；`npx tsc --noEmit` 通过（如 LOC 超限，先合并重复 helper/文案，不放宽预算）。
- [ ] **Step 6: 提交**：`git add lib/core/rules.ts lib/client/input-options.ts lib/client/routing.ts tests/core/rules.test.ts tests/client/input-options.test.ts tests/client/routing.test.ts && git commit -m "feat: enforce strict GPT and banana generation rules"`。

---

### Task 2: UI 与生成请求使用严格模型/格式规则

**Files:**
- Modify: `components/input/GenerateOptions.tsx`
- Modify: `components/app/ComposerPanel.tsx`
- Modify: `components/app/StudioPage.tsx`
- Modify: `components/app/StudioStatus.tsx`
- Modify: `components/app/StudioOverlays.tsx`
- Modify: `lib/client/routing.ts`（必要时补 B 对比辅助）
- Test: `tests/ui/generate-options.test.tsx`, `tests/ui/shell.test.tsx`

**Interfaces:**
- Consumes: Task 1 的 `selectableModelsFor`、`selectableModelsB`、`selectableOutputFormats`、`isGptImageModel`、`supportsOutputFormat`、`reconcileSelectedModel(..., outputFormat)`、`modeLabel`。
- Produces: 组件行为；无新导出 API。

- [ ] **Step 1: 写失败 UI 测试**
  - `generate-options.test.tsx`：GPT 模式的模型下拉只出现 GPT 名称；香蕉模式仍只出现 Nano Banana / Gemini。把当前「标准」按钮断言改「GPT」。
  - 断言无支持模型时格式不可选：`baseProps({ models: [model("gpt-image-2")], outputFormat: "static" })` 打开「格式」下拉，只有「静图」；若 props 初始 `outputFormat: "gif"` 且模型只有 gpt-image-2，则 `onOutputFormatChange("static")` 被调用。具有 `gpt-image-2.6-flare` 时 GPT 模式才出现 GIF，具有 2.6 系时才出现 SVG。香蕉模式不渲染「格式」combobox。
  - 断言 B：`compareMode: true`，`modelsB` 混入 `gemini-2.5-flash-image` 与 GPT 模型时，打开「B 模型」只有 GPT；B 模型派生值/回调不再保留不支持格式的旧值。用 `waitFor` 验证 `onModelBChange` 收到首个有效 B 模型或空字符串。
  - `shell.test.tsx`：active 节点目录含 `gpt-image-2` 与 `gemini-nano-banana-3`，`settings.model = "gemini-nano-banana-3"`, `mode="standard"`, `outputFormat="static"`，渲染 `ComposerPanel` 时模型控件显示 GPT 回退值，点击生成后 `engine.generate` 收到的 `model` 是 `gpt-image-2`、`outputFormat` 为 static。再测 `gpt-image-2` 节点 + 旧 `outputFormat="gif"` 时格式被 effect 改回 static（不发送 GIF 请求）。
  - `StudioStatus` 断言「GPT 模式」；保留「模型 未选择」和状态过滤测试。

- [ ] **Step 2: 运行并确认红灯**：`npx vitest run tests/ui/generate-options.test.tsx tests/ui/shell.test.tsx`。预期旧标签/旧 fallback 失败。

- [ ] **Step 3: 实现**
  - `GenerateOptions`：`formatOptions` 来自 `selectableOutputFormats(models, mode)`，在模型纠正 effect 之前加 effect：当前格式不在集合则 `onOutputFormatChange("static")`。模型 effect 去掉 GPT/static 的提前 return，始终检查 `selectable.some(...)`，无效则 `pickFallbackModel`，无候选不回调。占位：loading 且无候选「模型加载中…」；加载完无候选 GPT「无可用 GPT 模型」、香蕉「无 Gemini 图像模型」。`format` SelectChip options 用过滤后的 `OUTPUT_FORMATS`。
  - B 模块：Task 2 的 B 模型列表用 `selectableModelsB` 只保留 GPT 与当前格式可用模型；B 节点候选在 Task 3 用 `profileMatchesMode` 过滤。B 模型 `bModelValue` 回写 effect（`compareMode && mode === "standard"` 时，`modelB !== bModelValue` 就调用 `onModelBChange(bModelValue)`，空串也要回写）。
  - `ComposerPanel`：`effectiveModel`、`handleGenerate`、`handleOptimize` 的 reconcile 调用都传实际 `s.outputFormat`；`handleGenerate` 在没有有效模型/格式时 toast 并 return，绝不调用 `engine.generate`；生成前校验对比 B 的模型为 GPT 且支持当前格式，否则 toast 并中止。保留现有「还没有配置生图节点」「当前节点没有可用模型」分支。
  - `StudioPage` effect 读 `outputFormat`（Task 3 再加 profiles 与模式节点兼容）；`StudioStatus`、`StudioOverlays` 计算 effective 时传实际格式；`StudioStatus` 的模式文案改用 `modeLabel(mode)`。`StudioOverlays` 加读 outputFormat 与依赖。
  - 更新所有 `reconcileSelectedModel(` 调用点到 `rg -n` 无遗漏，都传 `outputFormat`。

- [ ] **Step 4: 运行绿灯**：`npx vitest run tests/core/rules.test.ts tests/client/input-options.test.ts tests/client/routing.test.ts tests/ui/generate-options.test.tsx tests/ui/shell.test.tsx`；`npm run typecheck` 通过。
- [ ] **Step 5: 提交**：`git add ... && git commit -m "feat: restrict generate UI to GPT and banana rules"`（文件名按本 Task Files 实际改动列出，不要带入 AGENTS.md）。

---

### Task 3: 节点类型、设置入口与模式同步

**Files:**
- Modify: `lib/core/rules.ts`（如 `NODE_KIND_OPTIONS` 尚未在 Task 1 加）
- Modify: `lib/client/storage.ts`, `lib/client/state.ts`, `lib/client/routing.ts`
- Modify: `components/settings/NodeForm.tsx`, `components/overlays/SettingsDialog.tsx`, `components/app/NodeSwitcher.tsx`
- Modify: `components/app/ComposerPanel.tsx`, `components/app/StudioPage.tsx`, `components/app/StudioStatus.tsx`, `components/app/StudioOverlays.tsx`, `components/input/GenerateOptions.tsx`
- Test: `tests/client/storage.test.ts`, `tests/client/state.test.ts`, `tests/client/routing.test.ts`, `tests/ui/settings.test.tsx`, `tests/ui/node-switcher.test.tsx`, `tests/ui/shell.test.tsx`

**Interfaces:**
- Consumes: Task 1 的 `NodeKind`, `modeForNodeKind`, `nodeKindForMode`, `modeLabel`；Task 2 的选择 helper。
- Produces: `ApiProfile.kind?: NodeKind`；`NodeDraft.kind: NodeKind | ""`；`profileMatchesMode(profile, mode): boolean`；`resolveActiveProfileForMode(profiles, activeId, mode): ApiProfile | null`；`catalogForActiveMode(catalog, profiles, activeId, mode): ModelCatalogEntry[]`；`setActiveId` 同时同步匹配模式。

- [ ] **Step 1: 写失败测试（类型/存储/状态）**
  - `tests/client/storage.test.ts`：写入含 `kind: "gpt"`/`"banana"` 的 profiles 后读回保留 kind；直接写入不含 kind 的旧 JSON 仍可读且 kind 为 undefined；未知 kind 不应通过 schema（若沿用 Zod 拒绝则用现有 storage error 断言方式）。
  - `tests/client/routing.test.ts`：`profileMatchesMode` 对 typed GPT/香蕉与 untyped 的 true/false 组合；`resolveActiveProfileForMode` 不兼容返回 null；`catalogForActiveMode` 不兼容时 `[]`、untyped 仍返回节点模型。
  - `tests/client/state.test.ts`：hydrated store 中 `mode="banana"` 时 `setActiveId("gpt-node")` → activeId 为 gpt-node 且 mode 变为 `"standard"`；untyped 不改 mode；`setMode("banana")` 且 active 是 typed gpt 时，activeId 自动切到 `profiles` 中第一个 `profileMatchesMode(banana)` 的节点（旧未分类也算兼容），没有兼容节点才清空；保存 active 节点类型/删除 active 后接任 typed 节点的 mode 同步。

- [ ] **Step 2: 写失败 UI 测试**
  - `tests/ui/settings.test.tsx`：空态文案含「添加 GPT 节点」「添加香蕉节点」；无「新建节点」按钮。点击「添加香蕉节点」出现标题「新建香蕉节点（未保存）」且保存后 profile.kind 为 `"banana"`；点击「添加 GPT 节点」同理。已分类节点列表/编辑/删除文案含类型，二次确认文案也带类型；未分类旧节点显示「未分类节点」，保存前必须先选类型（保存 disabled），选择后保存有 kind。修改 active 节点类型保存后 `useSettingsStore` 的 mode 同步。更新现有点击「新建节点」的测试为两个新按钮，更新无 kind fixture 的保存测试以先选类型。
  - `tests/ui/node-switcher.test.tsx`：seed `kind:"gpt"`、`kind:"banana"`、无 kind；默认 GPT：选项只有 GPT 与未分类；`setMode("banana")` 后 active 自动切到首个兼容节点（按配置顺序，旧未分类也算兼容），触发器显示该节点且选项只有香蕉与未分类；直接注入外部残留的不兼容 active 时仍显示「选择香蕉节点」占位；无任何匹配节点时禁用并显示「没有香蕉节点，请去设置添加」。
  - `tests/ui/shell.test.tsx`：实际渲染 `ComposerPanel` + `StudioStatus`，在 GPT 模式 active 香蕉 typed -> 模型/状态显示未选择，点生成不发 `engine.generate`；切到香蕉模式后只列香蕉模型；带类型节点切换同步模式。

- [ ] **Step 3: 运行并确认红灯**：`npx vitest run tests/client/storage.test.ts tests/client/state.test.ts tests/client/routing.test.ts tests/ui/settings.test.tsx tests/ui/node-switcher.test.tsx tests/ui/shell.test.tsx`。

- [ ] **Step 4: 实现**
  - `storage.ts`：`ApiProfile.kind?: NodeKind`，`apiProfileSchema` 加 `kind: z.enum(["gpt","banana"]).optional()`；不写迁移、不按名称/URL 推测旧节点类型。
  - `lib/core/rules.ts`：导出 `NODE_KIND_OPTIONS` 或等价标签 helper 与 `GPT 节点`/`香蕉节点`/`未分类节点`，设置和 NodeSwitcher 共用，避免重复中文常量。
  - `lib/client/routing.ts`：实现 `profileMatchesMode`（untyped true）、`resolveActiveProfileForMode`、`catalogForActiveMode`；用于 B 节点选项和所有 active 读取。
  - `NodeDraft`、`EMPTY_NODE_DRAFT`、`nodeDraftFromProfile`、`nodeDraftDirty`、`profileFromNodeDraft` 增加并比较 kind；空 kind 的新/旧节点不能保存；`NodeForm` 加「节点类型」选择器、类型化标题/删除按钮与确认文案，保留两次点击 3 秒复位。
  - `SettingsDialog`：空态文案、两个添加入口（分别初始化 kind）、列表项类型标记；`handleDeleteNode` 选中下一节点后 mode 由 state 同步。`profileFromNodeDraft` 写 kind；保存 active typed 节点触发模式同步。
  - `state.ts`：`setActiveId` 成功后按目标 kind 调 `useSettingsStore.getState().setMode(modeForNodeKind(kind))`；`setMode` 持久化模式后若 active 是 typed 且不兼容当前模式，调用 `useConfigStore.getState().setActiveId("")`，不找替代节点；`saveProfile`/`deleteProfile` 在 active 变化后同步适配。未分类节点不改 mode。
  - `NodeSwitcher`：读 mode 与 kind；按兼容谓词过滤 options；兼容/空态占位按规范；切换成功由 setActiveId 同步 mode。
  - Composer/StudioPage/StudioStatus/StudioOverlays 改用 `resolveActiveProfileForMode` + `catalogForActiveMode`；`handleGenerate` 的 node lookup 必须是兼容节点；B 节点选项/解析加 `profileMatchesMode`（不兼容回落当前兼容节点）以及前面 Task 2 的 GPT/格式 B 守卫。

- [ ] **Step 5: 全量局部测试**：上述命令全通过，`npm run typecheck` 通过。若 LOC 超了，只能合并重复常量/helper、删除重复判断（不要改变功能或预算）。
- [ ] **Step 6: 提交**：`git add ... && git commit -m "feat: add typed GPT and banana nodes"`（只点列本 Task 文件）。

---

### Task 4: 图片操作统一收费与香蕉模型说明

**Files:**
- Modify: `components/results/ResultActionMenu.tsx`
- Modify: `components/overlays/RegionRepaintDialog.tsx`
- Modify: `components/overlays/HexRecolorDialog.tsx`
- Test: `tests/ui/results.test.tsx`, `tests/ui/hex-recolor.test.tsx`, `tests/ui/repaint.test.tsx`（有对应渲染时）

**Interfaces:**
- Consumes: 现有 `bananaEditTargetLabel(selectedTarget)`、`selectedTarget`、`gate`。
- Produces: 用户可见文案；不改 API。

- [ ] **Step 1: 写失败文案测试**
  - 在 `tests/ui/results.test.tsx` 打开有编辑入口的「图片操作」，断言文本 `以下图片编辑会调用所选香蕉模型并产生额外费用，以你的渠道实际计费为准；下载和移除图片不收费。` 可见；断言新提示 `调用香蕉模型，额外计费`；进入 4K 确认，断言 `会再次调用香蕉模型（测试节点 · nano-banana-3）并产生额外费用`（测试 fixture 用实际 target label；无 target 时断言 `所选香蕉模型`）且不再出现 `大约花费 6 积分`。取消/确认行为不变。
  - 对 `RegionRepaintDialog`/`HexRecolorDialog`（已有 test 若需要可新建一条）断言含「调用香蕉模型」「额外费用/额外计费」的说明；保留「将使用模型」与现有提交/取消断言。

- [ ] **Step 2: 运行确认红灯**：`npx vitest run tests/ui/results.test.tsx tests/ui/hex-recolor.test.tsx tests/ui/repaint.test.tsx`。

- [ ] **Step 3: 实现**
  - `ResultActionMenu`：当非 groupAction 且有编辑入口时，在 TargetPicker 上方渲染可见 `<p>`/`role="note"` 的固定说明（原文逐字）；只在编辑入口存在时显示。
  - 操作行 hint 逐字按 Spec §7（局部重绘/指定色值换色/分层/4K 重绘）。删除 `约 6 积分` 与 `Nano Banana 3` 硬编码。
  - 4K 与分层确认用 `selectedTarget ? bananaEditTargetLabel(selectedTarget) : "所选香蕉模型"` 生成文案；保存取消/确认按钮名称不变，`TargetPicker` 不兼容改动。
  - Repaint/Hex 对话框的模型行/底提示统一为香蕉模型 + 以渠道实际计费为准，不加实际计费逻辑。

- [ ] **Step 4: 绿灯**：本轮 UI 测试通过。
- [ ] **Step 5: 提交**：`git add ... && git commit -m "feat: clarify banana model fees in image actions"`。

---

### Task 5: 回归、E2E、文档与上线

**Files:**
- Modify: `tests/e2e/helpers.ts`（`SeedProfile` 增加可选 `kind`，透传进 localStorage）
- Modify: `tests/e2e/compare-banana.spec.ts`（4K/分层确认的收费文案断言与「图片操作」声明）
- Create: `tests/e2e/gpt-banana-modes.spec.ts`（或把明确不变量补充到既有 spec；new spec 优先）
- Modify: `docs/RUNBOOK.md`（模式/节点类型/兼容说明；上线后写 build/version/回滚）

**Interfaces:**
- Consumes: 前面任务的全部行为、现有 `seedApp`/`MockUpstream`/`generateAndWait` 工具。
- Produces: 最终验证证据与发布记录。

- [ ] **Step 1: 补 E2E**
  - 用 `upstream.setRoute("/v1/models", ...)` 返回 GPT + Gemini 模型；`seedApp` 传两个 profile：`gpt-node` (`kind:"gpt"`) 和 `banana-node` (`kind:"banana"`)，默认 active gpt、mode standard。
  - 首屏断言模式按钮 `GPT` 为 pressed、模型下拉只出现 GPT 名称、GIF/SVG 只在当前 GPT 节点有支持模型（包含 2.6-flare）时出现；点击「香蕉」后 active typed gpt 不兼容、NodeSwitcher 显示选择香蕉节点，选出 banana-node 后状态显示「香蕉模式」/「Nano Banana 3」、没有「格式」combobox；尝试对 GPT 节点用香蕉模式不会调用上游。再切回 GPT 确认只能选 GPT 节点。
  - `compare-banana.spec.ts` 现有 4K 测试：打开「图片操作」先断言声明可见；进入 4K 确认断言动态模型标签 + 新费用文案，不再断言 `6 积分`；其余 mock 请求行为保持不变。

- [ ] **Step 2: 全套验证**：`npm run check`（含 lint/typecheck/覆盖率/loc gate）、`npm run build`、`npx playwright test` 必须全部通过；确认没有新增付费上游调用。记录实际测试数、VPS Build ID。
- [ ] **Step 3: 文档**：`docs/RUNBOOK.md` 增补模式语义、节点类型迁移/旧未分类节点、收费说明；记录本次上线 commit/build/version 与回滚版本（部署后再写具体值）。
- [ ] **Step 4: 上线（仅在用户确认执行并验证通过后）**：按 RUNBOOK 打包 `git archive --format=tar.gz --prefix=image-gen/ -o ... HEAD` → VPS 备份、`npm ci --include=dev`、build、health check、失败自动回滚；`npm run deploy:cf` 同步 Worker；确认 100% 流量并记录 VPS/Worker Build 与 Version。
- [ ] **Step 5: 提交并推送**：`git add tests/e2e/... docs/RUNBOOK.md <plan/spec if chosen> && git commit -m "docs: record GPT and banana mode release"`。不要提交 `AGENTS.md`、`.tmp-deploy/` 或用户录屏。

---

## 执行提示

- 实现顺序固定：Task 1 → 2 → 3 → 4 → 5；每个任务先写/确认红测，再改最小实现，再跑指定测试并单独 commit。不要一次性做完全部改动才跑测试。
- `GenerateOptions` / `ComposerPanel` 目前是 LOC 高文件，修改时优先提取纯 helper 到 `input-options.ts` / `routing.ts` 并共用，避免在组件里复制模式/格式字符串。
- 可重复的测试 fixture（`gpt`/`banana` 的 catalog、typed profiles）可放到现有 helpers；不要新增测试专用环境依赖。
- 所有 `reconcileSelectedModel` 调用必须传实际 `outputFormat`；任何直接依赖 raw `activeId` 的生成路径必须改为 `resolveActiveProfileForMode`/`catalogForActiveMode`。完成后用 `rg -n "reconcileSelectedModel|catalogForNode\(|activeProfile"` 做一次审查。
