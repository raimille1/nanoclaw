/**
 * Nightly Consolidation — "REM Sleep"
 *
 * Runs at 2 AM (local timezone). Aggregates messages from ALL registered
 * groups into a single transcript (labelled by channel), then spawns one
 * short-lived container agent (10-minute hard cap) on the main group to
 * synthesise everything into the second-brain vault.
 *
 * The agent fills in the daily note, updates profile/project files if
 * relevant, git-commits, and deletes the transcript when done.
 */
import { ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';

import { ASSISTANT_NAME, TIMEZONE } from './config.js';
import { getMessagesSince, getRouterState, setRouterState } from './db.js';
import { resolveGroupFolderPath } from './group-folder.js';
import { GroupQueue } from './group-queue.js';
import { logger } from './logger.js';
import { runContainerAgent } from './container-runner.js';
import { RegisteredGroup } from './types.js';

const CHECK_INTERVAL_MS = 30 * 60 * 1000; // poll every 30 minutes
const CONSOLIDATION_HOUR = 2; // 2 AM local time
const STATE_KEY = 'nightly_consolidation_last_run';

// Hard cap: read-and-update task, not a coding session.
const CONSOLIDATION_TIMEOUT_MS = 10 * 60 * 1000;

function buildConsolidationPrompt(today: string): string {
  return `[NIGHTLY CONSOLIDATION — REM SLEEP — ${today}]

A transcript of today's conversations across all channels is at /workspace/group/tonight-messages.md.
The second-brain vault is at /workspace/group/second-brain/.

Your job: synthesise today's conversations into the vault. Work quickly — you have 10 minutes.

## Steps

1. Read /workspace/group/tonight-messages.md. If it is missing or empty, stop immediately.

2. Fill in (or create) the daily note at /workspace/group/second-brain/1. Daily/${today}.md using this structure — only include sections that have actual content from today:

\`\`\`markdown
## Top Priorities
- [what was being worked on or discussed most]

## Notes
- [key things that happened, decisions made, progress on tasks]

## Ideas
- [any new ideas mentioned]

## People
- [people mentioned and context]

## Follow-ups
- [ ] [anything left open or to do]
\`\`\`

3. If you learned new or updated facts about the user (role, preferences, projects, relationships), update the relevant file:
   - Profile: /workspace/group/second-brain/4. Areas/Raimundo - Profile.md
   - A specific project: /workspace/group/second-brain/3. Projects/<ProjectName>/...

   Be surgical — only update what actually changed. Do not rewrite files from scratch.

4. Git-commit all changes:
   \`\`\`bash
   cd /workspace/group/second-brain && git add -A && git commit -m "vault backup: ${today} nightly consolidation"
   \`\`\`

5. Delete /workspace/group/tonight-messages.md.

6. Do NOT send any message to the user. This is a silent background task.

Be concise. Don't overthink it.`;
}

export interface NightlyConsolidationDeps {
  registeredGroups: () => Record<string, RegisteredGroup>;
  getSessions: () => Record<string, string>;
  queue: GroupQueue;
  onProcess: (
    groupJid: string,
    proc: ChildProcess,
    containerName: string,
    groupFolder: string,
  ) => void;
}

function getLocalHour(): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    hour: 'numeric',
    hour12: false,
  }).formatToParts(new Date());
  const h = parts.find((p) => p.type === 'hour');
  return h ? parseInt(h.value, 10) : new Date().getHours();
}

function getLocalDateString(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: TIMEZONE });
}

function getMidnightTimestamp(): string {
  const dateStr = getLocalDateString();
  // Explicit UTC midnight avoids system-TZ vs configured-TZ mismatch
  return new Date(`${dateStr}T00:00:00Z`).toISOString();
}

async function runConsolidation(deps: NightlyConsolidationDeps): Promise<void> {
  const groups = Object.entries(deps.registeredGroups());
  const midnight = getMidnightTimestamp();
  const today = getLocalDateString();

  // Find the main group — that's where the second-brain lives
  const mainEntry = groups.find(([, g]) => g.isMain);
  if (!mainEntry) {
    logger.warn('Nightly consolidation: no main group registered, skipping');
    return;
  }
  const [mainJid, mainGroup] = mainEntry;
  const mainGroupDir = resolveGroupFolderPath(mainGroup.folder);
  const secondBrainDir = path.join(mainGroupDir, 'second-brain');

  if (!fs.existsSync(secondBrainDir)) {
    logger.info(
      { group: mainGroup.folder },
      'Nightly consolidation: no second-brain vault in main group, skipping',
    );
    return;
  }

  // Collect messages from every group, labelled by channel name
  const sections: string[] = [];
  let totalMessages = 0;

  for (const [jid, group] of groups) {
    const messages = getMessagesSince(jid, midnight, `${ASSISTANT_NAME}:`, 500);
    if (messages.length === 0) continue;

    totalMessages += messages.length;
    const lines = messages.map((m) => {
      const time = new Date(m.timestamp).toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: TIMEZONE,
      });
      const sender = m.is_from_me
        ? ASSISTANT_NAME
        : m.sender_name || m.sender || 'User';
      return `[${time}] ${sender}: ${m.content}`;
    });
    sections.push(`## Channel: ${group.name}\n\n${lines.join('\n')}`);
  }

  if (totalMessages === 0) {
    logger.debug(
      'Nightly consolidation: no messages today across any channel, skipping',
    );
    return;
  }

  logger.info(
    { groupCount: sections.length, totalMessages },
    'Nightly consolidation: writing transcript',
  );

  const transcript = `# Conversations — ${today}\n\n${sections.join('\n\n---\n\n')}\n`;
  fs.mkdirSync(mainGroupDir, { recursive: true });
  const transcriptPath = path.join(mainGroupDir, 'tonight-messages.md');
  fs.writeFileSync(transcriptPath, transcript, 'utf-8');

  // Override timeout so this never runs more than 10 minutes
  const consolidationGroup: RegisteredGroup = {
    ...mainGroup,
    containerConfig: {
      ...mainGroup.containerConfig,
      timeout: CONSOLIDATION_TIMEOUT_MS,
    },
  };

  deps.queue.enqueueTask(
    mainJid,
    `nightly-consolidation-${today}`,
    async () => {
      try {
        await runContainerAgent(
          consolidationGroup,
          {
            prompt: buildConsolidationPrompt(today),
            groupFolder: mainGroup.folder,
            chatJid: mainJid,
            isMain: true,
            isScheduledTask: true,
            assistantName: ASSISTANT_NAME,
          },
          (proc, containerName) =>
            deps.onProcess(mainJid, proc, containerName, mainGroup.folder),
          async (output) => {
            if (output.status === 'error') {
              logger.error(
                { group: mainGroup.folder, err: output.error },
                'Nightly consolidation agent error',
              );
            }
            if (output.status === 'success') {
              deps.queue.notifyIdle(mainJid);
              logger.info('Nightly consolidation complete');
            }
          },
        );
      } catch (err) {
        logger.error({ err }, 'Nightly consolidation container failed');
        try {
          fs.unlinkSync(transcriptPath);
        } catch {}
      }
    },
  );
}

export function startNightlyConsolidation(
  deps: NightlyConsolidationDeps,
): void {
  logger.info('Nightly consolidation loop started');

  const tick = async () => {
    try {
      const hour = getLocalHour();
      const today = getLocalDateString();
      const lastRun = getRouterState(STATE_KEY);

      if (hour === CONSOLIDATION_HOUR && lastRun !== today) {
        setRouterState(STATE_KEY, today);
        await runConsolidation(deps);
      }
    } catch (err) {
      logger.error({ err }, 'Error in nightly consolidation tick');
    }

    setTimeout(tick, CHECK_INTERVAL_MS);
  };

  setTimeout(tick, CHECK_INTERVAL_MS);
}
