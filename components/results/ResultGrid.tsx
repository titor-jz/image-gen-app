'use client';

import { memo, useMemo, type ReactElement } from 'react';
import { Download, FolderDown } from 'lucide-react';
import { buildResultRenderItems, type ResultGroup } from '@/lib/client/result-groups';
import type { ClientResult } from '@/lib/client/state';
import type { ResultEditGate } from '@/lib/core/result-edit';
import { fixedResultRatio, ResultCard } from './ResultCard';

export type ResultGridActions = {
  onPreview: (id: string) => void;
  onDownload: (r: ClientResult) => void;
  onSaveToGallery?: (r: ClientResult) => void;
  onRemove?: (id: string) => void;
  onShowLog?: (id: string) => void;
  onUpscale?: (id: string) => void | Promise<void>;
  editGateFor?: (result: ClientResult) => ResultEditGate;
  showLogFor?: (result: ClientResult) => boolean;
  onRepaint?: (id: string) => void;
  onRecolor?: (id: string) => void;
  onLayer?: (id: string, count: 2 | 3 | 4 | 5) => void | Promise<void>;
  onDownloadAll: (rs: ClientResult[]) => void;
  onSaveAll?: (rs: ClientResult[]) => void;
};

export type ResultGridProps = {
  results: ClientResult[];
  hasRunning: boolean;
  appMode: boolean;
  actions: ResultGridActions;
};

function compareFallback(items: ClientResult[]): string {
  const [a, b] = items;
  if (a && b && a.model === b.model && a.nodeName && b.nodeName) {
    return `线路对比 · ${a.nodeName} vs ${b.nodeName}`;
  }
  return `模型对比 · ${a?.model || '未知模型'} vs ${b?.model || '未知模型'}`;
}

function groupBanner(group: ResultGroup): string {
  if (group.label) return group.label;
  return group.kind === 'compare' ? compareFallback(group.items) : '';
}

function ResultGridImpl({ results, hasRunning, appMode, actions }: ResultGridProps): ReactElement {
  const renderItems = useMemo(() => buildResultRenderItems(results), [results]);
  const positions = useMemo(() => {
    const map = new Map<ClientResult, number>();
    results.forEach((result, index) => {
      if (!map.has(result)) map.set(result, index);
    });
    return map;
  }, [results]);

  if (results.length === 0) {
    return (
      <div className='rounded-xl border border-dashed border-border px-6 py-16'>
        <div className='mx-auto flex max-w-md flex-col items-center text-center'>
          <h2 className='text-sm font-medium tracking-wide text-foreground'>{hasRunning ? '生成中' : '空图库'}</h2>
          <p className='mt-2 text-sm leading-relaxed text-muted-foreground'>
            {hasRunning ? '任务进行中，完成后将在此展示' : '写入提示词并点生成，结果会一张张落到这里'}
          </p>
        </div>
      </div>
    );
  }

  const gridCols =
    results.length === 1
      ? 'grid-cols-1 max-w-2xl mx-auto'
      : results.length === 2
        ? 'grid-cols-2 max-w-3xl mx-auto'
        : results.length === 3
          ? 'grid-cols-2 lg:grid-cols-3'
          : 'grid-cols-2 xl:grid-cols-4';
  const singleMaxWidth =
    results.length === 1
      ? `min(42rem, calc(68dvh * ${fixedResultRatio(results[0].size)}))`
      : undefined;
  const shared = {
    appMode,
    onPreview: actions.onPreview,
    onDownload: actions.onDownload,
    onSaveToGallery: actions.onSaveToGallery,
    onRemove: actions.onRemove,
    onShowLog: actions.onShowLog,
    onUpscale: actions.onUpscale,
    onRepaint: actions.onRepaint,
    onRecolor: actions.onRecolor,
    onLayer: actions.onLayer,
  };

  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center gap-3 border-b border-border/70 pb-2'>
        <h2 className='text-sm font-medium tracking-wide text-foreground'>输出图库</h2>
        <span className='text-[12px] text-foreground'>{results.length}</span>
        {results.length > 1 ? (
          <button
            type='button'
            className='ml-auto inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
            onClick={() => (appMode ? actions.onSaveAll?.(results) : actions.onDownloadAll(results))}
          >
            {appMode ? <FolderDown aria-hidden='true' className='h-3.5 w-3.5' /> : <Download aria-hidden='true' className='h-3.5 w-3.5' />}
            {appMode ? '全部保存' : '全部下载'}
          </button>
        ) : null}
      </div>

      <div
        data-testid='result-grid'
        className={`grid items-start gap-3 ${gridCols}`}
        style={singleMaxWidth ? { maxWidth: singleMaxWidth } : undefined}
      >
        {renderItems.map((item) => {
          if (item.type === 'result') {
            return (
              <ResultCard
                key={item.result.id}
                result={item.result}
                position={item.position}
                {...shared}
                editGate={actions.editGateFor?.(item.result)}
                onShowLog={actions.showLogFor?.(item.result) === false ? undefined : actions.onShowLog}
              />
            );
          }
          const group = item.group;
          const banner = groupBanner(group);
          return (
            <div key={group.key} className='col-span-full min-w-0 space-y-1.5'>
              <div className='flex flex-wrap items-baseline gap-2 px-1 text-xs text-muted-foreground'>
                <span>{banner}</span>
                <span className='text-[11px]'>{group.items.length} 份</span>
              </div>
              <div className={`grid grid-cols-2 items-start gap-3 ${group.items.length >= 3 ? 'sm:grid-cols-3' : ''}`}>
                {group.items.map((result) => (
                  <ResultCard
                    key={result.id}
                    result={result}
                    position={positions.get(result) ?? 0}
                    {...shared}
                    editGate={actions.editGateFor?.(result)}
                    onShowLog={actions.showLogFor?.(result) === false ? undefined : actions.onShowLog}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const ResultGrid = memo(ResultGridImpl);