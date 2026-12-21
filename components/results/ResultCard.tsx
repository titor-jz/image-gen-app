'use client';

import { memo, useState, type CSSProperties } from 'react';
import { Crop, Download, FolderDown, Maximize2, Receipt, X } from 'lucide-react';
import { useObjectUrl } from '@/lib/client/use-object-url';
import type { ClientResult } from '@/lib/client/state';
import { bananaModelTier } from '@/lib/core/rules';
import { FadeInImage } from './FadeInImage';

export type ResultCardProps = {
  result: ClientResult;
  position: number;
  appMode: boolean;
  onPreview: (id: string) => void;
  onDownload: (r: ClientResult) => void;
  onSaveToGallery?: (r: ClientResult) => void;
  onRemove?: (id: string) => void;
  onShowLog?: (id: string) => void;
  onUpscale?: (id: string) => void;
  onRepaint?: (id: string) => void;
  className?: string;
};

const SIZE_RATIOS: Record<string, number> = {
  '1:1': 1,
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '4:3': 4 / 3,
  '3:4': 3 / 4,
};

export function fixedResultRatio(size: string): number {
  return SIZE_RATIOS[size] ?? 1;
}

export function canBananaAction(r: Pick<ClientResult, 'model' | 'mime'>): boolean {
  return bananaModelTier(r.model) === 'full' && r.mime !== 'image/svg+xml';
}

const CHECKERBOARD = 'linear-gradient(45deg, rgba(127,127,127,0.35) 25%, transparent 25%), linear-gradient(-45deg, rgba(127,127,127,0.35) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(127,127,127,0.35) 75%), linear-gradient(-45deg, transparent 75%, rgba(127,127,127,0.35) 75%)';

const ACTION_BUTTON = 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-background/90 text-foreground shadow-sm ring-1 ring-border hover:bg-background focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';

function ResultCardImpl({
  result,
  position,
  appMode,
  onPreview,
  onDownload,
  onSaveToGallery,
  onRemove,
  onShowLog,
  onUpscale,
  onRepaint,
  className,
}: ResultCardProps) {
  const objectUrl = useObjectUrl(result.blob);
  const [natural, setNatural] = useState<{ src: string; ratio: number } | null>(null);
  const fixedRatio = SIZE_RATIOS[result.size];
  const ratio =
    fixedRatio ?? (result.size === 'auto' && objectUrl && natural?.src === objectUrl ? natural.ratio : 1);
  const info = `${result.nodeName ? `${result.nodeName} · ${result.model}` : result.model}${
    result.actualWidth && result.actualHeight ? ` · ${result.actualWidth}×${result.actualHeight}` : ''
  }`;
  const rootStyle: CSSProperties = { aspectRatio: String(ratio) };
  if (result.hasAlpha) {
    rootStyle.backgroundImage = CHECKERBOARD;
    rootStyle.backgroundSize = '16px 16px';
    rootStyle.backgroundPosition = '0 0, 0 8px, 8px -8px, -8px 0px';
  }
  const showGif = result.mime === 'image/gif';
  const showSvg = result.mime === 'image/svg+xml';
  const showAlpha = Boolean(result.hasAlpha);

  return (
    <div
      data-result-id={result.id}
      className={`group relative w-full min-w-0 overflow-hidden rounded-xl border border-border bg-muted ${className ?? ''}`}
      style={rootStyle}
    >
      <button
        type='button'
        aria-label={`查看图片 ${position + 1}：${result.prompt.slice(0, 20)}`}
        onClick={() => onPreview(result.id)}
        className='absolute inset-0 block h-full w-full cursor-zoom-in overflow-hidden bg-transparent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
      >
        {objectUrl ? (
          <FadeInImage
            src={objectUrl}
            alt={result.prompt}
            className='w-full h-full object-contain'
            onRatio={result.size === 'auto' ? (next) => setNatural({ src: objectUrl, ratio: next }) : undefined}
          />
        ) : (
          <span aria-hidden='true' className='block h-full w-full' />
        )}
      </button>

      {(showGif || showSvg || showAlpha) ? (
        <span className='pointer-events-none absolute left-1 top-1 z-20 flex gap-1'>
          {showGif ? (
            <span className='rounded bg-black/60 px-1.5 text-[10px] leading-4 font-medium tracking-wide text-white/90'>GIF</span>
          ) : null}
          {showSvg ? (
            <span className='rounded bg-black/60 px-1.5 text-[10px] leading-4 font-medium tracking-wide text-white/90'>SVG</span>
          ) : null}
          {showAlpha ? (
            <span className='rounded bg-black/60 px-1.5 text-[10px] leading-4 font-medium tracking-wide text-white/90'>透明</span>
          ) : null}
        </span>
      ) : null}

      <span className='pointer-events-none absolute bottom-1 left-1 z-20 max-w-[calc(100%-0.5rem)] truncate rounded bg-black/60 px-1.5 text-[10px] leading-4 text-white/90'>
        {info}
      </span>

      <div className='pointer-events-none absolute inset-0 z-10 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100'>
        <div
          className='pointer-events-auto absolute right-2 top-2 flex flex-wrap justify-end gap-1.5 sm:pointer-events-none sm:group-hover:pointer-events-auto sm:group-focus-within:pointer-events-auto'
          style={{ maxWidth: 'calc(100% - 1rem)' }}
        >
          {onRepaint && canBananaAction(result) ? (
            <button type='button' aria-label='局部重绘' title='局部重绘' className={ACTION_BUTTON}
              onClick={(e) => { e.stopPropagation(); onRepaint(result.id); }}>
              <Crop aria-hidden='true' className='h-4 w-4' />
            </button>
          ) : null}
          {onUpscale && canBananaAction(result) ? (
            <button type='button' aria-label='4K 重绘' title='4K 重绘' className={ACTION_BUTTON}
              onClick={(e) => { e.stopPropagation(); onUpscale(result.id); }}>
              <Maximize2 aria-hidden='true' className='h-4 w-4' />
            </button>
          ) : null}
          {onShowLog ? (
            <button type='button' aria-label='查看日志' title='查看日志' className={ACTION_BUTTON}
              onClick={(e) => { e.stopPropagation(); onShowLog(result.id); }}>
              <Receipt aria-hidden='true' className='h-4 w-4' />
            </button>
          ) : null}
          {onRemove ? (
            <button type='button' aria-label='移除这张' title='移除这张' className={ACTION_BUTTON}
              onClick={(e) => { e.stopPropagation(); onRemove(result.id); }}>
              <X aria-hidden='true' className='h-4 w-4' />
            </button>
          ) : null}
          <button
            type='button'
            aria-label={appMode ? '保存到相册' : '下载'}
            title={appMode ? '保存到相册' : '下载'}
            className={ACTION_BUTTON}
            onClick={(e) => {
              e.stopPropagation();
              if (appMode) onSaveToGallery?.(result);
              else onDownload(result);
            }}
          >
            {appMode ? <FolderDown aria-hidden='true' className='h-4 w-4' /> : <Download aria-hidden='true' className='h-4 w-4' />}
          </button>
        </div>
      </div>
    </div>
  );
}

export const ResultCard = memo(ResultCardImpl);
