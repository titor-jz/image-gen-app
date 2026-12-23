'use client';

import { memo, useMemo, type ReactElement } from 'react';
import { Loader2, X } from 'lucide-react';
import { getErrorMessage } from '@/lib/core/errors';
import type { GenTask, GenTaskStatus } from '@/lib/client/state';

export type TaskListProps = {
  tasks: GenTask[];
  onCancelTask: (id: string) => void;
  onResumeTask: (id: string) => void;
  onDismissTask: (id: string) => void;
  className?: string;
};

export function taskProgressWidth(status: GenTask['status'], progress: number): number {
  if (status === 'submitting') return 15;
  if (status === 'polling') {
    if (Number.isNaN(progress)) return 20;
    return Math.min(90, Math.max(20, Math.round(progress * 100)));
  }
  return 100;
}

export function taskErrorText(task: Pick<GenTask, 'status' | 'error'>): string | null {
  if (task.status !== 'failed') return null;
  const message = task.error?.trim();
  return message || getErrorMessage('TASK_FAILED');
}

function statusText(status: GenTaskStatus, elapsedSec: number): string {
  switch (status) {
    case 'success': return '完成';
    case 'failed': return '失败';
    case 'timeout': return '超时';
    case 'cancelled': return '取消';
    default: return elapsedSec ? `${elapsedSec}s` : '等待';
  }
}

type TaskRowProps = {
  task: GenTask;
  onCancelTask: (id: string) => void;
  onResumeTask: (id: string) => void;
  onDismissTask: (id: string) => void;
};

const TaskIcon = memo(function TaskIcon({ status }: { status: GenTaskStatus }): ReactElement | null {
  if (status === 'submitting' || status === 'polling') {
    return <Loader2 aria-hidden='true' className='h-3.5 w-3.5 animate-spin' />;
  }
  const glyph = status === 'success' ? '✓' : status === 'failed' ? '✕' : status === 'timeout' ? '⏱' : '⊘';
  return <span aria-hidden='true' className='h-3.5 w-3.5 text-center leading-3.5'>{glyph}</span>;
});

const TaskRow = memo(function TaskRow({ task, onCancelTask, onResumeTask, onDismissTask }: TaskRowProps): ReactElement {
  const running = task.status === 'submitting' || task.status === 'polling';
  const width = taskProgressWidth(task.status, task.progress);
  const label = `第 ${task.slot + 1} 张`;
  return (
    <div data-task-id={task.id} className='flex min-w-0 flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs'>
      <span className='inline-flex shrink-0 items-center justify-center' aria-hidden='true'>
        <TaskIcon status={task.status} />
      </span>
      <span className='shrink-0 font-medium tabular-nums'>#{task.slot + 1}</span>
      <div className='h-1.5 min-w-12 flex-1 overflow-hidden rounded-full bg-muted'>
        <div
          role='progressbar'
          aria-label={`${label}进度`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={width}
          className='h-full rounded-full bg-foreground transition-all'
          style={{ width: `${width}%` }}
        />
      </div>
      <span className='shrink-0 tabular-nums text-muted-foreground'>{statusText(task.status, task.elapsedSec)}</span>
      {task.status === 'failed' ? (
        <p data-task-error className='w-full min-w-0 break-words text-xs leading-4 text-destructive'>
          {taskErrorText(task)}
        </p>
      ) : null}
      {task.status === 'timeout' ? <p data-task-hint className='w-full min-w-0 text-xs leading-4 text-muted-foreground'>上游可能仍在生成，点「继续等待」继续查询结果</p> : null}
      {running ? (
        <button
          type='button'
          aria-label={`取消第 ${task.slot + 1} 张`}
          title='取消'
          onClick={() => onCancelTask(task.id)}
          className='inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
        >
          <X aria-hidden='true' className='h-3.5 w-3.5' />
        </button>
      ) : null}
      {task.status === 'timeout' ? (
        <>
          <button
            type='button'
            aria-label={`继续等待第 ${task.slot + 1} 张`}
            onClick={() => onResumeTask(task.id)}
            className='shrink-0 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
          >
            继续等待
          </button>
          <button
            type='button'
            aria-label={`忽略第 ${task.slot + 1} 张`}
            title='忽略'
            onClick={() => onDismissTask(task.id)}
            className='inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
          >
            <X aria-hidden='true' className='h-3.5 w-3.5' />
          </button>
        </>
      ) : null}
    </div>
  );
});

function TaskListImpl({ tasks, onCancelTask, onResumeTask, onDismissTask, className }: TaskListProps): ReactElement | null {
  const batches = useMemo(() => {
    const byBatch = new Map<string, GenTask[]>();
    for (const task of tasks) {
      const items = byBatch.get(task.batchId);
      if (items) items.push(task);
      else byBatch.set(task.batchId, [task]);
    }
    return Array.from(byBatch, ([batchId, items]) => ({ batchId, items }));
  }, [tasks]);

  if (tasks.length === 0) return null;

  return (
    <div className={className}>
      {batches.map((batch) => (
        <section key={batch.batchId} data-batch-id={batch.batchId} className='space-y-1.5'>
          {batch.items.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              onCancelTask={onCancelTask}
              onResumeTask={onResumeTask}
              onDismissTask={onDismissTask}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

export const TaskList = memo(TaskListImpl);
