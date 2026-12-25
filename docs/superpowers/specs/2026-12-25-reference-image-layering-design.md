# 上传参考图分层设计

**日期：** 2026-12-25
**来源：** 用户反馈「不能对上传的图片进行分层，只能对已生成的图片进行分层」。方案已获确认；并明确香蕉专属参数区不要加深色底。

## 1. 目标

- 用户在香蕉模式 full-tier 下，可以直接对已上传的参考图做 2–5 层分层，不必先生成一张结果再分层。
- 上传原图保留在参考图条；分层结果进入输出图库并按实际张数分组为 `分层 · N 张`。
- 沿用现有分层提示词、透明静图 banana 请求、源节点必填和额外费用提示；不新增绑定目标选择器的分叉逻辑。

## 2. 非目标

- 不改结果卡上的「对这张图分层…」和「生成时分层」语义，不改已生成结果的分组逻辑。
- 不改计费、不改模型路由、不新增价格/积分；不把固定积分写进确认文案。
- 不上传原图到新接口、不写服务端存储；分层返回的图层只进入现有客户端结果流与历史记录。
- 本轮新增的质量选择、默认原图直传和预计耗时未重新调用真实付费上游；自动测试与浏览器验证全部使用 mock 上游。预计耗时的唯一真实依据是 2026-12-24 的 3 层 1K 实测。

## 3. 交互

- 入口条件与「局部重绘参考图」一致：`mode === "banana"`、当前 full-tier 香蕉模型、当前节点有 API Key，且存在参考图。根据 2026-12-25 18:23 用户截图，两个按钮不再放在参考图条，而是移到右侧 `[data-slot="generate-column"]` 的「生成」按钮上方（DOM 顺序和视觉位置均在其前）；只要满足上述模式/模型/Key 条件，两个按钮始终显示：0 张与 2 张及以上时置灰禁用，恰好 1 张时可用。
- 颜色区分：`局部重绘…` 为香蕉橙描边按钮（`--inst-accent` 边框与文字、透明背景），`分层…` 为香蕉橙实心按钮（`--inst-accent` 背景 + `--inst-on-accent` 文字）；两者均带 `aria-hidden` 的 `🍌 ` 装饰，无障碍名称分别为 `局部重绘参考图`、`参考图分层`。
- 单张参考图门控（2026-12-25 用户选择 A，随后补充空态）：只要 `canEditReference` 成立就显示两个按钮。参考图 0 张时也显示但禁用，提示「重绘 / 分层一次只支持 1 张参考图，请先上传 1 张参考图。」；2 张及以上时禁用并提示「重绘 / 分层一次只支持 1 张参考图（当前 N 张），请先删除多余参考图。」；只有恰好 1 张时恢复香蕉橙样式并可用。禁用按钮通过 `aria-describedby="reference-edit-limit"` 关联提示。普通「生成」仍可上传多张参考图。
- 恰好 1 张时直接进入：`局部重绘…` 直接调用 `openReferenceRepaint(reference.id)` 打开蒙版编辑器；`分层…` 直接把唯一参考图交给 `ReferenceRepaintPicker`（`singleReference`）显示 `确认对参考图分层？`，不再经过「选择参考图」中间步骤。`取消` 关闭弹窗。内容由共享 `LayerConfirm` 渲染：
  - 说明会再次调用香蕉模型并产生额外费用，以渠道实际计费为准；
  - 2 / 3 / 4 / 5 层选择（`aria-label="分层数量"`，初始读取 `bananaLayerCount`，默认 5）；
  - 显示实际调用节点与模型：`香蕉模型（{节点名} · {模型 id}）`；
  - 不显示固定积分；`取消` 关闭弹窗，`确认分层` 后立即关闭弹窗。
- 分层清晰度：`ReferenceRepaintPicker` 用 `paintQualityFor` 按参考图实际尺寸推荐档位（长边 ≥3000→4K、≥1900→2K、其余→1K），`LayerConfirm` 显示「分层清晰度」下拉（4K/2K/1K，默认推荐档），可手动降档，仅影响本次上传参考图分层，不改顶部「质量」。显示当前参考图实际尺寸与推荐档；参考图清晰度不是「原图直传」时提示可能已被压缩，建议改选后重传；长边 >4096 时注明最高按 4K 输出、无法一比一保留全部像素。请求画幅仍 `auto`。
- 预计耗时：共享 `LayerConfirm` 按层数和清晰度显示参考估算。目前唯一实测为 3 层 1K、auto 画幅的分层请求约 104.7 秒（从点击到全部 4 张约 125.8 秒），因此该组合显示约 2 分钟；其他组合显示约 2–5 分钟，并标注当前 N 层 M 档未实测、层数越多或档位越高可能更久、以上游实际为准。结果图分层把 `result.quality` 传入确认；质量缺失时仍给出通用参考。
- 香蕉模式参考图清晰度默认原图直传：进入香蕉模式时若用户未手动选过且当前为 `auto`，则改为 `original`；切回 GPT 模式时若未手动选过且当前为 `original`，则回 `auto`。显式选择通过 `refQualityManual` 持久化，刷新或重新进入不再被默认覆盖；历史恢复的显式设置也保留。参考图条下方显示提示「小提示：香蕉模式默认「原图直传」，保留原图像素，便于按原图质量分层；文件过大或上传较慢时，可改用「高清压缩」或「自动压缩」（会缩小参考图）。」
- 确认按钮 fire-and-forget 调用 `engine.layerReference`。失败时 toast 标题 `分层失败，参考图已保留`，描述取错误信息；不改变参考图条内容、不关闭/回滚已经产生的结果。

## 4. 引擎接口

`lib/client/engine.ts` 新增：

```ts
export type ReferenceLayerInput = {
  reference: Pick<ReferenceItem, "id" | "blob" | "mime" | "width" | "height" | "fileName">;
  model: string;
  count: 2 | 3 | 4 | 5;
  quality: Quality;
};
Engine.layerReference(input: ReferenceLayerInput): Promise<void>;
```

- 用当前 `activeId` 的节点与传入的当前模型；发送前拒绝缺节点、无 Key 或 non-full 模型，不调用 fetch。
- 复用 `ReferenceRepaintInput["reference"]` 的字段集合构造一次性源对象（不写入结果列表）：标题取上传文件名，无扩展时回退 `参考图分层`，带原始 width/height；`nodeId/nodeName/nodeBaseUrl` 对应实际节点。
- `layerResult` 与 `layerReference` 共用 `runLayer(source, count, target?)`：同一 `buildLayerDecomposePrompt(count)`、`mode:"banana"`、香蕉源模型校验、`n:1`、`outputFormat:"static"`、`primaryRefLabel:1`、单张源图 reference（原始字节 + sha256）、`banana:{transparent:true,svgLayer:false}`、`layerGroup:true`。上传参考图的 quality 取确认弹窗的 `quality`（默认按参考图尺寸推荐、可手动降档），size 为上传源对象的 `auto`；结果图分层仍沿用源结果 quality。
- 返回值进入既有 `generate` / `finishSuccess` 结果链，多图使用同一 groupKey 与 `分层 · N 张`；上传参考图对象不被修改。实际数量不足时继续用现有告警提示，不冒充成功层数。
- `ResultActionMenu` 的层确认与上传参考图的确认共用 `components/overlays/LayerConfirm.tsx`，避免同一套层数控制和费用提示漂移。

## 5. 香蕉模式视觉收尾

- 保留：模式按钮 `🍌 香蕉`、香蕉专属参数行前缀、图片操作收费说明前缀、局部重绘/换色对话框模型行前缀、底部状态栏 `🍌 香蕉模式`。
- 参考图编辑入口的最终位置：右栏「生成」上方，先 `🍌 局部重绘…`（橙描边）后 `🍌 分层…`（橙实心）；参考图条恢复只放缩略图、清晰度选择和上传，不再放这两个操作。
- 按用户明确要求，香蕉专属参数区不加淡暖色底也不加深色底，恢复原有浅背景与 `space-y-1.5` 布局；不再使用负边距的底色衬底。
- 装饰性 `🍌` 用 `aria-hidden="true"` 包裹，可访问名称仍为「香蕉」「香蕉模型」，不改变功能；GPT 模式不出现香蕉标记。

## 6. 验证

- 单元/UI：`reference-strip` 入口可见性/回调；`reference-repaint-picker` 选图、2–5 层、目标标签、费用文案、取消返回与确认；`composer-banana-options` 真实接线、确认后立即关闭、保留参考图、错误 toast、basic tier 隐藏入口；`engine` 检查透明静图多图请求、sha256/源字节、结果分组与未改动参考图，以及 non-full/缺 Key 在 fetch 前拒绝。
- 浏览器 mock E2E：上传参考图 → `参考图分层` → 选 `3` 层 → 确认 → 关闭 → `分层 · 3 张` 展开 3 张 → 请求只含该上传图且 `background=TRANSPARENT` → 参考图条仍显示 `1 / 8 张参考`。
- 回归：原有结果卡分层、生成时分层、参考图局部重绘、视觉标记相关测试；`npm run check`、`npm run build`、全量 Playwright。
