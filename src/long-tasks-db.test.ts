import { describe, it, expect, beforeEach } from 'vitest';
import { _initTestDatabase } from './db.js';
import {
  insertLongTask,
  getLongTaskById,
  updateHeartbeat,
  incrementIteration,
  setLongTaskStatus,
  setScheduledTaskId,
  getActiveLongTasks,
  setWatchdogPinged,
} from './long-tasks-db.js';

beforeEach(() => {
  _initTestDatabase();
});

describe('long_tasks DB layer', () => {
  it('inserts and retrieves a long task', () => {
    insertLongTask({
      id: 'lt-1',
      group_folder: 'main',
      chat_jid: 'tg:123',
      goal: 'migrate repo',
      created_at: '2026-04-21T12:00:00Z',
      last_heartbeat: '2026-04-21T12:00:00Z',
    });
    const t = getLongTaskById('lt-1');
    expect(t).toBeDefined();
    expect(t!.status).toBe('active');
    expect(t!.iteration_count).toBe(0);
    expect(t!.goal).toBe('migrate repo');
    expect(t!.scheduled_task_id).toBeNull();
  });

  it('updates heartbeat and increments iteration', () => {
    insertLongTask({
      id: 'lt-2',
      group_folder: 'main',
      chat_jid: 'tg:123',
      goal: 'g',
      created_at: '2026-04-21T12:00:00Z',
      last_heartbeat: '2026-04-21T12:00:00Z',
    });
    incrementIteration('lt-2');
    updateHeartbeat('lt-2', '2026-04-21T12:05:00Z');
    const t = getLongTaskById('lt-2')!;
    expect(t.iteration_count).toBe(1);
    expect(t.last_heartbeat).toBe('2026-04-21T12:05:00Z');
  });

  it('sets scheduled_task_id', () => {
    insertLongTask({
      id: 'lt-3',
      group_folder: 'main',
      chat_jid: 'tg:123',
      goal: 'g',
      created_at: '2026-04-21T12:00:00Z',
      last_heartbeat: '2026-04-21T12:00:00Z',
    });
    setScheduledTaskId('lt-3', 'task-abc');
    expect(getLongTaskById('lt-3')!.scheduled_task_id).toBe('task-abc');
  });

  it('marks status and completed_at', () => {
    insertLongTask({
      id: 'lt-4',
      group_folder: 'main',
      chat_jid: 'tg:123',
      goal: 'g',
      created_at: '2026-04-21T12:00:00Z',
      last_heartbeat: '2026-04-21T12:00:00Z',
    });
    setLongTaskStatus('lt-4', 'done', '2026-04-21T13:00:00Z');
    const t = getLongTaskById('lt-4')!;
    expect(t.status).toBe('done');
    expect(t.completed_at).toBe('2026-04-21T13:00:00Z');
  });

  it('getActiveLongTasks returns only active rows', () => {
    insertLongTask({
      id: 'a',
      group_folder: 'g',
      chat_jid: 'tg:1',
      goal: 'x',
      created_at: '2026-04-21T12:00:00Z',
      last_heartbeat: '2026-04-21T12:00:00Z',
    });
    insertLongTask({
      id: 'b',
      group_folder: 'g',
      chat_jid: 'tg:1',
      goal: 'y',
      created_at: '2026-04-21T12:00:00Z',
      last_heartbeat: '2026-04-21T12:00:00Z',
    });
    setLongTaskStatus('b', 'done', '2026-04-21T12:30:00Z');
    const active = getActiveLongTasks();
    expect(active.map((t) => t.id).sort()).toEqual(['a']);
  });

  it('setWatchdogPinged stores timestamp', () => {
    insertLongTask({
      id: 'w',
      group_folder: 'g',
      chat_jid: 'tg:1',
      goal: 'z',
      created_at: '2026-04-21T12:00:00Z',
      last_heartbeat: '2026-04-21T12:00:00Z',
    });
    setWatchdogPinged('w', '2026-04-21T12:45:00Z');
    expect(getLongTaskById('w')!.watchdog_pinged_at).toBe(
      '2026-04-21T12:45:00Z',
    );
  });
});
