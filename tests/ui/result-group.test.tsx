// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResultGrid } from '@/components/results/ResultGrid';
import { buildResultRenderItems } from '@/lib/client/result-groups';
import type { ClientResult } from '@/lib/client/state';

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
let urlSeq = 0;

beforeEach(() => {
  urlSeq = 0;
  URL.createObjectURL = vi.fn((_blob: Blob) => `blob:group-${++urlSeq}`) as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeResult(id: string, overrides: Partial<ClientResult> = {}): ClientResult {
  return {
    id,
    imageId: `img-${id}`,
    blob: new Blob([id], { type: 'image/png' }),
    mime: 'image/png',
    prompt: id,
    model: 'gpt-image-2',
    size: '1:1',
    createdAt: 1,
    ...overrides,
  };
}

function actions() {
  return { onPreview: vi.fn(), onDownload: vi.fn(), onDownloadAll: vi.fn() };
}

function mainImageLabels(): string[] {
  return screen.getAllByRole('button', { name: /^查看图片/ }).map((b) => b.getAttribute('aria-label') ?? '');
}

describe('[DATA-21] result grouping through ResultGrid', () => {
  it('renders 模型对比 and 线路对比 banners for compare groups', () => {
    const results = [
      makeResult('a', { compareGroup: 'cmp-a', model: 'model-a', prompt: 'p-a' }),
      makeResult('b', { compareGroup: 'cmp-a', model: 'model-b', prompt: 'p-b' }),
      makeResult('n1', { compareGroup: 'cmp-b', model: 'same-model', nodeName: '节点甲', prompt: 'p-n1' }),
      makeResult('n2', { compareGroup: 'cmp-b', model: 'same-model', nodeName: '节点乙', prompt: 'p-n2' }),
    ];
    render(<ResultGrid results={results} hasRunning={false} appMode={false} actions={actions()} />);
    expect(screen.getByText('模型对比 · model-a vs model-b')).toBeTruthy();
    expect(screen.getByText('线路对比 · 节点甲 vs 节点乙')).toBeTruthy();
    expect(mainImageLabels()).toEqual([
      '查看图片 1：p-a',
      '查看图片 2：p-b',
      '查看图片 3：p-n1',
      '查看图片 4：p-n2',
    ]);
  });

  it('renders a normal group label, N 份, singles, and stable global positions/order', () => {
    const results = [
      makeResult('single-zero', { prompt: 'single-zero' }),
      makeResult('group-one', { prompt: 'group-one', groupKey: 'g1', groupLabel: 'SVG 图层 · 矢量 + 预览' }),
      makeResult('group-two', { prompt: 'group-two', groupKey: 'g1', groupLabel: 'SVG 图层 · 矢量 + 预览' }),
      makeResult('single-three', { prompt: 'single-three' }),
    ];
    render(<ResultGrid results={results} hasRunning={false} appMode={false} actions={actions()} />);
    expect(screen.getByText('SVG 图层 · 矢量 + 预览')).toBeTruthy();
    expect(screen.getByText('2 份')).toBeTruthy();
    expect(screen.getByRole('button', { name: '下载本组：SVG 图层 · 矢量 + 预览' })).toBeTruthy();
    expect(screen.queryByText(/模型对比/)).toBeNull();
    expect(mainImageLabels()).toEqual([
      '查看图片 1：single-zero',
      '查看图片 2：group-one',
      '查看图片 3：group-two',
      '查看图片 4：single-three',
    ]);
    const items = buildResultRenderItems(results);
    expect(items.map((it) => it.type)).toEqual(['result', 'group', 'result']);
    expect(buildResultRenderItems(results)).toEqual(items);
  });

  it('[EDIT-19] layer group hides the duplicate 份 count and header batch controls', () => {
    const calls = { ...actions(), onSaveAll: vi.fn() };
    const single = makeResult('single', { prompt: 'single' });
    const layer1 = makeResult('layer-1', { prompt: 'layer-1', groupKey: 'layer-group', groupLabel: '分层 · 3 张' });
    const layer2 = makeResult('layer-2', { prompt: 'layer-2', groupKey: 'layer-group', groupLabel: '分层 · 3 张' });
    const layer3 = makeResult('layer-3', { prompt: 'layer-3', groupKey: 'layer-group', groupLabel: '分层 · 3 张' });
    const compare1 = makeResult('compare-1', { prompt: 'compare-1', compareGroup: 'cmp' });
    const compare2 = makeResult('compare-2', { prompt: 'compare-2', compareGroup: 'cmp' });
    const results = [single, layer1, layer2, layer3, compare1, compare2];
    const { rerender } = render(<ResultGrid results={results} hasRunning={false} appMode={false} actions={calls} />);
    expect(screen.queryByText('3 份')).toBeNull();
    expect(within(screen.getByText('分层 · 3 张').parentElement!).queryByRole('button')).toBeNull();
    rerender(<ResultGrid results={results} hasRunning={false} appMode actions={calls} />);
    expect(within(screen.getByText('分层 · 3 张').parentElement!).queryByRole('button')).toBeNull();
  });

  it('[EDIT-20] collapses a layer group into a stacked preview, expands on 展开 N, and collapses on 收起', () => {
    const layer1 = makeResult('layer-1', { prompt: 'layer-1', groupKey: 'layer-group', groupLabel: '分层 · 3 张' });
    const layer2 = makeResult('layer-2', { prompt: 'layer-2', groupKey: 'layer-group', groupLabel: '分层 · 3 张' });
    const layer3 = makeResult('layer-3', { prompt: 'layer-3', groupKey: 'layer-group', groupLabel: '分层 · 3 张' });
    const single = makeResult('single', { prompt: 'single' });
    render(<ResultGrid results={[single, layer1, layer2, layer3]} hasRunning={false} appMode={false} actions={actions()} />);
    expect(screen.getByTestId('layer-stack')).toBeTruthy();
    const expand = screen.getByRole('button', { name: '展开 3' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(expand.closest('[data-result-id]')?.getAttribute('data-result-id')).toBe('layer-1');
    expect(within(screen.getByText('分层 · 3 张').parentElement!).queryByRole('button')).toBeNull();
    expect(mainImageLabels()).toEqual(['查看图片 1：single', '查看图片 2：layer-1']);
    fireEvent.click(expand);
    expect(screen.queryByTestId('layer-stack')).toBeNull();
    const collapse = screen.getByRole('button', { name: '收起' });
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    expect(collapse.closest('[data-result-id]')?.getAttribute('data-result-id')).toBe('layer-1');
    expect(mainImageLabels()).toEqual([
      '查看图片 1：single', '查看图片 2：layer-1', '查看图片 3：layer-2', '查看图片 4：layer-3',
    ]);
    fireEvent.click(collapse);
    expect(screen.getByTestId('layer-stack')).toBeTruthy();
    expect(screen.getByRole('button', { name: '展开 3' }).closest('[data-result-id]')?.getAttribute('data-result-id')).toBe('layer-1');
    expect(mainImageLabels()).toEqual(['查看图片 1：single', '查看图片 2：layer-1']);
  });

  it('[EDIT-21] collapsed layer-group cover hides single-image edits and its menu downloads or saves the whole group', async () => {
    const calls = {
      ...actions(),
      editGateFor: () => 'ready' as const,
      onRepaint: vi.fn(), onRecolor: vi.fn(), onLayer: vi.fn(), onUpscale: vi.fn(),
      onSaveAll: vi.fn(),
    };
    const layer1 = makeResult('layer-1', { prompt: 'layer-1', groupKey: 'layer-group', groupLabel: '分层 · 2 张' });
    const layer2 = makeResult('layer-2', { prompt: 'layer-2', groupKey: 'layer-group', groupLabel: '分层 · 2 张' });
    const { rerender } = render(<ResultGrid results={[layer1, layer2]} hasRunning={false} appMode={false} actions={calls} />);
    const group = screen.getByText('分层 · 2 张').parentElement!.parentElement!;
    fireEvent.click(within(group).getByRole('button', { name: '图片操作' }));
    for (const name of [/局部重绘/, /指定色值换色/, /对这张图分层/, /^4K 重绘/]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByRole('button', { name: '下载' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下载本组' }));
    expect(calls.onDownloadAll).toHaveBeenCalledWith([layer1, layer2]);
    expect(calls.onDownload).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    rerender(<ResultGrid results={[layer1, layer2]} hasRunning={false} appMode actions={calls} />);
    fireEvent.click(screen.getByRole('button', { name: '图片操作' }));
    expect(screen.queryByRole('button', { name: '保存到相册' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存本组' }));
    expect(calls.onSaveAll).toHaveBeenCalledWith([layer1, layer2]);
  });

  it('[EDIT-22] expanded layer cards restore normal single-image edits and download', () => {
    const calls = {
      ...actions(),
      editGateFor: () => 'ready' as const,
      onRepaint: vi.fn(), onRecolor: vi.fn(), onLayer: vi.fn(), onUpscale: vi.fn(),
    };
    const layer1 = makeResult('layer-1', { prompt: 'layer-1', groupKey: 'layer-group', groupLabel: '分层 · 2 张' });
    const layer2 = makeResult('layer-2', { prompt: 'layer-2', groupKey: 'layer-group', groupLabel: '分层 · 2 张' });
    render(<ResultGrid results={[layer1, layer2]} hasRunning={false} appMode={false} actions={calls} />);
    fireEvent.click(screen.getByRole('button', { name: '展开 2' }));
    const firstCard = screen.getAllByRole('button', { name: /^查看图片/ })[0].closest('[data-result-id]') as HTMLElement;
    fireEvent.click(within(firstCard).getByRole('button', { name: '图片操作' }));
    for (const name of [/局部重绘/, /指定色值换色/, /对这张图分层/, /^4K 重绘/]) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    expect(screen.queryByRole('button', { name: '下载本组' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下载' }));
    expect(calls.onDownload).toHaveBeenCalledWith(layer1);
    expect(calls.onDownloadAll).not.toHaveBeenCalled();
  });

  it('groups 10k results in linear time without quadratic index scans', () => {
    const many = Array.from({ length: 10000 }, (_, i) =>
      makeResult(`m-${i}`, i % 2 === 0 ? { groupKey: `g-${i}` } : {}),
    );
    let indexReads = 0;
    const counted = new Proxy(many, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const started = performance.now();
    const items = buildResultRenderItems(counted as ClientResult[]);
    const elapsed = performance.now() - started;
    expect(items).toHaveLength(10000);
    expect(indexReads).toBeLessThan(100000);
    console.info(`[DATA-21] 10k buildResultRenderItems: ${elapsed.toFixed(1)}ms, index reads=${indexReads}`);
    expect(elapsed).toBeLessThan(1000);
  });
});
