// @vitest-environment happy-dom
import { memo, useState } from 'react';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResultGrid, type ResultGridActions, type ResultGridProps } from '@/components/results/ResultGrid';
import { TaskList, taskProgressWidth, type TaskListProps } from '@/components/results/TaskList';
import type { ClientResult, GenTask } from '@/lib/client/state';

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
let urlSeq = 0;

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
});

let setTasksForTest: ((tasks: GenTask[]) => void) | null = null;
let resultGridProbeRenders = 0;

const ResultGridProbe = memo(function ResultGridProbe(props: ResultGridProps) {
  resultGridProbeRenders += 1;
  return <ResultGrid {...props} />;
});

const TaskListProbe = memo(function TaskListProbe(props: TaskListProps) {
  return <TaskList {...props} />;
});

type HarnessProps = {
  initialTasks: GenTask[];
  results: ClientResult[];
  actions: ResultGridActions;
  callbacks: Pick<TaskListProps, 'onCancelTask' | 'onResumeTask' | 'onDismissTask'>;
};

function P05Harness({ initialTasks, results, actions, callbacks }: HarnessProps) {
  const [tasks, setTasks] = useState(initialTasks);
  setTasksForTest = setTasks;
  return (
    <>
      <TaskListProbe tasks={tasks} {...callbacks} />
      <ResultGridProbe results={results} hasRunning={false} appMode={false} actions={actions} />
    </>
  );
}