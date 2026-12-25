// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FadeInImage } from '@/components/results/FadeInImage';
import { ResultCard } from '@/components/results/ResultCard';
import { ResultGrid, type ResultGridActions } from '@/components/results/ResultGrid';
import { ResultPanel } from '@/components/app/ResultPanel';
import type { BrowserRuntime } from '@/lib/client/runtime';
import { resetStoresForTests, useConfigStore, useSettingsStore, useTaskStore, type ClientResult } from '@/lib/client/state';
import type { BananaEditTarget } from '@/lib/core/banana-edit-target';

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
let urlSeq = 0;

beforeEach(() => {
  urlSeq = 0;
  URL.createObjectURL = vi.fn((_blob: Blob) => `blob:mock-${++urlSeq}`) as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeResult(overrides: Partial<ClientResult> = {}): ClientResult {
  return {
    id: 'r1',
    imageId: 'img-1',
    blob: new Blob(['image'], { type: 'image/png' }),
    mime: 'image/png',
    prompt: '一只在窗边晒太阳的橘猫',
    model: 'gpt-image-2',
    size: '1:1',
    createdAt: 1,
    ...overrides,
  };
}

function makeActions(overrides: Partial<ResultGridActions> = {}): ResultGridActions {
  return {
    onPreview: vi.fn(),
    onDownload: vi.fn(),
    onSaveToGallery: vi.fn(),
    onRemove: vi.fn(),
    onShowLog: vi.fn(),
    onUpscale: vi.fn(),
    onRepaint: vi.fn(),
    onDownloadAll: vi.fn(),
    onSaveAll: vi.fn(),
    ...overrides,
  };
}

describe('FadeInImage', () => {
  it('[UI-17] FadeInImage resets error state when src changes', () => {
    const { rerender } = render(<FadeInImage src='blob:a' alt='图' />);
    fireEvent.error(screen.getByRole('img', { name: '图' }));
    expect(screen.getByRole('img', { name: '图（图片加载失败）' })).toBeTruthy();
    rerender(<FadeInImage src='blob:b' alt='图' />);
    expect(screen.queryByRole('img', { name: /加载失败/ })).toBeNull();
    expect(screen.getByRole('img', { name: '图' }).getAttribute('loading')).toBe('lazy');
  });

  it('[UI-17] FadeInImage ignores a late error from the previous src', () => {
    const { rerender } = render(<FadeInImage src='blob:a' alt='图' />);
    rerender(<FadeInImage src='blob:b' alt='图' />);
    const current = screen.getByRole('img', { name: '图' });
    // 模拟旧 src 的迟到 error：DOM src 已不是当前 src，事件必须被忽略。
    current.setAttribute('src', 'blob:a');
    fireEvent.error(current);
    expect(screen.queryByRole('img', { name: /加载失败/ })).toBeNull();
    expect(current.getAttribute('class')).toContain('opacity-0');
    current.setAttribute('src', 'blob:b');
    fireEvent.load(current);
    expect(current.getAttribute('class')).toContain('opacity-100');
  });

  it('[UI-17] FadeInImage ignores a late load from the previous src', () => {
    const onNatural = vi.fn();
    const onRatio = vi.fn();
    const { rerender } = render(
      <FadeInImage src='blob:a' alt='图' onNatural={onNatural} onRatio={onRatio} />
    );
    rerender(<FadeInImage src='blob:b' alt='图' onNatural={onNatural} onRatio={onRatio} />);
    const current = screen.getByRole('img', { name: '图' });
    current.setAttribute('src', 'blob:a');
    fireEvent.load(current);
    expect(current.getAttribute('class')).toContain('opacity-0');
    expect(onNatural).not.toHaveBeenCalled();
    expect(onRatio).not.toHaveBeenCalled();
  });

  it('[UI-17] FadeInImage fades on load and reports natural dimensions', () => {
    const onNatural = vi.fn();
    const onRatio = vi.fn();
    render(<FadeInImage src='blob:a' alt='图' onNatural={onNatural} onRatio={onRatio} />);
    const img = screen.getByRole('img', { name: '图' });
    expect(img.getAttribute('class')).toContain('opacity-0');
    expect(img.getAttribute('decoding')).toBe('async');
    Object.defineProperty(img, 'naturalWidth', { value: 800, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
    fireEvent.load(img);
    expect(img.getAttribute('class')).toContain('opacity-100');
    expect(onNatural).toHaveBeenCalledWith(800, 600);
    expect(onRatio).toHaveBeenCalledWith(800 / 600);
  });

  it('[UI-17] FadeInImage returns to unloaded state when src changes', () => {
    const { rerender } = render(<FadeInImage src='blob:a' alt='图' />);
    const first = screen.getByRole('img', { name: '图' });
    fireEvent.load(first);
    expect(first.getAttribute('class')).toContain('opacity-100');
    rerender(<FadeInImage src='blob:b' alt='图' />);
    const second = screen.getByRole('img', { name: '图' });
    expect(second).not.toBe(first);
    expect(second.getAttribute('class')).toContain('opacity-0');
  });
});

describe('ResultCard', () => {
  it('[UI-03] main image is a focusable button that activates on Enter and Space', async () => {
    const user = userEvent.setup();
    const onPreview = vi.fn();
    const prompt = '一只在窗边晒太阳的橘猫今天看起来心情特别好';
    render(<ResultCard result={makeResult({ prompt })} position={1} appMode={false} onPreview={onPreview} onDownload={vi.fn()} />);
    const main = screen.getByRole('button', { name: `查看图片 2：${prompt.slice(0, 20)}` });
    expect(main.tagName).toBe('BUTTON');
    expect(main.getAttribute('type')).toBe('button');
    await user.tab();
    expect(document.activeElement).toBe(main);
    await user.keyboard('{Enter}');
    expect(onPreview).toHaveBeenCalledWith('r1');
    await user.keyboard(' ');
    expect(onPreview).toHaveBeenCalledTimes(2);
  });

  it('[UI-03] uses one action trigger; menu rows, confirmations, and download stay inside the sheet', async () => {
    const user = userEvent.setup();
    const parentClick = vi.fn();
    const onPreview = vi.fn();
    const onDownload = vi.fn();
    const onSaveToGallery = vi.fn();
    const onRemove = vi.fn();
    const onShowLog = vi.fn();
    const onUpscale = vi.fn();
    const onRepaint = vi.fn();
    const result = makeResult({ model: 'nano-banana-3', prompt: '可爱的香蕉' });
    render(
      <div onClick={parentClick}>
        <ResultCard result={result} position={0} appMode={false} onPreview={onPreview} onDownload={onDownload}
          onSaveToGallery={onSaveToGallery} onRemove={onRemove} onShowLog={onShowLog} onUpscale={onUpscale} onRepaint={onRepaint} />
      </div>,
    );
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['查看图片 1：可爱的香蕉', '图片操作']);
    for (const button of screen.getAllByRole('button')) expect(button.getAttribute('type')).toBe('button');
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('note').textContent).toBe('🍌 以下图片编辑会调用所选香蕉模型并产生额外费用，以你的渠道实际计费为准；下载和移除图片不收费。');
    expect(screen.getByRole('note').querySelector('[aria-hidden="true"]')?.textContent).toBe('🍌 ');
    expect(screen.getByText('涂抹要改的区域 · 调用香蕉模型，额外计费')).toBeTruthy();
    expect(screen.getByText('重新生成 · 调用香蕉模型，额外计费')).toBeTruthy();
    expect(screen.queryByText(/6 积分/)).toBeNull();
    for (const name of [/局部重绘…/, /^4K 重绘/, /查看日志/, /下载/, /移除图片/]) expect(screen.getByRole('button', { name })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /局部重绘…/ }));
    expect(onRepaint).toHaveBeenCalledWith(result.id);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    await user.click(screen.getByRole('button', { name: /^4K 重绘/ }));
    expect(screen.getByText('会再次调用所选香蕉模型并产生额外费用，以你的渠道实际计费为准。4K 重绘会重新生成一张图，无法撤销。')).toBeTruthy();
    expect(screen.queryByText(/Nano Banana 3|6 积分/)).toBeNull();
    expect(onUpscale).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '取消' }));
    await user.click(screen.getByRole('button', { name: /^4K 重绘/ }));
    const confirm = screen.getByRole('button', { name: '确认 4K 重绘' });
    fireEvent.click(confirm); fireEvent.click(confirm);
    await waitFor(() => expect(onUpscale).toHaveBeenCalledWith(result.id));
    expect(onUpscale).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    await user.click(screen.getByRole('button', { name: '查看日志' }));
    expect(onShowLog).toHaveBeenCalledWith(result.id);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    await user.click(screen.getByRole('button', { name: '移除图片' }));
    expect(onRemove).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '确认移除' }));
    expect(onRemove).toHaveBeenCalledWith(result.id);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    await user.click(screen.getByRole('button', { name: '下载' }));
    expect(onDownload).toHaveBeenCalledWith(result);
    expect(onSaveToGallery).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('[UI-03] appMode shows 保存到相册 and missing callbacks hide rows', async () => {
    const user = userEvent.setup();
    const onDownload = vi.fn(); const onSaveToGallery = vi.fn();
    const result = makeResult();
    const { rerender } = render(<ResultCard result={result} position={0} appMode onPreview={vi.fn()} onDownload={onDownload} onSaveToGallery={onSaveToGallery} />);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    expect(screen.queryByRole('note')).toBeNull();
    await user.click(screen.getByRole('button', { name: '保存到相册' }));
    expect(onSaveToGallery).toHaveBeenCalledWith(result);
    expect(onDownload).not.toHaveBeenCalled();
    rerender(<ResultCard result={result} position={0} appMode={false} onPreview={vi.fn()} onDownload={onDownload} />);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    expect(screen.queryByRole('button', { name: /局部重绘/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^4K 重绘/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '查看日志' })).toBeNull();
    expect(screen.queryByRole('button', { name: '移除图片' })).toBeNull();
    expect(screen.getByRole('button', { name: '下载' })).toBeTruthy();
  });

  it('[UI-03] edit rows follow the raster/target gate, including non-banana source models', async () => {
    const user = userEvent.setup();
    const props = { position: 0, appMode: false, onPreview: vi.fn(), onDownload: vi.fn(), onUpscale: vi.fn(), onRepaint: vi.fn() };
    const { rerender } = render(<ResultCard {...props} result={makeResult({ model: 'gpt-image-2' })} />);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    expect(screen.getByRole('button', { name: /局部重绘…/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^4K 重绘/ })).toBeTruthy();
    rerender(<ResultCard {...props} result={makeResult({ model: 'nano-banana-3', mime: 'image/svg+xml' })} />);
    expect(screen.queryByRole('button', { name: /局部重绘/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^4K 重绘/ })).toBeNull();
    rerender(<ResultCard {...props} result={makeResult({ model: 'gpt-image-2' })} editGate='needs-banana-target' />);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByText('需要配置可用的香蕉模型节点与 Key')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^4K 重绘/ })).toBeNull();
    rerender(<ResultCard {...props} editGate='ready' result={makeResult({ model: 'gpt-image-2' })} />);
    expect(screen.getByRole('button', { name: /局部重绘…/ })).toBeTruthy();
  });

  it('[TARGET-UI-01] lets a non-banana source choose a full-tier banana target for all four edits', async () => {
    const user = userEvent.setup();
    const onRepaint = vi.fn();
    const onRecolor = vi.fn();
    const onUpscale = vi.fn();
    const onLayer = vi.fn();
    const targets: BananaEditTarget[] = [
      { nodeId: 'node-a', nodeName: '香蕉节点 A', model: 'nano-banana-3', modelName: 'Nano Banana 3' },
      { nodeId: 'node-b', nodeName: '香蕉节点 B', model: 'gemini-nano-banana-3', modelName: 'Nano Banana 3 Pro' },
    ];
    const result = makeResult({ id: 'gpt-src', model: 'gpt-image-2.6', quality: '2k' });
    render(<ResultCard result={result} position={0} appMode={false} onPreview={vi.fn()} onDownload={vi.fn()}
      onRepaint={onRepaint} onRecolor={onRecolor} onUpscale={onUpscale} onLayer={onLayer} bananaTargets={targets} />);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    expect(screen.getByRole('note').textContent).toBe('🍌 以下图片编辑会调用所选香蕉模型并产生额外费用，以你的渠道实际计费为准；下载和移除图片不收费。');
    let picker = screen.getByLabelText('用于编辑的香蕉模型') as HTMLSelectElement;
    expect(within(picker).getAllByRole('option').map((option) => option.textContent)).toEqual([
      '香蕉节点 A · nano-banana-3', '香蕉节点 B · gemini-nano-banana-3',
    ]);
    await user.selectOptions(picker, 'node-b::gemini-nano-banana-3');
    await user.click(screen.getByRole('button', { name: /指定色值换色…/ }));
    expect(onRecolor).toHaveBeenLastCalledWith('gpt-src', targets[1]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await user.click(screen.getByRole('button', { name: '图片操作' }));
    picker = screen.getByLabelText('用于编辑的香蕉模型') as HTMLSelectElement;
    expect(picker.value).toBe('node-b::gemini-nano-banana-3');
    await user.click(screen.getByRole('button', { name: /局部重绘…/ }));
    expect(onRepaint).toHaveBeenLastCalledWith('gpt-src', targets[1]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await user.click(screen.getByRole('button', { name: '图片操作' }));
    await user.click(screen.getByRole('button', { name: /^4K 重绘/ }));
    expect(screen.getByText('会再次调用香蕉模型（香蕉节点 B · gemini-nano-banana-3）并产生额外费用，以你的渠道实际计费为准。4K 重绘会重新生成一张图，无法撤销。')).toBeTruthy();
    expect(screen.queryByText(/Nano Banana 3 Pro|6 积分/)).toBeNull();
    expect((screen.getByLabelText('用于编辑的香蕉模型') as HTMLSelectElement).value).toBe('node-b::gemini-nano-banana-3');
    await user.click(screen.getByRole('button', { name: '确认 4K 重绘' }));
    await waitFor(() => expect(onUpscale).toHaveBeenCalledWith('gpt-src', targets[1]));

    await user.click(screen.getByRole('button', { name: '图片操作' }));
    await user.click(screen.getByRole('button', { name: /对这张图分层…/ }));
    expect(screen.getByText('会把这张图交给所选香蕉模型（香蕉节点 B · gemini-nano-banana-3）拆成同画幅的独立图层，原图会保留。会再次调用模型并产生额外费用，以你的渠道实际计费为准。')).toBeTruthy();
    expect(screen.getByText('确认后会调用所选香蕉模型（香蕉节点 B · gemini-nano-banana-3），额外计费')).toBeTruthy();
    await user.selectOptions(screen.getByLabelText('分层数量'), '4');
    expect(screen.getByText(/预计耗时：约 2–5 分钟（仅实测 3 层 1K 约 105 秒；当前 4 层 2K 未实测/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '确认分层' }));
    await waitFor(() => expect(onLayer).toHaveBeenCalledWith('gpt-src', 4, targets[1]));
  });

  it('[TARGET-UI-02] ResultPanel shows a configuration hint when no banana target is available', async () => {
    const user = userEvent.setup();
    resetStoresForTests();
    try {
      useConfigStore.setState({
        profiles: [{ id: 'node-a', name: '节点 A', baseUrl: 'https://a.example/v1', apiKey: 'sk-a', proxyUrl: '' }],
        activeId: 'node-a', catalog: [],
      });
      useTaskStore.setState({ results: [makeResult({ id: 'no-target', model: 'gpt-image-2.6', nodeId: 'node-a' })], tasks: [], loadingCount: 0, error: undefined, errorCode: undefined });
      render(<ResultPanel runtime={{ engine: {} } as unknown as BrowserRuntime} />);
      await user.click(screen.getByRole('button', { name: '图片操作' }));
      expect(screen.getByText('需要配置可用的香蕉模型节点与 Key')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^4K 重绘/ })).toBeNull();
    } finally {
      resetStoresForTests();
    }
  });

  it('[TARGET-UI-03] ResultPanel computes a catalog banana target for a gpt-image source and passes it to the engine', async () => {
    const user = userEvent.setup();
    resetStoresForTests();
    try {
      const upscale = vi.fn(async () => {});
      useConfigStore.setState({
        profiles: [
          { id: 'node-gpt', name: 'GPT 节点', baseUrl: 'https://gpt.example/v1', apiKey: 'sk-gpt', proxyUrl: '' },
          { id: 'node-banana', name: '香蕉节点', baseUrl: 'https://banana.example/v1', apiKey: 'sk-banana', proxyUrl: '' },
        ],
        activeId: 'node-gpt',
        catalog: [
          { modelId: 'gpt-image-2.6', name: 'ChatGPT Image 2.6', nodes: [{ nodeId: 'node-gpt', nodeName: 'GPT 节点' }] },
          { modelId: 'nano-banana-3', name: 'Nano Banana 3', nodes: [{ nodeId: 'node-banana', nodeName: '香蕉节点' }] },
        ],
      });
      useTaskStore.setState({ results: [makeResult({ id: 'gpt-panel', model: 'gpt-image-2.6', nodeId: 'node-gpt' })], tasks: [], loadingCount: 0, error: undefined, errorCode: undefined });
      render(<ResultPanel runtime={{ engine: { upscale } } as unknown as BrowserRuntime} />);
      await user.click(screen.getByRole('button', { name: '图片操作' }));
      expect(screen.queryByText('需要配置可用的香蕉模型节点与 Key')).toBeNull();
      const picker = screen.getByLabelText('用于编辑的香蕉模型') as HTMLSelectElement;
      expect(picker.value).toBe('node-banana::nano-banana-3');
      await user.click(screen.getByRole('button', { name: /^4K 重绘/ }));
      await user.click(screen.getByRole('button', { name: '确认 4K 重绘' }));
      await waitFor(() => expect(upscale).toHaveBeenCalledWith('gpt-panel', {
        nodeId: 'node-banana', nodeName: '香蕉节点', model: 'nano-banana-3', modelName: 'Nano Banana 3',
      }));
    } finally {
      resetStoresForTests();
    }
  });

  it('[EDIT-03] renders 查看日志 only when showLogFor allows it', async () => {
    const user = userEvent.setup();
    const a = makeResult({ id: 'log-a', model: 'nano-banana-3' });
    const actions = makeActions();
    const { rerender } = render(<ResultGrid results={[a]} hasRunning={false} appMode={false} actions={{ ...actions, showLogFor: () => false }} />);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    expect(screen.queryByRole('button', { name: '查看日志' })).toBeNull();
    rerender(<ResultGrid results={[a]} hasRunning={false} appMode={false} actions={{ ...actions, showLogFor: () => true }} />);
    await user.click(screen.getByRole('button', { name: '查看日志' }));
    expect(actions.onShowLog).toHaveBeenCalledWith('log-a');
  });

  it('[EDIT-12] exposes 指定色值换色… only when ready and routes the recolor callback', async () => {
    const user = userEvent.setup();
    const onRecolor = vi.fn();
    const result = makeResult({ model: 'nano-banana-3' });
    const { rerender } = render(<ResultCard result={result} position={0} appMode={false} onPreview={vi.fn()} onDownload={vi.fn()} onRecolor={onRecolor} />);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    await user.click(screen.getByRole('button', { name: /指定色值换色…/ }));
    expect(onRecolor).toHaveBeenCalledWith(result.id);
    rerender(<ResultCard result={result} position={0} appMode={false} onPreview={vi.fn()} onDownload={vi.fn()} onRecolor={onRecolor} editGate='needs-banana-target' />);
    await user.click(screen.getByRole('button', { name: '图片操作' }));
    expect(screen.queryByRole('button', { name: /指定色值换色…/ })).toBeNull();
  });

  it('[EDIT-17] manual layer row is ready/raster-only and confirms with a chosen 2–5 count', async () => {
    const user = userEvent.setup();
    const onLayer = vi.fn();
    const previous = useSettingsStore.getState().bananaLayerCount;
    useSettingsStore.setState({ bananaLayerCount: 3 });
    try {
      const result = makeResult({ model: 'nano-banana-3' });
      const base = { position: 0, appMode: false, onPreview: vi.fn(), onDownload: vi.fn(), onLayer };
      const { rerender } = render(<ResultCard result={result} {...base} />);
      await user.click(screen.getByRole('button', { name: '图片操作' }));
      await user.click(screen.getByRole('button', { name: /对这张图分层…/ }));
      expect(onLayer).not.toHaveBeenCalled();
      const select = screen.getByLabelText('分层数量') as HTMLSelectElement;
      expect(select.value).toBe('3');
      expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['2 层', '3 层', '4 层', '5 层']);
      expect(screen.getByText('会把这张图交给所选香蕉模型拆成同画幅的独立图层，原图会保留。会再次调用模型并产生额外费用，以你的渠道实际计费为准。')).toBeTruthy();
    expect(screen.getByText('确认后会调用所选香蕉模型，额外计费')).toBeTruthy();
      await user.selectOptions(select, '4');
      expect(onLayer).not.toHaveBeenCalled();
      const confirm = screen.getByRole('button', { name: '确认分层' });
      fireEvent.click(confirm); fireEvent.click(confirm);
      await waitFor(() => expect(onLayer).toHaveBeenCalledWith(result.id, 4));
      expect(onLayer).toHaveBeenCalledTimes(1);
      await user.click(screen.getByRole('button', { name: '图片操作' }));
      await user.click(screen.getByRole('button', { name: /对这张图分层…/ }));
      expect((screen.getByLabelText('分层数量') as HTMLSelectElement).value).toBe('3');
      await user.click(screen.getByRole('button', { name: '取消' }));
      rerender(<ResultCard {...base} result={makeResult({ id: 'svg', model: 'nano-banana-3', mime: 'image/svg+xml' })} editGate='ready' />);
      expect(screen.queryByRole('button', { name: /对这张图分层…/ })).toBeNull();
      rerender(<ResultCard {...base} result={result} editGate='needs-banana-target' />);
      expect(screen.queryByRole('button', { name: /对这张图分层…/ })).toBeNull();
      expect(screen.getByText('需要配置可用的香蕉模型节点与 Key')).toBeTruthy();
    } finally {
      useSettingsStore.setState({ bananaLayerCount: previous });
    }
  });

  it('[EDIT-17] ResultGrid forwards the confirmed layer count to onLayer', async () => {
    const user = userEvent.setup();
    const previous = useSettingsStore.getState().bananaLayerCount;
    useSettingsStore.setState({ bananaLayerCount: 5 });
    try {
      const onLayer = vi.fn();
      const result = makeResult({ id: 'layer-grid', model: 'nano-banana-3' });
      render(<ResultGrid results={[result]} hasRunning={false} appMode={false} actions={makeActions({ onLayer })} />);
      await user.click(screen.getByRole('button', { name: '图片操作' }));
      await user.click(screen.getByRole('button', { name: /对这张图分层…/ }));
      const select = screen.getByLabelText('分层数量') as HTMLSelectElement;
      expect(select.value).toBe('5');
      await user.selectOptions(select, '2');
      await user.click(screen.getByRole('button', { name: '确认分层' }));
      await waitFor(() => expect(onLayer).toHaveBeenCalledWith(result.id, 2));
    } finally {
      useSettingsStore.setState({ bananaLayerCount: previous });
    }
  });

  it('[EDIT-18] manual layer confirmation closes the dialog immediately while layerResult is still pending', async () => {
    const user = userEvent.setup();
    resetStoresForTests();
    try {
      const layerResult = vi.fn(() => new Promise<void>(() => {}));
      useConfigStore.setState({
        profiles: [{ id: 'node-a', name: '节点 A', baseUrl: 'https://a.example/v1', apiKey: 'sk-a', proxyUrl: '' }],
        activeId: 'node-a',
        catalog: [{ modelId: 'nano-banana-3', name: 'Nano Banana 3', nodes: [{ nodeId: 'node-a', nodeName: '节点 A' }] }],
      });
      useTaskStore.setState({
        results: [makeResult({ id: 'layer-panel', model: 'nano-banana-3', nodeId: 'node-a' })],
        tasks: [], loadingCount: 0, error: undefined, errorCode: undefined,
      });
      render(<ResultPanel runtime={{ engine: { layerResult } } as unknown as BrowserRuntime} />);
      await user.click(screen.getByRole('button', { name: '图片操作' }));
      await user.click(screen.getByRole('button', { name: /对这张图分层…/ }));
      expect((screen.getByLabelText('分层数量') as HTMLSelectElement).value).toBe('5');
      await user.click(screen.getByRole('button', { name: '确认分层' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(layerResult).toHaveBeenCalledWith('layer-panel', 5, {
        nodeId: 'node-a', nodeName: '节点 A', model: 'nano-banana-3', modelName: 'Nano Banana 3',
      });
    } finally {
      resetStoresForTests();
    }
  });

  it('[UI-32] lazy applies, card has no per-card animation classes and no animated size hover', async () => {
    const prompt = '懒加载和动画类的检查';
    const { container } = render(<ResultCard result={makeResult({ prompt })} position={0} appMode={false} onPreview={vi.fn()} onDownload={vi.fn()} />);
    const img = await screen.findByRole('img', { name: prompt });
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(img.getAttribute('decoding')).toBe('async');
    expect(img.getAttribute('draggable')).toBe('false');
    for (const el of Array.from(container.querySelectorAll('*'))) {
      const cls = el.getAttribute('class') ?? '';
      expect(cls).not.toContain('group-hover:scale');
      expect(cls).not.toContain('transition-slow');
      expect(cls).not.toContain('animate-fade-up');
    }
  });

  it('[UI-32] shows GIF/SVG/透明 badges, checkerboard and the persistent info bar verbatim', async () => {
    const result = makeResult({ mime: 'image/gif', hasAlpha: true, nodeName: '节点甲', actualWidth: 1024, actualHeight: 1536 });
    const { container, rerender } = render(<ResultCard result={result} position={0} appMode={false} onPreview={vi.fn()} onDownload={vi.fn()} />);
    expect(screen.getByText('GIF')).toBeTruthy();
    expect(screen.getByText('透明')).toBeTruthy();
    expect(screen.getByText('节点甲 · gpt-image-2 · 1024×1536')).toBeTruthy();
    expect(screen.queryByText('SVG')).toBeNull();
    const root = container.firstElementChild as HTMLElement;
    expect(root.style.backgroundImage).toContain('linear-gradient');
    rerender(<ResultCard result={makeResult({ id: 'r2', mime: 'image/svg+xml' })} position={1} appMode={false} onPreview={vi.fn()} onDownload={vi.fn()} />);
    expect(screen.getByText('SVG')).toBeTruthy();
    expect(screen.getByText('gpt-image-2')).toBeTruthy();
  });

  it('[UI-32] sets known aspect ratios from result.size and follows natural ratio for auto', async () => {
    const { container, rerender } = render(<ResultCard result={makeResult({ size: '16:9' })} position={0} appMode={false} onPreview={vi.fn()} onDownload={vi.fn()} />);
    const root = container.firstElementChild as HTMLElement;
    expect(parseFloat(root.style.aspectRatio)).toBeCloseTo(16 / 9);
    rerender(<ResultCard result={makeResult({ id: 'r2', size: 'auto', prompt: '自动宽高比' })} position={1} appMode={false} onPreview={vi.fn()} onDownload={vi.fn()} />);
    expect(parseFloat(root.style.aspectRatio)).toBeCloseTo(1);
    const img = await screen.findByRole('img', { name: '自动宽高比' });
    Object.defineProperty(img, 'naturalWidth', { value: 1200, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
    fireEvent.load(img);
    await waitFor(() => expect(parseFloat(root.style.aspectRatio)).toBeCloseTo(2));
  });
});

describe('ResultGrid', () => {
  it('[UI-32] renders both empty copies for idle and running states', () => {
    const actions = makeActions();
    const { rerender } = render(<ResultGrid results={[]} hasRunning={false} appMode={false} actions={actions} />);
    expect(screen.getByRole('heading', { name: '空图库' })).toBeTruthy();
    expect(screen.getByText('写入提示词并点生成，结果会一张张落到这里')).toBeTruthy();
    expect(screen.queryByText('输出图库')).toBeNull();
    rerender(<ResultGrid results={[]} hasRunning appMode={false} actions={actions} />);
    expect(screen.getByRole('heading', { name: '生成中' })).toBeTruthy();
    expect(screen.getByText('任务进行中，完成后将在此展示')).toBeTruthy();
  });

  it('[UI-32] shows header count and only shows 全部下载/全部保存 for more than one result', () => {
    const actions = makeActions();
    const a = makeResult({ id: 'a', prompt: '甲图' });
    const b = makeResult({ id: 'b', prompt: '乙图' });
    const { rerender } = render(<ResultGrid results={[a]} hasRunning={false} appMode={false} actions={actions} />);
    expect(screen.getByText('输出图库')).toBeTruthy();
    expect(screen.getByText('1')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '全部下载' })).toBeNull();
    rerender(<ResultGrid results={[a, b]} hasRunning={false} appMode={false} actions={actions} />);
    fireEvent.click(screen.getByRole('button', { name: '全部下载' }));
    expect(actions.onDownloadAll).toHaveBeenCalledWith([a, b]);
    expect(actions.onSaveAll).not.toHaveBeenCalled();
    rerender(<ResultGrid results={[a, b]} hasRunning={false} appMode actions={actions} />);
    fireEvent.click(screen.getByRole('button', { name: '全部保存' }));
    expect(actions.onSaveAll).toHaveBeenCalledWith([a, b]);
    expect(screen.queryByRole('button', { name: '全部下载' })).toBeNull();
  });

  it('[UI-32] uses the old adaptive grid columns and the single-image max width', () => {
    const actions = makeActions();
    const make = (n: number) => Array.from({ length: n }, (_, i) => makeResult({ id: `grid-${i}`, prompt: `图 ${i}` }));
    const { container, rerender } = render(<ResultGrid results={make(1)} hasRunning={false} appMode={false} actions={actions} />);
    const grid = () => container.querySelector('[data-testid="result-grid"]') as HTMLElement;
    expect(grid().className).toContain('grid-cols-1');
    expect(grid().className).toContain('max-w-2xl');
    expect(grid().style.maxWidth).toContain('68dvh');
    rerender(<ResultGrid results={make(2)} hasRunning={false} appMode={false} actions={actions} />);
    expect(grid().className).toContain('grid-cols-2');
    expect(grid().className).toContain('max-w-3xl');
    rerender(<ResultGrid results={make(3)} hasRunning={false} appMode={false} actions={actions} />);
    expect(grid().className).toContain('lg:grid-cols-3');
    rerender(<ResultGrid results={make(4)} hasRunning={false} appMode={false} actions={actions} />);
    expect(grid().className).toContain('xl:grid-cols-4');
  });
});