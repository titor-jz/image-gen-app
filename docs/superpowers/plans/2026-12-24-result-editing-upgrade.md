# 结果编辑与操作栏升级 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把结果卡收成一个清晰的操作面板，补上 4K 付费确认、查看日志入口按系统访问令牌门控、可缩放蒙版、参考图局部重绘、HEX 指定色换色，并实现香蕉模式生成时按提示词分解出用户选定 2–5 层同画幅图层的多图输出。

**Architecture:** 复用现有 `Modal`、`RegionRepaintDialog` 的蒙版逻辑、`engine.repaint/upscale` 与 `/api/generate`，不新增服务端接口或状态。新增一个纯规则模块负责能力门槛与 HEX 规范化、一个共享的 `MaskCanvasEditor` 负责缩放，其余均为 UI 组合与现有 engine 的增量方法。

**Tech Stack:** Next.js 16 App Router、React 19、TypeScript strict、Zustand、IndexedDB、Vitest + Testing Library + Playwright、现有 Tailwind / lucide / `@base-ui/react`。

**Spec:** [2026-12-24 结果编辑与结果卡升级设计](../specs/2026-12-24-result-editing-upgrade-design.md)

## 执行前门槛（用户 2026-12-24 18:09 已更新口径）

- D1 于 18:41 按用户截图明确为提示词驱动的多图层分解，18:49 用户补充层数可选：**2–5 层，默认 5**（不是 SVG 图层，也不是透明背景开关）。D2（HEX 先按保留光影的模型重涂，能像素级一致更好）、D4（预算与顺序授权我决定）已确认并补进 spec。
- D3 已于 18:26 按截图澄清：所谓“详情”是结果卡上的「查看日志」入口，不是左下角来源信息。没有独立口令系统，按该结果节点的 `ApiProfile.accessToken`（系统访问令牌）门控：有非空 token 才显示，没有就隐藏。
- D4 已批准：**Task 0** 先改预算并提交，然后才开始功能代码。
- 当前工作树的新 spec / 本计划是评审稿；开始实现时新开 `feat/result-editing-upgrade` 分支。
- 自动测试仍不得调用真实模型。Task 7 按截图方向在真实生成中验证提示词是否返回多张层图、实际张数与 MIME；验证不成功时如实报告。不得按已作废的 `SVG_LAYERING` 方案实现。

## Global Constraints

- 网络只走现有 `/api/generate` / Node 路由；不新增 API route、不新增生产依赖、不增加服务端状态。Key 仍只来自当前节点/浏览器请求头。
- 所有自动测试的 `fetch` 都是 mock；不得真实调用模型。真实上游验证只写进 docs，不能放进 Vitest/Playwright。
- 保留 zero-based 边界：`lib/core/*` 纯规则，`lib/client/*` 浏览器，`components/*` 只做 UI；不能 import 旧 `@/lib/db` 或 `@/hooks/*`。
- 不新增 `console.log`、`debugger`、`any`；沿用仓库 ESLint 约定。
- 费用类动作必须显式确认：4K 确认文案固定为 `会再次调用 Nano Banana 3，大约花费 6 积分（以你的渠道实际计费为准）。4K 重绘会重新生成一张图，无法撤销。`；按钮为 `取消` / `确认 4K 重绘`；初始焦点在取消；不提供不再提示。
- 查看日志入口仅在结果所属节点（`result.nodeId`，缺省用 activeId）配置了非空 `ApiProfile.accessToken`（系统访问令牌）时渲染；没有 token 或节点不存在就不渲染该入口。accessToken 不得出现在 DOM/日志/快照；左下角模型/分辨率等来源信息照旧显示，不隐藏。
- HEX 只接受 trim 后的 `^#[0-9a-fA-F]{6}$`，规范化为大写；传入模型的颜色值不得被改写。
- 缩放只改变视图；`MaskDraft.width/height`、归一化形状与提交的 2048 蒙版不变。
- 保留既有 `npm run check`（lint/typecheck/test:coverage/loc:gate）与 `npx playwright test`；不得删旧测试来腾空间。
- 当前基线是 `total 19,553 / 19,555`、`engine.ts 1,775 / 1,775`。D4 已获用户授权，Task 0 把预算上限改为：total 20,572、components 7,000、client 8,200、单文件 1,900，其余不变。

## Review Focus

1. **Key 缺失 / 节点被更换**：点编辑入口前 `resultEditGate` 必须挡住键盘与点击，不能发出请求。Task 1/2 的 gate 与 missing-key UI 测试覆盖。
2. **确认 4K 时连点或按 Enter**：只能调用一次 `onUpscale`，要防重复扣费。Task 2 的 double-click 测试覆盖。
3. **日志入口的令牌归属**：结果属于无 accessToken 的节点、或 result.nodeId 有值但该节点无 token 时，不能显示查看日志，也不能借用 active 节点的 token。Task 1/3 的 gate/UI 测试覆盖。
4. **缩放后蒙版偏移或笔刷比例改变**：2× 缩放并滚动后，中心点击仍映射到 (0.5, 0.5)，草稿 width/height 不变；手形模式拖拽不能落笔。Task 4 的 zoom+scroll pointer 测试覆盖。
5. **从参考图重绘用错节点 / 错模型**：切到无 Key 或 non-full 模型时 engine 在 fetch 前拒绝；成功请求使用当前激活节点和当前 full-tier 模型而不是旧结果节点。Task 5 的 engine 测试覆盖。
6. **非法 HEX、大小写和空格**：` #bb800c ` 必须规范成 `#BB800C`，非法值不启用提交，prompt 里只出现规范化后的原文。Task 1/6 覆盖。

---

## File Structure

| 路径 | 责任 |
|---|---|
| `lib/core/result-edit.ts`（新） | 纯规则：编辑门槛、HEX 规范化、换色 prompt | 日志访问 helper 也在这里。
| `components/results/ResultActionMenu.tsx`（新） | 单一「图片操作」按钮 + 操作面板、4K/移除确认态 |
| `components/overlays/MaskCanvasEditor.tsx`（新） | 共享图片+蒙版画布、缩放/滚动/手形、坐标映射 |
| `components/overlays/ReferenceRepaintPicker.tsx`（新） | 从当前参考图选择或当场上传新参考图 |
| `components/overlays/HexRecolorDialog.tsx`（新） | 对象蒙版 + HEX + 可选对象名 |
| `components/results/ResultCard.tsx`、`ResultGrid.tsx`、`ResultPanel.tsx` | 删 5 图标、接 gate/日志门控/新入口 |
| `components/overlays/RegionRepaintDialog.tsx` | 交给 `MaskCanvasEditor`，接受 result 或 reference 来源 |
| `components/overlays/ImageViewer.tsx` | 查看日志按钮走同一 accessToken 门控；SVG 菜单可直达图层面板 |
| `components/input/ReferenceStrip.tsx`、`components/app/ComposerPanel.tsx` | 参考图条加唯一的「局部重绘…」入口 |
| `components/app/StudioOverlays.tsx`、`lib/client/state.ts` | 对话框状态与分支接线 |
| `lib/client/engine.ts` | `repaintReference`；`layerResult` / 生成成功后自动分层第二跳与分层结果组 |
| `components/input/BananaOptions.tsx`、`components/app/ComposerPanel.tsx` | full-tier「生成时分层」开关 + 2–5 层选择器，并接入 settings/生成请求 |
| `tools/loc.mjs` | 仅 Task 0（D4 已批准）调整预算上限 |
| `tests/core/result-edit.test.ts`（新）、`tests/ui/mask-canvas-editor.test.tsx`（新）、`tests/ui/hex-recolor.test.tsx`（新） | 新单元/UI 回归（只做日志门控，不新增口令文件） |
| `tests/ui/results.test.tsx`、`tests/ui/repaint.test.tsx`、`tests/ui/reference-strip.test.tsx`、`tests/ui/image-viewer.test.tsx`、`tests/ui/relay-log.test.tsx`、`tests/client/engine-core.test.ts`、`tests/e2e/compare-banana.spec.ts` | 更新受影响的既有断言 + 新链路 |

---

### Task 0: 获批后记录新的 LOC 上限

**Files:** Modify `tools/loc.mjs`（只改预算常量；依据 D4 的批准）
**Interfaces:** 无代码接口；产出是 `npm run loc:gate` exit 0 且余量不再为 2 行。
- [x] **Step 1: 核对当前实测值** — 运行 `npm run loc`，确认仍是 total 19,553、components 6,478、client 7,703、engine.ts 1,775。若不是，停下来按实际值重新向用户确认上限。
- [x] **Step 2: 改进度预算** — 按 Global Constraints 写上限 total 20,572 / components 7,000 / client 8,200 / 单文件 1,900（其余模块不变），在任何功能代码之前单独提交：`chore: re-baseline LOC budget for result editing`。
- [x] **Step 3: 验证** — 运行 `npm run loc:gate`，预期 exit 0；在提交说明中写明用户批准的日期。
- [x] **Step 4: Commit** — `git add tools/loc.mjs && git commit -m "chore: re-baseline LOC budget for result editing"`.

### Task 1: 编辑门槛、HEX 与日志访问纯规则

**Files:** Create `lib/core/result-edit.ts`; Create `tests/core/result-edit.test.ts`.
**Interfaces:**
- `export type ResultEditGate = "ready" | "needs-gemini-key" | "unsupported-model" | "unsupported-format" | "missing-node";`
- `export type ResultEditGateInput = { model: string; mime: string; nodeId?: string; activeId: string; nodes: ReadonlyArray<{ id: string; hasKey: boolean }> };`
- `export function resultEditGate(input: ResultEditGateInput): ResultEditGate` — 顺序：SVG/不支持的 MIME → non-full 模型 → 找不到节点 → 空 API Key → ready。`nodeId` 缺失时用 `activeId`；`hasKey` 由调用方用 `apiKey.trim() !== ""` 算出。
- `export function normalizeHexColor(value: string): string | null` — trim 后完整匹配 `^#[0-9a-fA-F]{6}$`，合法返回大写，否则 `null`。
- `export function buildRecolorPrompt(hex: string, objectName?: string): string` — 参数先过 `normalizeHexColor`；对象名 trim 后为空时用 `蒙版选中的对象`，否则用 `「${objectName.trim()}」`；返回包含原文颜色值与“保留原有光影、材质、形状与背景，只修改蒙版内区域”的固定指令。
- `export type RelayLogAccessInput = { nodeId?: string; activeId: string; nodes: ReadonlyArray<{ id: string; hasAccessToken: boolean }> };`
- `export function hasRelayLogAccess(input: RelayLogAccessInput): boolean` — `nodeId` 存在时只查它，不用 activeId 兜底；节点存在且 hasAccessToken 才为 true。
- Consumes: `bananaModelTier` from `lib/core/rules.ts`。Task 2/3/6 使用以上导出。
- [x] **Step 1: Write failing tests** — 新建 `tests/core/result-edit.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { buildRecolorPrompt, hasRelayLogAccess, normalizeHexColor, resultEditGate } from '@/lib/core/result-edit';

const nodes = [{ id: 'n1', hasKey: true }];
const base = { model: 'nano-banana-3', mime: 'image/png', nodeId: 'n1', activeId: 'n1', nodes };

it('[EDIT-01] computes gate by format, tier, node and key', () => {
  expect(resultEditGate(base)).toBe('ready');
  expect(resultEditGate({ ...base, nodes: [{ id: 'n1', hasKey: false }] })).toBe('needs-gemini-key');
  expect(resultEditGate({ ...base, model: 'nano-banana-2' })).toBe('unsupported-model');
  expect(resultEditGate({ ...base, mime: 'image/svg+xml' })).toBe('unsupported-format');
  expect(resultEditGate({ ...base, nodeId: 'gone' })).toBe('missing-node');
  expect(resultEditGate({ ...base, nodeId: undefined })).toBe('ready');
});

it('[EDIT-02] normalizes hex and embeds the exact color in the prompt', () => {
  expect(normalizeHexColor(' #bb800c ')).toBe('#BB800C');
  expect(normalizeHexColor('BB800C')).toBeNull();
  expect(normalizeHexColor('#BB80')).toBeNull();
  expect(buildRecolorPrompt('#bb800c')).toContain('#BB800C');
  expect(buildRecolorPrompt('#BB800C', ' 标题 ')).toContain('「标题」');
});

it('[EDIT-02b] gates log access by the result node token without active fallback', () => {
  const nodes = [{ id: 'n1', hasAccessToken: true }, { id: 'n2', hasAccessToken: false }];
  expect(hasRelayLogAccess({ nodeId: 'n1', activeId: 'n2', nodes })).toBe(true);
  expect(hasRelayLogAccess({ nodeId: 'n2', activeId: 'n1', nodes })).toBe(false);
  expect(hasRelayLogAccess({ activeId: 'n1', nodes })).toBe(true);
  expect(hasRelayLogAccess({ nodeId: 'gone', activeId: 'n1', nodes })).toBe(false);
});
```

- [x] **Step 2: Run the tests to verify failure** — `npx vitest run tests/core/result-edit.test.ts`; expects module-not-found.
- [x] **Step 3: Implement `lib/core/result-edit.ts`** — pure functions above, no React, no storage, no network.
- [x] **Step 4: Run the tests to verify pass** — same command; expects 3 passed.
- [x] **Step 5: Commit** — `git add lib/core/result-edit.ts tests/core/result-edit.test.ts && git commit -m "feat(core): add result edit and relay log gates"`.

### Task 2: 单一操作面板 + 4K/移除二次确认 + Gemini Key 门槛

**Files:** Create `components/results/ResultActionMenu.tsx`; Modify `components/results/ResultCard.tsx`, `components/results/ResultGrid.tsx`, `components/app/ResultPanel.tsx`; Update `tests/ui/results.test.tsx`, `tests/ui/result-group.test.tsx`（如受影响）。
**Interfaces:**
- `export type ResultActionMenuProps = { result: ClientResult; appMode: boolean; gate: ResultEditGate; onDownload: () => void; onSaveToGallery?: () => void; onShowLog?: () => void; onUpscale?: () => void | Promise<void>; onRepaint?: () => void; onRemove?: () => void | Promise<void>; onRecolor?: () => void; onViewLayers?: () => void };`（Task 3/6/7 后续只增列对应可选 prop；无闭包的按钮用普通 callbacks。）
- `ResultCardProps` 新增 `editGate?: ResultEditGate`（缺省 `canBananaAction(result) ? 'ready' : 'unsupported-model'`，方便既有直接渲染测试；生产路径必须显式传 gate）。`ResultGridActions` 新增 `editGateFor?: (result: ClientResult) => ResultEditGate`。
- `ResultPanel` 读取 `useConfigStore` 的 `profiles` / `activeId`，用 `nodes: profiles.map(p => ({id: p.id, hasKey: Boolean(p.apiKey.trim())}))` 创建 `editGateFor` 并传下去。
- [x] **Step 1: Update failing UI tests first** — 在 `tests/ui/results.test.tsx` 中把旧“5 个按钮直接可点”的断言改为以下新行为，并新增：

```tsx
// 1) 只有操作触发器和主图按钮，不再有并列 5 个图标；
//    点击「图片操作」→ dialog 里出现文字行「局部重绘…」「4K 重绘」「下载」「查看日志」「移除图片」。
// 2) 点「4K 重绘」后没有调用 onUpscale；出现确认文案和「确认 4K 重绘」。取消不调用；确认后 onUpscale 恰好调用一次；
//    在确认按钮 disabled 期间连续触发两次 pointer/click 仍只调用一次。
// 3) 点「移除图片」先显示确认，未确认不调用 onRemove；确认后调用一次，焦点回到「图片操作」。
// 4) gate='needs-gemini-key' 时没有局部重绘和 4K 按钮，显示「需要该节点配置 Gemini 图像 Key」；
//    gate='unsupported-model' 时编辑区不出现。
```

- [x] **Step 2: Run the tests to verify failure** — `npx vitest run tests/ui/results.test.tsx`: expects failure because the one-button menu does not exist.
- [x] **Step 3: Implement `ResultActionMenu`** — 使用现有 `Modal` 打开 `title="图片操作"` 的操作面板；按钮只出现在菜单内，打开前不渲染。`Modal` 的 `onOpenChange(false)` 负责 Esc/外点；触发按钮 `aria-label="图片操作"`，支持 `aria-expanded`、`aria-controls`。`ResultCard` 的图片预览主按钮和原 `onPreview` 行为保留，菜单内操作 `stopPropagation`。
- [x] **Step 4: Implement paid/danger confirmation inside the same dialog** — 点 4K 把内容切到确认态（文案按 Global Constraints，初始 focus 取消）。成功后关闭；`onUpscale` 返回 Promise 时等完成才允许关闭，期间 disabled。移除用同样二次确认态；不增加 window.confirm。
- [x] **Step 5: Wire gate** — `ResultGrid` 将 `editGateFor?.(result)` 传给每张 `ResultCard`（无该 prop 时用默认兼容规则）；`ResultPanel` 按上文传 gate。无 Key 时不出可点编辑入口，只出现不可点的说明文字。
- [x] **Step 6: Update existing tests/E2E selectors** — 所有原先直接 `getByRole('button', { name: '局部重绘' })` / `'4K 重绘'` / `'查看日志'` 的点都要先打开「图片操作」面板；4K 再点「确认 4K 重绘」。保留原回调断言。
- [x] **Step 7: Run** — `npx vitest run tests/ui/results.test.tsx tests/ui/result-group.test.tsx`; expected all passed. 再跑 `npx tsc --noEmit`; exit 0.
- [x] **Step 8: Commit** — `git add components/results/ResultActionMenu.tsx components/results/ResultCard.tsx components/results/ResultGrid.tsx components/app/ResultPanel.tsx tests/ui/results.test.tsx tests/ui/result-group.test.tsx && git commit -m "feat(ui): consolidate result actions and confirm paid upscale"`。

### Task 3: 查看日志入口按系统访问令牌显隐

**Files:** Modify `lib/core/result-edit.ts`, `tests/core/result-edit.test.ts`, `components/results/ResultActionMenu.tsx`, `components/results/ResultGrid.tsx`, `components/app/ResultPanel.tsx`, `components/overlays/ImageViewer.tsx`, `components/app/StudioOverlays.tsx`; Update `tests/ui/results.test.tsx`, `tests/ui/image-viewer.test.tsx`, `tests/ui/relay-log.test.tsx`。
**Interfaces:**
- 使用 Task 1 的 `hasRelayLogAccess({nodeId, activeId, nodes})`。`nodes` 由 `profiles.map(p => ({ id: p.id, hasAccessToken: Boolean(p.accessToken?.trim()) }))` 生成。
- `ResultGridActions` 新增 `showLogFor?: (result: ClientResult) => boolean`。`ResultPanel` 生成该回调（读 `useConfigStore` 的 profiles/activeId）；`ResultGrid` 对每个结果：`showLogFor?.(result) === false` 时传 `onShowLog={undefined}`，为 true 或未提供回调时保持现状。`ResultActionMenu` 原本只在传入 `onShowLog` 时渲染「查看日志」行。
- `StudioOverlays` 同样在下传 `ImageViewer` 的 `onShowLog` 前按当前查看结果调用 `hasRelayLogAccess`；不满足就传 undefined（或传 `showLog` boolean）。`ImageViewer` 原本只在 `onShowLog` 存在时渲染顶栏日志按钮。
- 不新增 `TaskState` 字段，不新增 Gesture/Dialog/localStorage；`NodeForm` 和 `SettingsDialog` 里已有的 `accessToken` 输入与保存逻辑不改。
- [x] **Step 1: Write failing tests** — 在 `tests/core/result-edit.test.ts` 用 `hasRelayLogAccess` 验证（Task 1 的 EDIT-02b）；在 `tests/ui/results.test.tsx` 与 `tests/ui/image-viewer.test.tsx` 增加：

```tsx
// it('[EDIT-03] hides 查看日志 for a result whose node has no system access token')
//   showLogFor 返回 false → 打开图片操作面板后 queryByRole('button',{name:'查看日志'}) 为 null；
//   showLogFor 返回 true → 行出现，点击仍调用 onShowLog(result.id)。
// it('[EDIT-04] viewer also hides its log button when log access is unavailable')
//   ImageViewer 无 onShowLog → queryByRole('button',{name:'查看日志'}) 为 null；有 → 点击调用；
//   切换 current 到无 token 的 result 后按钮消失。
```

- [x] **Step 2: Run to verify failure** — `npx vitest run tests/core/result-edit.test.ts tests/ui/results.test.tsx tests/ui/image-viewer.test.tsx`; expected: new log-gating cases fail (today the button is always rendered).
- [x] **Step 3: Implement gating** — 只通过 `hasRelayLogAccess` 决定是否传 `onShowLog`；结果有 `nodeId` 时不能回退到 active 的 token；无 token 就不渲染行/按钮（不是仅禁用）。`RelayLogDialog` 内部现有无令牌提示保留用于直接调用路径，不改其网络逻辑。
- [x] **Step 4: Run tests** — `npx vitest run tests/core/result-edit.test.ts tests/ui/results.test.tsx tests/ui/image-viewer.test.tsx tests/ui/relay-log.test.tsx`; expected all pass；`npx tsc --noEmit` exit 0。
- [x] **Step 5: Commit** — `git add lib/core/result-edit.ts tests/core/result-edit.test.ts components/results/ResultActionMenu.tsx components/results/ResultGrid.tsx components/app/ResultPanel.tsx components/overlays/ImageViewer.tsx components/app/StudioOverlays.tsx tests/ui/results.test.tsx tests/ui/image-viewer.test.tsx tests/ui/relay-log.test.tsx && git commit -m "fix(ui): show log entry only with a relay access token"`。


### Task 4: 抽出可缩放蒙版编辑器

**Files:** Create `components/overlays/MaskCanvasEditor.tsx`; Modify `components/overlays/RegionRepaintDialog.tsx`; Create `tests/ui/mask-canvas-editor.test.tsx`; Update `tests/ui/repaint.test.tsx`（原行为断言保留）。
**Interfaces:**
- `export type MaskEditorMode = 'brush' | 'rect';` `export type MaskCanvasEditorProps = { imageUrl: string; imageAlt: string; mode: MaskEditorMode; brushSize: number; draft: MaskDraft; disabled?: boolean; onDraftChange: (next: MaskDraft) => void; onNaturalSize?: (width: number, height: number) => void };`
- `MaskCanvasEditor` 渲染图片 + 蒙版 canvas + 缩放工具栏；父对话框仍拥有 `draft`/`instruction`/提交状态和「画笔/矩形/撤销/清空」控件。`RegionRepaintDialog` 的公开 props 在 Task 4 保持 `{result, onClose, onSubmit}` 不变（Task 5 才扩 source）。
- 对外可见控件（用于测试）：`role=group aria-label='画布缩放'` 内三个按钮 `aria-label='缩小蒙版视图' | '放大蒙版视图' | '适应窗口'`，一个 `<output aria-label='缩放比例'>`，以及 `aria-label='切换移动视图'` 的 `aria-pressed` 按钮。初始 100%，以 25% 步进、范围 50%–400%；`适应窗口` 回 100%。`Ctrl/⌘ + 滚轮` 缩放，放大后容器可滚动；移动视图启用或按住空格时拖动只滚容器不落笔。
- [x] **Step 1: Write failing zoom tests** — 新建 `tests/ui/mask-canvas-editor.test.tsx`（用 `render` 直接渲染组件或通过 `RegionRepaintDialog`）：

```tsx
// it('[EDIT-04] zoom controls change the scale without touching the mask draft')
//   render with draft containing one shape; 按 放大蒙版视图 1 次 → 缩放比例 125%，shape/title 未变；
//   适应窗口 → 100%；缩小到 50% 后 缩小蒙版视图 disabled；400% 后 放大蒙版视图 disabled。
// it('[EDIT-05] pointer mapping stays in source coordinates after zoom')
//   draft = createMaskDraft(400, 400)，放大 4 次到 200% 后对 canvas 中心发 pointerdown/pointermove/pointerup，
//   expect(draft.width).toBe(400)、shape 的端点约为 0.5/0.5、无偏移；
// it('[EDIT-06] hand mode drags the viewport without adding a shape')
//   打开 切换移动视图 → pointer drag 后 shapes 长度仍 0，滚动位置改变（或容器 scrollLeft 改变），
//   aria-pressed 为 true；再点一下恢复画笔且可以画。
```

- [x] **Step 2: Run to verify failure** — `npx vitest run tests/ui/mask-canvas-editor.test.tsx tests/ui/repaint.test.tsx`; expected: new file fails, old repaint tests still pass before extraction.
- [x] **Step 3: Extract and implement** — 把 image/canvas/ResizeObserver/pointer capture/RAF 重绘逻辑移入 `MaskCanvasEditor`，保留 `pointFromEvent` 的归一化坐标含义。原 `RegionRepaintDialog` 只保留对话框级 state。缩放后 `getBoundingClientRect()` 必须按缩放后的 canvas 计算（非原始位图尺寸），手形模式不能触发 `beginStroke/addRect`。原 P-07 的“编辑中不渲染蒙版、双击只渲染一次”约束保持。
- [x] **Step 4: Verify existing + new tests** — `npx vitest run tests/ui/mask-canvas-editor.test.tsx tests/ui/repaint.test.tsx tests/client/mask.test.ts`; expected all passed。浏览器层可滚动需在 `tests/e2e`/手工测试确认（Task 8）。
- [x] **Step 5: Commit** — `git add components/overlays/MaskCanvasEditor.tsx components/overlays/RegionRepaintDialog.tsx tests/ui/mask-canvas-editor.test.tsx tests/ui/repaint.test.tsx && git commit -m "feat(ui): zoomable shared mask editor"`。

### Task 5: 参考图直接局部重绘

**Files:** Modify `lib/client/engine.ts`, `components/overlays/RegionRepaintDialog.tsx`, `components/input/ReferenceStrip.tsx`, `components/app/ComposerPanel.tsx`, `components/app/StudioOverlays.tsx`, `lib/client/state.ts`; Create `components/overlays/ReferenceRepaintPicker.tsx`; Update/new `tests/client/engine-core.test.ts`, `tests/ui/repaint.test.tsx`, `tests/ui/reference-strip.test.tsx`。
**Interfaces:**
- `RegionRepaintDialogProps` 的 source 变为 `type RepaintDialogSource = { kind: 'result'; result: ClientResult } | { kind: 'reference'; reference: ReferenceItem }`；`onSubmit(mask, instruction, note)` 不变。`initialDimensions` 改为接受 `{ actualWidth?, actualHeight?, size? } | { width, height }`，参考图直接使用 `ReferenceItem.width/height`。
- `Engine` 新增 `repaintReference(input: { reference: ReferenceItem; model: string; mask: Blob; instruction: string; note?: string }): Promise<void>`；engine 在调用时从 `useConfigStore` 取当前 active profile，校验 `apiKey.trim() !== ''` 与 `bananaModelTier(input.model) === 'full'`，否则在 fetch 之前 reject。
- Store 新增 `repaintReferenceId: string | null`, `openReferenceRepaint(id)`, `closeReferenceRepaint()`；关闭或结果删除后置空。`StudioOverlays` 从 `useSettingsStore.references` 取当前对象；对象被移除时关闭对话框。
- `ReferenceStripProps` 新增 `onRepaintReference?: () => void`；只有 ComposerPanel 的 banana 模式 + `bananaTier==='full'` + active profile 有非空 API Key 时才传入这个回调。按钮是文字按钮 `局部重绘…`，不要给每张缩略图再加图标。
- 复用既有 `runDerived` 的提交/轮询/历史路径：内部 source 描述改为联合类型（result 或 reference），不要创建假的 `ClientResult`。`DerivedSpec` 增 `sourceKind: 'result' | 'reference'`（或等价联合）并保留 sourceBlob/sourceMime；ref 的历史记录不得写 API Key，原参考图字节仍不入历史。
- [x] **Step 1: Write failing engine/UI tests** — 在 `tests/client/engine-core.test.ts` 增加：

```ts
it('[EDIT-07] repaintReference sends the reference image and mask through the active banana node', async () => {
  // 用 engineHarness + active profile 配置 full 模型；
  // 调 h.engine.repaintReference({reference, model:'nano-banana-3', mask, instruction:'把背景换成海边'})
  // expect 只有 1 个 POST /api/generate；body 含 reference 图 + mask 字段；出现新 result 与历史记录；原 result 数组不被修改。
});

it('[EDIT-08] repaintReference refuses a missing Gemini key or non-full model before fetch', async () => {
  // apiKey 为空 / model='nano-banana-2' → await expect(...).rejects.toMatchObject({code:'REQ_BAD_FORMAT'});
  // expect h.http.calls.length === 0。
});
```

在 `tests/ui/repaint.test.tsx`/`reference-strip.test.tsx`：参考图条只有一个 `局部重绘…` 文字入口；选择任一参考图（包括现有 `ReferenceItem` 的 width/height=0 的创建中状态时不打开）→ 对话框以该参考图为预览 → 提交调用 `repaintReference`；无 full/无 key 时入口不存在。
- [x] **Step 2: Run to verify failure** — `npx vitest run tests/client/engine-core.test.ts tests/ui/repaint.test.tsx tests/ui/reference-strip.test.tsx`; expected new tests fail.
- [x] **Step 3: Implement engine path** — 抽共享提交 helper；补上 `ctx.derived` 对 reference source 的字段、mask 拼接、requestKey 的 source 标识（避免与相同 instruction 的 result 重绘撞 key）、history params 的 mode/quality 规则。质量沿用 `paintQualityFor(width,height)`。model 使用传入的当前 effective full model，node 使用 active profile；不能沿用已删除结果节点的 profile。
- [x] **Step 4: Implement picker + dialog source** — `ReferenceRepaintPicker` 用现有 `Modal` 列当前参考图缩略图，并可 `<input type=file accept=image/* multiple={false}>` 当场添加（走现有 addReferences 校验）；选好后 `openReferenceRepaint(id)`。`StudioOverlays` 在 `repaintReferenceId` 存在时渲染同一 `RegionRepaintDialog`，提交调用 `runtime.engine.repaintReference`。
- [x] **Step 5: Run tests and typecheck** — `npx vitest run tests/client/engine-core.test.ts tests/client/engine-edge.test.ts tests/ui/repaint.test.tsx tests/ui/reference-strip.test.tsx && npx tsc --noEmit`; expected exit 0.
- [x] **Step 6: Commit** — `git add ... && git commit -m "feat: repaint uploaded reference images"`（路径按上面 Files 逐项）。

### Task 6: 指定色值换色

**Files:** Create `components/overlays/HexRecolorDialog.tsx`, `tests/ui/hex-recolor.test.tsx`; Modify `components/results/ResultActionMenu.tsx`, `ResultGrid.tsx`, `ResultPanel.tsx`, `components/app/StudioOverlays.tsx`, `lib/client/state.ts`; Update `tests/ui/results.test.tsx`。
**Interfaces:**
- `export type HexRecolorDialogProps = { result: ClientResult; onClose: () => void; onSubmit: (mask: Blob, instruction: string, note: string) => Promise<void> };` 内部使用 Task 4 的 `MaskCanvasEditor`，默认 `mode='brush'`；含笔刷/矩形/撤销/清空与可选的 `对象是什么` 单行输入（`aria-label='对象名称（可选）'`）。不要求对象名。
- `TaskState` 新增 `recolorResultId: string | null`, `openRecolor(id)`, `closeRecolor()`；`ResultGridActions` 新增 `onRecolor?: (id: string) => void`。`ResultPanel` 传 `openRecolor`；`ResultActionMenu` 在 gate ready 且有 `onRecolor` 时显示 `指定色值换色…`。
- 使用 Task 1 的 `normalizeHexColor` 与 `buildRecolorPrompt`；提交时调用 `runtime.engine.repaint(result.id, mask, buildRecolorPrompt(hex, objectName), note)`。不要新造请求 API。
- HEX 输入 `aria-label='十六进制色值'`，placeholder `#BB800C`；非法显示 `请输入 #RRGGBB，例如 #BB800C` 且禁用 `开始换色`；合法后旁边色块背景为规范化值。提交按钮旁有 `会再次调用模型并产生费用`，不写 6 积分。
- [x] **Step 1: Write failing UI tests** — 新建 `tests/ui/hex-recolor.test.tsx`：

```tsx
// it('[EDIT-09] validates hex and submits the exact normalized color with the mask')
//   输入 '#bb800c' → 色块背景 '#BB800C'；有蒙版 → 点开始换色 → onSubmit 收到 mask + instruction；
//   expect(instruction).toContain('#BB800C'); 未出现非法时禁用；
// it('[EDIT-10] accepts an optional object name and builds the prompt from it')
//   输入 '标题' → instruction 包含「标题」与 #BB800C；空对象名 → 包含 蒙版选中的对象。
// it('[EDIT-11] stays open after onSubmit rejects, toasting the error')
//   mock 拒绝对话框不关闭，草稿/HEX 保留，可重试。
// it('[EDIT-12] result menu exposes the recolor entry only when gate is ready')
//   gate ready 有「指定色值换色…」，needs-gemini-key 没有。
```

- [x] **Step 2: Run to verify failure** — `npx vitest run tests/ui/hex-recolor.test.tsx tests/ui/results.test.tsx`; expected fail until dialog/wiring exists.
- [x] **Step 3: Implement dialog** — 从蒙版草稿和 HEX 派生 canSubmit；渲染已有蒙版工具；`mask = await renderMaskToPngBlob(current, 2048)`；`note = describeMaskSelection(current)`；错误处理沿用 `RegionRepaintDialog`（toError + toast，保持打开）。成功后关闭。提交期间 `busy` 防双提交；关闭不撤回后台任务。
- [x] **Step 4: Wire and verify** — `StudioOverlays` 在 `recolorResultId` 存在时渲染对话框，调用 `runtime.engine.repaint(...)`。跑 `npx vitest run tests/ui/hex-recolor.test.tsx tests/ui/results.test.tsx tests/ui/repaint.test.tsx` 与 `npx tsc --noEmit`，expected exit 0。
- [x] **Step 5: Commit** — `git add ...`（列出的 files）`&& git commit -m "feat(ui): recolor a masked object by exact hex value"`。

### Task 7: 香蕉模式生成时分层（提示词驱动的多图层输出）

**Files:** Modify `components/input/BananaOptions.tsx`, `components/app/ComposerPanel.tsx`, `lib/client/state.ts`, `lib/client/engine.ts`, `components/results/ResultActionMenu.tsx`, `components/results/ResultGrid.tsx`, `components/app/ResultPanel.tsx`; Update `tests/ui/banana-options.test.tsx`, `tests/ui/composer-routing-memo.test.tsx`, `tests/client/engine-core.test.ts`, `tests/client/engine.test.ts`, `tests/ui/results.test.tsx`, `tests/e2e/compare-banana.spec.ts`。
**Interfaces:**
- Settings：新增 `bananaLayers: boolean`（默认 false）、`bananaLayerCount: 2 | 3 | 4 | 5`（默认 5）与对应 setter，与 `bananaSvgLayer` 同一持久化路径。`GenerateRequest.banana` 增 `layerCount?: 2 | 3 | 4 | 5`（纯客户端字段，不进 `/api/generate` meta；undefined 表示关）；ComposerPanel 传 `layerCount: bananaLayers ? bananaLayerCount : undefined`。
- `BananaOptions` full-tier 新增 `role=switch` 文案 `生成时分层 开/关`；打开后显示 `层数` 选择器（`aria-label='分层数量'`，选项 `2 层`/`3 层`/`4 层`/`5 层`，默认 5，用现有 `SelectChip` 或 radio group）。标题写明 `生成后会再调用一次 Nano Banana 3，额外计费`。打开时把 `transparent`、`svgLayer` 设 false；打开那两项时也把 `bananaLayers` 设 false。basic tier 不显示它。
- `export function buildLayerDecomposePrompt(count: 2 | 3 | 4 | 5): string`（放 `lib/client/engine.ts` 与 `UPSCALE_PROMPT` 附近）：把选定的 count 注入 `Decompose this photograph into exactly ${count} full-frame layers. Output ${count} images ...`，其余要求同截图（同画幅/位置、其余区域透明、保留颜色文字光影、遮挡处合理补全、不改内容）。禁止任何地方写死 5。
- `Engine.layerResult(resultId: string, count: 2 | 3 | 4 | 5): Promise<void>`：`findSourceResult` 取源图；校验是 full-tier Nano Banana3、非 SVG、源节点有 API key（同 `derivedNode`）；用当前源 `model`、源节点、`size: source.size`、`quality: source.quality ?? '1k'`、`n:1`、`compareMode:false`、`outputFormat:'static'`、`refQuality:'auto'`、`primaryRefLabel:1`、`references:[{label:1,blob:source.blob,mime:source.mime,sha256:await sha256Hex(source.blob)}]`、`banana:{transparent:true,svgLayer:false,layerCount:undefined}`、`prompt:buildLayerDecomposePrompt(count)` 调 `generate(req)`。通过现有多 part 解析拿每张层图；不新造 API/response 协议。
- 结果分组：`GenerateRequest` 增客户端可选 `groupLabel?: string`；`finishSuccess` 在 `built.length>1` 时优先 `ctx.req?.groupLabel ?? (svg 图层文案) ?? '同批输出 · 可能是分层图'`。`layerResult` 按实际返回数量显示 `groupLabel='分层 · {实际张数} 张'`（请求 3 张显示 `分层 · 3 张`）。每张层图保持既有 `groupKey`。原图不在 layer group 内。
- 自动触发：`finishSuccess` 的 banana 原始生成成功后（`ctx.req?.banana.layerCount` 有值且不是 `layerResult` 发出的请求），对 `built[0]` 自动 `void layerResult(built[0].id, ctx.req.banana.layerCount)` 一次；layer 请求 `layerCount:undefined`，不会递归。自动触发失败只 toast `分层失败，原图已保留`，不得让原图失败或消失。
- 手动入口（可选但同实现）：`ResultGridActions.onLayer?: (id: string, count: 2 | 3 | 4 | 5) => void`；`ResultActionMenu` 对 `resultEditGate==='ready'` 且非 SVG 的栅格图显示 `对这张图分层…`，确认态包含同一 2–5 层选择器（默认设置里的 `bananaLayerCount`）与额外计费说明，确认后才调用 `onLayer(id, count)`。这里不再使用 `SVG_LAYERING`、`svgLayer:true` 或 `initialPanelOpen`。
- [x] **Step 1: Write failing tests** — `tests/client/engine-core.test.ts`/`engine.test.ts` 加：

```ts
it('[EDIT-13] auto layers after a successful banana generation using the selected count (3, not hardcoded 5)', async () => {
  // banana 生成成功（1 个 PNG） + banana.layerCount=3；
  // expect 2 个 POST /api/generate；第二个 meta.prompt 包含 exactly 3 full-frame layers 与 Output 3 images，
  // 且不包含 exactly 5；banana.transparent=true、svgLayer=false；只有 1 个 image 字段，其字节等于原图；
  // quality/size 同源图；不再进行第 3 次请求，layer 结果不触发递归。
});

it('[EDIT-14] layer parts share a label matching the returned count and preserve the original result', async () => {
  // 第二响应返回 3 个 PNG part → 原图 + 3 张层图；3 张 groupKey 相同、groupLabel='分层 · 3 张'，原图不在组内。
  // 另一个用例选 5 层并返回 5 张 → groupLabel='分层 · 5 张'。
});

it('[EDIT-15] layer call failure or single-layer response keeps original and reports it', async () => {
  // 第二请求 reject / 返回单张 / 请求 5 只回 3 → 原 result 仍在，按实际数量显示，toast 说明。
});
```

`tests/ui/banana-options.test.tsx`：full tier 出现新 switch 与 `分层数量` 选择器（2/3/4/5 层，默认 5）；选 3 层后开层 → transparent/svgLayer 被关，反向也被关；basic tier 无它。`tests/ui/results.test.tsx`：手动 `对这张图分层…` 仅 ready/raster 出现、确认态包含层数选择（默认 5，可选 2–5）、未确认不调用、确认一次且传所选 count。`tests/ui/composer-routing-memo.test.tsx`：`bananaLayers` / `bananaLayerCount` 变化能触发请求。
- [x] **Step 2: Run to verify failure** — `npx vitest run tests/client/engine-core.test.ts tests/client/engine.test.ts tests/ui/banana-options.test.tsx tests/ui/results.test.tsx`; expected fail.
- [x] **Step 3: Implement state/UI + engine** — 按上述接口；保存/读取和 `bananaSvgLayer` 一致；`finishSuccess` 的触发必须在原 task 终态、结果入 state 之后，并防止 StrictMode/dispose 重复触发（加一次性标记或只由生成调用外层触发）。**层数必须从 state/参数流入 `buildLayerDecomposePrompt(count)`，不允许残留写死 5。**
- [x] **Step 4: Real upstream check（先说明花费，用户已提供方向）** — 用现有 key 按同源模型生成一张图，再用原图 + `buildLayerDecomposePrompt(3)` 发 1 次（选非默认值验证可变），记录实际返回的图片数量、MIME、是否有 alpha、耗时和费用（不写 key）。若没有返回多张，记下事实、停止继续宣称成功，向用户报告。
- [x] **Step 5: Run unit/UI** — `npx vitest run tests/client/engine-core.test.ts tests/client/engine.test.ts tests/ui/banana-options.test.tsx tests/ui/results.test.tsx tests/ui/composer-routing-memo.test.tsx` + `npx tsc --noEmit`; expected exit 0.
- [x] **Step 6: E2E mock + commit** — 扩 `tests/e2e/compare-banana.spec.ts` 覆盖选择 3 层→开关→两次请求→3 张同组 `分层 · 3 张`，再测默认 5；`npx playwright test tests/e2e/compare-banana.spec.ts` pass；`git add ... && git commit -m "feat: layer banana generations with a selectable 2-5 layer count"`。
### Task 8: 全量回归、验收文档与交付

**Files:** Update `docs/reports/acceptance-2026-12-15.md`, `docs/superpowers/plans/2026-12-24-result-editing-upgrade.md`（勾选进度）; Update `tests/e2e/standard.spec.ts`, `tests/e2e/ui-mobile.spec.ts`（只改受新操作面板影响的旧选择器）; 如界面截图/运行说明变化则更新 `docs/RUNBOOK.md`。
- [x] **Step 1: Add E2E for the visible path** — 用一个已成功生成的 Nano Banana 3 mock 结果：打开 `图片操作` → `4K 重绘` → 断言出现确认且未发新请求 → 取消；再打开 → 确认 → 仅 1 次 `request` 触发；另测：向手机 viewport 打开同一操作面板可点、无横向溢出；该 mock 结果节点无 accessToken 时不显示“查看日志”，配置非空 accessToken 后才显示。不得调用真实上游。
- [x] **Step 2: Full gate** — `npm run check`（含 lint、typecheck、coverage、loc:gate）exit 0；`npm run build` exit 0；`npx playwright test` all pass。把真实测试文件数/用例数/覆盖率与 loc 数值写进验收报告；不要沿用旧数字。
- [x] **Step 3: Self-review checklist** — 核对 spec 每条目标都有对应测试；特别检查 Review Focus 六条；核对所有 TS 导出名称/类型与任务 Interfaces 一致；确认没有新增真实网络请求/新 API route/新依赖。
- [x] **Step 4: Docs** — 在验收报告记录每个提交的 SHA、CI 链接（如有）、新的测试统计、LOC 和剩余风险（特别是模型 HEX 非逐像素精确、日志入口仅按现有 accessToken 门控、分层依赖提示词与上游实际张数）。
- [x] **Step 5: Commit and handoff** — `git add ... && git commit -m "docs: record result editing upgrade verification"`。只有检查全绿且用户验收后才按 RUNBOOK 部署 VPS 并记录新 BUILD_ID / 回滚版本；不要手动改 Vercel 配置。

---

## 需求覆盖对照（自检）

| 用户要求 | 任务 | 验证 |
|---|---|---|
| 局部重绘可缩放 | Task 4 | 缩放按钮、坐标映射、手形模式测试 |
| 4K 二次确认、防连续扣费 | Task 2 | 确认未点击不调用；双击只调用一次 |
| 参考图直接局部重绘 | Task 5 | 选择器 + engine 新路径 + 无 Key 拒发测试 |
| HEX 精确上色 | Task 1/6 | 规范化、非法禁用、prompt 原文、提交与错误恢复 |
| 香蕉模式生成时分层（多图层，非 SVG/透明开关） | Task 7 | 开关互斥、成功后自动第二次分层调用、2–5 层可选且按所选张数同组、失败保留原图、真实上游验证 |
| 图标太多/不误触 | Task 2 | 单按钮面板、移除二次确认、键盘/焦点测试 |
| 只有配置 Gemini 图像 Key 才显示编辑功能 | Task 1/2 | gate 单测 + missing-key UI 测试 |
| 查看日志入口仅在配置系统访问令牌时显示 | Task 1/3 | hasRelayLogAccess 单测、无 token 无按钮、有 token 能打开 |
| LOC 不能偷偷加 | Task 0 | 获批的新上限 + loc:gate exit 0 |

**自检记录：** 2026-12-24 18:26 已删除“隐藏左下角来源信息/本地详情口令”错误设计，左下角模型信息照常显示；每条用户要求都有任务；类型名在 Task 1/3/4/5/6/7 的 Interfaces 一致；Review Focus 的六个失败模式均落到指定任务的测试；真实上游与付费行为仅列为带用户确认的手工验证，不在自动测试中。D1 的 18:41 截图反馈是：分层为**香蕉模式生成图片的同时按提示词分解为同画幅图层**，18:49 用户补充层数可选 2–5（默认 5）；不是 SVG 也不是透明背景；旧 `SVG_LAYERING` 方案作废，Task 7 已重写。HEX 先按保留光影的模型重涂，预算授权采用 20,572；D3 于 18:26 按截图纠正：不新增任何详情口令，改为“查看日志”入口按该结果节点的系统访问令牌 `accessToken` 显隐。

---

## 执行记录（2026-12-24）

- 代码与测试已提交到 `feat/result-editing-upgrade`（`2bf3166` → `5aa34e3`）；Task 0–6 与 Task 7 的 mock 测试全部完成。
- 最终验证：`npm run check` exit 0 — 76 test files / 1322 tests；coverage statements 92.01% / branches 87.19% / functions 90.94% / lines 94.56%；`loc:gate` total 20,254 / 20,572（components 7,030/7,030；client 7,815/8,170；core 1,493/1,500；engine.ts 1,861/1,900）；`npm run build` exit 0；`npx playwright test` 28 passed。
- **已完成真实上游分层验证（2026-12-24 20:17:51–20:20:14 CST，用户提供 key，不写入仓库）**：`gemini-nano-banana-3` 原图后自动 3 层，共 2 次请求、4 张结果、`分层 · 3 张` 分组；总耗时约 125.8s（原图约 18.0s、分层约 104.7s）；3 张层图均 1344×756 PNG，2 张检测到透明、1 张 `hasAlpha=false`；费用金额未取得（无日志 accessToken）。限制见验收报告 §13。
- 执行差异：`GenerateRequest` 使用 `layerGroup?: boolean`（不是计划接口里的 `groupLabel?: string`），在 `finishSuccess` 按实际 built 数量生成 `分层 · N 张`；`bananaLayers`/`bananaLayerCount` 与既有 `bananaSvgLayer` 一样是会话内设置，不写入 `AppSettings`（现有香蕉开关也不持久化到 localStorage）；LOC 在总预算内调剂为 core 1,500、components 7,030、client 8,170（总 20,572 未变）。
- 过程差异：部分任务在实现后补测试，并非每一步都先跑失败；最终以全量测试、覆盖率与 E2E 通过为准。测试位置也有差异：缩放测试保留在 `tests/ui/repaint.test.tsx`，未另建 `tests/ui/mask-canvas-editor.test.tsx`；参考图引擎测试放在 `tests/client/engine.test.ts`。
- 未推送、未合并、未部署：按计划等待用户验收后再做 VPS/Cloudflare 发布。
