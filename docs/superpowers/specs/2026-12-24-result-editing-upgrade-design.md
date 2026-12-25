# 结果编辑与结果卡升级设计（2026-12-24 反馈）

> **2026-12-25 更新：** 本文中按源结果模型 / 源节点 gate 编辑入口的规则已被 [跨模型香蕉编辑与智能点选](../plans/2026-12-25-cross-model-banana-smart-select.md) 取代。现在源图只提供图片，编辑使用操作面板中显式选择的 full-tier 香蕉节点/模型；SVG 仍禁用。其余结果编辑与层组设计继续有效。

- 状态：**已实现（2026-12-24，分支 `feat/result-editing-upgrade`）；自动验证与真实上游 3 层实测见 [验收报告](../../reports/acceptance-2026-12-15.md) §13（透明检测仅 2/3，限制见该节）。**
- 来源：2026-12-24 用户反馈（局部重绘缩放、4K 二次确认、参考图重绘、香蕉模式生成时分层、精确 HEX 换色、结果卡操作栏重设计、Gemini Key 能力门槛、查看日志入口的口令门控）。
- 相关计划：[2026-12-24 结果编辑与操作栏升级实现计划](../plans/2026-12-24-result-editing-upgrade.md)。

## 1. 已核实现状

- `components/results/ResultCard.tsx` 在图片右上角并列 5 个图标按钮：局部重绘、4K 重绘、查看日志、移除、下载；图标只有 tooltip，没有可见文字。左下角始终显示 `节点 · 模型 · 分辨率`。
- `components/overlays/RegionRepaintDialog.tsx` 是固定适配窗口大小的图片 + 蒙版画布，没有缩放；来源类型固定为 `ClientResult`，只能从结果卡进入。
- `ResultPanel.onUpscale` 点击一次就调用 `engine.upscale(id)`，没有确认；4K 重绘会再次调用模型，用户反馈单次约 6 积分。
- `canBananaAction(result)` 只检查 `bananaModelTier(model) === 'full'` 与 MIME，不检查节点是否存在 API Key；当前也没有按 `apiKey` 对入口进行门控。
- `components/input/BananaOptions.tsx` 的「SVG 图层」只在生成前可开，走 `imageConfig.task = SVG_LAYERING`；`ImageViewer` 收到 SVG 结果后才能在「SVG 图层」面板里显隐、导出。E2E 只覆盖 mock 上游，真实上游未验证；对已生成普通位图的一键拆层不存在。
- 当前 `npm run loc:gate` 为 19,553 / 19,555；`lib/client/engine.ts` 为 1,775 / 1,775。新增功能必须先获准调整 LOC 预算。

## 2. 目标与原则

1. 结果卡上的常规入口收敛为一个明确、可发现的操作面板；花费积分和不可撤销的动作不可单击直接执行。
2. 无可用 Gemini 图像能力的节点不显示会失败的重绘类入口。
3. `查看日志` 入口只在对应节点配置了非空的系统访问令牌（`ApiProfile.accessToken`）时显示；没有令牌就不显示。左下角模型信息不隐藏。
4. 重绘与换色共享同一套可靠的蒙版编辑器，支持缩放查看，蒙版坐标不受缩放影响。
5. 参考图可以直接进入局部重绘；结果仍只存浏览器 IndexedDB，不新增服务端存储/接口。
6. 所有自动测试只使用 mock 上游；真实付费调用必须单独确认。

## 3. 交互设计

### 3.1 结果卡操作面板

- 删除右上角的五个并排图标，只保留一个带省略号的「图片操作」按钮；桌面端 hover/focus 显示，触屏常驻，弹层打开时也显示。按钮放在图片右上角半透明圆形底上，避免遮挡画面。
- 点击打开基于现有 `Modal` 的底部/居中操作面板，使用带图标和文字的整行按钮，不再猜图标含义。行有明确标题与副说明（费用、限制）。
- 分组与行文案：
  - 「编辑」：`局部重绘…`、`指定色值换色…`、`4K 重绘`（副说明 `重新生成 · 约 6 积分`）；均只在 `resultEditGate === 'ready'` 时出现。
  - 「这张图」：`下载` / `保存到相册`（随 `appMode`）、`查看日志`（仅该结果节点配置了系统访问令牌时出现）。
  - 「危险」：与上面分隔，红色 `移除图片`；点后在同一弹层内二次确认，不立即删除。
- 面板内所有可点击行是原生 `<button type="button">`，支持 Tab/Enter/Esc，关闭后焦点回到「图片操作」。在菜单中任何操作都不能触发卡片预览。
- `canBananaAction` 的 model/MIME 判断保留，但增加可用性门槛（见 §4.1）。不可用的编辑入口直接不渲染；在「编辑」区位置显示一行不可点的原因：`需要该节点配置 Gemini 图像 Key`，不显示 Key 内容。
- 不再在结果卡中直接暴露 5 个回调按钮；`ResultGrid` / `ResultPanel` 继续通过 actions 传回调。

### 3.2 4K 二次确认

在操作面板内点 `4K 重绘` 后，内容切换为确认态（避免叠两个 Modal）：

- 标题：`确认 4K 重绘？`
- 正文：`会再次调用 Nano Banana 3，大约花费 6 积分（以你的渠道实际计费为准）。4K 重绘会重新生成一张图，无法撤销。`
- 按钮：`取消`、`确认 4K 重绘`。初始焦点在「取消」，Esc 返回操作面板或关闭。
- 只有点确认才调用 `onUpscale`；执行期间禁用确认与关闭后的重复触发，保证双击不会发起两次付费调用；确认后关闭面板。失败只 toast，不丢原图。
- 不提供「不再提示」。

### 3.3 查看日志入口按系统访问令牌显隐

- 用户 2026-12-24 18:26 截图澄清：“详情/具体信息的标志”指的是红框里的回执图标“查看日志”，不是左下角的 `节点 · 模型 · 分辨率`；之前 §3.3 的本地详情口令设计作废，模型信息照常显示。
- “安全口令”对应项目已有的节点“系统访问令牌” `ApiProfile.accessToken`（中转站 安全与访问 → 访问令牌），不是生图 API Key；不新增账号或本地口令系统。
- 结果对应节点（`result.nodeId`，无 `nodeId` 时用 activeId）的 `accessToken.trim()` 为空或节点已不存在：`ResultCard` 的操作面板没有“查看日志”行，`ImageViewer` 顶栏也没有查看日志按钮。配置了非空 accessToken 才显示；点击后走现有 `RelayLogDialog` 与 `openRelayLog`。
- 不从 active 节点借用 token：result 有 nodeId 但该节点缺失/无 token 时就不显示，保持和现有日志定位口径一致。切节点或修改 token 后，入口即时更新。
- 不新增口令输入弹窗、localStorage 或 `detailsUnlocked` state；不改左下角来源信息、不改 ImageViewer 的来源串展示。

### 3.4 可缩放蒙版编辑器

- 从 `RegionRepaintDialog` 抽出 `MaskCanvasEditor`，由「局部重绘」与「指定色值换色」共用；画笔、矩形、撤销、清空、笔刷大小和提交仍由各自对话框管理。
- 编辑器工具栏：`缩小`、当前比例、`放大`、`适应窗口`、`移动视图`。默认 100%（适应窗口），范围 50%–400%，每次 ±25%。放大后容器可滚动；「移动视图」开启或按住空格拖动只滚动，不落笔；触屏可在缩放后双指/滚动查看。
- 鼠标滚轮可滚动；`Ctrl/⌘ + 滚轮` 以光标位置缩放，缩放不改变已画蒙版。指针坐标仍转换成相对原图的 0..1；笔刷仍按原图百分比，因此放大后笔刷在屏幕上的尺寸同比变大，便于精修。
- 缩放仅影响视图，不改变 `MaskDraft.width/height`、形状归一化坐标及提交的 2048 蒙版。关闭重开恢复 100% 且草稿从空开始。

### 3.5 参考图局部重绘

- 入口：参考图条在已有参考图时显示一个带文字的 `局部重绘…` 次入口；打开后列出当前参考图缩略图，也可当场选择新文件。它不往每张缩略图上再加一排图标。
- 能力门槛：当前可用模型必须是 Nano Banana 3 full tier，当前节点必须有非空 API Key；不允许时入口隐藏，并给出一句原因。
- 新增 `engine.repaintReference(reference, mask, instruction, note?)`：使用当前激活节点与当前 full-tier 模型，将参考图作为 source 图 + 蒙版，走与结果图局部重绘相同的 banana `/api/generate` 流；不能伪造 `ClientResult` 或借用结果记录的 node。
- 上传的参考图只在内存/IndexedDB 走既有参考图路径；不新增服务端上传。成功后新图进结果区并写既有历史；原参考图不修改。输入图不持久化为历史参考图字节（沿用现状）。
- 重绘提交仍沿用「有蒙版且有非空指令」才可用；取消/关窗不删除已有结果。

### 3.6 指定 HEX 色值换色

- 结果卡操作面板增加 `指定色值换色…`，只对 `resultEditGate === 'ready'` 显示。打开复用 `MaskCanvasEditor` 的对话：涂抹/框选对象，输入 `#RRGGBB`，旁有同色色块。
- HEX 输入 trim 后必须完整匹配 `^#[0-9a-fA-F]{6}$`；不匹配则禁用提交并显示 `请输入 #RRGGBB，例如 #BB800C`。合法值统一转为大写。
- 可选「对象是什么」输入（如：标题、花盆）；不填时使用 `蒙版选中的对象`。提交生成固定的精确色值指令，颜色 token 原样包含规范值，例如 `将蒙版选中的对象重新上色为 #BB800C；严格使用该十六进制色值，保留原有光影、材质、形状与背景，只修改蒙版内区域。`
- 该动作复用 `engine.repaint(resultId, mask, instruction, note)`，不新增模型通道/API。新图进入结果区，原图保留；成功/失败都写既有历史规则。
- 提交按钮旁提醒 `会再次调用模型并产生费用`，但不把 4K 的 6 积分文案套用到这个动作。
- 真实结果无法承诺每个像素都是对应 HEX（明暗、反光会改变像素值）。本计划承诺：将输入值规范化并无改写地传入指令、校验 UI 输入、保留原图；不承诺模型输出像素级等于目标色。若需像素级一致，另案做本地像素操作。

### 3.7 香蕉模式生成时分层（按 2026-12-24 18:41 截图明确）

- 依据：用户发来的 Google DeepMind 截图说 Nano Banana 3 能“单独选取物体、将场景拆分为图层，并生成透明背景”；另一张截图展示把一张静态图用提示词 `Decompose this photograph into exactly 5 full-frame layers...` 分解成多张同画幅的层图。
- 结论：这不是另一个 `imageConfig.task` 字段，也不是现有「SVG 图层」或「透明背景」开关。它走普通 Nano Banana 3 生图请求，用提示词让模型一次返回多张同画幅的图层。
- 现有基础：`engine.finishSuccess` 已经会把同一次响应的多张图（>1 part）全部展示，共享 `groupKey`，并暂用 `同批输出 · 可能是分层图` 的兜底标题；但还没有生成时开关、分层提示词、自动触发与正式分组名。
- 交互：在香蕉模式的 full tier 选项里加 `生成时分层` 开关（默认关）及 `层数` 选择器，可选 **2 / 3 / 4 / 5 层，默认 5**（用户 18:49 要求可选，不固定 5）。开关打开后层数生效；关闭时禁用层数选择。打开时关闭 `透明背景` 和 `SVG 图层`，后两者与它互斥。开关旁写明 `生成后会再调用一次 Nano Banana 3，额外计费`。
- 触发：点生成后先正常生成原图；成功且开关为开时，同一流程自动拿原图作参考图、用分层提示词再调用一次，用户不需要再点。失败保留原图，不把原图丢掉。
- 分层请求：`mode:'banana'`、同一个 source 模型、同一源节点、`size`=原图 size、`quality`=原图 quality（无则 1k）、`n:1`、`references:[原图]`、`primaryRefLabel:1`、`prompt` 为 `buildLayerDecomposePrompt(N)`（N 为 2–5 的已选值；要求 `exactly N full-frame layers` 并 `Output N images`，每张同一画幅/位置、其余区域透明、保留颜色文字光影、遮挡处合理补全、不改内容），`banana.transparent:true`、`svgLayer:false`。这里的透明只是层图的 alpha 通道，不是「透明背景」选项。
- 输出：该响应可能含多张 `inlineData`，每张成为一个 `ClientResult`，共享 `groupKey` 和 `groupLabel='分层 · {实际张数} 张'`（请求 5 张通常显示 `分层 · 5 张`；请求 3 张则 `分层 · 3 张`）；原图单独保留。若实际张数与所选 N 不同，按实际数量作 label 并给普通 toast，不编造缺失层；若只返回 1 张，原图仍在，提示分层未得到多层。
- 另在结果操作面板保留 `对这张图分层…`（仅 `resultEditGate==='ready'` 的栅格图），复用同一 `layerResult` 调用；先确认“会再调用模型并产生费用”。
- 真实上游验证：按用户截图的方向，先发 1 次有原图的分层请求核实多图像/响应数量/MIME/透明度/耗时；不把未知参数写成成功证据。若模型只回 1 张或不遵循提示词，如实汇报并保留原始证据，不伪装完成。

## 4. 逻辑与数据规则

### 4.1 `resultEditGate`

在 `lib/core/result-edit.ts` 实现纯函数，按以下顺序返回：
1. `unsupported-format`：MIME 为 `image/svg+xml`（或 `canBananaAction` 不允许的格式）；
2. `unsupported-model`：`bananaModelTier(model) !== 'full'`；
3. `missing-node`：结果记录的 `nodeId` 找不到对应节点（旧结果没有 `nodeId` 时使用 activeId）；
4. `needs-gemini-key`：对应节点的 `apiKey.trim()` 为空；
5. 否则 `ready`。

输入为 `{model, mime, nodeId?, activeId, nodes: {id, hasKey}[]}`；helper 不读 store。UI 只负责把 `profiles` 映射成 hasKey；engine 的已存在校验仍是最终防线。

### 4.2 日志入口可用性

`lib/core/result-edit.ts` 另导出纯函数：
- `export type RelayLogAccessInput = { nodeId?: string; activeId: string; nodes: ReadonlyArray<{ id: string; hasAccessToken: boolean }> };`
- `export function hasRelayLogAccess(input: RelayLogAccessInput): boolean` — `nodeId` 存在时只查它，不用 activeId 兜底；节点存在且 `hasAccessToken` 才为 true。

`ResultPanel` 用 `profiles.map(p => ({id:p.id, hasAccessToken: Boolean(p.accessToken?.trim())}))` 生成 `showLogFor`，再传给 `ResultGrid` / `ImageViewer`；不在 UI 层重新定义规则。没有令牌时 `onShowLog` 为 undefined，不渲染行/按钮。
### 4.3 数据与安全边界

- 不新增 API 路由、不新增服务端状态、不新增生产依赖。
- 参考图作为 source 的请求只带既有 `/api/generate` multipart 的 source/mask；API Key 仍按现有方式通过请求头发送，不写快照、日志、历史。
- 日志入口只由既有 `accessToken` 决定；不向 DOM 展示令牌，不把它写进日志/快照，沿用现有服务器路由。
- 自动测试不得调用真实模型；费用确认测试只断言回调次数。

## 5. LOC 预算（已获用户授权）

当前 LOC 已满（total 19,553 / 19,555，`engine.ts` 1,775 / 1,775）。用户 2026-12-24 18:09 授权“你看着来，肯定要把功能实现”。采用新上限：
- total 20,572；components 7,000（+520）；client 8,200（+497）；单文件 1,900（+125）；其余模块不改。
- 该数字是估算上限，不是目标。若超出，先向用户说明，不以删测试、压行或删功能过门禁。
- 执行结果（2026-12-24）：total 20,254 / 20,572；components 7,030 / 7,030；client 7,815 / 8,170；core 1,493 / 1,500；单文件最大 `lib/client/engine.ts` 1,861 / 1,900。为容纳 `lib/core/result-edit.ts` 与分层 UI，在 total 20,572 与单文件 1,900 不变的前提下，core 1,456→1,500、components 7,000→7,030、client 8,200→8,170。

## 6. 用户评审结果（2026-12-24 18:09；D3 于 18:26 纠正）

- **D1 已明确 — 生成时分层**：用户 18:41 的 DeepMind 截图确认 Nano Banana 3 可“将场景拆分为图层”；第三张截图是 `Decompose this photograph into exactly 5 full-frame layers` 提示词输出多张同画幅层图；18:49 用户补充层数可选，**2–5 层，默认 5**。不是 SVG 图层，不是透明背景开关；按普通提示词多图输出实现，详见 §3.7。
- **D2 已确认 — HEX 换色**：能像素级一致就追求一致；不能则保留光影的模型重涂。接受上文的 AI 重涂方案。精确色值原样进入指令，但生成结果不做逐像素保证；实测若恰好一致无需特殊处理。
- **D3 已澄清 — 查看日志入口**：用户截图纠正，“这个详情”指红框里的回执图标即 `查看日志` 功能，不是左下角来源串。项目没有独立的“安全口令”概念；与日志最相关的密钥是节点设置里的 `accessToken`（系统访问令牌，日志接口用，不是生图 API Key）。按它门控：节点有非空 token 才显示查看日志入口，没有就隐藏，不新增本地口令系统。
- **D4 已确认 — 预算与顺序**：用户授权由我决定。按新上限执行，顺序为“结果卡/确认 → 缩放/参考图/HEX → 分层”。

## 7. 实现与验证记录（2026-12-24）

- 已完成 8 个任务并提交到 `feat/result-editing-upgrade`；最终 `npm run check` exit 0（76 test files / 1322 tests；All files statements 92.01% / branches 87.19% / functions 90.94% / lines 94.56%；loc:gate 通过），`npm run build` exit 0，`npx playwright test` 28 passed。
- 实现差异：分层请求的客户端标记用 `GenerateRequest.layerGroup?: boolean`，`finishSuccess` 按实际张数计算 `分层 · N 张`（没有单独传入 `groupLabel` 字符串）；`bananaLayers`/`bananaLayerCount` 与既有 `bananaSvgLayer` 一样为会话内设置，不写入 `AppSettings` localStorage（既有香蕉开关也不持久化）。
- Task 7 Step 4 真实上游分层验证已完成（2026-12-24 20:17:51–20:20:14 CST，用户提供 key，不写入仓库）：`gemini-nano-banana-3` 原图后自动 3 层，共 2 次请求、4 张结果、`分层 · 3 张` 分组；总耗时约 125.8s（原图约 18.0s、分层约 104.7s）。3 张层图均为 1344×756 PNG，其中 2 张检测到透明、1 张未检测到透明；费用金额未取得（无日志 accessToken）。
- 实测显示 alpha 并非 3/3 完整且结果依赖上游提示词遵循；未实测其他层数/画质/手动分层真实调用。详见验收报告 §13。
- 未推送、未合并、未部署；等待用户验收。
