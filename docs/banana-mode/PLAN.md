# 香蕉模式（Banana Mode）计划

> 状态：P0 探测已跑通并核实；P2a 已落地（原生 generateContent 生图 + 透明背景），浏览器 E2E 通过。
> P2b 已落地大部分：SVG 图层、透明棋盘格、品牌规范、局部重绘（原生蒙版）、4K 重绘动作。
> 仍缺：8K 尺寸（用户明确暂不做）、图层拆分查看器（API 无此能力）。
> 更新：2026-12-13

## 1. 目标

在现有生图工作台里增加一个「香蕉模式」：只面向 Gemini 图像模型（`gemini-nano-banana-*`），
并承载 Nano Banana 3 的新能力——透明 PNG、4K/8K 放大（按用户情报支持原生 8K，待探测核实）、SVG 图层、图层拆分、蒙版编辑、
十六进制颜色/字体约束。标准模式完全不受影响。

## 2. 关键前提

所有功能都依赖**节点怎么暴露 Gemini**。目前有三种可能通道，能力逐级递增：

| 通道 | 请求形态 | 能拿到的能力 |
| --- | --- | --- |
| A. OpenAI Images | `POST /v1/images/generations`（JSON） | 普通生图；`background` / `output_format` 可能被忽略 |
| B. OpenAI Chat | `POST /v1/chat/completions` + `modalities` | 生图；多图返回；参数透传取决于中转 |
| C. Gemini 原生 | `POST /v1beta/models/{model}:generateContent` | `imageConfig.background/task`、`imageMetadata.referenceType`、真 4K、SVG 图层 |

节点的模型页标注「端点 gemini, openai」，所以 C 有机会可用；但必须实测，不能假设。

## 3. 能力矩阵

| 功能 | 依赖 | 结论 | 不可用时的降级 |
| --- | --- | --- | --- |
| 香蕉模式 / 只选 Gemini 模型 | 纯前端 | ✅ 必做 | — |
| 透明 PNG | `imageConfig.background=TRANSPARENT` + `mimeType=IMAGE_PNG` | ✅ 原生通道实测可用（alpha=0） | 已接入：全能力层显示开关 |
| 4K / 8K 放大 | `imageConfig.task=UPSCALE`（带原图） | ❌ 该中转三种写法（2K/4K/加 referenceType）全 400 `invalid request parameters` | 已实现「4K 重绘」：原图当参考 + `imageSize=4K` 重出（实测 5440×3060），UI 如实标注不是无损放大 |
| SVG 图层 | `imageConfig.task=SVG_LAYERING` | ✅ 实测 200，66s，返回 1 份 SVG + 1 份 PNG（SVG 12MB，含内嵌位图图层） | 已接入输入卡「SVG 图层」开关（强制 1K，与透明互斥） |
| 图层拆分（背景/物体/文字） | 官方目前是**产品功能**，公开 schema 只有 UPSCALE / SVG_LAYERING | ❌ 大概率无 API | MVP 不做；不要用多次分割提示词硬凑 |
| 蒙版编辑 | 原生 `generateContent` 第二个 `inlineData` + `imageMetadata.referenceType="MASK"` | ✅ 实测 3 次（含反向蒙版）：白=可改、黑=保留；2048×2048 约 25s。OpenAI `/images/edits` 对 gemini 模型 500，不要走那条路 | 已做「局部重绘」：客户端把选区画成黑白蒙版 PNG，随原图发原生通道，结果直接用上游原图（无客户端贴图） |
| 十六进制色 / 字体 | 提示词层 | ✅ 必做 | — |

## 4. 方案

### 4.1 模式层（最小改动）

- `AppSettings` 增加 `mode?: "standard" | "banana"`（localStorage，随设置迁移）。
- 页头/输入卡顶部加分段开关「标准 / 香蕉」；香蕉模式用黄色强调，但不改全局主题。
- `useImageGeneration` 增加 `mode` 入参：只影响模型校验、参数拼装与结果标记，不复制一套生成管线。
- 历史记录写 `mode`；旧记录无此字段按 standard 处理。

### 4.2 模型白名单与能力分层

- `lib/banana/models.ts` 的 `isBananaImageModel()` / `pickBananaModelIds()` 按 `nano-banana`、`gemini*image`、`imagen*` 匹配并排除视频/音频/embedding。
- 香蕉模式的模型下拉 = 目录里匹配到的**全部 Gemini 图像模型**（Banana 2.x / 3、gemini-*-image、imagen 都可选，用来做普通生图与对比）。
- `bananaModelTier(id)` 把模型分两层：`full` 仅 `nano-banana-3`，`basic` 为其余；`BANANA_FEATURES`（透明 / 4K·8K / SVG 图层 / 蒙版）只在 full 上开放，basic 明确标注「仅 Nano Banana 3 支持」。
- 为空时给「节点没有 Gemini 模型 / 去探测」的空态，不静默回落到 gpt-image；香蕉模式下强制静图并禁用「对比」开关。
- 路由沿用现有「模型优先路由」，只允许路由到有该模型的节点。

### 4.3 请求适配（P2a 已实施）

没有走 `app/api/generate/route.ts` 分支，而是新增独立路由 `POST /api/banana/generate`（JSON + ndjson 心跳），
由 `hooks/useImageGeneration.ts` 的 `runBananaTask` 调用；标准模式管线完全不动。

- `lib/banana/native.ts`：`buildBananaPayload` / `parseBananaResponse` / `upstreamErrorDetail`，地址走 `${根}/v1beta/models/{model}:generateContent`。
- 客户端香蕉模式强制串行（`taskCount = 1`）：实测同一节点第一次成功、立刻第二次必 429「out of fast requests」。
- 透明：`imageConfig.background = "TRANSPARENT"`，与 `imageSize` 同下发；不透明时不下发 background。
- 8K 尚未下发（只支持 1K/2K/4K 三档），等确认 `imageSize` 枚举是否有 8K。
- 能力探测不缓存：结论直接按模型白名单分层（`bananaModelTier`），失败时返回契约错误码，不做静默降级。

### 4.4 结果与历史

- `GenerateResult` 已增加：`mode?`、`hasAlpha?`；透明检测走 `lib/image-alpha.ts`（png/webp 采样 alpha）。
- 结果卡：透明图铺棋盘格 + 「透明」角标；SVG 结果带「SVG」角标；香蕉模式全能力层多两个动作按钮（4K 重绘、局部重绘）。
- IndexedDB 容量：4K/多图层单条可达数十 MB。`lib/db.ts` 的 100 条上限对香蕉记录单独收紧（如 20 条），配额错误沿用现有「删最旧 20% 再试一次」。

### 4.5 UI

- 输入卡香蕉区：透明 / SVG 图层两个开关 + 「品牌规范」主色 hex、字体名（服务端只在 `#RRGGBB` 合法时拼进提示词前缀）。
- 局部重绘对话框 `components/RegionRepaintDialog.tsx`：涂抹（可调笔刷 1–20%，可撤销/清空）或拖框选区 → 指令 → `lib/mask-image.ts` 生成黑白蒙版（白=可改、黑=保留）→ `/api/banana/generate` 带 `mask` 发原生通道；重绘期间可关闭对话框，任务在后台继续。
- hex 输入做格式校验（`#RGB` / `#RRGGBB`），不合法就不拼进提示词。
- 结果卡「4K 重绘」动作：原图当参考 + `imageSize=4K` 重绘（原生 UPSCALE 任务实测被中转拒绝，暂不依赖），生成完成后用 `sourceResultId` 关联。
- 查看器新增图层侧栏：勾选显隐、单层下载；合成预览用 canvas 叠层。

## 5. 阶段

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P0（已完成） | 探测路由 + `/banana-probe` 页：模型列表 / 基础生图 / 透明 / chat / gemini 原生 | 五步各有明确结论；实测 ④ chat 出图、⑤ 原生 generateContent 出图、② images 512 原生拒 gemini |
| P1（已完成） | 模式开关、模型白名单、能力分层、空态、设置持久化 | 香蕉模式只出现 Gemini 模型；标准模式 tsc/lint 通过 |
| P2a（已完成） | 原生 generateContent 生图 + 透明背景 + 串行 + 历史入库 | 浏览器 E2E：1K 不透明 1024×1024 JPEG；1K 透明 1344×756 PNG（角点 alpha=0、中心 255） |
| P2b（已完成） | SVG 图层、透明棋盘格、品牌规范 | SVG 双 part 结果、透明 alpha、品牌前缀均已实现；8K 按用户要求暂不做；图层「拆分」上游无 API，改为查看器按根子元素显隐/单层另存 |
| P3（完成） | 局部重绘、4K 重绘动作、品牌规范 | 局部重绘走原生蒙版（左红右蓝 E2E：左 R=254 不变、右 G=255 变绿）；4K 重绘实测 5440×3060 |
| P2c（已修） | 历史容量：香蕉记录单独 20 条上限（`byModeCreated` 复合索引，游标只删主键不读 base64） | 复合索引查询改用数组区间 `IDBKeyRange.bound(["banana",0],["banana",MAX_SAFE_INTEGER])`（原来的 `only("banana")` 恒 0 条）；tsc/lint 通过 |
| P2d（已修） | SVG 图层侧栏（勾选显隐、逐层下载）、同一次调用的 2~N 份 part 归组展示（SVG 矢量 + 预览、模型自带的「分层图」都适用） | 重解析后先补 `data-svg-layer` 再匹配（原来隐藏/单层导出恒失效）；tsc/lint 通过 |

## 6. 验收（整体）

- 标准模式：现有生成、GIF、SVG、对比、历史、日志全部照旧（`npx tsc --noEmit` + 手工回归）。
- 香蕉模式：模型下拉无混杂；探测未通过的功能不可点，且文案说明原因。
- 透明：下载 PNG 的 alpha 通道确实存在（不是白底）。
- 4K：请求 4K 后实际像素 ≥ 3840 长边（实测 5440×3060），且 UI 显示实测值；8K 未做。
- SVG 图层：返回 SVG + PNG 两份结果，SVG 可下载（`extOf` 已映射 svg）。
- 历史：香蕉记录容量受控，配额失败有 toast 而不是静默丢图。

## 7. 风险

1. **中转只做「模型名映射」**：请求仍被转成普通 images 调用，`imageConfig` 被丢弃 → 透明/4K/SVG 全部落空。P0 的第 ⑤ 步就是判据。
2. **模型 id 漂移**：预览版随时改名；白名单用匹配器而不是硬编码，设置里允许手填。
3. **成本**：4K/多图层单次更贵；不做自动轮询，所有探测/放大都由用户点一次触发一次。
4. **平台限制**：Vercel 4.5MB 请求体、CF Workers 100s 截断；大图/蒙版先客户端压到 ≤2K 再传。
5. **假透明**：若中转忽略 `background`，绝不能前端抠白底冒充；宁可隐藏。

## 8. 开放问题

- `imageConfig.imageSize` 是否支持 8K？目前只下发 1K/2K/4K；原生 upscale（`task=UPSCALE`）在本节点 4k 档返回 429「out of fast requests」。
- 不传 `aspectRatio` 时模型自选尺寸（实测 1K → 1344×756），是否需要默认给一个画幅？
- 第 ⑤ 步若 404，节点是否还有别的 Gemini 路径（如 `/v1beta` 挂在别的域名）？
- 图层拆分是否只存在于 Gemini App / Flow，而不在 API？目前判断：API 只返回整份 SVG，没有拆层端点；查看器的「图层」是按根节点直接子元素（优先 `<g>`）做的近似分层，不是上游的真实图层语义。
- 蒙版语义（已确认）：白色 = 可改，黑色 = 保留（`ab` 反向蒙版对照：白左→左变绿，白右→右变绿）。

## 9. 2026-12-14 代码审查修复

- 本地错误统一包 `{ error: body }`，香蕉模式所有校验错误不再显示「未知错误」。
- 服务端按 `promptLength` 校验长度（图例/品牌前缀不占配额），拒绝 >8 张参考图。
- 4K 重绘/局部重绘按 `source.nodeId` 解析节点；两处历史写入失败改为 toast；加 `actionBusyRef` 防连点。
- 局部重绘按长边判档（>=3000 → 4K，>=1900 → 2K），写回真实尺寸。
- 历史记录恢复模式；主批次写 `mode/n/quality` 实际值；续轮询不再一律标香蕉。
- 香蕉模式「张数」禁用并统一显示 1 张；SVG 固定 1K 时质量选单禁用、状态行显示 1K。
- 流式生成响应客户端断开时中止上游并清理心跳；`request.signal` 解绑。
- 结果卡 4K/重绘按钮只对 Banana 3 的非 SVG 结果出现；SVG 侧栏按 `result` 依赖加载。
- 按用户要求不处理 Vercel 两项（请求体 4.5MB、maxDuration 60s），本版部署 Cloudflare。
