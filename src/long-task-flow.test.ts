import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';

import {
  _initTestDatabase,
  getTaskById,
  setRegisteredGroup,
} from './db.js';
import { processTaskIpc, IpcDeps } from './ipc.js';
import { getLongTaskById } from './long-tasks-db.js';
import { resolveGroupFolderPath } from './group-folder.js';
import { GROUPS_DIR } from './config.js';
import { RegisteredGroup } from './types.js';

const MAIN: RegisteredGroup = {
  name: 'Main',
  folder: 'whatsapp_main',
  trigger: 'always',
  added_at: '2026-04-21T00:00:00Z',
  isMain: true,
};

let deps: IpcDeps;
let groups: Record<string, RegisteredGroup>;
let sent: Array<{ jid: string; text: string }>;

beforeEach(() => {
  _initTestDatabase();
  sent = [];
  groups = { 'main@g.us': MAIN };
  setRegisteredGroup('main@g.us', MAIN);

  deps = {
    sendMessage: async (jid, text) => {
      sent.push({ jid, text });
    },
    sendImage: async () => {},
    sendAudio: async () => {},
    sendDocument: async () => {},
    registeredGroups: () => groups,
    registerGroup: () => {},
    syncGroups: async () => {},
    getAvailableGroups: () => [],
    writeGroupsSnapshot: () => {},
    onTasksChanged: () => {},
    gmailReauth: async () => {},
  };
});

afterEach(() => {
  const dir = path.join(GROUPS_DIR, 'whatsapp_main', 'tasks', 'lt-flow');
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('long task full flow', () => {
  it('start → 3 checkpoints → complete', async () => {
    await processTaskIpc(
      {
        type: 'start_long_task',
        taskId: 'lt-flow',
        goal: 'flow test',
        firstSteps: ['a', 'b', 'c', 'd'],
        targetJid: 'main@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    for (const [note, next] of [
      ['did a', 'b'],
      ['did b', 'c'],
      ['did c', 'd'],
    ]) {
      await processTaskIpc(
        {
          type: 'checkpoint_long_task',
          longTaskId: 'lt-flow',
          progressNote: note,
          nextAction: next,
        },
        'whatsapp_main',
        true,
        deps,
      );
    }

    await processTaskIpc(
      {
        type: 'complete_long_task',
        longTaskId: 'lt-flow',
        result: 'a,b,c,d done',
        finalStatus: 'done',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const lt = getLongTaskById('lt-flow')!;
    expect(lt.status).toBe('done');
    expect(lt.iteration_count).toBe(3);

    const scheduledId = lt.scheduled_task_id!;
    expect(getTaskById(scheduledId)).toBeUndefined();

    const planPath = path.join(
      resolveGroupFolderPath('whatsapp_main'),
      'tasks',
      'lt-flow',
      'plan.md',
    );
    const plan = fs.readFileSync(planPath, 'utf-8');
    expect(plan).toMatch(/- \[x\].*did a/);
    expect(plan).toMatch(/- \[x\].*did b/);
    expect(plan).toMatch(/- \[x\].*did c/);
    // After 3 checkpoints, 'd' is the <NEXT>.
    expect(plan).toMatch(/- \[ \] <NEXT> d/);

    // sent: 3 checkpoint status messages + 1 final.
    expect(sent.length).toBe(4);
    expect(sent[sent.length - 1].text).toMatch(/Task complete/);
  });
});
