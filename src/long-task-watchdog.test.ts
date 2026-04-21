import { describe, it, expect, beforeEach } from 'vitest';
import { _initTestDatabase, createTask, getTaskById } from './db.js';
import {
  insertLongTask,
  setScheduledTaskId,
  getLongTaskById,
  _setIterationForTest,
} from './long-tasks-db.js';
import { runWatchdogTick } from './long-task-watchdog.js';
import {
  MAX_LONG_TASK_ITERATIONS,
  LONG_TASK_HEARTBEAT_TIMEOUT_MS,
  MAX_LONG_TASK_DURATION_MS,
} from './config.js';

beforeEach(() => {
  _initTestDatabase();
});

function seedLongTask(id: string, createdAt: string, heartbeat: string) {
  insertLongTask({
    id,
    group_folder: 'main',
    chat_jid: 'tg:123',
    goal: 'g',
    created_at: createdAt,
    last_heartbeat: heartbeat,
  });
  createTask({
    id: `task-long-${id}`,
    group_folder: 'main',
    chat_jid: 'tg:123',
    prompt: 'p',
    script: null,
    schedule_type: 'interval',
    schedule_value: '60000',
    context_mode: 'group',
    next_run: new Date(Date.now() + 60_000).toISOString(),
    status: 'active',
    created_at: createdAt,
  });
  setScheduledTaskId(id, `task-long-${id}`);
}

describe('long-task watchdog', () => {
  it('force-abandons when iteration cap reached', async () => {
    seedLongTask('lt-iter', '2026-04-21T12:00:00Z', '2026-04-21T12:00:00Z');
    _setIterationForTest('lt-iter', MAX_LONG_TASK_ITERATIONS);
    const sent: Array<{ jid: string; text: string }> = [];
    await runWatchdogTick({
      now: new Date('2026-04-21T12:01:00Z'),
      sendMessage: async (jid, text) => {
        sent.push({ jid, text });
      },
    });
    const lt = getLongTaskById('lt-iter')!;
    expect(lt.status).toBe('abandoned');
    expect(getTaskById(`task-long-lt-iter`)).toBeUndefined();
    expect(sent.length).toBe(1);
    expect(sent[0].text).toMatch(/iteration cap/i);
  });

  it('force-abandons when duration cap exceeded', async () => {
    const created = new Date(
      Date.now() - MAX_LONG_TASK_DURATION_MS - 60_000,
    ).toISOString();
    seedLongTask('lt-dur', created, created);
    const sent: Array<{ jid: string; text: string }> = [];
    await runWatchdogTick({
      now: new Date(),
      sendMessage: async (jid, text) => {
        sent.push({ jid, text });
      },
    });
    const lt = getLongTaskById('lt-dur')!;
    expect(lt.status).toBe('abandoned');
    expect(sent[0].text).toMatch(/duration cap/i);
  });

  it('pings user once when heartbeat is stale', async () => {
    const created = '2026-04-21T12:00:00Z';
    const stale = new Date(
      Date.now() - LONG_TASK_HEARTBEAT_TIMEOUT_MS - 60_000,
    ).toISOString();
    seedLongTask('lt-stale', created, stale);
    const sent: Array<{ jid: string; text: string }> = [];
    const deps = {
      now: new Date(),
      sendMessage: async (jid: string, text: string) => {
        sent.push({ jid, text });
      },
    };
    await runWatchdogTick(deps);
    expect(sent.length).toBe(1);
    expect(sent[0].text).toMatch(/silent/i);
    // Second tick should not re-ping within cooldown
    sent.length = 0;
    await runWatchdogTick(deps);
    expect(sent.length).toBe(0);
  });

  it('does nothing for healthy active tasks', async () => {
    const now = new Date().toISOString();
    seedLongTask('lt-ok', now, now);
    const sent: Array<unknown> = [];
    await runWatchdogTick({
      now: new Date(),
      sendMessage: async () => {
        sent.push({});
      },
    });
    expect(sent.length).toBe(0);
    expect(getLongTaskById('lt-ok')!.status).toBe('active');
  });
});
