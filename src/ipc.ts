import fs from 'fs';
import path from 'path';

import { CronExpressionParser } from 'cron-parser';

import {
  DATA_DIR,
  IPC_POLL_INTERVAL,
  LONG_TASK_INTERVAL_MS,
  MAX_LONG_TASK_ITERATIONS,
  TIMEZONE,
} from './config.js';
import { AvailableGroup } from './container-runner.js';
import { createTask, deleteTask, getTaskById, updateTask } from './db.js';
import {
  insertLongTask,
  setScheduledTaskId,
  getLongTaskById,
  updateHeartbeat,
  incrementIteration,
  setLongTaskStatus,
} from './long-tasks-db.js';
import {
  planFilePathFromGroupDir,
  writeInitialPlan,
  appendCheckpoint,
  readPlanFile,
} from './plan-file.js';
import { isValidGroupFolder, resolveGroupFolderPath } from './group-folder.js';
import { logger } from './logger.js';
import { RegisteredGroup } from './types.js';

export interface IpcDeps {
  sendMessage: (jid: string, text: string) => Promise<void>;
  sendImage: (
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ) => Promise<void>;
  sendAudio: (
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ) => Promise<void>;
  sendDocument: (
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ) => Promise<void>;
  registeredGroups: () => Record<string, RegisteredGroup>;
  registerGroup: (jid: string, group: RegisteredGroup) => void;
  syncGroups: (force: boolean) => Promise<void>;
  getAvailableGroups: () => AvailableGroup[];
  writeGroupsSnapshot: (
    groupFolder: string,
    isMain: boolean,
    availableGroups: AvailableGroup[],
    registeredJids: Set<string>,
  ) => void;
  onTasksChanged: () => void;
  gmailReauth: (notifyJid: string) => Promise<void>;
}

let ipcWatcherRunning = false;

export function startIpcWatcher(deps: IpcDeps): void {
  if (ipcWatcherRunning) {
    logger.debug('IPC watcher already running, skipping duplicate start');
    return;
  }
  ipcWatcherRunning = true;

  const ipcBaseDir = path.join(DATA_DIR, 'ipc');
  fs.mkdirSync(ipcBaseDir, { recursive: true });

  const processIpcFiles = async () => {
    // Scan all group IPC directories (identity determined by directory)
    let groupFolders: string[];
    try {
      groupFolders = fs.readdirSync(ipcBaseDir).filter((f) => {
        const stat = fs.statSync(path.join(ipcBaseDir, f));
        return stat.isDirectory() && f !== 'errors';
      });
    } catch (err) {
      logger.error({ err }, 'Error reading IPC base directory');
      setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
      return;
    }

    const registeredGroups = deps.registeredGroups();

    // Build folder→isMain lookup from registered groups
    const folderIsMain = new Map<string, boolean>();
    for (const group of Object.values(registeredGroups)) {
      if (group.isMain) folderIsMain.set(group.folder, true);
    }

    for (const sourceGroup of groupFolders) {
      const isMain = folderIsMain.get(sourceGroup) === true;
      const messagesDir = path.join(ipcBaseDir, sourceGroup, 'messages');
      const tasksDir = path.join(ipcBaseDir, sourceGroup, 'tasks');

      // Process messages from this group's IPC directory
      try {
        if (fs.existsSync(messagesDir)) {
          const messageFiles = fs
            .readdirSync(messagesDir)
            .filter((f) => f.endsWith('.json'));
          for (const file of messageFiles) {
            const filePath = path.join(messagesDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              if (data.type === 'message' && data.chatJid && data.text) {
                // Authorization: verify this group can send to this chatJid
                const targetGroup = registeredGroups[data.chatJid];
                if (
                  isMain ||
                  (targetGroup && targetGroup.folder === sourceGroup)
                ) {
                  await deps.sendMessage(data.chatJid, data.text);
                  logger.info(
                    { chatJid: data.chatJid, sourceGroup },
                    'IPC message sent',
                  );
                } else {
                  logger.warn(
                    { chatJid: data.chatJid, sourceGroup },
                    'Unauthorized IPC message attempt blocked',
                  );
                }
              } else if (
                data.type === 'image' &&
                data.chatJid &&
                data.filePath &&
                data.groupFolder
              ) {
                const targetGroup = registeredGroups[data.chatJid];
                if (
                  isMain ||
                  (targetGroup && targetGroup.folder === sourceGroup)
                ) {
                  try {
                    const groupDir = resolveGroupFolderPath(data.groupFolder);
                    const absolutePath = path.join(groupDir, data.filePath);
                    await deps.sendImage(
                      data.chatJid,
                      absolutePath,
                      data.caption,
                      data.threadId,
                    );
                    logger.info(
                      {
                        chatJid: data.chatJid,
                        filePath: data.filePath,
                        sourceGroup,
                      },
                      'IPC image sent',
                    );
                  } catch (err) {
                    logger.error(
                      { chatJid: data.chatJid, err },
                      'Failed to send IPC image',
                    );
                  }
                } else {
                  logger.warn(
                    { chatJid: data.chatJid, sourceGroup },
                    'Unauthorized IPC image attempt blocked',
                  );
                }
              } else if (
                data.type === 'audio' &&
                data.chatJid &&
                data.filePath &&
                data.groupFolder
              ) {
                const targetGroup = registeredGroups[data.chatJid];
                if (
                  isMain ||
                  (targetGroup && targetGroup.folder === sourceGroup)
                ) {
                  try {
                    const groupDir = resolveGroupFolderPath(data.groupFolder);
                    const absolutePath = path.join(groupDir, data.filePath);
                    await deps.sendAudio(
                      data.chatJid,
                      absolutePath,
                      data.caption,
                      data.threadId,
                    );
                    logger.info(
                      {
                        chatJid: data.chatJid,
                        filePath: data.filePath,
                        sourceGroup,
                      },
                      'IPC audio sent',
                    );
                  } catch (err) {
                    logger.error(
                      { chatJid: data.chatJid, err },
                      'Failed to send IPC audio',
                    );
                  }
                } else {
                  logger.warn(
                    { chatJid: data.chatJid, sourceGroup },
                    'Unauthorized IPC audio attempt blocked',
                  );
                }
              } else if (
                data.type === 'document' &&
                data.chatJid &&
                data.filePath &&
                data.groupFolder
              ) {
                const targetGroup = registeredGroups[data.chatJid];
                if (
                  isMain ||
                  (targetGroup && targetGroup.folder === sourceGroup)
                ) {
                  try {
                    const groupDir = resolveGroupFolderPath(data.groupFolder);
                    const absolutePath = path.join(groupDir, data.filePath);
                    await deps.sendDocument(
                      data.chatJid,
                      absolutePath,
                      data.caption,
                      data.threadId,
                    );
                    logger.info(
                      {
                        chatJid: data.chatJid,
                        filePath: data.filePath,
                        sourceGroup,
                      },
                      'IPC document sent',
                    );
                  } catch (err) {
                    logger.error(
                      { chatJid: data.chatJid, err },
                      'Failed to send IPC document',
                    );
                  }
                } else {
                  logger.warn(
                    { chatJid: data.chatJid, sourceGroup },
                    'Unauthorized IPC document attempt blocked',
                  );
                }
              }
              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC message',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error(
          { err, sourceGroup },
          'Error reading IPC messages directory',
        );
      }

      // Process tasks from this group's IPC directory
      try {
        if (fs.existsSync(tasksDir)) {
          const taskFiles = fs
            .readdirSync(tasksDir)
            .filter((f) => f.endsWith('.json'));
          for (const file of taskFiles) {
            const filePath = path.join(tasksDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              // Pass source group identity to processTaskIpc for authorization
              await processTaskIpc(data, sourceGroup, isMain, deps);
              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC task',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error({ err, sourceGroup }, 'Error reading IPC tasks directory');
      }
    }

    setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
  };

  processIpcFiles();
  logger.info('IPC watcher started (per-group namespaces)');
}

export async function processTaskIpc(
  data: {
    type: string;
    taskId?: string;
    prompt?: string;
    schedule_type?: string;
    schedule_value?: string;
    context_mode?: string;
    script?: string;
    groupFolder?: string;
    chatJid?: string;
    targetJid?: string;
    // For register_group
    jid?: string;
    name?: string;
    folder?: string;
    trigger?: string;
    requiresTrigger?: boolean;
    containerConfig?: RegisteredGroup['containerConfig'];
    // For start_long_task and related
    goal?: string;
    firstSteps?: string[];
    longTaskId?: string;
    progressNote?: string;
    nextAction?: string;
    result?: string;
    finalStatus?: 'done' | 'failed';
  },
  sourceGroup: string, // Verified identity from IPC directory
  isMain: boolean, // Verified from directory path
  deps: IpcDeps,
): Promise<void> {
  const registeredGroups = deps.registeredGroups();

  switch (data.type) {
    case 'schedule_task':
      if (
        data.prompt &&
        data.schedule_type &&
        data.schedule_value &&
        data.targetJid
      ) {
        // Resolve the target group from JID
        const targetJid = data.targetJid as string;
        const targetGroupEntry = registeredGroups[targetJid];

        if (!targetGroupEntry) {
          logger.warn(
            { targetJid },
            'Cannot schedule task: target group not registered',
          );
          break;
        }

        const targetFolder = targetGroupEntry.folder;

        // Authorization: non-main groups can only schedule for themselves
        if (!isMain && targetFolder !== sourceGroup) {
          logger.warn(
            { sourceGroup, targetFolder },
            'Unauthorized schedule_task attempt blocked',
          );
          break;
        }

        const scheduleType = data.schedule_type as 'cron' | 'interval' | 'once';

        let nextRun: string | null = null;
        if (scheduleType === 'cron') {
          try {
            const interval = CronExpressionParser.parse(data.schedule_value, {
              tz: TIMEZONE,
            });
            nextRun = interval.next().toISOString();
          } catch {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid cron expression',
            );
            break;
          }
        } else if (scheduleType === 'interval') {
          const ms = parseInt(data.schedule_value, 10);
          if (isNaN(ms) || ms <= 0) {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid interval',
            );
            break;
          }
          nextRun = new Date(Date.now() + ms).toISOString();
        } else if (scheduleType === 'once') {
          const date = new Date(data.schedule_value);
          if (isNaN(date.getTime())) {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid timestamp',
            );
            break;
          }
          nextRun = date.toISOString();
        }

        const taskId =
          data.taskId ||
          `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const contextMode =
          data.context_mode === 'group' || data.context_mode === 'isolated'
            ? data.context_mode
            : 'isolated';
        createTask({
          id: taskId,
          group_folder: targetFolder,
          chat_jid: targetJid,
          prompt: data.prompt,
          script: data.script || null,
          schedule_type: scheduleType,
          schedule_value: data.schedule_value,
          context_mode: contextMode,
          next_run: nextRun,
          status: 'active',
          created_at: new Date().toISOString(),
        });
        logger.info(
          { taskId, sourceGroup, targetFolder, contextMode },
          'Task created via IPC',
        );
        deps.onTasksChanged();
      }
      break;

    case 'pause_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isMain || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'paused' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task paused via IPC',
          );
          deps.onTasksChanged();
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task pause attempt',
          );
        }
      }
      break;

    case 'resume_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isMain || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'active' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task resumed via IPC',
          );
          deps.onTasksChanged();
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task resume attempt',
          );
        }
      }
      break;

    case 'cancel_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isMain || task.group_folder === sourceGroup)) {
          deleteTask(data.taskId);
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task cancelled via IPC',
          );
          deps.onTasksChanged();
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task cancel attempt',
          );
        }
      }
      break;

    case 'update_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (!task) {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Task not found for update',
          );
          break;
        }
        if (!isMain && task.group_folder !== sourceGroup) {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task update attempt',
          );
          break;
        }

        const updates: Parameters<typeof updateTask>[1] = {};
        if (data.prompt !== undefined) updates.prompt = data.prompt;
        if (data.script !== undefined) updates.script = data.script || null;
        if (data.schedule_type !== undefined)
          updates.schedule_type = data.schedule_type as
            | 'cron'
            | 'interval'
            | 'once';
        if (data.schedule_value !== undefined)
          updates.schedule_value = data.schedule_value;

        // Recompute next_run if schedule changed
        if (data.schedule_type || data.schedule_value) {
          const updatedTask = {
            ...task,
            ...updates,
          };
          if (updatedTask.schedule_type === 'cron') {
            try {
              const interval = CronExpressionParser.parse(
                updatedTask.schedule_value,
                { tz: TIMEZONE },
              );
              updates.next_run = interval.next().toISOString();
            } catch {
              logger.warn(
                { taskId: data.taskId, value: updatedTask.schedule_value },
                'Invalid cron in task update',
              );
              break;
            }
          } else if (updatedTask.schedule_type === 'interval') {
            const ms = parseInt(updatedTask.schedule_value, 10);
            if (!isNaN(ms) && ms > 0) {
              updates.next_run = new Date(Date.now() + ms).toISOString();
            }
          }
        }

        updateTask(data.taskId, updates);
        logger.info(
          { taskId: data.taskId, sourceGroup, updates },
          'Task updated via IPC',
        );
        deps.onTasksChanged();
      }
      break;

    case 'refresh_groups':
      // Only main group can request a refresh
      if (isMain) {
        logger.info(
          { sourceGroup },
          'Group metadata refresh requested via IPC',
        );
        await deps.syncGroups(true);
        // Write updated snapshot immediately
        const availableGroups = deps.getAvailableGroups();
        deps.writeGroupsSnapshot(
          sourceGroup,
          true,
          availableGroups,
          new Set(Object.keys(registeredGroups)),
        );
      } else {
        logger.warn(
          { sourceGroup },
          'Unauthorized refresh_groups attempt blocked',
        );
      }
      break;

    case 'gmail_reauth': {
      const notifyJid =
        data.chatJid ||
        Object.keys(registeredGroups).find(
          (jid) => registeredGroups[jid].isMain,
        );
      if (notifyJid) {
        logger.info({ sourceGroup }, 'Gmail re-auth requested via IPC');
        deps.gmailReauth(notifyJid).catch((err) => {
          logger.error({ err }, 'Gmail re-auth failed');
        });
      } else {
        logger.warn('Gmail re-auth requested but no JID to notify');
      }
      break;
    }

    case 'register_group':
      // Only main group can register new groups
      if (!isMain) {
        logger.warn(
          { sourceGroup },
          'Unauthorized register_group attempt blocked',
        );
        break;
      }
      if (data.jid && data.name && data.folder && data.trigger) {
        if (!isValidGroupFolder(data.folder)) {
          logger.warn(
            { sourceGroup, folder: data.folder },
            'Invalid register_group request - unsafe folder name',
          );
          break;
        }
        // Defense in depth: agent cannot set isMain via IPC.
        // Preserve isMain from the existing registration so IPC config
        // updates (e.g. adding additionalMounts) don't strip the flag.
        const existingGroup = registeredGroups[data.jid];
        deps.registerGroup(data.jid, {
          name: data.name,
          folder: data.folder,
          trigger: data.trigger,
          added_at: new Date().toISOString(),
          containerConfig: data.containerConfig,
          requiresTrigger: data.requiresTrigger,
          isMain: existingGroup?.isMain,
        });
      } else {
        logger.warn(
          { data },
          'Invalid register_group request - missing required fields',
        );
      }
      break;

    case 'start_long_task': {
      if (
        !data.goal ||
        !Array.isArray(data.firstSteps) ||
        data.firstSteps.length === 0 ||
        !data.targetJid ||
        !data.taskId
      ) {
        logger.warn({ data }, 'Invalid start_long_task payload');
        break;
      }
      const targetJid = data.targetJid;
      const targetGroupEntry = registeredGroups[targetJid];
      if (!targetGroupEntry) {
        logger.warn(
          { targetJid },
          'Cannot start long task: group not registered',
        );
        break;
      }
      const targetFolder = targetGroupEntry.folder;
      if (!isMain && targetFolder !== sourceGroup) {
        logger.warn(
          { sourceGroup, targetFolder },
          'Unauthorized start_long_task attempt blocked',
        );
        break;
      }

      const now = new Date().toISOString();
      const longId = data.taskId;

      insertLongTask({
        id: longId,
        group_folder: targetFolder,
        chat_jid: targetJid,
        goal: data.goal,
        created_at: now,
        last_heartbeat: now,
      });

      // Write initial plan.md
      const groupDir = resolveGroupFolderPath(targetFolder);
      const planPath = planFilePathFromGroupDir(groupDir, longId);
      writeInitialPlan(planPath, {
        goal: data.goal,
        firstSteps: data.firstSteps,
        iteration: 0,
        maxIterations: MAX_LONG_TASK_ITERATIONS,
      });

      // Schedule the resume-loop task
      const scheduledId = `task-long-${longId}`;
      const nextRun = new Date(
        Date.now() + LONG_TASK_INTERVAL_MS,
      ).toISOString();
      const promptTemplate = `Resume long task ${longId}. Read tasks/${longId}/plan.md. Continue from the line tagged <NEXT>. When you finish that step, call the checkpoint MCP tool with task_id="${longId}". When the whole goal is achieved, call complete_long_task. If impossible, call complete_long_task with status="failed".`;
      createTask({
        id: scheduledId,
        group_folder: targetFolder,
        chat_jid: targetJid,
        prompt: promptTemplate,
        script: null,
        schedule_type: 'interval',
        schedule_value: String(LONG_TASK_INTERVAL_MS),
        context_mode: 'group',
        next_run: nextRun,
        status: 'active',
        created_at: now,
      });
      setScheduledTaskId(longId, scheduledId);
      deps.onTasksChanged();
      logger.info(
        { longTaskId: longId, scheduledId, targetFolder },
        'Long task started',
      );
      break;
    }

    case 'checkpoint_long_task': {
      if (!data.longTaskId || !data.progressNote || !data.nextAction) {
        logger.warn({ data }, 'Invalid checkpoint_long_task payload');
        break;
      }
      const lt = getLongTaskById(data.longTaskId);
      if (!lt) {
        logger.warn({ id: data.longTaskId }, 'Long task not found');
        break;
      }
      if (lt.status !== 'active') {
        logger.warn(
          { id: data.longTaskId, status: lt.status },
          'Checkpoint on non-active long task ignored',
        );
        break;
      }
      if (!isMain && lt.group_folder !== sourceGroup) {
        logger.warn(
          { sourceGroup, longTaskId: data.longTaskId },
          'Unauthorized checkpoint_long_task attempt blocked',
        );
        break;
      }

      const groupDir = resolveGroupFolderPath(lt.group_folder);
      const planPath = planFilePathFromGroupDir(groupDir, data.longTaskId);

      // Plan file missing = external corruption → abandon per spec.
      if (readPlanFile(planPath) === null) {
        const abandonAt = new Date().toISOString();
        setLongTaskStatus(data.longTaskId, 'abandoned', abandonAt);
        if (lt.scheduled_task_id) {
          deleteTask(lt.scheduled_task_id);
          deps.onTasksChanged();
        }
        logger.warn(
          { longTaskId: data.longTaskId, planPath },
          'plan.md missing — long task abandoned',
        );
        try {
          await deps.sendMessage(
            lt.chat_jid,
            `⚠️ Long task ${data.longTaskId} was abandoned: its plan.md is missing or unreadable.`,
          );
        } catch (err) {
          logger.error({ err }, 'Failed to send abandonment notice');
        }
        break;
      }

      const now = new Date().toISOString();
      incrementIteration(data.longTaskId);
      updateHeartbeat(data.longTaskId, now);

      try {
        appendCheckpoint(planPath, {
          progressNote: data.progressNote,
          nextAction: data.nextAction,
          at: now,
          iteration: lt.iteration_count + 1,
          maxIterations: MAX_LONG_TASK_ITERATIONS,
        });
      } catch (err) {
        logger.error(
          { err, longTaskId: data.longTaskId },
          'Failed to append checkpoint to plan.md',
        );
      }

      // User-facing status ping.
      const statusMsg = `✓ ${data.progressNote}\n→ Next: ${data.nextAction}\n(iter ${lt.iteration_count + 1}/${MAX_LONG_TASK_ITERATIONS})`;
      try {
        await deps.sendMessage(lt.chat_jid, statusMsg);
      } catch (err) {
        logger.error({ err }, 'Failed to send checkpoint status');
      }
      break;
    }

    case 'complete_long_task': {
      if (!data.longTaskId) {
        logger.warn({ data }, 'Invalid complete_long_task payload');
        break;
      }
      const lt = getLongTaskById(data.longTaskId);
      if (!lt) {
        logger.warn({ id: data.longTaskId }, 'Long task not found');
        break;
      }
      if (lt.status !== 'active') {
        logger.warn(
          { id: data.longTaskId, status: lt.status },
          'Complete on non-active long task ignored',
        );
        break;
      }
      if (!isMain && lt.group_folder !== sourceGroup) {
        logger.warn(
          { sourceGroup, longTaskId: data.longTaskId },
          'Unauthorized complete_long_task attempt blocked',
        );
        break;
      }

      const finalStatus: 'done' | 'failed' =
        data.finalStatus === 'failed' ? 'failed' : 'done';
      const now = new Date().toISOString();
      setLongTaskStatus(data.longTaskId, finalStatus, now);

      if (lt.scheduled_task_id) {
        deleteTask(lt.scheduled_task_id);
        deps.onTasksChanged();
      }

      const prefix =
        finalStatus === 'done' ? '✅ Task complete.' : '❌ Task failed.';
      const text = data.result ? `${prefix}\n${data.result}` : prefix;
      try {
        await deps.sendMessage(lt.chat_jid, text);
      } catch (err) {
        logger.error({ err }, 'Failed to send completion message');
      }

      logger.info(
        { longTaskId: data.longTaskId, finalStatus },
        'Long task completed',
      );
      break;
    }

    default:
      logger.warn({ type: data.type }, 'Unknown IPC task type');
  }
}
