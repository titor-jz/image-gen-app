# GPT 模式、香蕉模式与节点类型设计

**日期：** 2026-12-25
**状态：** 设计已定，实施计划待评审；**尚未实现、未上线**。
**基线：** `feat/result-editing-upgrade` @ `f535790`。

## 1. 背景与问题

- 取消自动路由后，模型目录已按当前节点过滤，但「标准」模式仍把当前节点的所有模型都当成可选，导致 Gemini / Nano Banana / Imagen 图像模型出现在标准模式里。
- GIF / SVG 能力只属于部分 GPT 图像模型。当前界面在标准模式下无条件显示「格式」下拉，模型过滤为空时还会回退到未过滤列表，因此香蕉节点也能选 GIF / SVG 或进入服务端拒绝的请求。
- 节点配置只有名称、URL、Key 等字段，没有类型；「新建节点」无法表达这是 GPT 节点还是香蕉节点，列表和删除文案也没有区分。
- 结果卡「图片操作」中，只有部分操作行和确认框零散地写了积分/额外费用；没有统一说明这些编辑实际调用的是香蕉模型，而且硬编码的「约 6 积分」不符合按渠道计费的事实。

## 2. 目标

1. 界面把「标准」称为「GPT」；GPT 模式只能选择 GPT 图像模型，香蕉模式只能选择香蕉系图像模型。
2. GIF / SVG 只在 GPT 模式下、且当前节点的 GPT 模型中至少有一个支持该格式时才显示为可选；香蕉模式只允许静图。选择和生成请求都不能落到错误模型或错误格式。
3. 设置把节点显式分为「GPT 节点」和「香蕉节点」，有各自的添加入口、类型标记、编辑与删除文案；模式与节点类型不会产生可提交的错配。
4. 「图片操作」统一说明：付费编辑会调用所选香蕉模型并额外收费；费用文案使用实际选中的节点 · 模型，不承诺固定积分。
5. 保持旧数据和历史记录可读；模型族与格式规则同时在客户端和服务端执行。

## 3. 非目标

- 不修改历史记录、IndexedDB、`/api/generate` 的 `mode` 持久值和 schema：内部仍是 `"standard" | "banana"`。只改用户可见文案。
- 不改变结果编辑功能的可用性：普通栅格结果仍可显式选择 full-tier 香蕉目标做局部重绘、换色、分层、4K 重绘。这里只补充调用对象与收费说明。
- 不新增依赖、不新增服务端存储、不接入真实付费上游验证、不放宽 LOC 预算。
- 不自动把模型请求路由到目录之外或不兼容的节点，也不跨模式沿用旧模型。节点切换仍是显式操作；但显式点击切换模式时若当前节点不兼容，会按配置顺序自动选中第一个兼容节点（2026-12-25 用户追加决策；无兼容节点则清空）。

## 4. 术语与兼容性

| 内部值 | 模式按钮 | 状态/文案 | 模型族 | 可用格式 |
| --- | --- | --- | --- | --- |
| `standard` | `GPT` | `GPT 模式` | `isGptImageModel(id)` | 静图；`gif` / `svg` 需模型支持 |
| `banana` | `香蕉` | `香蕉模式` | `isBananaImageModel(id)` | 仅静图 |

- 模式标签由 `MODE_OPTIONS` 和 `modeLabel(mode)` 提供，不再在组件里硬编码。`modeLabel("standard") === "GPT 模式"`，`modeLabel("banana") === "香蕉模式"`。
- 节点类型 `NodeKind = "gpt" | "banana"`；用户可见标签固定为 `GPT 节点`、`香蕉节点`，旧数据缺失时为 `未分类节点`。
- `GPT 模型` 判定：先取模型 id 的最后一段（例如 `openai/gpt-image-2.7` 取 `gpt-image-2.7`），忽略大小写，使用 `/^(?:gpt-image|chatgpt-image)(?:$|[-_.])/`。因此 `gpt-image-2`、`gpt-image-2.6-flare`、`chatgpt-image-latest` 属于 GPT；`gemini-3-pro-image-preview`、`nano-banana-3`、`imagen-4`、`dall-e-3`、未知模型不属于 GPT。
- 香蕉判定继续使用现有 `isBananaImageModel`（Gemini image、nano-banana/banana、Imagen，排除 embedding/veo/tts/audio/live 等）。两个家族不重叠；都不匹配的模型在两个模式里都不可选。

## 5. 模型与格式规则

`lib/core/rules.ts` 新增/导出：

```ts
export type NodeKind = "gpt" | "banana";
export function isGptImageModel(id: string): boolean;
export function supportsOutputFormat(id: string, format: OutputFormat): boolean;
export function modeLabel(mode: GenerateMode): string;
export function modeForNodeKind(kind: NodeKind): GenerateMode;
export function nodeKindForMode(mode: GenerateMode): NodeKind;
```

`supportsOutputFormat(id, "static") === true`；`"gif"` 复用 `supportsAnimation`；`"svg"` 复用 `supportsSvg`。`modeForNodeKind("gpt") === "standard"`，`modeForNodeKind("banana") === "banana"`；反向映射一一对应。

### 5.1 客户端可选项

- `selectableModelsFor(models, mode, outputFormat)` 先按模式保留模型族，再按 `supportsOutputFormat` 保留格式；**过滤为空就返回空数组**，不再回退到未过滤列表。
- `selectableModelsFor(models, "standard", "static")` 只返回 GPT 模型；`selectableModelsFor([gpt-image-2], "standard", "gif")` 必须为 `[]`。
- `selectableModelsFor(models, "banana", "static")` 只返回香蕉模型；`banana` 调用 `gif/svg` 也返回 `[]`。
- `selectableModelsB(models, modelsB, isCrossNode, outputFormat)` 只返回 GPT 模型（对比只在 GPT 模式开启），再按格式支持过滤；**不再回退到 source**。B 节点的香蕉模型永远不能进入对比选项。
- 新增 `selectableOutputFormats(models, mode): OutputFormat[]`：`banana` 恒为 `["static"]`；`standard` 至少返回 `["static"]`，当 `models` 中至少一个 GPT 模型支持动画时追加 `"gif"`，至少一个支持 SVG 时追加 `"svg"`。返回顺序与 `OUTPUT_FORMATS` 一致。
- `reconcileSelectedModel(catalog, selected, loading, mode, outputFormat = "static")`：加载中保留旧选择；加载完成先按模式家族和输出格式过滤 `catalog`；当前选择仍在候选中则保留；否则 `banana` 优先第一个 full-tier 香蕉模型，其余取第一个候选；没有候选返回 `""`。不保留不属于候选的旧模型。

### 5.2 UI 联动

1. `GenerateOptions` 根据 `selectableOutputFormats(models, mode)` 生成格式下拉选项。当前 `outputFormat` 不在可用集合时，先通过 effect 调 `onOutputFormatChange("static")`；然后才做模型纠正。
2. 模型可选项始终来自 `selectableModelsFor`。只要不是加载中且当前模型不在可选项中，就调用 `pickFallbackModel(selectable, mode)`；**GPT/static 也不例外**。如果没有候选，不调用 `onModelChange`。
3. 加载中且没有可选项仍显示「模型加载中…」。加载完成且没有可选项：香蕉模式显示「无 Gemini 图像模型」；GPT 模式显示「无可用 GPT 模型」。
4. 香蕉模式的格式行保持隐藏；切到香蕉时把非静图格式重置为静图（现有 `chooseMode` 保留）。GPT 模式标题/提示写「仅 GPT 图像模型」。
5. 对比模式 B：B 线路只显示 `profileMatchesMode(profile, mode)` 的节点；`bModelValue = 当前 B 模型若在 B 可选项内则保留，否则第一项，否则空`。在对比开启时用 effect 把这个派生值写回 `onModelBChange`，包括空字符串，保证界面与请求状态一致。
6. `StudioPage` 的纠正 effect 读取 `profiles`、`outputFormat`，使用 `catalogForActiveMode` 和带格式的 `reconcileSelectedModel`；依赖包含格式与模式。其他展示/请求调用点同样传入实际 `outputFormat`。
7. `ComposerPanel.handleGenerate` 使用当前模式的兼容节点与该节点目录重新计算 `effective`；`effective` 为空、模型不属于模式家族或格式不支持时不调用引擎。对比开启时还要求 B 节点与 B 模型是兼容 GPT 节点/模型且支持当前格式，否则 toast 并中止。

### 5.3 服务端兜底

`validateGenerateRules` 在「模型非空」校验之后、格式能力校验之前增加：

- `mode === "standard" && !isGptImageModel(meta.model)` → `ApiError("REQ_BAD_FORMAT", "GPT 模式仅支持 GPT 图像模型")`。
- `mode === "banana" && !isBananaImageModel(meta.model)` → `ApiError("REQ_BAD_FORMAT", "香蕉模式仅支持香蕉系图像模型")`。
- 沿用现有香蕉非静图、GIF/SVG 能力不支持返回 `REQ_BAD_FORMAT` 的错误；不新增错误 code。界面限制不能替代这里。

## 6. 节点类型、设置与模式

### 6.1 存储

- `ApiProfile` 增加可选 `kind?: NodeKind`；zod `apiProfileSchema` 增加 `kind: z.enum(["gpt", "banana"]).optional()`。旧 JSON 缺少该字段仍然可读，不按名称/URL/Key 猜类型。
- `NodeDraft` 增加 `kind: NodeKind | ""`；`EMPTY_NODE_DRAFT.kind === ""`。`nodeDraftFromProfile` 拷贝 `profile.kind ?? ""`；`nodeDraftDirty` 比较类型；`profileFromNodeDraft` 在 `draft.kind` 非空时写入 `kind`。
- 新建入口必须带类型；未分类旧节点在编辑页须先选择类型才能保存。新增节点保存时始终有 `kind`。

### 6.2 设置界面

- 设置顶部分类标签在同一行排三个：`GPT生图节点`、`香蕉生图节点`、`提示词优化`（2026-12-25 用户追加，取代单个「生图节点」标签）。打开时默认落在当前 active 节点对应类型的节点页；香蕉 typed active 进 `香蕉生图节点`，GPT typed active 或旧未分类 active 进 `GPT生图节点`。切换节点页时若原选中项不适用，则优先选 active 兼容节点，否则选该页首个节点。
- `GPT生图节点`页只列 `kind: "gpt"` 与未分类旧节点，仅显示 `添加 GPT 节点`；`香蕉生图节点`页只列 `kind: "banana"` 与未分类旧节点，仅显示 `添加香蕉节点`。旧未分类节点两页都可见并保留「未分类节点」标记，保存前仍须显式选类型。两个添加入口分别以 `kind: "gpt"` / `"banana"` 初始化新草稿。
- 两页各自的左栏空态：`尚未配置 GPT生图节点，点「添加 GPT 节点」添加。` / `尚未配置香蕉生图节点，点「添加香蕉节点」添加。` 节点列表每项显示名称 + 类型标记（`GPT 节点` / `香蕉节点` / `未分类节点`）以及现有「使用中/已启用」。
- `NodeForm` 的「节点类型」选择器只在旧未分类节点（含未分类 ghost）显示（选项 `GPT 节点`、`香蕉节点`，未分类时占位 `未分类（请选择）`）；已分类节点及新建节点的类型由所在标签决定，不再重复显示。旧未分类节点在保存前仍须选类型，没有类型时保存按钮禁用，Enter 提交也不产生节点。标题带类型，例如 `新建 GPT 节点（未保存）` / `编辑香蕉节点`。
- `NodeForm` 删除按钮对已分类节点分别文案 `删除 GPT 节点` / `删除香蕉节点`，二次确认文案 `确认删除 GPT 节点？` / `确认删除香蕉节点？`；未分类旧节点保留 `删除节点` / `确认删除？`。删除仍保持两次点击确认与 3 秒复位。

### 6.3 模式匹配与状态规则

`lib/client/routing.ts` 提供：

```ts
export function profileMatchesMode(profile: ApiProfile, mode: GenerateMode): boolean;
export function resolveActiveProfileForMode(profiles: ApiProfile[], activeId: string, mode: GenerateMode): ApiProfile | null;
export function catalogForActiveMode(catalog: ModelCatalogEntry[], profiles: ApiProfile[], activeId: string, mode: GenerateMode): ModelCatalogEntry[];
```

- `profileMatchesMode`：`kind` 缺失（旧未分类）时两种模式都兼容；有类型时必须等于 `nodeKindForMode(mode)`。
- `resolveActiveProfileForMode` 只返回兼容的当前节点；不兼容返回 `null`。`catalogForActiveMode` 在返回 `null` 时返回 `[]`，否则返回 `catalogForNode(catalog, activeId)`。所有生成相关读取（Composer、StudioPage、StudioStatus、StudioOverlays）改用它，不能用原始 `activeId` 绕过。
- `setActiveId(id)` 成功切换到带类型的节点后，将设置模式同步到 `modeForNodeKind(profile.kind)`；切换未分类节点不改变模式。存储失败时保持原状态，不切换模式。
- `saveProfile(profile)` 保存后若该节点是当前节点且有类型，同步模式；`deleteProfile` 选定接任节点后按它的类型同步模式。
- 用户点击 GPT/香蕉模式按钮时调用 `setMode`：先应用模式；若当前节点与新模式的 `profileMatchesMode` 不兼容（含 `activeId` 为空或已不存在），按 `profiles` 配置顺序找到第一个兼容节点并调用 `setActiveId(first.id)`；旧未分类节点算兼容。没有兼容节点才调用 `setActiveId("")`。用户点击已处于当前模式的按钮不触发自动选择；自动选择只发生在显式的模式切换一次，不会按模型目录或名称暗中切换。
- `NodeSwitcher` 读取当前模式，只列兼容节点（未分类旧节点两者都列）。若没有可列节点，禁用并显示 `没有 GPT 节点，请去设置添加` / `没有香蕉节点，请去设置添加`；若有但当前 active 不兼容，值为空并显示 `选择 GPT 节点` / `选择香蕉节点`。
- 其他路径（历史恢复、存储事件）可能留下与模式不兼容的 activeId：界面视为未选择，`catalogForActiveMode`、模型标题与生成守卫必须继续保证不可用，不回退到旧模型。
- 旧未分类节点在用户指定类型前仍可在两种模式下临时使用，但模型族/格式过滤始终生效；这避免升级后已有 Key 立刻失效。

## 7. 图片操作收费说明

仅在存在图片编辑入口时，在「图片操作」面板顶部（模型选择器上方）显示固定说明：

> 以下图片编辑会调用所选香蕉模型并产生额外费用，以你的渠道实际计费为准；下载和移除图片不收费。

- 操作行提示：局部重绘 = `涂抹要改的区域 · 调用香蕉模型，额外计费`；指定色值换色 = `涂抹对象 · 输入 HEX 色值 · 额外计费`；分层 = `拆成 2–5 张同画幅图层 · 额外计费`；4K 重绘 = `重新生成 · 调用香蕉模型，额外计费`。
- 4K 重绘确认文案以实际目标开头：`会再次调用香蕉模型（{节点 · 模型}）并产生额外费用，以你的渠道实际计费为准。4K 重绘会重新生成一张图，无法撤销。` 没有目标时用 `所选香蕉模型` 占位，不再硬写 `Nano Banana 3` / `约 6 积分`。
- 分层确认文案同样用 `所选香蕉模型（{节点 · 模型}）`，说明会产生额外费用，保留原图说明与层数选择。
- 「局部重绘」「指定色值换色」对话框的模型行与底部提示统一为香蕉模型 + 额外费用（`本次调用会产生额外费用，以你的渠道实际计费为准`）；不新增任何付费校验或固定价格。

## 8. 验收

- 单元测试证明：GPT 模式只允许 GPT 模型且不支持格式不 fallback；香蕉模式只允许香蕉、仅静图；服务端拒绝跨家族直调。
- UI 测试证明：模式按钮/状态显示 GPT/香蕉；GPT 节点只列 GPT 模型；GIF/SVG 在无支持的 GPT 模型时消失并复位；节点添加/类型标记/编辑/删除文案按类型；模式与节点错配不能生成。
- 收费说明在图片操作与确认/编辑对话框可见，并使用当前选择的目标标签。
- `npm run check`、`npm run build`、全部 Playwright E2E 通过；不改 `tools/loc.mjs` 的预算和总预算。
- 上线后记录 VPS Build ID、Worker Version ID 与可回滚版本（部署前没有具体 ID，不在计划里编造）。
