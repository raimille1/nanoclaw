# Long-Running Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `long_tasks` primitive that makes multi-hour agent work survive container exits, context compactions, session loss, and host restarts, with visible progress via a plan file and periodic status messages.

**Architecture:** New SQLite table `long_tasks` tracks per-task state (goal, status, heartbeat, iteration count). A human-readable plan file at `{group}/tasks/{task_id}/plan.md` holds the checkpoint log. Three new container MCP tools (`start_long_task`, `checkpoint`, `complete_long_task`) write IPC files; host handlers mutate DB + plan file and schedule a recurring interval task via the existing scheduler, which handles resume. A watchdog runs inside the scheduler loop and enforces iteration/duration caps and stale-heartbeat pings.

**Tech Stack:** Node.js 22 / TypeScript, better-sqlite3, vitest, MCP (`@modelcontextprotocol/sdk`), existing `src/task-scheduler.ts` / `src/ipc.ts` plumbing.

**Spec:** `docs/superpowers/specs/2026-04-21-long-running-tasks-design.md`.

---

## File Structure

**Host (new files):**
- `src/long-tasks.ts` — DB CRUD + plan file I/O helpers (`createLongTask`, `appendCheckpoint`, `markLongTaskDone`, `readLongTaskState`, `readPlanFile`, etc.).
- `src/long-task-watchdog.ts` — Iteration cap, duration cap, stale heartbeat → user ping.
- `src/long-tasks.test.ts` — Unit tests for DB + plan I/O.
- `src/long-task-watchdog.test.ts` — Unit tests for watchdog.

**Host (modified):**
- `src/db.ts` — Add migration creating `long_tasks` table.
- `src/types.ts` — Add `LongTask` interface.
- `src/config.ts` — Add `MAX_LONG_TASK_ITERATIONS`, `MAX_LONG_TASK_DURATION_MS`, `LONG_TASK_HEARTBEAT_TIMEOUT_MS`, `LONG_TASK_INTERVAL_MS`.
- `src/ipc.ts` — Add 3 new IPC task handlers: `start_long_task`, `checkpoint_long_task`, `complete_long_task`.
- `src/ipc-auth.test.ts` — Authorization tests for the 3 new IPC types.
- `src/task-scheduler.ts` — Invoke watchdog once per loop iteration.
- `src/index.ts` — No logic change needed; scheduler already receives the deps it needs.
- `src/CLAUDE.md` — Document new module pointers.

**Container (modified):**
- `container/agent-runner/src/ipc-mcp-stdio.ts` — Add 3 new MCP tools.
- `container/CLAUDE.md` — Document new tools.

**Root:**
- `CLAUDE.md` — Add "Long-running tasks" section near IPC Protocol.

---

## Task 1: Schema migration + LongTask type

**Files:**
- Modify: `src/db.ts` — add migration in `createSchema()`.
- Modify: `src/types.ts` — add `LongTask` interface.
- Test: `src/db-migration.test.ts` (extend with a new `describe` block).

- [ ] **Step 1: Write the failing test**

Append to `src/db-migration.test.ts`:

```typescript
describe('long_tasks migration', () => {
  it('creates long_tasks table with expected columns', () => {
    _initTestDatabase();
    // Table should exist and accept a valid insert
    const db = (globalThis as unknown as { __testDb?: unknown }).__testDb; // sentinel if exported; otherwise use an exported helper
    // Use the public DB helpers once added — for this first test just assert table presence:
    const rows = _rawQuery(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='long_tasks'",
    );
    expect(rows.length).toBe(1);
  });
});
```

If `_rawQuery` does not exist, add a minimal test-only helper to `src/db.ts`:

```typescript
/** @internal - for tests only. */
export function _rawQuery(sql: string): unknown[] {
  return db.prepare(sql).all();
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/db-migration.test.ts -t "long_tasks migration"`
Expected: FAIL — table `long_tasks` not found.

- [ ] **Step 3: Add migration and type**

Append to `createSchema()` in `src/db.ts` (after the last `try { ... } catch {}` block):

```typescript
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS long_tasks (
        id TEXT PRIMARY KEY,
        group_folder TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        scheduled_task_id TEXT,
        iteration_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_heartbeat TEXT NOT NULL,
        completed_at TEXT,
        watchdog_pinged_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_long_tasks_status ON long_tasks(status);
      CREATE INDEX IF NOT EXISTS idx_long_tasks_group ON long_tasks(group_folder);
    `);
  } catch {
    /* already exists */
  }
```

Add to `src/types.ts` (after the existing `ScheduledTask` interface):

```typescript
export interface LongTask {
  id: string;
  group_folder: string;
  chat_jid: string;
  goal: string;
  status: 'active' | 'done' | 'failed' | 'abandoned';
  scheduled_task_id: string | null;
  iteration_count: number;
  created_at: string;
  last_heartbeat: string;
  completed_at: string | null;
  watchdog_pinged_at: string | null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/db-migration.test.ts -t "long_tasks migration"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/db.ts src/db-migration.test.ts src/types.ts
git commit -m "feat(long-tasks): add long_tasks table and LongTask type"
```

---

## Task 2: Config constants

**Files:**
- Modify: `src/config.ts`.

- [ ] **Step 1: Add constants**

Append to `src/config.ts` (near the other timeout/limit constants):

```typescript
// Long-running task limits.
// Minimum wall time ≈ MAX_LONG_TASK_ITERATIONS * LONG_TASK_INTERVAL_MS (about 3.3 h at defaults).
export const LONG_TASK_INTERVAL_MS = 60_000;
export const MAX_LONG_TASK_ITERATIONS = 200;
export const MAX_LONG_TASK_DURATION_MS = 24 * 60 * 60 * 1000; // 24 h
export const LONG_TASK_HEARTBEAT_TIMEOUT_MS = 30 * 60 * 1000; // 30 min
```

- [ ] **Step 2: Verify compile**

Run: `npm run build`
Expected: no TypeScript errors.

- [ ] **Step 3: Commit**

```bash
git add src/config.ts
git commit -m "feat(long-tasks): add config constants for iteration/duration/heartbeat caps"
```

---

## Task 3: DB layer for long_tasks

**Files:**
- Create: `src/long-tasks-db.ts` (DB-only helpers — separate from I/O file for clarity and testability).
- Create: `src/long-tasks-db.test.ts`.

Decomposition note: splitting DB and filesystem I/O keeps each file under ~200 lines and each test file targets one concern.

- [ ] **Step 1: Write the failing test**

Create `src/long-tasks-db.test.ts`:

```typescript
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
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run src/long-tasks-db.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement DB layer**

Create `src/long-tasks-db.ts`:

```typescript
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
  return _getDb()
    .prepare(`SELECT * FROM long_tasks WHERE id = ?`)
    .get(id) as LongTask | undefined;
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
    .prepare(
      `UPDATE long_tasks SET status = ?, completed_at = ? WHERE id = ?`,
    )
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
```

Add to `src/db.ts` (near `_rawQuery`):

```typescript
/** @internal - for test/module access. Prefer helper functions in this file. */
export function _getDb(): Database.Database {
  return db;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/long-tasks-db.test.ts`
Expected: PASS (all 6 cases).

- [ ] **Step 5: Commit**

```bash
git add src/long-tasks-db.ts src/long-tasks-db.test.ts src/db.ts
git commit -m "feat(long-tasks): add DB layer with CRUD helpers and tests"
```

---

## Task 4: Plan file I/O

**Files:**
- Create: `src/plan-file.ts`.
- Create: `src/plan-file.test.ts`.

- [ ] **Step 1: Write the failing test**

Create `src/plan-file.test.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  writeInitialPlan,
  appendCheckpoint,
  readPlanFile,
  planFilePathFromGroupDir,
} from './plan-file.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('plan file I/O', () => {
  it('writes initial plan with goal and first steps', () => {
    const p = planFilePathFromGroupDir(tmpDir, 'lt-1');
    writeInitialPlan(p, {
      goal: 'migrate repo',
      firstSteps: ['scaffold', 'move auth'],
      iteration: 0,
      maxIterations: 200,
    });
    const txt = fs.readFileSync(p, 'utf-8');
    expect(txt).toContain('# Goal');
    expect(txt).toContain('migrate repo');
    expect(txt).toContain('- [ ]');
    expect(txt).toContain('<NEXT> scaffold');
    expect(txt).toContain('# Progress');
  });

  it('appendCheckpoint marks prior NEXT done and adds new NEXT', () => {
    const p = planFilePathFromGroupDir(tmpDir, 'lt-2');
    writeInitialPlan(p, {
      goal: 'g',
      firstSteps: ['step one'],
      iteration: 0,
      maxIterations: 200,
    });
    appendCheckpoint(p, {
      progressNote: 'did step one',
      nextAction: 'step two',
      at: '2026-04-21T12:01:00Z',
      iteration: 1,
      maxIterations: 200,
    });
    const txt = fs.readFileSync(p, 'utf-8');
    // The prior "step one" entry should now be checked.
    expect(txt).toMatch(/- \[x\].*did step one/);
    expect(txt).toMatch(/- \[ \].*<NEXT> step two/);
    expect(txt).toContain('Iteration 1 / 200');
  });

  it('readPlanFile returns null if missing', () => {
    expect(readPlanFile(path.join(tmpDir, 'missing.md'))).toBeNull();
  });

  it('planFilePathFromGroupDir returns the right path', () => {
    const p = planFilePathFromGroupDir('/group', 'abc');
    expect(p).toBe('/group/tasks/abc/plan.md');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/plan-file.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement plan file helpers**

Create `src/plan-file.ts`:

```typescript
import fs from 'fs';
import path from 'path';

export interface InitialPlanArgs {
  goal: string;
  firstSteps: string[];
  iteration: number;
  maxIterations: number;
}

export interface CheckpointArgs {
  progressNote: string;
  nextAction: string;
  at: string; // ISO timestamp
  iteration: number;
  maxIterations: number;
}

export function planFilePathFromGroupDir(
  groupDir: string,
  longTaskId: string,
): string {
  return path.join(groupDir, 'tasks', longTaskId, 'plan.md');
}

export function writeInitialPlan(
  filePath: string,
  args: InitialPlanArgs,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const steps = args.firstSteps
    .map((s, i) => (i === 0 ? `- [ ] <NEXT> ${s}` : `- [ ] ${s}`))
    .join('\n');
  const body = `# Goal
${args.goal}

# Status
Iteration ${args.iteration} / ${args.maxIterations}

# Progress
${steps}

# Notes
`;
  fs.writeFileSync(filePath, body);
}

export function appendCheckpoint(
  filePath: string,
  args: CheckpointArgs,
): void {
  const prev = fs.readFileSync(filePath, 'utf-8');

  // Replace the previous NEXT line with a checked entry using progressNote,
  // then add a new unchecked NEXT line for nextAction.
  const nextLineRe = /- \[ \] <NEXT>.*$/m;
  const stamp = args.at;
  const doneLine = `- [x] ${stamp} — ${args.progressNote}`;
  const newNextLine = `- [ ] <NEXT> ${args.nextAction}`;

  let updated: string;
  if (nextLineRe.test(prev)) {
    updated = prev.replace(nextLineRe, `${doneLine}\n${newNextLine}`);
  } else {
    // No <NEXT> marker (corrupted or first run); append at end of Progress section.
    updated = prev.replace(
      /(# Progress\n[\s\S]*?)(\n#|$)/,
      (_match, progress, tail) =>
        `${progress}\n${doneLine}\n${newNextLine}\n${tail}`,
    );
  }

  // Replace iteration line.
  updated = updated.replace(
    /Iteration \d+ \/ \d+/,
    `Iteration ${args.iteration} / ${args.maxIterations}`,
  );

  fs.writeFileSync(filePath, updated);
}

export function readPlanFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plan-file.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/plan-file.ts src/plan-file.test.ts
git commit -m "feat(long-tasks): add plan.md writer/reader helpers"
```

---

## Task 5: IPC handler — `start_long_task`

**Files:**
- Modify: `src/ipc.ts` — add handler and exported helper.
- Modify: `src/ipc-auth.test.ts` — add auth tests.

- [ ] **Step 1: Write the failing test**

Append to `src/ipc-auth.test.ts`:

```typescript
import { getLongTaskById } from './long-tasks-db.js';
import { getAllTasks as _getAllScheduled } from './db.js';
import fs from 'fs';
import path from 'path';
import { GROUPS_DIR } from './config.js';

describe('start_long_task', () => {
  it('main group creates a long task and schedules its interval', async () => {
    await processTaskIpc(
      {
        type: 'start_long_task',
        taskId: 'lt-A',
        goal: 'migrate repo',
        firstSteps: ['scaffold', 'move auth'],
        targetJid: 'main@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const t = getLongTaskById('lt-A');
    expect(t).toBeDefined();
    expect(t!.group_folder).toBe('whatsapp_main');
    expect(t!.status).toBe('active');
    expect(t!.scheduled_task_id).toBeTruthy();

    const scheduled = _getAllScheduled();
    expect(scheduled.find((s) => s.id === t!.scheduled_task_id)).toBeDefined();

    const planPath = path.join(
      GROUPS_DIR,
      'whatsapp_main',
      'tasks',
      'lt-A',
      'plan.md',
    );
    expect(fs.existsSync(planPath)).toBe(true);
  });

  it('non-main group cannot start a long task for another group', async () => {
    await processTaskIpc(
      {
        type: 'start_long_task',
        taskId: 'lt-B',
        goal: 'bad',
        firstSteps: ['x'],
        targetJid: 'third@g.us',
      },
      'other-group',
      false,
      deps,
    );
    expect(getLongTaskById('lt-B')).toBeUndefined();
  });
});
```

(If `GROUPS_DIR` is exported from `config.ts` — confirm. If not, use `resolveGroupFolderPath` from `group-folder.ts`.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/ipc-auth.test.ts -t "start_long_task"`
Expected: FAIL — handler returns without creating task.

- [ ] **Step 3: Implement handler**

In `src/ipc.ts`:

1. Add imports at the top:

```typescript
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
} from './plan-file.js';
import {
  LONG_TASK_INTERVAL_MS,
  MAX_LONG_TASK_ITERATIONS,
} from './config.js';
```

2. Widen the `data` type in `processTaskIpc` to include long-task fields:

```typescript
    goal?: string;
    firstSteps?: string[];
    longTaskId?: string;
    progressNote?: string;
    nextAction?: string;
    result?: string;
    finalStatus?: 'done' | 'failed';
```

3. Add a new case inside the `switch (data.type)` block (before `default`):

```typescript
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
        logger.warn({ targetJid }, 'Cannot start long task: group not registered');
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/ipc-auth.test.ts -t "start_long_task"`
Expected: PASS (both cases).

- [ ] **Step 5: Commit**

```bash
git add src/ipc.ts src/ipc-auth.test.ts
git commit -m "feat(long-tasks): add start_long_task IPC handler"
```

---

## Task 6: IPC handler — `checkpoint_long_task`

**Files:**
- Modify: `src/ipc.ts`.
- Modify: `src/ipc-auth.test.ts`.

- [ ] **Step 1: Write the failing test**

Append to `src/ipc-auth.test.ts`:

```typescript
describe('checkpoint_long_task', () => {
  it('appends checkpoint, bumps heartbeat, increments iteration, and sends status', async () => {
    const sent: Array<{ jid: string; text: string }> = [];
    deps.sendMessage = async (jid, text) => {
      sent.push({ jid, text });
    };

    await processTaskIpc(
      {
        type: 'start_long_task',
        taskId: 'lt-C',
        goal: 'g',
        firstSteps: ['first'],
        targetJid: 'main@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const before = getLongTaskById('lt-C')!;

    await processTaskIpc(
      {
        type: 'checkpoint_long_task',
        longTaskId: 'lt-C',
        progressNote: 'did first',
        nextAction: 'second',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const after = getLongTaskById('lt-C')!;
    expect(after.iteration_count).toBe(before.iteration_count + 1);
    expect(after.last_heartbeat > before.last_heartbeat).toBe(true);
    expect(sent.length).toBe(1);
    expect(sent[0].jid).toBe('main@g.us');
    expect(sent[0].text).toContain('second');
  });

  it('non-main group cannot checkpoint another group\'s long task', async () => {
    await processTaskIpc(
      {
        type: 'start_long_task',
        taskId: 'lt-D',
        goal: 'g',
        firstSteps: ['first'],
        targetJid: 'other@g.us',
      },
      'other-group',
      false,
      deps,
    );
    const before = getLongTaskById('lt-D')!;

    await processTaskIpc(
      {
        type: 'checkpoint_long_task',
        longTaskId: 'lt-D',
        progressNote: 'p',
        nextAction: 'n',
      },
      'third-group',
      false,
      deps,
    );

    const after = getLongTaskById('lt-D')!;
    expect(after.iteration_count).toBe(before.iteration_count);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/ipc-auth.test.ts -t "checkpoint_long_task"`
Expected: FAIL.

- [ ] **Step 3: Implement handler**

Add case to `processTaskIpc` switch in `src/ipc.ts`:

```typescript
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
      if (!isMain && lt.group_folder !== sourceGroup) {
        logger.warn(
          { sourceGroup, longTaskId: data.longTaskId },
          'Unauthorized checkpoint_long_task attempt blocked',
        );
        break;
      }

      const now = new Date().toISOString();
      incrementIteration(data.longTaskId);
      updateHeartbeat(data.longTaskId, now);

      try {
        const groupDir = resolveGroupFolderPath(lt.group_folder);
        const planPath = planFilePathFromGroupDir(groupDir, data.longTaskId);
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/ipc-auth.test.ts -t "checkpoint_long_task"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ipc.ts src/ipc-auth.test.ts
git commit -m "feat(long-tasks): add checkpoint_long_task IPC handler"
```

---

## Task 7: IPC handler — `complete_long_task`

**Files:**
- Modify: `src/ipc.ts`.
- Modify: `src/ipc-auth.test.ts`.

- [ ] **Step 1: Write the failing test**

Append to `src/ipc-auth.test.ts`:

```typescript
describe('complete_long_task', () => {
  it('marks done, deletes scheduled task, and sends final message', async () => {
    const sent: Array<{ jid: string; text: string }> = [];
    deps.sendMessage = async (jid, text) => {
      sent.push({ jid, text });
    };

    await processTaskIpc(
      {
        type: 'start_long_task',
        taskId: 'lt-E',
        goal: 'g',
        firstSteps: ['first'],
        targetJid: 'main@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const lt = getLongTaskById('lt-E')!;
    const scheduledId = lt.scheduled_task_id!;

    await processTaskIpc(
      {
        type: 'complete_long_task',
        longTaskId: 'lt-E',
        result: 'all done',
        finalStatus: 'done',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const after = getLongTaskById('lt-E')!;
    expect(after.status).toBe('done');
    expect(after.completed_at).toBeTruthy();

    const { getTaskById } = await import('./db.js');
    expect(getTaskById(scheduledId)).toBeUndefined();

    expect(sent.some((m) => m.text.includes('all done'))).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/ipc-auth.test.ts -t "complete_long_task"`
Expected: FAIL.

- [ ] **Step 3: Implement handler**

Add case to `processTaskIpc` switch in `src/ipc.ts`:

```typescript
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

      const prefix = finalStatus === 'done' ? '✅ Task complete.' : '❌ Task failed.';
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/ipc-auth.test.ts -t "complete_long_task"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ipc.ts src/ipc-auth.test.ts
git commit -m "feat(long-tasks): add complete_long_task IPC handler"
```

---

## Task 8: Watchdog

**Files:**
- Create: `src/long-task-watchdog.ts`.
- Create: `src/long-task-watchdog.test.ts`.

- [ ] **Step 1: Write the failing test**

Create `src/long-task-watchdog.test.ts`:

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { _initTestDatabase, createTask, getTaskById } from './db.js';
import {
  insertLongTask,
  setScheduledTaskId,
  getLongTaskById,
  updateHeartbeat,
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
    // Simulate cap by direct update
    (await import('./long-tasks-db.js'))._setIterationForTest?.(
      'lt-iter',
      MAX_LONG_TASK_ITERATIONS,
    );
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
```

Also add the test-only helper in `src/long-tasks-db.ts`:

```typescript
/** @internal - for tests only. */
export function _setIterationForTest(id: string, value: number): void {
  _getDb()
    .prepare(`UPDATE long_tasks SET iteration_count = ? WHERE id = ?`)
    .run(value, id);
}
```

(And import `_getDb` at the top of `long-tasks-db.ts` from `./db.js` if not already imported.)

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run src/long-task-watchdog.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the watchdog**

Create `src/long-task-watchdog.ts`:

```typescript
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/long-task-watchdog.test.ts`
Expected: PASS (all 4 cases).

- [ ] **Step 5: Commit**

```bash
git add src/long-task-watchdog.ts src/long-task-watchdog.test.ts src/long-tasks-db.ts
git commit -m "feat(long-tasks): add watchdog for iteration/duration caps and stale heartbeats"
```

---

## Task 9: Wire watchdog into scheduler loop

**Files:**
- Modify: `src/task-scheduler.ts` — add watchdog call in loop.
- Modify: `src/index.ts` — pass `sendMessage` to scheduler if not already.
- Modify: `src/task-scheduler.test.ts` — add test that watchdog runs.

- [ ] **Step 1: Write the failing test**

Append to `src/task-scheduler.test.ts`:

```typescript
describe('scheduler calls long-task watchdog', () => {
  it('invokes watchdog on each tick', async () => {
    // Use a spy on the watchdog module
    const mod = await import('./long-task-watchdog.js');
    const spy = vi.spyOn(mod, 'runWatchdogTick').mockResolvedValue();

    // Trigger one loop tick via the exported test helper (see Step 3).
    await _runSchedulerLoopOnceForTests(makeDeps());
    expect(spy).toHaveBeenCalled();
  });
});
```

(`makeDeps()` is whatever helper the existing test file uses. `_runSchedulerLoopOnceForTests` is added in Step 3.)

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run src/task-scheduler.test.ts -t "watchdog"`
Expected: FAIL — helper not exported or watchdog not wired.

- [ ] **Step 3: Refactor scheduler to expose one-tick helper and wire watchdog**

Modify `src/task-scheduler.ts` — wrap the body of `loop` in a reusable function and invoke watchdog:

```typescript
import { runWatchdogTick } from './long-task-watchdog.js';

async function schedulerTick(deps: SchedulerDependencies): Promise<void> {
  try {
    await runWatchdogTick({ now: new Date(), sendMessage: deps.sendMessage });
  } catch (err) {
    logger.error({ err }, 'Long-task watchdog tick failed');
  }

  try {
    const dueTasks = getDueTasks();
    if (dueTasks.length > 0) {
      logger.info({ count: dueTasks.length }, 'Found due tasks');
    }
    for (const task of dueTasks) {
      const currentTask = getTaskById(task.id);
      if (!currentTask || currentTask.status !== 'active') continue;
      deps.queue.enqueueTask(currentTask.chat_jid, currentTask.id, () =>
        runTask(currentTask, deps),
      );
    }
  } catch (err) {
    logger.error({ err }, 'Error in scheduler loop');
  }
}

export async function _runSchedulerLoopOnceForTests(
  deps: SchedulerDependencies,
): Promise<void> {
  await schedulerTick(deps);
}
```

Change `startSchedulerLoop` to call `schedulerTick` instead of the inline body:

```typescript
  const loop = async () => {
    await schedulerTick(deps);
    setTimeout(loop, SCHEDULER_POLL_INTERVAL);
  };
  loop();
```

Confirm that `SchedulerDependencies.sendMessage` exists (it already does per current file).

- [ ] **Step 4: Run all scheduler tests to verify they pass**

Run: `npx vitest run src/task-scheduler.test.ts`
Expected: PASS (existing + new).

- [ ] **Step 5: Commit**

```bash
git add src/task-scheduler.ts src/task-scheduler.test.ts
git commit -m "feat(long-tasks): run watchdog each scheduler tick"
```

---

## Task 10: Container MCP tools

**Files:**
- Modify: `container/agent-runner/src/ipc-mcp-stdio.ts` — add 3 tools.

No unit tests here (container MCP tools are exercised via integration).

- [ ] **Step 1: Add `start_long_task` tool**

Append inside `container/agent-runner/src/ipc-mcp-stdio.ts` (after the last `server.tool(...)`):

```typescript
server.tool(
  'start_long_task',
  `Begin a multi-hour task that must survive context exhaustion, container exits, and host restarts.
USE FOR: tasks the user explicitly asks to run for hours / overnight, tasks you estimate will exceed your context, or multi-step background work you want to resume automatically.
DO NOT USE FOR: quick one-shot work. The scheduler fires approximately every minute and each tick spins up a new container — it is overkill for short tasks.
Pass a clear goal and an ordered list of first steps. After kickoff, do the first step in the current response, call checkpoint, then return.`,
  {
    goal: z.string().describe('The overall objective in one or two sentences.'),
    first_steps: z
      .array(z.string())
      .min(1)
      .describe('Ordered list of concrete next steps; first one is what you do now.'),
  },
  async (args) => {
    const taskId = `lt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const data = {
      type: 'start_long_task',
      taskId,
      goal: args.goal,
      firstSteps: args.first_steps,
      targetJid: chatJid,
      createdBy: groupFolder,
      timestamp: new Date().toISOString(),
    };
    writeIpcFile(TASKS_DIR, data);
    return {
      content: [
        {
          type: 'text' as const,
          text: `Long task ${taskId} started. Do the first step now, then call checkpoint with task_id="${taskId}".`,
        },
      ],
    };
  },
);
```

- [ ] **Step 2: Add `checkpoint` tool**

```typescript
server.tool(
  'checkpoint',
  `Record progress on a long task and hand control back to the scheduler. Call this after completing each discrete step, then end your response — a fresh container will pick up the next tick.
The host updates plan.md, bumps the heartbeat, and sends a short progress message to the user.`,
  {
    task_id: z.string().describe('The long task id from start_long_task.'),
    progress_note: z
      .string()
      .describe('What you just did, one line — written into plan.md.'),
    next_action: z
      .string()
      .describe('The next step to take on the following tick.'),
  },
  async (args) => {
    const data = {
      type: 'checkpoint_long_task',
      longTaskId: args.task_id,
      progressNote: args.progress_note,
      nextAction: args.next_action,
      timestamp: new Date().toISOString(),
    };
    writeIpcFile(TASKS_DIR, data);
    return {
      content: [
        {
          type: 'text' as const,
          text: `Checkpoint recorded for ${args.task_id}. End your response now; the scheduler will resume soon.`,
        },
      ],
    };
  },
);
```

- [ ] **Step 3: Add `complete_long_task` tool**

```typescript
server.tool(
  'complete_long_task',
  `Mark a long task finished. The host stops the scheduled resume loop and sends a final message to the user. Use status="failed" if the goal cannot be achieved.`,
  {
    task_id: z.string().describe('The long task id from start_long_task.'),
    result: z
      .string()
      .describe('Short summary of what was accomplished (or why it failed).'),
    status: z.enum(['done', 'failed']).default('done'),
  },
  async (args) => {
    const data = {
      type: 'complete_long_task',
      longTaskId: args.task_id,
      result: args.result,
      finalStatus: args.status,
      timestamp: new Date().toISOString(),
    };
    writeIpcFile(TASKS_DIR, data);
    return {
      content: [
        {
          type: 'text' as const,
          text: `Long task ${args.task_id} marked ${args.status}.`,
        },
      ],
    };
  },
);
```

- [ ] **Step 4: Rebuild the container**

Run: `./container/build.sh`
Expected: clean build; image `nanoclaw-agent:latest` updated.

- [ ] **Step 5: Commit**

```bash
git add container/agent-runner/src/ipc-mcp-stdio.ts
git commit -m "feat(long-tasks): add start_long_task/checkpoint/complete_long_task MCP tools"
```

---

## Task 11: Integration test — end-to-end loop with mocked container

**Files:**
- Create: `src/long-task-flow.test.ts`.

- [ ] **Step 1: Write the failing test**

Create `src/long-task-flow.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

import { _initTestDatabase, getTaskById, setRegisteredGroup } from './db.js';
import { processTaskIpc, IpcDeps } from './ipc.js';
import { getLongTaskById } from './long-tasks-db.js';
import { resolveGroupFolderPath } from './group-folder.js';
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
```

- [ ] **Step 2: Run to verify it fails (should actually pass — all infra in place)**

Run: `npx vitest run src/long-task-flow.test.ts`
Expected: PASS. If it fails, read the assertion and fix the underlying module (not the test). Do not relax the test.

- [ ] **Step 3: Commit**

```bash
git add src/long-task-flow.test.ts
git commit -m "test(long-tasks): end-to-end flow integration test"
```

---

## Task 12: Docs + manual verification

**Files:**
- Modify: `CLAUDE.md` — add IPC Protocol entries for the 3 new types.
- Modify: `src/CLAUDE.md` — add module pointers for `long-tasks-db.ts`, `plan-file.ts`, `long-task-watchdog.ts`.
- Modify: `container/CLAUDE.md` — add the 3 new MCP tools to the table.

- [ ] **Step 1: Update CLAUDE.md root**

In `CLAUDE.md`, in the IPC Protocol section, extend the task types list:

```
**Task types** (in `tasks/`): `schedule_task`, `pause_task`, `resume_task`, `cancel_task`, `update_task`, `refresh_groups`, `register_group`, `start_long_task`, `checkpoint_long_task`, `complete_long_task`
```

Add a short section under IPC Protocol:

```
### Long-running tasks

Multi-hour work survives container exits via a plan.md file + interval-scheduled resume. See `docs/superpowers/specs/2026-04-21-long-running-tasks-design.md`.

- Agent calls `start_long_task(goal, first_steps)` → host creates row in `long_tasks`, writes `{group}/tasks/{id}/plan.md`, schedules a 60s interval task.
- Each tick, agent reads plan.md, does one step, calls `checkpoint(task_id, progress_note, next_action)`. Host updates plan and pings user.
- `complete_long_task(task_id, result, status)` stops the loop.
- Watchdog enforces iteration cap (200), duration cap (24h), and pings user after 30 min of silent heartbeat.
```

- [ ] **Step 2: Update src/CLAUDE.md**

Add under the "Database" section:

```
- **long-tasks-db.ts** — CRUD for `long_tasks` table (insert, heartbeat, iteration, status, active list).
```

Add a new "Long Tasks" subsection:

```
### Long Tasks
- **plan-file.ts** — Read/write `{group}/tasks/{id}/plan.md` (initial write, checkpoint append with <NEXT> marker).
- **long-task-watchdog.ts** — `runWatchdogTick()`: iteration cap, duration cap, stale heartbeat → user ping. Called from scheduler loop.
```

- [ ] **Step 3: Update container/CLAUDE.md**

Add rows to the MCP tools table:

```
| `start_long_task` | `start_long_task` | Begin multi-hour work that auto-resumes across context exhaustion. |
| `checkpoint` | `checkpoint_long_task` | Record progress and hand control back to scheduler. |
| `complete_long_task` | `complete_long_task` | Mark long task done/failed; stops the resume loop. |
```

- [ ] **Step 4: Build, restart, and verify runtime**

Run:
```bash
npm run build
systemctl --user restart nanoclaw
./container/build.sh
```
Expected: service starts cleanly, container image rebuilt.

- [ ] **Step 5: Manual smoke test**

Send a prompt in the main group: `"Start a short long task: goal 'count to 3', first steps ['say 1','say 2','say 3']."`

Verify:
1. Agent calls `start_long_task`, container exits.
2. Within ~60s, scheduler fires, container resumes, reads plan.md, calls `checkpoint` with progress "say 1 done" next "say 2".
3. Checkpoint status messages arrive in chat.
4. After step 3, agent calls `complete_long_task`; final message arrives; scheduled task row gone.

Spot-check files:
- `groups/main/tasks/<id>/plan.md` shows 3 checked entries.
- `sqlite3 store/messages.db "select id,status,iteration_count from long_tasks"` shows `status=done, iteration_count=3`.

- [ ] **Step 6: Commit**

```bash
git add CLAUDE.md src/CLAUDE.md container/CLAUDE.md
git commit -m "docs(long-tasks): document MCP tools, IPC types, and module pointers"
```

---

## Self-Review Results

Ran after writing:

1. **Spec coverage:** Each spec section maps to at least one task:
   - Architecture → Tasks 1–9.
   - Data flow → Tasks 5–7 (kickoff/resume/complete), Task 11 (integration).
   - Error handling → Task 8 (watchdog).
   - Security/Authorization → Auth tests in Tasks 5–7.
   - Testing → Tasks 1, 3, 4, 5, 6, 7, 8, 9, 11.
   - Rollout (docs + build + restart) → Task 12.
2. **Placeholder scan:** No TBD/TODO/ambiguous guidance. All code blocks present.
3. **Type consistency:** `long_tasks` columns match `LongTask` interface; DB helpers use those columns; IPC payload field names are consistent between container MCP tool (`longTaskId`, `progressNote`, `nextAction`, `finalStatus`) and host handler.
4. **Ambiguity check:** The prompt template is a fixed string (no user input substitution) — prevents prompt injection via `goal`.
