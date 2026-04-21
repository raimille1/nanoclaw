# Long-Running Tasks — Design

**Date:** 2026-04-21
**Status:** Design

## Problem

User leaves agent working on a multi-hour task (e.g., "migrate this repo overnight"). Current flow fails in two ways:

1. **Context exhaustion.** Agent hits context window, auto-compact runs, but session may end before real completion. Work stalls silently.
2. **No proactive updates.** Container exits when agent returns a response. Unless the user sends another message, the agent does not resume.

Motivating incident: user left a task running overnight. Next morning, no progress updates. Agent explained it "ran out of context mid-session, picked up where it left off" — but only because the user messaged it again.

This design focuses on **context survival**: a task never dies until it is genuinely complete (or the user kills it), and the agent checkpoints progress so each resume is cheap.

## Goals

- A long task resumes automatically across: container exits, context compactions, session loss, host restarts.
- Progress is visible to the user via periodic status messages and a human-readable plan file.
- Abandoned / stuck tasks are detected and escalated to the user rather than silently burning tokens.
- Minimal new infrastructure — reuse the existing task scheduler, session resume, and IPC pipeline.

## Non-Goals

- Hours-long runs in CI tests. Manual verification only.
- Reopen / retry UX for tasks the agent marked complete incorrectly (future work).
- Multi-group orchestration. A long task belongs to one group.

## Architecture

Three new pieces on top of existing infrastructure:

1. **`long_tasks` SQLite table.**
   Columns: `id`, `group_folder`, `goal`, `status` (`active` | `done` | `failed` | `abandoned`), `scheduled_task_id` (FK to `scheduled_tasks`), `iteration_count`, `created_at`, `last_heartbeat`, `completed_at`.

2. **Plan file per task.**
   Path: `{group}/tasks/{task_id}/plan.md`.
   Human-readable markdown with goal, checkpoint log, next action, notes. Survives compact because it lives on disk, not in context. Format:

   ```md
   # Goal
   <goal text>

   # Progress
   - [x] YYYY-MM-DD HH:MM — <step done>
   - [ ] YYYY-MM-DD HH:MM — <NEXT> <next action>

   # Notes
   <freeform notes>
   ```

3. **Three MCP tools in the container agent** (added to `container/agent-runner/src/ipc-mcp-stdio.ts`):

   - `start_long_task(goal: string, first_steps: string[])` → host creates `long_tasks` row, writes initial `plan.md`, creates a scheduled task (interval, 60s) whose prompt resumes the loop. Returns `task_id`.
   - `checkpoint(task_id: string, progress_note: string, next_action: string)` → host appends to `plan.md`, updates `last_heartbeat`, increments `iteration_count`. Agent typically calls this then exits the current response.
   - `complete_long_task(task_id: string, result: string, status?: 'done' | 'failed')` → host marks row done, deletes scheduled task, sends final message to user.

### Reused infrastructure

- **Task scheduler** (`src/task-scheduler.ts`) already polls every 60s, spawns containers, resumes sessions. The long-task loop is a plain scheduled interval task — no new loop.
- **Session resume** already works (sessions are keyed by `group_folder`, persisted across container invocations).
- **IPC** already routes `send_message` from the container to the originating channel. All user-facing notifications from this feature (checkpoint status updates, watchdog pings, final completion) go through this path to the group's primary channel.
- **Group queue** already caps concurrent containers at 5 and serializes per-group work; long-task ticks share the same pool. If a previous tick is still running when the next 60s fires, the scheduler's existing behavior (deferring the tick until the group is idle) applies — no duplicate containers. Practical consequence: a 60s tick means ≥ 1 minute per step, so a 200-iteration cap is roughly 3.3 hours of wall time at minimum.

## Data Flow

### Kickoff

1. User sends: "spend the next three hours migrating this repo."
2. Agent decides this is long-running, calls `start_long_task(goal, first_steps)`.
3. Host:
   - Inserts row into `long_tasks` with `status=active`, `iteration_count=0`.
   - Creates `{group}/tasks/{id}/plan.md` from `first_steps`.
   - Creates row in `scheduled_tasks` (`schedule_type=interval`, `schedule_value=60000`, `once=false`). Prompt template:
     `"Resume long task {id}. Read tasks/{id}/plan.md. Continue from <NEXT>. When you finish the step, call checkpoint. When the whole goal is complete, call complete_long_task."`
   - Stores `scheduled_task_id` on the `long_tasks` row.
4. Agent proceeds in the current container: does step 1 → calls `checkpoint` → returns. Container exits.

### Resume loop

1. Scheduler fires 60s later. Sees due task.
2. Spawns container with existing session (resume) and the interval prompt.
3. Agent reads `plan.md`, identifies `<NEXT>` item, does the work.
4. Calls `checkpoint(id, "did step 2", "step 3: run integration tests")`.
5. Host appends to `plan.md`, updates `last_heartbeat`, sends short status to user via `send_message` — e.g. "Step 2 done. Next: run integration tests."
6. Container exits. Loop repeats.

### Completion

1. Agent calls `complete_long_task(id, result, status='done')`.
2. Host deletes the scheduled task, sets `long_tasks.status=done`, `completed_at=now`.
3. Host sends final message to the user: "Task complete. <result>."

### User interrupt

- User can message normally. That flow is unchanged — the scheduled interval task does not block user messages.
- Agent may `pause_task(scheduled_task_id)` (existing IPC) if it wants to stop the loop while handling a user request, and `resume_task` afterward.
- Or it may continue answering in parallel. Judgment call per message.

### Plan file example (concrete)

```md
# Goal
Migrate the repo from CommonJS to ESM.

# Progress
- [x] 2026-04-21 14:20 — scaffold ESM tsconfig
- [x] 2026-04-21 14:31 — convert src/config.ts and src/env.ts
- [ ] 2026-04-21 14:42 — <NEXT> convert src/db.ts (watch better-sqlite3 import)

# Notes
- ESM-only repos require explicit .js extensions in imports.
- vitest works out of the box; tsx watcher needs --esm flag.
```

## Error Handling

| Failure | Recovery |
|---|---|
| Container killed mid-step (OOM, host reboot) | Next scheduler tick resumes. Worst case: redo one step. |
| Session file missing on disk | `sessionExistsOnDisk()` returns false, scheduler starts fresh session. Plan.md provides full context. |
| Auto-compact fails | Container exits with error; next tick tries again with a fresh session. |
| Agent stuck / infinite loop on one step | Watchdog: if `last_heartbeat` older than 30 min AND `status=active`, host sends user: "Task X silent for 30 min. Still want it running? Reply `yes` or `kill`." |
| Iteration runaway | Config `MAX_LONG_TASK_ITERATIONS` (default 200). When reached, host forces `status=abandoned`, unschedules, pings user. |
| Absolute time cap | Config `MAX_LONG_TASK_DURATION` (default 24h). Same behavior as iteration cap. |
| Plan.md deleted externally | Host treats as corruption: `status=abandoned`, notify user. |
| Goal impossible | Agent calls `complete_long_task(id, result, status='failed')` with explanation. |

The agent receives the current iteration count in each resume prompt (`"iteration N of MAX"`) so it can decide to finish or escalate before being force-stopped.

## Security / Authorization

- `start_long_task` and `checkpoint` follow existing IPC authorization: a group can only create/update long tasks for its own folder.
- Scheduled-task prompts generated for long tasks are templated, not user-controlled — eliminates prompt injection via the `goal` field.
- No new mount surfaces. Plan files live under the existing group folder mount.

## Testing

### Unit tests (vitest)

- `long-tasks.test.ts` — DB: create row, heartbeat update, status transitions, FK cleanup when scheduled task deleted.
- `long-task-mcp.test.ts` — MCP tools happy paths: `start_long_task` creates row + plan.md + scheduled task; `checkpoint` appends plan and updates heartbeat; `complete_long_task` removes scheduled task and marks row done.
- `long-task-watchdog.test.ts` — Stale heartbeat triggers user ping; iteration cap triggers forced abandon; duration cap likewise.

### Integration test

- `long-task-flow.test.ts` — Full loop with a mocked container: start → 3 checkpoints → complete. Verify plan.md final state, scheduled-task deletion, and final status message sent.

### Test doubles

- `runContainerAgent` mocked (existing pattern in `container-runner.test.ts`).
- Fake clock for heartbeat / interval timing.
- In-memory SQLite per test (existing pattern in `db.test.ts`).

### Manual verification

- Start a real ~5-minute long task. Watch plan.md grow. Kill the container mid-step; confirm next tick resumes.
- Restart the nanoclaw service while a long task is active; confirm it resumes after boot.

### Explicitly out of test scope

- Real multi-hour runs. Covered by manual spot checks only.

## Rollout

1. Schema migration adds `long_tasks` table (idempotent, following existing migration pattern in `db.ts`).
2. New MCP tools behind existing IPC allowlist. No feature flag — tools are opt-in via the agent deciding to call them.
3. Watchdog runs as part of the existing scheduler loop (same 60s tick); no new process.
4. Docs: add a section to `CLAUDE.md` (root) and a short note in `container/CLAUDE.md` describing when the agent should start a long task.

## Open Questions

- Should `checkpoint` status messages be opt-out per-task (noisy for silent background work)? Default is on; future flag on `long_tasks` row.
- Should we persist plan files into `second-brain` on completion? Probably yes, but out of scope for v1.
