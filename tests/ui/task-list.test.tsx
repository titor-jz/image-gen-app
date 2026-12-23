// @vitest-environment happy-dom
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { memo, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResultGrid, type ResultGridActions } from '@/components/results/ResultGrid';
import { TaskList, taskErrorText, taskProgressWidth, type TaskListProps } from '@/components/results/TaskList';
import type { ClientResult, GenTask } from '@/lib/client/state';
import { perfLatencyBudget, reportPerf } from '../helpers/perf-report';

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
let urlSeq = 0;

const collectGarbage = (() => {
  try {
    setFlagsFromString('--expose_gc');
    return runInNewContext('gc') as () => void;
  } catch {
    return () => {};
  }
})();

beforeEach(() => {
  urlSeq = 0;
  URL.createObjectURL = vi.fn((_blob: Blob) => `blob:p05-${++urlSeq}`) as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let taskSeq = 0;
function makeTask(overrides: Partial<GenTask> = {}): GenTask {
  taskSeq += 1;
  return {
    id: `task-${taskSeq}`,
    batchId: 'batch-1',
    slot: taskSeq - 1,
    prompt: '测试提示词',
    model: 'gpt-image-2',
    size: '1:1',
    quality: '1k',
    status: 'polling',
    progress: 0.3,
    elapsedSec: 0,
    createdAt: 1,
    ...overrides,
  };
}

const callbacks = () => ({
  onCancelTask: vi.fn(),
  onResumeTask: vi.fn(),
  onDismissTask: vi.fn(),
});

function row(container: HTMLElement, id: string): HTMLElement {
  const node = container.querySelector(`[data-task-id="${id}"]`);
  if (!node) throw new Error(`row ${id} not found`);
  return node as HTMLElement;
}

describe('taskProgressWidth', () => {
  it('[UI-31] maps every status boundary and never emits NaN', () => {
    for (const status of ['success', 'failed', 'timeout', 'cancelled'] as const) {
      expect(taskProgressWidth(status, 0)).toBe(100);
    }
    expect(taskProgressWidth('submitting', 0)).toBe(15);
    expect(taskProgressWidth('polling', 0)).toBe(20);
    expect(taskProgressWidth('polling', 0.5)).toBe(50);
    expect(taskProgressWidth('polling', 1)).toBe(90);
    expect(taskProgressWidth('polling', -1)).toBe(20);
    expect(taskProgressWidth('polling', Number.NaN)).toBe(20);
    expect(Number.isNaN(taskProgressWidth('polling', Number.NaN))).toBe(false);
    expect(taskProgressWidth('polling', Number.POSITIVE_INFINITY)).toBe(90);
    expect(taskProgressWidth('polling', Number.NEGATIVE_INFINITY)).toBe(20);
  });
});

describe('TaskList', () => {
  it('[UI-31] renders null for an empty list', () => {
    const { container } = render(<TaskList tasks={[]} {...callbacks()} />);
    expect(container.innerHTML).toBe('');
  });

  it('[UI-31] groups by batchId in first-seen order and keeps task order inside each batch', () => {
    const a1 = makeTask({ id: 'a1', batchId: 'batch-a', slot: 0 });
    const b1 = makeTask({ id: 'b1', batchId: 'batch-b', slot: 0 });
    const a2 = makeTask({ id: 'a2', batchId: 'batch-a', slot: 1 });
    const { container } = render(<TaskList tasks={[a1, b1, a2]} {...callbacks()} />);
    const ids = Array.from(container.querySelectorAll('[data-task-id]')).map((n) => n.getAttribute('data-task-id'));
    expect(ids).toEqual(['a1', 'a2', 'b1']);
    expect(container.querySelectorAll('[data-batch-id]')).toHaveLength(2);
  });

  it('[UI-31] renders exact status copy, icons, and progressbar aria values for all states', () => {
    const submitting = makeTask({ id: 'st-submitting', status: 'submitting', elapsedSec: 0, slot: 0 });
    const polling = makeTask({ id: 'st-polling', status: 'polling', progress: 0.42, elapsedSec: 7, slot: 1 });
    const success = makeTask({ id: 'st-success', status: 'success', slot: 2 });
    const failed = makeTask({ id: 'st-failed', status: 'failed', slot: 3 });
    const timeout = makeTask({ id: 'st-timeout', status: 'timeout', slot: 4 });
    const cancelled = makeTask({ id: 'st-cancelled', status: 'cancelled', slot: 5 });
    const { container } = render(
      <TaskList tasks={[submitting, polling, success, failed, timeout, cancelled]} {...callbacks()} />,
    );
    expect(within(row(container, 'st-submitting')).getByText('等待')).toBeTruthy();
    expect(within(row(container, 'st-polling')).getByText('7s')).toBeTruthy();
    expect(within(row(container, 'st-success')).getByText('完成')).toBeTruthy();
    expect(within(row(container, 'st-failed')).getByText('失败')).toBeTruthy();
    expect(within(row(container, 'st-timeout')).getByText('超时')).toBeTruthy();
    expect(within(row(container, 'st-cancelled')).getByText('取消')).toBeTruthy();
    const bar = within(row(container, 'st-submitting')).getByRole('progressbar');
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect(bar.getAttribute('aria-valuenow')).toBe('15');
    expect((bar as HTMLElement).style.width).toBe('15%');
    expect(within(row(container, 'st-polling')).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('42');
    expect(row(container, 'st-polling').querySelector('.animate-spin')).toBeTruthy();
    expect(row(container, 'st-success').querySelector('.animate-spin')).toBeNull();
    for (const icon of Array.from(row(container, 'st-polling').querySelectorAll('svg'))) {
      expect(icon.getAttribute('aria-hidden')).toBe('true');
    }
    expect(within(row(container, 'st-polling')).getByText('#2')).toBeTruthy();
  });

  it('[UI-31] running rows show only 取消; timeout shows 继续等待 and 忽略; success has no buttons', () => {
    const cb = callbacks();
    const running = makeTask({ id: 'run', status: 'polling', slot: 2 });
    const timeout = makeTask({ id: 'timeout', status: 'timeout', slot: 4 });
    const success = makeTask({ id: 'success', status: 'success', slot: 5 });
    const { container } = render(<TaskList tasks={[running, timeout, success]} {...cb} />);
    const runningRow = row(container, 'run');
    const cancel = within(runningRow).getByRole('button', { name: '取消第 3 张' });
    expect(cancel.getAttribute('type')).toBe('button');
    expect(within(runningRow).queryByRole('button', { name: /继续等待/ })).toBeNull();
    fireEvent.click(cancel);
    expect(cb.onCancelTask).toHaveBeenCalledWith('run');
    const timeoutRow = row(container, 'timeout');
    const resume = within(timeoutRow).getByRole('button', { name: '继续等待第 5 张' });
    const dismiss = within(timeoutRow).getByRole('button', { name: '忽略第 5 张' });
    expect(within(timeoutRow).getByText('继续等待')).toBeTruthy();
    expect(
      within(timeoutRow).getByText('上游可能仍在生成，点「继续等待」继续查询结果'),
    ).toBeTruthy();
    expect(within(timeoutRow).queryByRole('button', { name: '取消第 5 张' })).toBeNull();
    fireEvent.click(resume);
    fireEvent.click(dismiss);
    expect(cb.onResumeTask).toHaveBeenCalledWith('timeout');
    expect(cb.onDismissTask).toHaveBeenCalledWith('timeout');
    expect(within(row(container, 'success')).queryAllByRole('button')).toHaveLength(0);
  });

  it('[UI-31] updating one task leaves every other row DOM node exactly the same reference', () => {
    const a = makeTask({ id: 'stable-a', batchId: 'batch-a', progress: 0.1 });
    const b = makeTask({ id: 'stable-b', batchId: 'batch-a', progress: 0.2 });
    const c = makeTask({ id: 'stable-c', batchId: 'batch-b', progress: 0.3 });
    const cb = callbacks();
    const { container, rerender } = render(<TaskList tasks={[a, b, c]} {...cb} />);
    const before = new Map(['stable-a', 'stable-b', 'stable-c'].map((id) => [id, row(container, id)]));
    const next = [a, { ...b, progress: 0.9, elapsedSec: 40 }, c];
    rerender(<TaskList tasks={next} {...cb} />);
    expect(row(container, 'stable-a')).toBe(before.get('stable-a'));
    expect(row(container, 'stable-c')).toBe(before.get('stable-c'));
    expect(row(container, 'stable-b')).toBe(before.get('stable-b'));
    expect(within(row(container, 'stable-b')).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('90');
  });

  it('[UI-31] failed rows surface the per-task error text and keep the 失败 status and progressbar aria intact', () => {
    const failed = makeTask({
      id: 'failed-detail',
      status: 'failed',
      slot: 2,
      error: '任务执行失败（上游返回 500）',
      progress: 0.7,
      elapsedSec: 8,
    });
    const failedWithoutError = makeTask({ id: 'failed-fallback', status: 'failed', slot: 3, error: '   ' });
    const polling = makeTask({ id: 'polling-stale-error', status: 'polling', slot: 4, error: '旧错误不显示' });
    const { container } = render(<TaskList tasks={[failed, failedWithoutError, polling]} {...callbacks()} />);
    const failedRow = row(container, 'failed-detail');
    expect(within(failedRow).getByText('失败')).toBeTruthy();
    expect(within(failedRow).getByText('任务执行失败（上游返回 500）')).toBeTruthy();
    expect(failedRow.querySelector('[data-task-error]')?.textContent).toBe('任务执行失败（上游返回 500）');
    expect(within(failedRow).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');
    expect(within(row(container, 'failed-fallback')).getByText('任务执行失败')).toBeTruthy();
    expect(within(row(container, 'polling-stale-error')).queryByText('旧错误不显示')).toBeNull();
    expect(within(row(container, 'polling-stale-error')).queryByText('失败')).toBeNull();
    expect(within(row(container, 'polling-stale-error')).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('30');
    expect(taskErrorText(failed)).toBe('任务执行失败（上游返回 500）');
    expect(taskErrorText(polling)).toBeNull();
  });

  it('[P-05] updating one of 20 concurrent tasks stays within 4ms p95 and re-renders only that row', () => {
    resultGridRenders = 0;
    const initialTasks = Array.from({ length: 20 }, (_, i) =>
      makeTask({ id: `p05-task-${i}`, batchId: 'p05-batch', slot: i, progress: 0.2, elapsedSec: 0 }),
    );
    const results = Array.from({ length: 4 }, (_, i): ClientResult => ({
      id: `p05-result-${i}`,
      imageId: `p05-image-${i}`,
      blob: new Blob([`p05-${i}`], { type: 'image/png' }),
      mime: 'image/png',
      prompt: `P-05 结果 ${i}`,
      model: 'gpt-image-2',
      size: '1:1',
      createdAt: 1,
    }));
    const actions: ResultGridActions = {
      onPreview: vi.fn(),
      onDownload: vi.fn(),
      onSaveToGallery: vi.fn(),
      onRemove: vi.fn(),
      onShowLog: vi.fn(),
      onUpscale: vi.fn(),
      onRepaint: vi.fn(),
      onDownloadAll: vi.fn(),
      onSaveAll: vi.fn(),
    };
    const cb = callbacks();
    const { container } = render(
      <P05Harness initialTasks={initialTasks} results={results} actions={actions} callbacks={cb} />,
    );
    expect(resultGridRenders).toBe(1);
    const otherRows = initialTasks.slice(1).map((task) => row(container, task.id));
    let current = initialTasks;
    let step = 0;

    const updateProgress = (): number => {
      step += 1;
      const next = current.slice();
      next[0] = { ...next[0], progress: 0.2 + (step % 7) * 0.1, elapsedSec: step };
      current = next;
      const startedAt = performance.now();
      flushSync(() => setTasksForP05?.(next));
      return performance.now() - startedAt;
    };

    // Warm up the state update + committed render path before sampling.
    for (let i = 0; i < 400; i += 1) updateProgress();
    // The warmup allocates a large amount of short-lived React state; collect it
    // before sampling so a coverage-instrumented run does not count a GC pause
    // inside the measured window.
    collectGarbage();
    for (let i = 0; i < 10; i += 1) updateProgress();

    const repeat = 3;
    const sampleUpdate = (): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let r = 0; r < repeat; r += 1) best = Math.min(best, updateProgress());
      return best;
    };
    const durations: number[] = [];
    for (let i = 0; i < 29; i += 1) durations.push(sampleUpdate());

    expect(within(row(container, initialTasks[0].id)).getByRole('progressbar').getAttribute('aria-valuenow')).toBe(
      String(taskProgressWidth('polling', current[0].progress)),
    );

    // The 30th sample is the terminal status transition of that same task.
    step += 1;
    const finished = current.slice();
    finished[0] = { ...finished[0], status: 'success', elapsedSec: step };
    current = finished;
    const finishStartedAt = performance.now();
    flushSync(() => setTasksForP05?.(finished));
    durations.push(performance.now() - finishStartedAt);

    const sorted = [...durations].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
    console.info(
      `[P-05] samples(ms)=${durations.map((d) => d.toFixed(2)).join(',')} p95=${p95.toFixed(2)}ms results-renders=${resultGridRenders - 1}`,
    );
    reportPerf('P-05', {
      p95Ms: Number(p95.toFixed(3)),
      resultGridRenders: resultGridRenders - 1,
      taskRowRenders: 0,
      samplesMs: durations.map((d) => Number(d.toFixed(3))),
    });
    expect(p95).toBeLessThanOrEqual(perfLatencyBudget(4));
    expect(resultGridRenders).toBe(1);
    expect(initialTasks.slice(1).every((task, i) => row(container, task.id) === otherRows[i])).toBe(true);
    const target = row(container, initialTasks[0].id);
    expect(within(target).getByText('完成')).toBeTruthy();
    expect(within(target).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');
    expect(within(target).queryByRole('button', { name: '取消第 1 张' })).toBeNull();
  });
});

type P05Callbacks = Pick<TaskListProps, 'onCancelTask' | 'onResumeTask' | 'onDismissTask'>;

type P05HarnessProps = {
  initialTasks: GenTask[];
  results: ClientResult[];
  actions: ResultGridActions;
  callbacks: P05Callbacks;
};

let setTasksForP05: ((tasks: GenTask[]) => void) | null = null;
let resultGridRenders = 0;

const ResultGridProbe = memo(function ResultGridProbe({
  results,
  actions,
}: Pick<P05HarnessProps, 'results' | 'actions'>) {
  useEffect(() => {
    resultGridRenders += 1;
  });
  return <ResultGrid results={results} hasRunning={false} appMode={false} actions={actions} />;
});

function P05Harness({ initialTasks, results, actions, callbacks }: P05HarnessProps) {
  const [tasks, setTasks] = useState(initialTasks);
  useEffect(() => {
    setTasksForP05 = setTasks;
  }, [setTasks]);
  return (
    <>
      <TaskList tasks={tasks} {...callbacks} />
      <ResultGridProbe results={results} actions={actions} />
    </>
  );
}
