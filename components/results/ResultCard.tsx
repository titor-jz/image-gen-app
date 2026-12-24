'use client';

import { memo, useState, type CSSProperties, type ReactNode } from 'react';
import { useObjectUrl } from '@/lib/client/use-object-url';
import type { ClientResult } from '@/lib/client/state';
import { bananaModelTier } from '@/lib/core/rules';
import type { ResultEditGate } from '@/lib/core/result-edit';
import { FadeInImage } from './FadeInImage';
import { ResultActionMenu, type ResultGroupAction } from './ResultActionMenu';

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
  onRecolor?: (id: string) => void;
  onLayer?: (id: string, count: 2 | 3 | 4 | 5) => void | Promise<void>;
  editGate?: ResultEditGate;
  groupAction?: ResultGroupAction;
  coverAction?: ReactNode;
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
  onRecolor,
  onLayer,
  editGate,
  groupAction,
  coverAction,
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
  const resolvedGate = editGate ?? (canBananaAction(result) ? 'ready' : 'unsupported-model');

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

      {coverAction ? (
        <div className='pointer-events-none absolute inset-0 z-30 flex items-center justify-center'>
          {coverAction}
        </div>
      ) : null}

      <ResultActionMenu
        appMode={appMode}
        gate={resolvedGate}
        onDownload={() => onDownload(result)}
        onSaveToGallery={onSaveToGallery ? () => onSaveToGallery(result) : undefined}
        onShowLog={onShowLog ? () => onShowLog(result.id) : undefined}
        onUpscale={onUpscale ? () => onUpscale(result.id) : undefined}
        onRepaint={onRepaint ? () => onRepaint(result.id) : undefined}
        onRecolor={onRecolor ? () => onRecolor(result.id) : undefined}
        onLayer={onLayer && result.mime !== 'image/svg+xml' ? (count) => onLayer(result.id, count) : undefined}
        onRemove={onRemove ? () => onRemove(result.id) : undefined}
        groupAction={groupAction}
      />
    </div>
  );
}

export const ResultCard = memo(ResultCardImpl);
