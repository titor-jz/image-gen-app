"use client";

/**
 * ResultCard / FadeInImage - 单张结果图卡（桌面网格与移动结果网格共用）
 *
 * 从 ResultGrid 抽出（纯搬移）。
 */

import { useEffect, useRef, useState } from "react";
import { Crop, Download, FolderDown, ImageOff, Maximize2, Receipt, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { aspectOf } from "@/lib/aspect";
import { bananaModelTier } from "@/lib/banana/models";
import { CHECKERBOARD_STYLE } from "@/lib/image-alpha";
import type { GenerateResult } from "@/lib/types";

/** 4K 重绘/局部重绘都是 Nano Banana 3 的原生能力，SVG 结果也不是合法参考图 */
const canBananaAction = (result: GenerateResult) =>
  bananaModelTier(result.model) === "full" && result.mime !== "image/svg+xml";

/**
 * 图片加载占位组件：默认透明，onLoad 后 fade-in 显形。
 * 容器需自带 bg-muted 作占位底色，避免大图白屏闪烁。
 * alt 填提示词摘要，供屏幕阅读器与图片加载失败时兜底。
 * onError 时显示占位图标：blob URL 失效等裂图场景不再渲染成永久透明的空块。
 */
export function FadeInImage({
  src,
  alt,
  className,
  style,
  onRatio,
  onNatural,
}: {
  src: string;
  alt: string;
  className?: string;
  style?: React.CSSProperties;
  /** 图片解码后回报自然宽高比（用于「画幅未知」的结果按真实比例排版） */
  onRatio?: (ratio: number) => void;
  /** 图片解码后回报自然宽高（全屏查看器据此算 1x 等比缩放尺寸） */
  onNatural?: (width: number, height: number) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  // onRatio/onNatural 每次渲染都是新函数；用 ref 存住，供挂载补检使用
  const ratioRef = useRef(onRatio);
  const naturalRef = useRef(onNatural);
  useEffect(() => {
    ratioRef.current = onRatio;
    naturalRef.current = onNatural;
  }, [onRatio, onNatural]);

  // 水合竞态兜底：图片可能在本组件的 onLoad 挂上之前就已加载完成
  // （SSR 出来的 <img> 由浏览器先解码）。此时 onLoad 永不触发，
  // 会导致 opacity 一直 0（图看不见）、自然比例也拿不到。挂载后补检一次。
  useEffect(() => {
    const img = imgRef.current;
    if (!img || !img.complete) return;
    if (img.naturalWidth > 0) {
      setLoaded(true);
      ratioRef.current?.(img.naturalWidth / img.naturalHeight);
      naturalRef.current?.(img.naturalWidth, img.naturalHeight);
    } else if (img.currentSrc || img.src) {
      setFailed(true);
    }
  }, []);
  if (failed) {
    return (
      <div
        className={`${className} flex items-center justify-center text-muted-foreground`}
        title={alt}
        role="img"
        aria-label={`${alt}（图片加载失败）`}
      >
        <ImageOff className="w-6 h-6" />
      </div>
    );
  }
  return (
    <img
      ref={imgRef}
      src={src}
      alt={alt}
      loading="lazy"
      onLoad={(e) => {
        setLoaded(true);
        const img = e.currentTarget;
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          onRatio?.(img.naturalWidth / img.naturalHeight);
          naturalRef.current?.(img.naturalWidth, img.naturalHeight);
        }
      }}
      onError={() => setFailed(true)}
      style={style}
      className={`${className} transition-opacity duration-300 ${
        loaded ? "opacity-100" : "opacity-0"
      }`}
    />
  );
}

/** 单张结果图卡(对比组与单项共用) */
export function ResultCard({
  result,
  index,
  onExpand,
  onDownload,
  onSaveToGallery,
  onRemove,
  onShowLog,
  onUpscale,
  onRepaint,
  appMode = false,
  getImageSrc,
  className = "",
}: {
  result: GenerateResult;
  index: number;
  onExpand: (index: number) => void;
  onDownload: (r: GenerateResult) => void;
  /** APP 环境下的保存到相册动作（appMode 为真时替代下载） */
  onSaveToGallery?: (r: GenerateResult) => void;
  /** 从图库里移除这一张；不传则不渲染叉号 */
  onRemove?: (r: GenerateResult) => void;
  /** 查看这张图在中转站的调用日志（费用/令牌/请求 ID）；不传则不渲染入口 */
  onShowLog?: (r: GenerateResult) => void;
  /** 4K 重绘（仅香蕉模式传入）；不传则不渲染入口 */
  onUpscale?: (r: GenerateResult) => void;
  /** 局部重绘（仅香蕉模式全能力层传入） */
  onRepaint?: (r: GenerateResult) => void;

  /** Capacitor 壳内：卡片操作钮换成保存到相册 */
  appMode?: boolean;
  getImageSrc: (r: GenerateResult) => string;
  /** 外层附加类（调用方可追加阴影/圆角等，默认不传） */
  className?: string;
}) {
  // 画幅：优先用生成时记录的尺寸；「自动」等未知情况退到图片自然比例，
  // 解码前先用 1:1 占位（避免 0 高度闪一下）。
  const knownRatio = aspectOf(result.size);
  const [naturalRatio, setNaturalRatio] = useState<number | null>(null);
  const ratio = knownRatio ?? naturalRatio ?? 1;

  // 卡片操作钮：APP 环境 a[download] 无效 → 换成原生「保存到相册」。
  const actionButton = (
    <Button
      variant="secondary"
      size="icon"
      className="h-9 w-9 press sm:h-8 sm:w-8"
      onClick={(e) => {
        e.stopPropagation();
        if (appMode) onSaveToGallery?.(result);
        else onDownload(result);
      }}
      aria-label={appMode ? "保存到相册" : "下载"}
    >
      {appMode ? <FolderDown className="w-4 h-4" /> : <Download className="w-4 h-4" />}
    </Button>
  );

  return (
    <div
      className={`result-card group relative rounded-xl overflow-hidden bg-muted cursor-pointer ring-1 ring-border/50 press-sm animate-fade-up ${className}`}
      style={{
        animationDelay: `${Math.min(index, 8) * 60}ms`,
        aspectRatio: String(ratio),
        // 透明图铺棋盘格，否则白底上看不出哪里是透明的
        ...(result.hasAlpha ? CHECKERBOARD_STYLE : undefined),
      }}
      onClick={() => onExpand(index)}
    >
      <FadeInImage
        src={getImageSrc(result)}
        alt={result.prompt}
        onRatio={knownRatio ? undefined : setNaturalRatio}
        // object-contain：卡片比例与图一致时等同铺满；万一上游尺寸没按请求返回，
        // 也只留边、不裁掉画面内容
        className="w-full h-full object-contain transition-slow group-hover:scale-105"
      />
      {/* 动图/矢量标记：GIF 与 SVG 结果从缩略图看不出来，左上角常驻标识 */}
      {(result.mime === "image/gif" ||
        result.mime === "image/svg+xml" ||
        result.hasAlpha) && (
        <span className="pointer-events-none absolute left-1 top-1 flex gap-1">
          {result.mime === "image/gif" && (
            <span className="rounded bg-black/60 px-1.5 text-[10px] leading-4 font-medium tracking-wide text-white/90">
              GIF
            </span>
          )}
          {result.mime === "image/svg+xml" && (
            <span className="rounded bg-black/60 px-1.5 text-[10px] leading-4 font-medium tracking-wide text-white/90">
              SVG
            </span>
          )}
          {result.hasAlpha && (
            <span className="rounded bg-black/60 px-1.5 text-[10px] leading-4 font-medium tracking-wide text-white/90">
              透明
            </span>
          )}
        </span>
      )}
      {/* 生成渠道信息：常驻显示（触屏没有 hover，之前只在对比组/鼠标悬停时可见）。
          pointer-events-none 避免挡住整卡点击。 */}
      <span className="result-card-tag pointer-events-none absolute bottom-1 left-1 max-w-[calc(100%-0.5rem)] truncate text-[10px] leading-4 px-1.5 rounded bg-black/60 text-white/90">
        {result.nodeName ? `${result.nodeName} · ${result.model}` : result.model}
        {/* 实际像素：中转/Key 不支持高分辨率档时会悄悄给个小图，
            把真实尺寸摊在卡片上，免得拿 1K 当 4K 看 */}
        {result.actualWidth && result.actualHeight
          ? ` · ${result.actualWidth}×${result.actualHeight}`
          : ""}
      </span>
      {/* 卡片操作钮：图库攒多了要能单张清掉，所以「移除」常驻在下载钮左边。
          触屏（<sm）没有 hover：贴右上角，遮罩不吃点击，其余留给「点开看图」；
          桌面（≥sm）居中成一组，hover 显隐。 */}
      <div className="pointer-events-none absolute inset-0 transition-base sm:flex sm:items-center sm:justify-center sm:bg-black/0 sm:opacity-0 sm:group-hover:bg-black/40 sm:group-hover:opacity-100">
        <div className="pointer-events-auto absolute top-2 right-2 flex items-center gap-1.5 sm:static sm:gap-2">
          {onRepaint && canBananaAction(result) && (
            <Button
              variant="secondary"
              size="icon"
              className="h-9 w-9 press sm:h-8 sm:w-8"
              onClick={(e) => {
                e.stopPropagation();
                onRepaint(result);
              }}
              aria-label="局部重绘"
              title="局部重绘：上游原生蒙版，涂抹区域重画、其余保持不变"
            >
              <Crop className="w-4 h-4" />
            </Button>
          )}
          {onUpscale && canBananaAction(result) && (
            <Button
              variant="secondary"
              size="icon"
              className="h-9 w-9 press sm:h-8 sm:w-8"
              onClick={(e) => {
                e.stopPropagation();
                onUpscale(result);
              }}
              aria-label="4K 重绘"
              title="4K 重绘：用原图当参考重出 4K 高清版（上游原生放大接口返回 400，不能用）"
            >
              <Maximize2 className="w-4 h-4" />
            </Button>
          )}
          {onShowLog && (
            <Button
              variant="secondary"
              size="icon"
              className="h-9 w-9 press sm:h-8 sm:w-8"
              onClick={(e) => {
                e.stopPropagation();
                onShowLog(result);
              }}
              aria-label="查看日志"
              title="查看中转站日志（费用/令牌/请求 ID）"
            >
              <Receipt className="w-4 h-4" />
            </Button>
          )}
          {onRemove && (
            <Button
              variant="secondary"
              size="icon"
              className="h-9 w-9 press sm:h-8 sm:w-8"
              onClick={(e) => {
                e.stopPropagation();
                onRemove(result);
              }}
              aria-label="移除这张"
              title="从图库移除"
            >
              <X className="w-4 h-4" />
            </Button>
          )}
          {actionButton}
        </div>
      </div>
    </div>
  );
}
