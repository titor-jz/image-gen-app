// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react';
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
