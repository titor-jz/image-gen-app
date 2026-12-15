/** 香蕉模式能力探测：路由与探测页共用的结果类型 */

export type BananaProbeStep = "models" | "image" | "transparent" | "chat" | "gemini";

export interface BananaProbeResult {
  step: BananaProbeStep;
  ok: boolean;
  /** 上游 HTTP 状态；0 表示请求没发出去 */
  status: number;
  url: string;
  ms: number;
  detail?: string;
  errorText?: string;
  /** 上游返回的 base64 图片，交给前端看画面 / 算透明通道 */
  b64?: string;
  mime?: string;
  /** `models` 步骤：上游全部模型 id 与香蕉候选 */
  modelCount?: number;
  candidates?: string[];
}
