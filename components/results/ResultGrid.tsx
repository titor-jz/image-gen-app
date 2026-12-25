'use client';

import { memo, useMemo, useState, type ReactElement } from 'react';
import { ChevronDown, Download, FolderDown } from 'lucide-react';
import { buildResultRenderItems, type ResultGroup } from '@/lib/client/result-groups';
import type { ClientResult } from '@/lib/client/state';
import type { BananaEditTarget } from '@/lib/core/banana-edit-target';
import type { ResultEditGate } from '@/lib/core/result-edit';
import { fixedResultRatio, ResultCard } from './ResultCard';

export type ResultGridActions = {
  onPreview: (id: string) => void;
  onDownload: (r: ClientResult) => void;
  onSaveToGallery?: (r: ClientResult) => void;
  onRemove?: (id: string) => void;
  onShowLog?: (id: string) => void;
  onUpscale?: (id: string, target?: BananaEditTarget) => void | Promise<void>;
  editGateFor?: (result: ClientResult) => ResultEditGate;
  showLogFor?: (result: ClientResult) => boolean;
  onRepaint?: (id: string, target?: BananaEditTarget) => void;
  onRecolor?: (id: string, target?: BananaEditTarget) => void;
  onLayer?: (id: string, count: 2 | 3 | 4 | 5, target?: BananaEditTarget) => void | Promise<void>;
  bananaTargets?: BananaEditTarget[];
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

function LayerGroupToggle({ expanded, count, onToggle }: { expanded: boolean; count: number; onToggle: () => void }) {
  return (
    <button
      type='button'
      aria-expanded={expanded}
      className='pointer-events-auto inline-flex h-9 items-center gap-1.5 rounded-full border border-white/20 bg-black/60 px-4 text-xs font-medium text-white shadow-lg backdrop-blur-sm transition-colors hover:bg-black/75 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
      onClick={onToggle}
    >
      {expanded ? '收起' : `展开 ${count}`}
      <ChevronDown aria-hidden='true' className={`h-4 w-4 transition-transform ${expanded ? 'rotate-180' : ''}`} />
    </button>
  );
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
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  function toggleGroup(key: string): void {
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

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
    bananaTargets: actions.bananaTargets,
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
          const layerGroup = group.kind === 'group' && banner.startsWith('分层 · ');
          const expanded = !layerGroup || expandedGroups.has(group.key);
          const groupAction = layerGroup
            ? {
                label: appMode ? '保存本组' : '下载本组',
                run: () => (appMode ? actions.onSaveAll?.(group.items) : actions.onDownloadAll(group.items)),
              }
            : undefined;
          return (
            <div key={group.key} className='col-span-full min-w-0 space-y-1.5'>
              <div className='flex flex-wrap items-center gap-2 px-1 text-xs text-muted-foreground'>
                <span>{banner}</span>
                {banner.startsWith('分层 · ') ? null : <span className='text-[11px]'>{group.items.length} 份</span>}
                {group.kind === 'group' && !layerGroup ? (
                  <button
                    type='button'
                    aria-label={`${appMode ? '保存' : '下载'}本组：${banner}`}
                    className='ml-auto inline-flex h-7 shrink-0 items-center rounded-md px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
                    onClick={() => (appMode ? actions.onSaveAll?.(group.items) : actions.onDownloadAll(group.items))}
                  >
                    {appMode ? '保存本组' : '下载本组'}
                  </button>
                ) : null}
              </div>
              {expanded ? (
                <div className={`grid grid-cols-2 items-start gap-3 ${group.items.length >= 3 ? 'sm:grid-cols-3' : ''}`}>
                  {group.items.map((result, index) => (
                    <ResultCard
                      key={result.id}
                      result={result}
                      position={positions.get(result) ?? 0}
                      {...shared}
                      editGate={actions.editGateFor?.(result)}
                      onShowLog={actions.showLogFor?.(result) === false ? undefined : actions.onShowLog}
                      coverAction={index === 0 ? (
                        <LayerGroupToggle expanded count={group.items.length} onToggle={() => toggleGroup(group.key)} />
                      ) : undefined}
                    />
                  ))}
                </div>
              ) : (
                <div className='relative mx-auto w-full max-w-sm px-4 pb-2' data-testid='layer-stack'>
                  <span aria-hidden='true' className='pointer-events-none absolute inset-x-4 top-1 bottom-1 translate-x-1 rotate-1 rounded-xl border border-border bg-background shadow-sm' />
                  <span aria-hidden='true' className='pointer-events-none absolute inset-x-4 top-2 bottom-0 translate-x-2 rotate-2 rounded-xl border border-border bg-muted/70 shadow-sm' />
                  <div className='relative z-10'>
                    <ResultCard
                      result={group.items[0]}
                      position={positions.get(group.items[0]) ?? 0}
                      {...shared}
                      editGate={actions.editGateFor?.(group.items[0])}
                      onShowLog={actions.showLogFor?.(group.items[0]) === false ? undefined : actions.onShowLog}
                      groupAction={groupAction}
                      coverAction={
                        <LayerGroupToggle expanded={false} count={group.items.length} onToggle={() => toggleGroup(group.key)} />
                      }
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const ResultGrid = memo(ResultGridImpl);
