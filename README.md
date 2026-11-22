# AI Image Gen（智能生图）

个人 AI 图片生成工具：输入提示词（可附参考图），通过上游图像 API 异步生图。
支持 Web（Vercel / Cloudflare Workers）两种部署形态，用户自带 API Key（BYO Key）。

## 功能

- 文生图 / 参考图（拖拽、粘贴、`@提及` 引用；压缩档位可选：自动压缩 / 高清压缩 / 原图直传）
- 一键优化提示词（可单独配置优化接口 Base URL / Key / 模型，不复用生图节点；失败保留原文、可撤销；不可用时可选本地规则兜底）
- 每张图独立任务：并发生成、单张取消、指数退避轮询、进度展示
- 多模型对比模式（两个模型并排出图）；新图排在「最新在前」的图库最前面
- 点图打开窗口级查看器（缩放、←/→ 翻页、Esc 关闭）；IndexedDB 历史（仅存本地，不经服务端持久化）
- 中转站用量：顶栏常驻剩余余额；每张图可查「日志详情」（费用、令牌、分组、上游请求 ID、token 明细），需要另填中转站的「系统访问令牌」（不是生图用的 sk- Key）
- 统一错误码 → 用户文案映射（`lib/error-messages.ts`）

## 架构

```
浏览器 → Next.js API 路由（透传鉴权头）→ 上游图像 API
         POST /api/generate            → /images/generations/async 提交任务
         GET  /api/task/[taskId]       → /images/tasks/{id} 轮询状态
         GET  /api/task/[id]/content   → /images/tasks/{id}/content 取图
         POST /api/optimize            → /chat/completions 提示词改写（可走独立节点）
         GET  /api/models?type=chat    → 对话模型列表（设置里「优化模型」下拉用）
         GET  /api/relay-log           → /api/log/self（中转站使用日志，按请求 ID 匹配）
         GET  /api/relay-balance       → /api/user/self（中转站余额；/api/status 读货币口径）
```

服务端不存储任何数据；API Key 存在浏览器 localStorage，经 `x-api-key` / `x-base-url` / `x-proxy-url` 请求头透传。
查中转站管理接口的「系统访问令牌」同样只走请求头（`x-access-token`），不进服务端存储。

## 开发

```bash
npm install
npm run dev
```

## 部署

- **Vercel**：连接仓库即可（`vercel.json` 已配置 hkg1 区域、函数 maxDuration 60s）。
- **Cloudflare Workers**：`npm run deploy:cf`（OpenNext 适配，见 `wrangler.jsonc`）。
- **本地 / 自托管**：`npm run build && npm start`（常驻 Node 进程，无 serverless 时长/体积限制）。
  以下环境变量可放宽为 Vercel 预设的限制（**不配置即维持默认**，Vercel 上零变化；写在 `.env` 里即可）：

  | 变量 | 默认 | 说明 |
  |---|---|---|
  | `GEN_TIMEOUT_MS` | 55000 | 上游提交/同步生图超时（须低于 Vercel maxDuration，自托管可放宽到 300000） |
  | `HTTP_GET_TIMEOUT_MS` | 30000 | 上游 GET（轮询/取图）超时 |
  | `HTTP_CONNECT_TIMEOUT_MS` | 30000 | 上游建连超时（undici 原生 10s；跨境中转偶发握手挂起） |
  | `GEN_MAX_BODY_MB` | 4 | 生成请求体上限（MB），自托管可放宽到 20 |
  | `OPT_TIMEOUT_MS` | 45000 | 提示词改写单次上游超时（推理系模型延迟波动大） |
  | `OPT_TOTAL_BUDGET_MS` | 50000 | 提示词改写整请求总预算（含模型探测与逐候选重试，须低于平台 60s） |
  | `OPT_MODEL` | 空 | 提示词改写的对话模型名（优先于自动挑选；也可在节点设置里填） |
  | `OPT_MAX_BODY_MB` | 1 | 提示词改写请求体上限（MB） |
  | `NEXT_PUBLIC_REF_COMPRESS_THRESHOLD_KB` | 512 | 参考图「自动压缩」档阈值（KB），构建期注入 |
  | `NEXT_PUBLIC_REF_COMPRESS_MAX_EDGE` | 1024 | 「自动压缩」档最长边（px），构建期注入 |
  | `NEXT_PUBLIC_ORIGINAL_MAX_MB` | 4 | 「原图直传」档单图上限（MB），对齐 `GEN_MAX_BODY_MB` 时同步调整 |

  APK 侧指向自托管地址：改 `capacitor.config.ts` 的 `server.url` 后重跑 Actions。

## 安全注意事项

- **Key 与 BaseURL 同源不变式（2026-09 安全收口）**：API 路由按请求来源配对——
  - 请求头带 `x-api-key`（BYO）：base/proxy 同样取自请求头；
  - 未带 Key（服务端 env Key 模式）：base/proxy **只取服务端** `OPENAI_BASE_URL` / `OPENAI_PROXY_URL`，**客户端传入的 `x-base-url` / `x-proxy-url` 被忽略**。
  该不变式消灭了"服务端 Key 被发往调用方指定主机"的凭据外泄路径。即使如此，公开部署仍不建议配置 `OPENAI_API_KEY`（配置即把额度开放给所有访问者）。
- **SSRF 基线防护**：所有客户端提供的 `x-base-url` / `x-proxy-url` 会经 `lib/url-guard.ts` 校验——仅允许 http/https，拒绝 localhost / `*.internal` 与私网、回环、链路本地（含云元数据 169.254.169.254）等保留地址；同步分支对上游返回图片 URL 的服务端代取同样受限。注意这是基线（不含 DNS rebinding 防护）。
- **零鉴权/零限流（设计取舍）**：知道 URL 即可把站点当免费中继。个人使用建议在平台层加保护，**不要用自写 middleware Basic Auth**（Android WebView 对 401 的处理不可靠，会弄坏 APK）：
  - Vercel：Deployment Protection（密码保护），WebView 可正常登录一次后保持会话；
  - Cloudflare：Zero Trust Access 策略。
- 请求体上限 **4MB**（低于 Vercel 平台限 4.5MB，超限返回明确的 `REQ_BODY_TOO_LARGE` 中文提示）；参考图压缩三档可选：**自动压缩**（>512KB 压到 1024px）、**高清压缩**（>2MB 压到 2048px）、**原图直传**（不压缩，单图超 `NEXT_PUBLIC_ORIGINAL_MAX_MB` 默认 4MB 时提示切档）。大图不再被直接拒收。
- 上游 `taskId` 经编码与长度校验后拼接，防路径穿越；错误响应不透出内部异常原文。
