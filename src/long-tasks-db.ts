import { _getDb } from './db.js';
import { LongTask } from './types.js';

export interface InsertLongTaskArgs {
  id: string;
  group_folder: string;
  chat_jid: string;
  goal: string;
  created_at: string;
  last_heartbeat: string;
}

export function insertLongTask(args: InsertLongTaskArgs): void {
  _getDb()
    .prepare(
      `INSERT INTO long_tasks (id, group_folder, chat_jid, goal, status, iteration_count, created_at, last_heartbeat)
       VALUES (?, ?, ?, ?, 'active', 0, ?, ?)`,
    )
    .run(
      args.id,
      args.group_folder,
      args.chat_jid,
      args.goal,
      args.created_at,
      args.last_heartbeat,
    );
}

export function getLongTaskById(id: string): LongTask | undefined {
  return _getDb().prepare(`SELECT * FROM long_tasks WHERE id = ?`).get(id) as
    | LongTask
    | undefined;
}

export function updateHeartbeat(id: string, when: string): void {
  _getDb()
    .prepare(`UPDATE long_tasks SET last_heartbeat = ? WHERE id = ?`)
    .run(when, id);
}

export function incrementIteration(id: string): void {
  _getDb()
    .prepare(
      `UPDATE long_tasks SET iteration_count = iteration_count + 1 WHERE id = ?`,
    )
    .run(id);
}

export function setScheduledTaskId(id: string, scheduledTaskId: string): void {
  _getDb()
    .prepare(`UPDATE long_tasks SET scheduled_task_id = ? WHERE id = ?`)
    .run(scheduledTaskId, id);
}

export function setLongTaskStatus(
  id: string,
  status: LongTask['status'],
  completedAt: string | null,
): void {
  _getDb()
    .prepare(`UPDATE long_tasks SET status = ?, completed_at = ? WHERE id = ?`)
    .run(status, completedAt, id);
}

export function getActiveLongTasks(): LongTask[] {
  return _getDb()
    .prepare(`SELECT * FROM long_tasks WHERE status = 'active'`)
    .all() as LongTask[];
}

export function setWatchdogPinged(id: string, when: string): void {
  _getDb()
    .prepare(`UPDATE long_tasks SET watchdog_pinged_at = ? WHERE id = ?`)
    .run(when, id);
}

/** @internal - for tests only. */
export function _setIterationForTest(id: string, value: number): void {
  _getDb()
    .prepare(`UPDATE long_tasks SET iteration_count = ? WHERE id = ?`)
    .run(value, id);
}
