import { deleteTask } from './db.js';
import {
  MAX_LONG_TASK_DURATION_MS,
  MAX_LONG_TASK_ITERATIONS,
  LONG_TASK_HEARTBEAT_TIMEOUT_MS,
} from './config.js';
import { logger } from './logger.js';
import {
  getActiveLongTasks,
  setLongTaskStatus,
  setWatchdogPinged,
} from './long-tasks-db.js';

export interface WatchdogDeps {
  now: Date;
  sendMessage: (jid: string, text: string) => Promise<void>;
}

const PING_COOLDOWN_MS = LONG_TASK_HEARTBEAT_TIMEOUT_MS; // one ping per timeout window

export async function runWatchdogTick(deps: WatchdogDeps): Promise<void> {
  const nowMs = deps.now.getTime();
  const nowIso = deps.now.toISOString();

  for (const lt of getActiveLongTasks()) {
    const createdMs = Date.parse(lt.created_at);
    const heartbeatMs = Date.parse(lt.last_heartbeat);

    // 1. Iteration cap
    if (lt.iteration_count >= MAX_LONG_TASK_ITERATIONS) {
      await abandon(
        lt.id,
        lt.chat_jid,
        lt.scheduled_task_id,
        `Long task ${lt.id} hit the iteration cap (${MAX_LONG_TASK_ITERATIONS}). Stopping. Review plan.md and restart if still needed.`,
        nowIso,
        deps,
      );
      continue;
    }

    // 2. Duration cap
    if (nowMs - createdMs >= MAX_LONG_TASK_DURATION_MS) {
      await abandon(
        lt.id,
        lt.chat_jid,
        lt.scheduled_task_id,
        `Long task ${lt.id} hit the duration cap (${Math.round(MAX_LONG_TASK_DURATION_MS / 3_600_000)}h). Stopping. Review plan.md and restart if still needed.`,
        nowIso,
        deps,
      );
      continue;
    }

    // 3. Stale heartbeat → ping (once per cooldown)
    if (nowMs - heartbeatMs >= LONG_TASK_HEARTBEAT_TIMEOUT_MS) {
      const pingedMs = lt.watchdog_pinged_at
        ? Date.parse(lt.watchdog_pinged_at)
        : 0;
      if (nowMs - pingedMs >= PING_COOLDOWN_MS) {
        try {
          await deps.sendMessage(
            lt.chat_jid,
            `⚠️ Long task ${lt.id} has been silent for ${Math.round(
              (nowMs - heartbeatMs) / 60000,
            )} min. Goal: ${lt.goal}. Reply "kill ${lt.id}" to stop or wait for next tick.`,
          );
          setWatchdogPinged(lt.id, nowIso);
        } catch (err) {
          logger.error(
            { err, longTaskId: lt.id },
            'Watchdog ping send failed',
          );
        }
      }
    }
  }
}

async function abandon(
  id: string,
  chatJid: string,
  scheduledTaskId: string | null,
  message: string,
  nowIso: string,
  deps: WatchdogDeps,
): Promise<void> {
  setLongTaskStatus(id, 'abandoned', nowIso);
  if (scheduledTaskId) {
    try {
      deleteTask(scheduledTaskId);
    } catch (err) {
      logger.error(
        { err, scheduledTaskId },
        'Watchdog failed to delete scheduled task',
      );
    }
  }
  try {
    await deps.sendMessage(chatJid, message);
  } catch (err) {
    logger.error(
      { err, longTaskId: id },
      'Watchdog failed to notify user of abandonment',
    );
  }
  logger.warn({ longTaskId: id }, 'Long task abandoned by watchdog');
}
