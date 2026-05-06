/**
 * Stdio MCP Server for NanoClaw
 * Standalone process that agent teams subagents can inherit.
 * Reads context from environment variables, writes IPC files for the host.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import { CronExpressionParser } from 'cron-parser';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const IPC_DIR = '/workspace/ipc';
const MESSAGES_DIR = path.join(IPC_DIR, 'messages');
const TASKS_DIR = path.join(IPC_DIR, 'tasks');

// Context from environment variables (set by the agent runner)
const chatJid = process.env.NANOCLAW_CHAT_JID!;
const groupFolder = process.env.NANOCLAW_GROUP_FOLDER!;
const isMain = process.env.NANOCLAW_IS_MAIN === '1';

function writeIpcFile(dir: string, data: object): string {
  fs.mkdirSync(dir, { recursive: true });

  const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
  const filepath = path.join(dir, filename);

  // Atomic write: temp file then rename
  const tempPath = `${filepath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2));
  fs.renameSync(tempPath, filepath);

  return filename;
}

const VIDEO_CACHE_DIR = '/workspace/videos/cache';
const VIDEO_MAX_BYTES = 50 * 1024 * 1024;
const VIDEO_MAX_DURATION_SEC = 600;
const VIDEO_FRAME_COUNT = 8;

function hashUrl(url: string): string {
  return crypto.createHash('sha1').update(url).digest('hex').slice(0, 12);
}

type WatchVideoResult =
  | { ok: true; title: string; duration: number; transcript: string; frames: string[] }
  | { ok: false; error: string };

async function runWatchVideo(url: string): Promise<WatchVideoResult> {
  const id = hashUrl(url);
  const dir = path.join(VIDEO_CACHE_DIR, id);
  fs.mkdirSync(dir, { recursive: true });

  const videoPath = path.join(dir, 'video.mp4');
  const transcriptPath = path.join(dir, 'transcript.txt');
  const framesDir = path.join(dir, 'frames');
  const metaPath = path.join(dir, 'meta.json');

  // Return cached result if complete
  if (fs.existsSync(metaPath) && fs.existsSync(transcriptPath) && fs.existsSync(framesDir)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      const frames = fs
        .readdirSync(framesDir)
        .filter((f) => f.endsWith('.jpg'))
        .map((f) => path.join(framesDir, f));
      if (frames.length > 0) {
        return {
          ok: true,
          title: meta.title,
          duration: meta.duration,
          transcript: fs.readFileSync(transcriptPath, 'utf-8'),
          frames,
        };
      }
      // Otherwise fall through and re-run the pipeline
    } catch {
      // Fall through to re-download on cache read failure
    }
  }

  // Download
  try {
    execFileSync(
      'yt-dlp',
      [
        '-f', 'best[filesize<50M]/best',
        '--max-filesize', '50M',
        '--match-filter', 'duration<=600',
        '--no-playlist',
        '-o', videoPath,
        url,
      ],
      { timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (err: any) {
    return { ok: false, error: `yt-dlp failed: ${err?.message || err}` };
  }
  if (!fs.existsSync(videoPath)) {
    return { ok: false, error: 'yt-dlp produced no file (likely too large or too long)' };
  }

  // Size check (belt-and-suspenders)
  const stat = fs.statSync(videoPath);
  if (stat.size > VIDEO_MAX_BYTES) {
    fs.unlinkSync(videoPath);
    return { ok: false, error: 'Video exceeds 50MB limit' };
  }

  // Duration
  let duration = 0;
  try {
    const out = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        videoPath,
      ],
      { timeout: 15_000 },
    )
      .toString()
      .trim();
    duration = parseFloat(out);
    if (!Number.isFinite(duration)) duration = 0;
  } catch {
    duration = 0;
  }
  if (duration > VIDEO_MAX_DURATION_SEC) {
    return { ok: false, error: 'Video exceeds 10 minute limit' };
  }

  // Title (best-effort; yt-dlp --print title is a separate invocation)
  let title = url;
  try {
    const out = execFileSync('yt-dlp', ['--print', 'title', '--skip-download', url], {
      timeout: 30_000,
    })
      .toString()
      .trim();
    if (out) title = out;
  } catch {
    /* keep default */
  }

  // Audio → Whisper
  let transcript = '';
  const audioPath = path.join(dir, 'audio.mp3');
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-i', videoPath,
        '-vn',
        '-ac', '1',
        '-ar', '16000',
        '-b:a', '32k',
        audioPath,
      ],
      { timeout: 120_000, stdio: 'ignore' },
    );
    const apiKey = process.env.OPENAI_API_KEY || '';
    if (apiKey && fs.existsSync(audioPath)) {
      const buffer = fs.readFileSync(audioPath);
      const boundary = `----NanoClawBoundary${Date.now()}`;
      const parts: Buffer[] = [];
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`,
        ),
      );
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.mp3"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        ),
      );
      parts.push(buffer);
      parts.push(Buffer.from('\r\n'));
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body: Buffer.concat(parts),
      });
      if (res.ok) {
        const data = (await res.json()) as { text?: string };
        transcript = data.text?.trim() || '';
      }
    }
  } catch {
    /* transcript optional */
  } finally {
    try {
      if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
    } catch {
      /* ignore */
    }
  }
  fs.writeFileSync(transcriptPath, transcript);

  // Frames
  fs.mkdirSync(framesDir, { recursive: true });
  const frames: string[] = [];
  const step = duration > 0 ? duration / VIDEO_FRAME_COUNT : 0;
  for (let i = 0; i < VIDEO_FRAME_COUNT; i++) {
    const ts = step * i;
    const framePath = path.join(framesDir, `frame-${String(i + 1).padStart(2, '0')}.jpg`);
    try {
      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-ss', ts.toFixed(2),
          '-i', videoPath,
          '-frames:v', '1',
          '-vf', 'scale=1024:-1',
          '-q:v', '3',
          framePath,
        ],
        { timeout: 30_000, stdio: 'ignore' },
      );
      if (fs.existsSync(framePath)) frames.push(framePath);
    } catch {
      /* frame optional */
    }
  }

  fs.writeFileSync(metaPath, JSON.stringify({ title, duration }));
  return { ok: true, title, duration, transcript, frames };
}

const server = new McpServer({
  name: 'nanoclaw',
  version: '1.0.0',
});

server.tool(
  'send_message',
  "Send a message to the user or group immediately while you're still running. Use this for progress updates or to send multiple messages. You can call this multiple times.",
  {
    text: z.string().describe('The message text to send'),
    sender: z
      .string()
      .optional()
      .describe(
        'Your role/identity name (e.g. "Researcher"). When set, messages appear from a dedicated bot in Telegram.',
      ),
  },
  async (args) => {
    const data: Record<string, string | undefined> = {
      type: 'message',
      chatJid,
      text: args.text,
      sender: args.sender || undefined,
      groupFolder,
      timestamp: new Date().toISOString(),
    };

    writeIpcFile(MESSAGES_DIR, data);

    return { content: [{ type: 'text' as const, text: 'Message sent.' }] };
  },
);

server.tool(
  'send_image',
  "Send an image file to the user. The file must already exist on disk (inside /workspace/group/). Provide the path relative to /workspace/group/ (e.g. 'output/result.jpg'). Optionally add a caption.",
  {
    file_path: z.string().describe("Path to the image file, relative to /workspace/group/ (e.g. 'output/result.jpg')"),
    caption: z.string().optional().describe('Optional caption to send with the image'),
  },
  async (args) => {
    const data: Record<string, string | undefined> = {
      type: 'image',
      chatJid,
      filePath: args.file_path,
      caption: args.caption || undefined,
      groupFolder,
      timestamp: new Date().toISOString(),
    };

    writeIpcFile(MESSAGES_DIR, data);

    return { content: [{ type: 'text' as const, text: 'Image queued for delivery.' }] };
  },
);

server.tool(
  'send_audio',
  "Send an audio file (voice note) to the user. The file must already exist on disk (inside /workspace/group/). Provide the path relative to /workspace/group/ (e.g. 'output/response.ogg'). Supported formats: ogg, mp3, wav, m4a, opus.",
  {
    file_path: z.string().describe("Path to the audio file, relative to /workspace/group/ (e.g. 'output/response.ogg')"),
    caption: z.string().optional().describe('Optional caption to send with the audio'),
  },
  async (args) => {
    const data: Record<string, string | undefined> = {
      type: 'audio',
      chatJid,
      filePath: args.file_path,
      caption: args.caption || undefined,
      groupFolder,
      timestamp: new Date().toISOString(),
    };

    writeIpcFile(MESSAGES_DIR, data);

    return { content: [{ type: 'text' as const, text: 'Audio queued for delivery.' }] };
  },
);

server.tool(
  'send_document',
  "Send a document file (PDF, spreadsheet, etc.) to the user. The file must already exist on disk (inside /workspace/group/). Provide the path relative to /workspace/group/ (e.g. 'output/report.pdf'). Any file type is supported.",
  {
    file_path: z.string().describe("Path to the document file, relative to /workspace/group/ (e.g. 'output/report.pdf')"),
    caption: z.string().optional().describe('Optional caption to send with the document'),
  },
  async (args) => {
    const data: Record<string, string | undefined> = {
      type: 'document',
      chatJid,
      filePath: args.file_path,
      caption: args.caption || undefined,
      groupFolder,
      timestamp: new Date().toISOString(),
    };

    writeIpcFile(MESSAGES_DIR, data);

    return { content: [{ type: 'text' as const, text: 'Document queued for delivery.' }] };
  },
);

server.tool(
  'watch_video',
  "Download and analyze a video from a URL (YouTube, Vimeo, TikTok, Instagram Reels, or any direct video link). Returns a transcript and 8 sampled frame paths. Use this when the user shares a video link and you need to understand what the video is about. The video is capped at 50 MB / 10 minutes. Results are cached per URL inside the container.",
  {
    url: z.string().describe('The video URL to download and analyze'),
  },
  async (args) => {
    const result = await runWatchVideo(args.url);
    if (!result.ok) {
      return {
        content: [{ type: 'text' as const, text: `watch_video error: ${result.error}` }],
      };
    }
    const lines = [
      `Title: ${result.title}`,
      `Duration: ${result.duration.toFixed(1)}s`,
      '',
      'Transcript:',
      result.transcript || '(no transcript — Whisper unavailable)',
      '',
      `Frames (${result.frames.length}):`,
      ...result.frames.map((p) => `- ${p}`),
      '',
      'To view the frames, use the Read tool on each frame path above.',
    ];
    return {
      content: [{ type: 'text' as const, text: lines.join('\n') }],
    };
  },
);

server.tool(
  'schedule_task',
  `Schedule a recurring or one-time task. The task will run as a full agent with access to all tools. Returns the task ID for future reference. To modify an existing task, use update_task instead.

CONTEXT MODE - Choose based on task type:
\u2022 "group": Task runs in the group's conversation context, with access to chat history. Use for tasks that need context about ongoing discussions, user preferences, or recent interactions.
\u2022 "isolated": Task runs in a fresh session with no conversation history. Use for independent tasks that don't need prior context. When using isolated mode, include all necessary context in the prompt itself.

If unsure which mode to use, you can ask the user. Examples:
- "Remind me about our discussion" \u2192 group (needs conversation context)
- "Check the weather every morning" \u2192 isolated (self-contained task)
- "Follow up on my request" \u2192 group (needs to know what was requested)
- "Generate a daily report" \u2192 isolated (just needs instructions in prompt)

MESSAGING BEHAVIOR - The task agent's output is sent to the user or group. It can also use send_message for immediate delivery, or wrap output in <internal> tags to suppress it. Include guidance in the prompt about whether the agent should:
\u2022 Always send a message (e.g., reminders, daily briefings)
\u2022 Only send a message when there's something to report (e.g., "notify me if...")
\u2022 Never send a message (background maintenance tasks)

SCHEDULE VALUE FORMAT (all times are LOCAL timezone):
\u2022 cron: Standard cron expression (e.g., "*/5 * * * *" for every 5 minutes, "0 9 * * *" for daily at 9am LOCAL time)
\u2022 interval: Milliseconds between runs (e.g., "300000" for 5 minutes, "3600000" for 1 hour)
\u2022 once: Local time WITHOUT "Z" suffix (e.g., "2026-02-01T15:30:00"). Do NOT use UTC/Z suffix.`,
  {
    prompt: z
      .string()
      .describe(
        'What the agent should do when the task runs. For isolated mode, include all necessary context here.',
      ),
    schedule_type: z
      .enum(['cron', 'interval', 'once'])
      .describe(
        'cron=recurring at specific times, interval=recurring every N ms, once=run once at specific time',
      ),
    schedule_value: z
      .string()
      .describe(
        'cron: "*/5 * * * *" | interval: milliseconds like "300000" | once: local timestamp like "2026-02-01T15:30:00" (no Z suffix!)',
      ),
    context_mode: z
      .enum(['group', 'isolated'])
      .default('group')
      .describe(
        'group=runs with chat history and memory, isolated=fresh session (include context in prompt)',
      ),
    target_group_jid: z
      .string()
      .optional()
      .describe(
        '(Main group only) JID of the group to schedule the task for. Defaults to the current group.',
      ),
    script: z
      .string()
      .optional()
      .describe(
        'Optional pre-script to run before waking the agent. Defaults to bash. For other interpreters (e.g. node, python3), start the script with a shebang line like "#!/usr/bin/env node". The script MUST output JSON on the last line of stdout: { "wakeAgent": boolean, "data"?: any }. If wakeAgent is false, the agent is not called. Any non-zero exit, bad JSON, or missing wakeAgent boolean is treated as a task error. Test your script before scheduling.',
      ),
  },
  async (args) => {
    // Validate schedule_value before writing IPC
    if (args.schedule_type === 'cron') {
      try {
        CronExpressionParser.parse(args.schedule_value);
      } catch {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Invalid cron: "${args.schedule_value}". Use format like "0 9 * * *" (daily 9am) or "*/5 * * * *" (every 5 min).`,
            },
          ],
          isError: true,
        };
      }
    } else if (args.schedule_type === 'interval') {
      const ms = parseInt(args.schedule_value, 10);
      if (isNaN(ms) || ms <= 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Invalid interval: "${args.schedule_value}". Must be positive milliseconds (e.g., "300000" for 5 min).`,
            },
          ],
          isError: true,
        };
      }
    } else if (args.schedule_type === 'once') {
      if (
        /[Zz]$/.test(args.schedule_value) ||
        /[+-]\d{2}:\d{2}$/.test(args.schedule_value)
      ) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Timestamp must be local time without timezone suffix. Got "${args.schedule_value}" — use format like "2026-02-01T15:30:00".`,
            },
          ],
          isError: true,
        };
      }
      const date = new Date(args.schedule_value);
      if (isNaN(date.getTime())) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Invalid timestamp: "${args.schedule_value}". Use local time format like "2026-02-01T15:30:00".`,
            },
          ],
          isError: true,
        };
      }
    }

    // Non-main groups can only schedule for themselves
    const targetJid =
      isMain && args.target_group_jid ? args.target_group_jid : chatJid;

    const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const data = {
      type: 'schedule_task',
      taskId,
      prompt: args.prompt,
      script: args.script || undefined,
      schedule_type: args.schedule_type,
      schedule_value: args.schedule_value,
      context_mode: args.context_mode || 'group',
      targetJid,
      createdBy: groupFolder,
      timestamp: new Date().toISOString(),
    };

    writeIpcFile(TASKS_DIR, data);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Task ${taskId} scheduled: ${args.schedule_type} - ${args.schedule_value}`,
        },
      ],
    };
  },
);

server.tool(
  'list_tasks',
  "List all scheduled tasks. From main: shows all tasks. From other groups: shows only that group's tasks.",
  {},
  async () => {
    const tasksFile = path.join(IPC_DIR, 'current_tasks.json');

    try {
      if (!fs.existsSync(tasksFile)) {
        return {
          content: [
            { type: 'text' as const, text: 'No scheduled tasks found.' },
          ],
        };
      }

      const allTasks = JSON.parse(fs.readFileSync(tasksFile, 'utf-8'));

      const tasks = isMain
        ? allTasks
        : allTasks.filter(
            (t: { groupFolder: string }) => t.groupFolder === groupFolder,
          );

      if (tasks.length === 0) {
        return {
          content: [
            { type: 'text' as const, text: 'No scheduled tasks found.' },
          ],
        };
      }

      const formatted = tasks
        .map(
          (t: {
            id: string;
            prompt: string;
            schedule_type: string;
            schedule_value: string;
            status: string;
            next_run: string;
          }) =>
            `- [${t.id}] ${t.prompt.slice(0, 50)}... (${t.schedule_type}: ${t.schedule_value}) - ${t.status}, next: ${t.next_run || 'N/A'}`,
        )
        .join('\n');

      return {
        content: [
          { type: 'text' as const, text: `Scheduled tasks:\n${formatted}` },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Error reading tasks: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  },
);

server.tool(
  'pause_task',
  'Pause a scheduled task. It will not run until resumed.',
  { task_id: z.string().describe('The task ID to pause') },
  async (args) => {
    const data = {
      type: 'pause_task',
      taskId: args.task_id,
      groupFolder,
      isMain,
      timestamp: new Date().toISOString(),
    };

    writeIpcFile(TASKS_DIR, data);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Task ${args.task_id} pause requested.`,
        },
      ],
    };
  },
);

server.tool(
  'resume_task',
  'Resume a paused task.',
  { task_id: z.string().describe('The task ID to resume') },
  async (args) => {
    const data = {
      type: 'resume_task',
      taskId: args.task_id,
      groupFolder,
      isMain,
      timestamp: new Date().toISOString(),
    };

    writeIpcFile(TASKS_DIR, data);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Task ${args.task_id} resume requested.`,
        },
      ],
    };
  },
);

server.tool(
  'cancel_task',
  'Cancel and delete a scheduled task.',
  { task_id: z.string().describe('The task ID to cancel') },
  async (args) => {
    const data = {
      type: 'cancel_task',
      taskId: args.task_id,
      groupFolder,
      isMain,
      timestamp: new Date().toISOString(),
    };

    writeIpcFile(TASKS_DIR, data);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Task ${args.task_id} cancellation requested.`,
        },
      ],
    };
  },
);

server.tool(
  'update_task',
  'Update an existing scheduled task. Only provided fields are changed; omitted fields stay the same.',
  {
    task_id: z.string().describe('The task ID to update'),
    prompt: z.string().optional().describe('New prompt for the task'),
    schedule_type: z
      .enum(['cron', 'interval', 'once'])
      .optional()
      .describe('New schedule type'),
    schedule_value: z
      .string()
      .optional()
      .describe('New schedule value (see schedule_task for format)'),
    script: z
      .string()
      .optional()
      .describe(
        'New script for the task. Set to empty string to remove the script.',
      ),
  },
  async (args) => {
    // Validate schedule_value if provided
    if (
      args.schedule_type === 'cron' ||
      (!args.schedule_type && args.schedule_value)
    ) {
      if (args.schedule_value) {
        try {
          CronExpressionParser.parse(args.schedule_value);
        } catch {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Invalid cron: "${args.schedule_value}".`,
              },
            ],
            isError: true,
          };
        }
      }
    }
    if (args.schedule_type === 'interval' && args.schedule_value) {
      const ms = parseInt(args.schedule_value, 10);
      if (isNaN(ms) || ms <= 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Invalid interval: "${args.schedule_value}".`,
            },
          ],
          isError: true,
        };
      }
    }

    const data: Record<string, string | undefined> = {
      type: 'update_task',
      taskId: args.task_id,
      groupFolder,
      isMain: String(isMain),
      timestamp: new Date().toISOString(),
    };
    if (args.prompt !== undefined) data.prompt = args.prompt;
    if (args.script !== undefined) data.script = args.script;
    if (args.schedule_type !== undefined)
      data.schedule_type = args.schedule_type;
    if (args.schedule_value !== undefined)
      data.schedule_value = args.schedule_value;

    writeIpcFile(TASKS_DIR, data);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Task ${args.task_id} update requested.`,
        },
      ],
    };
  },
);

server.tool(
  'register_group',
  `Register a new chat/group so the agent can respond to messages there. Main group only.

Use available_groups.json to find the JID for a group. The folder name must be channel-prefixed: "{channel}_{group-name}" (e.g., "whatsapp_family-chat", "telegram_dev-team", "discord_general"). Use lowercase with hyphens for the group name part.`,
  {
    jid: z
      .string()
      .describe(
        'The chat JID (e.g., "120363336345536173@g.us", "tg:-1001234567890", "dc:1234567890123456")',
      ),
    name: z.string().describe('Display name for the group'),
    folder: z
      .string()
      .describe(
        'Channel-prefixed folder name (e.g., "whatsapp_family-chat", "telegram_dev-team")',
      ),
    trigger: z.string().describe('Trigger word (e.g., "@Andy")'),
    requiresTrigger: z.boolean().optional().describe('If false, the agent responds to all messages without needing the trigger word. Defaults to true.'),
  },
  async (args) => {
    if (!isMain) {
      return {
        content: [
          {
            type: 'text' as const,
            text: 'Only the main group can register new groups.',
          },
        ],
        isError: true,
      };
    }

    const data: Record<string, unknown> = {
      type: 'register_group',
      jid: args.jid,
      name: args.name,
      folder: args.folder,
      trigger: args.trigger,
      requiresTrigger: args.requiresTrigger ?? false,
      timestamp: new Date().toISOString(),
    };
    if (args.requiresTrigger !== undefined) data.requiresTrigger = args.requiresTrigger;

    writeIpcFile(TASKS_DIR, data);

    return {
      content: [
        {
          type: 'text' as const,
          text: `Group "${args.name}" registered. It will start receiving messages immediately.`,
        },
      ],
    };
  },
);

server.tool(
  'gmail_reauth',
  `Request Gmail re-authorization. Use when Gmail API calls fail with authentication errors (invalid_grant, token expired, 401 Unauthorized). This triggers the host to refresh the access token. If the refresh token itself has expired, the host will send an OAuth authorization link to the user so they can re-authorize Gmail access. After calling this tool, wait a moment and retry your Gmail operation.`,
  {},
  async () => {
    const data = {
      type: 'gmail_reauth',
      groupFolder,
      chatJid,
      isMain: String(isMain),
      timestamp: new Date().toISOString(),
    };

    writeIpcFile(TASKS_DIR, data);

    return {
      content: [{ type: 'text' as const, text: 'Gmail re-authorization requested. The host will refresh tokens or send an auth link to the user. Wait ~10 seconds then retry your Gmail operation.' }],
    };
  },
);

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

// Start the stdio transport
const transport = new StdioServerTransport();
await server.connect(transport);
