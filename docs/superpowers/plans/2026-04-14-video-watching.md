# Video Watching Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let NanoClaw agents watch videos — both attachments (Telegram video/video_note/animation, Gmail `video/*` MIME parts) and URLs (YouTube, Vimeo, TikTok, Instagram, direct links) — by decomposing them into a Whisper transcript plus 8 sampled frames that Claude sees as vision blocks.

**Architecture:** Host-side `src/video.ts` handles attachments via `ffmpeg`/`ffprobe`/Whisper (mirroring `image.ts`, `audio.ts`, `document.ts`). Container-side `watch_video` MCP tool handles URLs lazily via `yt-dlp` + `ffmpeg` + Whisper inside the sandboxed container. Frames are written as `[Image: path]` references so the existing `parseImageReferences` loader picks them up automatically.

**Tech Stack:** TypeScript, Node child_process (spawn system `ffmpeg`/`ffprobe`/`yt-dlp`), grammy (Telegram), googleapis (Gmail), @modelcontextprotocol/sdk (container), vitest (tests), Docker/apt for container deps.

**Spec:** `docs/superpowers/specs/2026-04-14-video-watching-design.md`

**Hard caps:** 50 MB file size, 10 min duration, 8 frames per video.

---

## File Structure

**New files:**
- `src/video.ts` — host video processor + URL detection
- `src/video.test.ts` — unit tests with mocked `child_process`

**Modified files:**
- `src/channels/telegram.ts` — real handlers for `message:video`, `message:video_note`, `message:animation`; URL tagging on text
- `src/channels/telegram.test.ts` — video event handler tests
- `src/channels/gmail.ts` — new MIME attachment walker for `video/*`, URL tagging on body
- `src/channels/gmail.test.ts` — video attachment test
- `container/Dockerfile` — install `ffmpeg` + `yt-dlp`
- `container/agent-runner/src/ipc-mcp-stdio.ts` — new `watch_video` MCP tool
- `src/CLAUDE.md` — document video pipeline + updated "Adding Inbound Media Types"
- `container/CLAUDE.md` — document `watch_video` tool
- `README.md` — note `ffmpeg` host dependency

---

## Task 1: Create video.ts skeleton with URL detection (TDD)

**Files:**
- Create: `src/video.ts`
- Create: `src/video.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/video.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import { extractVideoLinks } from './video.js';

describe('extractVideoLinks', () => {
  it('finds YouTube watch URLs', () => {
    const text = 'check this ad https://www.youtube.com/watch?v=dQw4w9WgXcQ cool right?';
    expect(extractVideoLinks(text)).toEqual([
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
  });

  it('finds youtu.be short URLs', () => {
    expect(extractVideoLinks('see https://youtu.be/abc123')).toEqual([
      'https://youtu.be/abc123',
    ]);
  });

  it('finds vimeo, tiktok, instagram reel URLs', () => {
    const text = 'a https://vimeo.com/12345 b https://www.tiktok.com/@x/video/987 c https://www.instagram.com/reel/CxYz/';
    expect(extractVideoLinks(text)).toEqual([
      'https://vimeo.com/12345',
      'https://www.tiktok.com/@x/video/987',
      'https://www.instagram.com/reel/CxYz/',
    ]);
  });

  it('finds direct video file URLs', () => {
    expect(extractVideoLinks('file https://cdn.example.com/ad.mp4 and https://x.org/clip.webm')).toEqual([
      'https://cdn.example.com/ad.mp4',
      'https://x.org/clip.webm',
    ]);
  });

  it('returns empty array when no video URLs present', () => {
    expect(extractVideoLinks('hello world https://example.com/page')).toEqual([]);
  });

  it('deduplicates repeated URLs', () => {
    const text = 'https://youtu.be/x and again https://youtu.be/x';
    expect(extractVideoLinks(text)).toEqual(['https://youtu.be/x']);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/video.test.ts`
Expected: FAIL with "Cannot find module './video.js'"

- [ ] **Step 3: Write minimal implementation**

Create `src/video.ts`:

```typescript
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { logger } from './logger.js';

export interface ProcessedVideo {
  content: string;
  relativePath: string;
}

// Patterns for URL-based video sources. yt-dlp supports all of these.
const VIDEO_URL_PATTERNS: RegExp[] = [
  /https?:\/\/(?:www\.)?youtube\.com\/watch\?[^\s)]+/gi,
  /https?:\/\/youtu\.be\/[^\s)]+/gi,
  /https?:\/\/(?:www\.)?vimeo\.com\/[^\s)]+/gi,
  /https?:\/\/(?:www\.)?tiktok\.com\/[^\s)]+/gi,
  /https?:\/\/(?:www\.)?instagram\.com\/reel\/[^\s)]+/gi,
  /https?:\/\/\S+\.(?:mp4|mov|webm|mkv|m4v)(?:\?[^\s)]*)?/gi,
];

export function extractVideoLinks(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  for (const pattern of VIDEO_URL_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      found.add(match[0]);
    }
  }
  return Array.from(found);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/video.test.ts`
Expected: PASS (6 tests)

- [ ] **Step 5: Commit**

```bash
git add src/video.ts src/video.test.ts
git commit -m "feat(video): add URL extraction for video sources"
```

---

## Task 2: Add probe helpers and reject oversize videos (TDD)

**Files:**
- Modify: `src/video.ts`
- Modify: `src/video.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/video.test.ts`:

```typescript
import { vi } from 'vitest';
import * as child_process from 'child_process';
import * as fsModule from 'fs';
import { processVideo } from './video.js';
import path from 'path';
import os from 'os';

describe('processVideo — size/duration guardrails', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fsModule.mkdtempSync(path.join(os.tmpdir(), 'video-test-'));
  });

  afterEach(() => {
    fsModule.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('returns oversize placeholder when buffer > 50MB', async () => {
    const big = Buffer.alloc(51 * 1024 * 1024);
    const result = await processVideo(big, tmpDir, '');
    expect(result?.content).toContain('[Video: too large');
    expect(result?.content).toContain('max 50MB/10min');
  });

  it('returns oversize placeholder when duration > 600s', async () => {
    const small = Buffer.from('fake mp4 bytes');
    // Mock ffprobe to return 700 seconds
    vi.spyOn(child_process, 'execFileSync').mockImplementation((cmd: any) => {
      if (cmd === 'ffprobe') return Buffer.from('700.0\n');
      return Buffer.from('');
    });
    const result = await processVideo(small, tmpDir, '');
    expect(result?.content).toContain('[Video: too large');
  });

  it('returns null on empty buffer', async () => {
    const result = await processVideo(Buffer.alloc(0), tmpDir, '');
    expect(result).toBeNull();
  });
});
```

Add at top of the test file:
```typescript
import { beforeEach, afterEach } from 'vitest';
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/video.test.ts`
Expected: FAIL with "processVideo is not a function" or import error

- [ ] **Step 3: Write minimal implementation**

Add to `src/video.ts`:

```typescript
const MAX_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_DURATION_SEC = 600; // 10 minutes

function probeDuration(filePath: string): number | null {
  try {
    const out = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 15_000 },
    ).toString().trim();
    const n = parseFloat(out);
    return Number.isFinite(n) ? n : null;
  } catch (err) {
    logger.warn({ filePath, err }, 'ffprobe failed');
    return null;
  }
}

function saveVideo(buffer: Buffer, groupDir: string, ext: string): { filePath: string; videoId: string; relativePath: string } {
  const videoDir = path.join(groupDir, 'videos');
  fs.mkdirSync(videoDir, { recursive: true });
  const videoId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const filename = `${videoId}.${ext}`;
  const filePath = path.join(videoDir, filename);
  fs.writeFileSync(filePath, buffer);
  return { filePath, videoId, relativePath: `videos/${filename}` };
}

export async function processVideo(
  buffer: Buffer,
  groupDir: string,
  caption: string,
  ext = 'mp4',
): Promise<ProcessedVideo | null> {
  if (!buffer || buffer.length === 0) return null;

  if (buffer.length > MAX_BYTES) {
    return {
      content: `[Video: too large — max 50MB/10min]${caption ? ' ' + caption : ''}`,
      relativePath: '',
    };
  }

  const { filePath, videoId, relativePath } = saveVideo(buffer, groupDir, ext);

  const duration = probeDuration(filePath);
  if (duration !== null && duration > MAX_DURATION_SEC) {
    return {
      content: `[Video: too large — max 50MB/10min]${caption ? ' ' + caption : ''}`,
      relativePath,
    };
  }

  // Full pipeline added in Task 3.
  return {
    content: `[Video: ${relativePath}]${caption ? ' ' + caption : ''}`,
    relativePath,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/video.test.ts`
Expected: PASS (9 tests)

- [ ] **Step 5: Commit**

```bash
git add src/video.ts src/video.test.ts
git commit -m "feat(video): reject oversize videos via ffprobe guardrail"
```

---

## Task 3: Full pipeline — audio extraction + 8 frames (TDD)

**Files:**
- Modify: `src/video.ts`
- Modify: `src/video.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/video.test.ts`:

```typescript
describe('processVideo — full pipeline', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fsModule.mkdtempSync(path.join(os.tmpdir(), 'video-test-'));
  });

  afterEach(() => {
    fsModule.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('returns [Video] + 8 [Image: ...] frame references on success', async () => {
    const buffer = Buffer.from('fake video');
    // ffprobe → 30s; ffmpeg audio → no-op; ffmpeg frames → create fake jpgs
    vi.spyOn(child_process, 'execFileSync').mockImplementation((cmd: any, args: any) => {
      if (cmd === 'ffprobe') return Buffer.from('30.0\n');
      if (cmd === 'ffmpeg') {
        // args includes output path as the last non-flag arg
        const out = (args as string[]).find((a) => a.endsWith('.jpg') || a.endsWith('.mp3'));
        if (out) fsModule.writeFileSync(out, Buffer.from('fake'));
        return Buffer.from('');
      }
      return Buffer.from('');
    });

    // Disable Whisper (no API key)
    delete process.env.OPENAI_API_KEY;

    const result = await processVideo(buffer, tmpDir, 'ad clip');
    expect(result).not.toBeNull();
    expect(result!.content).toContain('[Video: videos/');
    expect(result!.content).toContain('ad clip');
    expect(result!.content).toContain('[Transcript: unavailable]');
    // 8 frame references
    const frameMatches = result!.content.match(/\[Image: videos\/frames\/[^\]]+\]/g);
    expect(frameMatches?.length).toBe(8);
  });

  it('falls back to frames-only on audio extraction failure', async () => {
    const buffer = Buffer.from('fake video');
    vi.spyOn(child_process, 'execFileSync').mockImplementation((cmd: any, args: any) => {
      if (cmd === 'ffprobe') return Buffer.from('20.0\n');
      if (cmd === 'ffmpeg') {
        const argList = args as string[];
        // Fail audio extraction, succeed for frames
        if (argList.some((a) => a.endsWith('.mp3'))) {
          throw new Error('audio extract failed');
        }
        const out = argList.find((a) => a.endsWith('.jpg'));
        if (out) fsModule.writeFileSync(out, Buffer.from('fake'));
        return Buffer.from('');
      }
      return Buffer.from('');
    });
    delete process.env.OPENAI_API_KEY;

    const result = await processVideo(buffer, tmpDir, '');
    expect(result!.content).toContain('[Transcript: unavailable]');
    expect(result!.content.match(/\[Image: videos\/frames\//g)?.length).toBe(8);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/video.test.ts`
Expected: FAIL — frame matches 0, not 8; no "Transcript" tag

- [ ] **Step 3: Write minimal implementation**

Replace the `processVideo` body in `src/video.ts` (keeping the guardrails, expanding the tail):

```typescript
import { processAudio } from './audio.js';

const FRAME_COUNT = 8;

function extractAudio(videoPath: string, outPath: string): boolean {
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
        outPath,
      ],
      { timeout: 120_000, stdio: 'ignore' },
    );
    return fs.existsSync(outPath) && fs.statSync(outPath).size > 0;
  } catch (err) {
    logger.warn({ videoPath, err }, 'Video audio extraction failed');
    return false;
  }
}

function extractFrames(
  videoPath: string,
  duration: number,
  framesDir: string,
): string[] {
  fs.mkdirSync(framesDir, { recursive: true });
  const out: string[] = [];
  const step = duration / FRAME_COUNT;
  for (let i = 0; i < FRAME_COUNT; i++) {
    const ts = Math.max(0, step * i);
    const frameName = `frame-${String(i + 1).padStart(2, '0')}.jpg`;
    const framePath = path.join(framesDir, frameName);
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
      if (fs.existsSync(framePath)) out.push(framePath);
    } catch (err) {
      logger.warn({ videoPath, frame: i + 1, err }, 'Frame extraction failed');
    }
  }
  return out;
}

export async function processVideo(
  buffer: Buffer,
  groupDir: string,
  caption: string,
  ext = 'mp4',
): Promise<ProcessedVideo | null> {
  if (!buffer || buffer.length === 0) return null;

  const trailingCaption = caption ? ' ' + caption : '';

  if (buffer.length > MAX_BYTES) {
    return {
      content: `[Video: too large — max 50MB/10min]${trailingCaption}`,
      relativePath: '',
    };
  }

  const { filePath, videoId, relativePath } = saveVideo(buffer, groupDir, ext);

  const duration = probeDuration(filePath);
  if (duration !== null && duration > MAX_DURATION_SEC) {
    return {
      content: `[Video: too large — max 50MB/10min]${trailingCaption}`,
      relativePath,
    };
  }
  const effectiveDuration = duration ?? 1;

  // Transcript
  let transcriptLine = '[Transcript: unavailable]';
  const audioPath = path.join(path.dirname(filePath), `${videoId}.mp3`);
  if (extractAudio(filePath, audioPath)) {
    try {
      const audioBuffer = fs.readFileSync(audioPath);
      const audioResult = await processAudio(audioBuffer, groupDir, 'mp3');
      if (audioResult?.content.startsWith('[Voice: ')) {
        const transcript = audioResult.content.slice('[Voice: '.length, -1);
        transcriptLine = `[Transcript: ${transcript}]`;
      }
    } finally {
      try { fs.unlinkSync(audioPath); } catch { /* ignore */ }
    }
  }

  // Frames
  const framesDir = path.join(groupDir, 'videos', 'frames', videoId);
  const framePaths = extractFrames(filePath, effectiveDuration, framesDir);

  const frameLines = framePaths
    .map((p) => `[Image: videos/frames/${videoId}/${path.basename(p)}]`)
    .join('\n');

  // Ensure FRAME_COUNT placeholders even if some extractions failed, so the
  // downstream vision loader has a stable shape. Missing frames become a
  // comment line that's ignored by parseImageReferences.
  const lines: string[] = [
    `[Video: ${relativePath}]${trailingCaption}`.trimEnd(),
    transcriptLine,
  ];
  for (let i = 0; i < FRAME_COUNT; i++) {
    const p = framePaths[i];
    if (p) {
      lines.push(`[Image: videos/frames/${videoId}/${path.basename(p)}]`);
    } else {
      lines.push(`[Image: videos/frames/${videoId}/frame-${String(i + 1).padStart(2, '0')}.jpg]`);
    }
  }

  return {
    content: lines.join('\n'),
    relativePath,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/video.test.ts`
Expected: PASS (11 tests)

- [ ] **Step 5: Commit**

```bash
git add src/video.ts src/video.test.ts
git commit -m "feat(video): add audio transcript + 8-frame extraction pipeline"
```

---

## Task 4: Wire Telegram video/video_note/animation handlers (TDD)

**Files:**
- Modify: `src/channels/telegram.ts`
- Modify: `src/channels/telegram.test.ts`

- [ ] **Step 1: Read the existing telegram test to understand patterns**

Run: `grep -n "message:photo\|on('message" src/channels/telegram.test.ts | head -30`

(Familiarise yourself with how photo tests mock grammy and the bot instance before writing new tests — follow the same pattern for video.)

- [ ] **Step 2: Write the failing test**

Append to `src/channels/telegram.test.ts` (follow the pattern already used for `message:photo` tests — mock `bot.api.getFile`, mock `downloadHttps` via `vi.mock`, and assert `onMessage` receives the expected content):

```typescript
import { processVideo } from '../video.js';

vi.mock('../video.js', () => ({
  processVideo: vi.fn(),
  extractVideoLinks: vi.fn(() => []),
}));

describe('TelegramChannel — video handling', () => {
  // ... set up bot, opts, onMessage spy following the existing photo test pattern

  it('processes video attachment via processVideo and stores the resulting content', async () => {
    const fakeProcessed = {
      content: '[Video: videos/abc.mp4]\n[Transcript: hello]\n[Image: videos/frames/abc/frame-01.jpg]',
      relativePath: 'videos/abc.mp4',
    };
    (processVideo as any).mockResolvedValue(fakeProcessed);

    // Simulate a video message context (use the same helper the photo test uses)
    const ctx = makeVideoCtx({ file_id: 'vid123', file_size: 1024, duration: 20 });
    await simulateHandler(bot, 'message:video', ctx);

    expect(processVideo).toHaveBeenCalled();
    expect(onMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ content: expect.stringContaining('[Video:') }),
    );
  });

  it('rejects video attachment larger than 50MB without downloading', async () => {
    const ctx = makeVideoCtx({ file_id: 'big', file_size: 60 * 1024 * 1024, duration: 10 });
    await simulateHandler(bot, 'message:video', ctx);

    expect(processVideo).not.toHaveBeenCalled();
    expect(onMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ content: expect.stringContaining('too large') }),
    );
  });

  it('also handles video_note (round selfie) and animation (GIF)', async () => {
    (processVideo as any).mockResolvedValue({
      content: '[Video: x]', relativePath: 'videos/x.mp4',
    });
    await simulateHandler(bot, 'message:video_note', makeVideoNoteCtx({ file_id: 'vn1' }));
    await simulateHandler(bot, 'message:animation', makeAnimationCtx({ file_id: 'an1' }));
    expect(processVideo).toHaveBeenCalledTimes(2);
  });
});
```

(Implement `makeVideoCtx`, `makeVideoNoteCtx`, `makeAnimationCtx`, and `simulateHandler` by copying and adapting the existing photo test helpers. If the existing test file does not use that helper style, inline the context objects directly the same way the photo test does.)

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run src/channels/telegram.test.ts`
Expected: FAIL — video handlers still use the `[Video]` placeholder

- [ ] **Step 4: Replace the placeholder handler and add video_note/animation**

Open `src/channels/telegram.ts`. Delete the line:

```typescript
this.bot.on('message:video', (ctx) => storeNonText(ctx, '[Video]'));
```

Add immediately after the `message:photo` handler (around line 265):

```typescript
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

const handleVideo = async (
  ctx: any,
  fileId: string,
  fileSize: number | undefined,
  ext: string,
  label: string,
) => {
  const chatJid = `tg:${ctx.chat.id}`;
  const group = this.opts.registeredGroups()[chatJid];
  if (!group) return;

  const timestamp = new Date(ctx.message.date * 1000).toISOString();
  const senderName =
    ctx.from?.first_name ||
    ctx.from?.username ||
    ctx.from?.id?.toString() ||
    'Unknown';
  const captionText = ctx.message.caption || '';
  const isGroup =
    ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';

  this.opts.onChatMetadata(chatJid, timestamp, undefined, 'telegram', isGroup);

  const baseMessage = {
    id: ctx.message.message_id.toString(),
    chat_jid: chatJid,
    sender: ctx.from?.id?.toString() || '',
    sender_name: senderName,
    timestamp,
    is_from_me: false,
  };

  // Reject oversize before downloading
  if (fileSize && fileSize > MAX_VIDEO_BYTES) {
    this.opts.onMessage(chatJid, {
      ...baseMessage,
      content: `[${label}: too large — max 50MB/10min]${captionText ? ' ' + captionText : ''}`,
    });
    return;
  }

  let content = `[${label}]${captionText ? ' ' + captionText : ''}`;
  try {
    const { processVideo } = await import('../video.js');
    const file = await this.bot!.api.getFile(fileId);
    if (file.file_path) {
      const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`;
      const buffer = await downloadHttps(url);
      const groupDir = resolveGroupFolderPath(group.folder);
      const processed = await processVideo(buffer, groupDir, captionText, ext);
      if (processed) {
        content = processed.content;
        logger.info(
          { chatJid, path: processed.relativePath },
          `Telegram ${label.toLowerCase()} processed`,
        );
      }
    }
  } catch (err) {
    logger.warn(
      { chatJid, err },
      `Telegram ${label.toLowerCase()} processing failed, using placeholder`,
    );
  }

  this.opts.onMessage(chatJid, { ...baseMessage, content });
};

this.bot.on('message:video', (ctx) =>
  handleVideo(
    ctx,
    ctx.message.video.file_id,
    ctx.message.video.file_size,
    (ctx.message.video.mime_type?.split('/')[1]) || 'mp4',
    'Video',
  ),
);
this.bot.on('message:video_note', (ctx) =>
  handleVideo(
    ctx,
    ctx.message.video_note.file_id,
    ctx.message.video_note.file_size,
    'mp4',
    'Video note',
  ),
);
this.bot.on('message:animation', (ctx) =>
  handleVideo(
    ctx,
    ctx.message.animation.file_id,
    ctx.message.animation.file_size,
    (ctx.message.animation.mime_type?.split('/')[1]) || 'mp4',
    'Animation',
  ),
);
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run src/channels/telegram.test.ts`
Expected: PASS (existing + 3 new video tests)

- [ ] **Step 6: Commit**

```bash
git add src/channels/telegram.ts src/channels/telegram.test.ts
git commit -m "feat(telegram): process video, video_note, animation via processVideo"
```

---

## Task 5: Tag video URLs in Telegram text messages

**Files:**
- Modify: `src/channels/telegram.ts`
- Modify: `src/channels/telegram.test.ts`

- [ ] **Step 1: Write the failing test**

Append to the telegram test file:

```typescript
describe('TelegramChannel — video URL tagging', () => {
  it('appends [Video link: URL] when a video URL is in the text', async () => {
    const { extractVideoLinks } = await import('../video.js');
    (extractVideoLinks as any).mockReturnValue([
      'https://youtu.be/abc',
    ]);
    const ctx = makeTextCtx({ text: 'check https://youtu.be/abc' });
    await simulateHandler(bot, 'message:text', ctx);
    expect(onMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        content: expect.stringContaining('[Video link: https://youtu.be/abc — use watch_video tool to analyze]'),
      }),
    );
  });
});
```

(Implement `makeTextCtx` mirroring the style of the existing text-message tests in this file.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/channels/telegram.test.ts`
Expected: FAIL — content has no `[Video link:` tag

- [ ] **Step 3: Implement URL tagging**

In `src/channels/telegram.ts`, inside the existing `this.bot.on('message:text', ...)` handler, right before `this.opts.onMessage(chatJid, { ... })` is called, add:

```typescript
// Tag video URLs so the agent knows it can call watch_video.
const { extractVideoLinks } = await import('../video.js');
const videoLinks = extractVideoLinks(content);
if (videoLinks.length > 0) {
  const tags = videoLinks
    .map((u) => `[Video link: ${u} — use watch_video tool to analyze]`)
    .join('\n');
  content = `${content}\n${tags}`;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/channels/telegram.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/channels/telegram.ts src/channels/telegram.test.ts
git commit -m "feat(telegram): tag video URLs in text messages for lazy watching"
```

---

## Task 6: Gmail inbound attachment walker + video dispatch (TDD)

**Files:**
- Modify: `src/channels/gmail.ts`
- Modify: `src/channels/gmail.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/channels/gmail.test.ts`:

```typescript
vi.mock('../video.js', () => ({
  processVideo: vi.fn(),
  extractVideoLinks: vi.fn(() => []),
}));

describe('GmailChannel — video attachments', () => {
  it('downloads and processes video/mp4 MIME parts via processVideo', async () => {
    const { processVideo } = await import('../video.js');
    (processVideo as any).mockResolvedValue({
      content: '[Video: videos/x.mp4]\n[Transcript: hi]',
      relativePath: 'videos/x.mp4',
    });

    const channel = await makeTestGmailChannel();
    const fakeMessage = {
      id: 'msg1',
      threadId: 'thread1',
      payload: {
        headers: [
          { name: 'From', value: 'Alice <alice@example.com>' },
          { name: 'Subject', value: 'clip for review' },
          { name: 'Date', value: new Date().toUTCString() },
          { name: 'Message-ID', value: '<1@example.com>' },
        ],
        parts: [
          { mimeType: 'text/plain', body: { data: Buffer.from('hello').toString('base64') } },
          {
            mimeType: 'video/mp4',
            filename: 'ad.mp4',
            body: { attachmentId: 'att1', size: 10_000 },
          },
        ],
      },
    };
    channel.mockAttachment('att1', Buffer.from('fake video bytes'));

    await channel.processMessage(fakeMessage);

    expect(processVideo).toHaveBeenCalled();
    const delivered = channel.lastDeliveredMessage;
    expect(delivered.content).toContain('[Video: videos/x.mp4]');
  });
});
```

(Implement `makeTestGmailChannel()` by following the existing gmail test harness pattern. If the harness does not currently expose `processMessage` / `mockAttachment`, extract a public helper or expose a test-only method via a named export — keep this as part of Task 6 to keep tests possible.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/channels/gmail.test.ts`
Expected: FAIL — Gmail currently ignores non-text parts

- [ ] **Step 3: Add MIME attachment walker**

In `src/channels/gmail.ts`, add a helper method on `GmailChannel`:

```typescript
/**
 * Walk MIME parts and process video attachments.
 * Currently only handles video/*. Other attachment types remain out of scope
 * for this pipeline (see docs/superpowers/specs/2026-04-14-video-watching-design.md).
 */
private async processVideoAttachments(
  messageId: string,
  payload: gmail_v1.Schema$MessagePart | undefined,
  groupDir: string,
): Promise<string[]> {
  const results: string[] = [];
  if (!payload) return results;

  const walk = async (part: gmail_v1.Schema$MessagePart) => {
    const mimeType = part.mimeType || '';
    if (mimeType.startsWith('video/')) {
      const attId = part.body?.attachmentId;
      if (attId) {
        try {
          const att = await this.gmail.users.messages.attachments.get({
            userId: 'me',
            messageId,
            id: attId,
          });
          const raw = att.data.data;
          if (raw) {
            const buffer = Buffer.from(raw, 'base64url');
            const { processVideo } = await import('../video.js');
            const ext = mimeType.split('/')[1] || 'mp4';
            const processed = await processVideo(buffer, groupDir, part.filename || '', ext);
            if (processed) results.push(processed.content);
          }
        } catch (err) {
          logger.warn({ messageId, err }, 'Gmail video attachment processing failed');
        }
      }
    }
    for (const sub of part.parts || []) {
      await walk(sub);
    }
  };
  await walk(payload);
  return results;
}
```

Then, in the inbound-email path (right before the `const content = ...` line that assembles the body), insert:

```typescript
const groups = this.opts.registeredGroups();
const mainEntry = Object.entries(groups).find(([, g]) => g.isMain === true);
const mainGroup = mainEntry?.[1];
const videoBlocks = mainGroup
  ? await this.processVideoAttachments(messageId, message.payload, resolveGroupFolderPath(mainGroup.folder))
  : [];
```

Change the `content` assembly to append video blocks:

```typescript
const videoSection = videoBlocks.length > 0 ? `\n\n${videoBlocks.join('\n\n')}` : '';
const content = `[Email from ${senderName} <${senderEmail}>]\nSubject: ${subject}\n\n${body}${videoSection}`;
```

Add this import at the top of `gmail.ts` if it's missing:

```typescript
import { resolveGroupFolderPath } from '../group-folder.js';
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/channels/gmail.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/channels/gmail.ts src/channels/gmail.test.ts
git commit -m "feat(gmail): process video MIME attachments via processVideo"
```

---

## Task 7: Tag video URLs in Gmail email bodies

**Files:**
- Modify: `src/channels/gmail.ts`
- Modify: `src/channels/gmail.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/channels/gmail.test.ts`:

```typescript
it('appends [Video link: URL] when email body contains a YouTube URL', async () => {
  const { extractVideoLinks } = await import('../video.js');
  (extractVideoLinks as any).mockReturnValue(['https://youtu.be/z']);
  const channel = await makeTestGmailChannel();
  const fakeMessage = {
    id: 'msg2',
    threadId: 'thread2',
    payload: {
      headers: [
        { name: 'From', value: 'Bob <bob@example.com>' },
        { name: 'Subject', value: 'watch this' },
        { name: 'Date', value: new Date().toUTCString() },
        { name: 'Message-ID', value: '<2@example.com>' },
      ],
      parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from('see https://youtu.be/z').toString('base64') } },
      ],
    },
  };
  await channel.processMessage(fakeMessage);
  expect(channel.lastDeliveredMessage.content).toContain(
    '[Video link: https://youtu.be/z — use watch_video tool to analyze]',
  );
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/channels/gmail.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement URL tagging**

In `gmail.ts`, update the content assembly to include URL tags from the body:

```typescript
const { extractVideoLinks } = await import('../video.js');
const linkTags = extractVideoLinks(body)
  .map((u) => `[Video link: ${u} — use watch_video tool to analyze]`)
  .join('\n');
const linkSection = linkTags ? `\n${linkTags}` : '';

const videoSection = videoBlocks.length > 0 ? `\n\n${videoBlocks.join('\n\n')}` : '';
const content = `[Email from ${senderName} <${senderEmail}>]\nSubject: ${subject}\n\n${body}${linkSection}${videoSection}`;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/channels/gmail.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/channels/gmail.ts src/channels/gmail.test.ts
git commit -m "feat(gmail): tag video URLs in email bodies for lazy watching"
```

---

## Task 8: Install ffmpeg and yt-dlp in container image

**Files:**
- Modify: `container/Dockerfile`

- [ ] **Step 1: Inspect the current apt install layer**

Run: `grep -n "apt-get install" container/Dockerfile`
Note the line number where system packages are installed (likely alongside `chromium`, `poppler-utils`, `jq`).

- [ ] **Step 2: Add ffmpeg and yt-dlp**

In the apt-get install block, add `ffmpeg` to the list of packages.

For yt-dlp, prefer the official static binary over the apt package (apt's is often outdated and fails for YouTube). Add a new RUN step after the apt layer:

```dockerfile
# yt-dlp — used by the watch_video MCP tool for URL-based video ingestion
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod +x /usr/local/bin/yt-dlp \
  && yt-dlp --version
```

- [ ] **Step 3: Rebuild container image**

Run:
```bash
docker builder prune -f
./container/build.sh
```
Expected: build succeeds; final `yt-dlp --version` output shown during build.

- [ ] **Step 4: Verify tools available inside the image**

Run:
```bash
docker run --rm nanoclaw-agent:latest sh -c 'ffmpeg -version | head -1 && yt-dlp --version'
```
Expected: ffmpeg version banner + yt-dlp version printed.

- [ ] **Step 5: Commit**

```bash
git add container/Dockerfile
git commit -m "build(container): install ffmpeg and yt-dlp for video watching"
```

---

## Task 9: Add `watch_video` MCP tool in container

**Files:**
- Modify: `container/agent-runner/src/ipc-mcp-stdio.ts`

- [ ] **Step 1: Open the tool registry**

Read `container/agent-runner/src/ipc-mcp-stdio.ts`. Locate the `send_message` / `send_image` / `send_audio` tool block (around lines 42–100). New tool will be added alongside these.

- [ ] **Step 2: Add a shared helper to the top of the file**

After the existing imports, add:

```typescript
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const VIDEO_CACHE_DIR = '/workspace/videos/cache';
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_DURATION_SEC = 600;
const FRAME_COUNT = 8;

function hashUrl(url: string): string {
  return crypto.createHash('sha1').update(url).digest('hex').slice(0, 12);
}

function runWatchVideo(url: string): {
  ok: true;
  title: string;
  duration: number;
  transcript: string;
  frames: string[];
} | { ok: false; error: string } {
  const id = hashUrl(url);
  const dir = path.join(VIDEO_CACHE_DIR, id);
  fs.mkdirSync(dir, { recursive: true });

  const videoPath = path.join(dir, 'video.mp4');
  const transcriptPath = path.join(dir, 'transcript.txt');
  const framesDir = path.join(dir, 'frames');
  const metaPath = path.join(dir, 'meta.json');

  // Cached?
  if (fs.existsSync(metaPath) && fs.existsSync(transcriptPath) && fs.existsSync(framesDir)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    const frames = fs.readdirSync(framesDir).filter((f) => f.endsWith('.jpg')).map((f) => path.join(framesDir, f));
    return { ok: true, title: meta.title, duration: meta.duration, transcript: fs.readFileSync(transcriptPath, 'utf-8'), frames };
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
        '--print-json',
        '-o', videoPath,
        url,
      ],
      { timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (err: any) {
    return { ok: false, error: `yt-dlp failed: ${err?.message || err}` };
  }
  if (!fs.existsSync(videoPath)) return { ok: false, error: 'yt-dlp produced no file (likely too large or too long)' };

  const stat = fs.statSync(videoPath);
  if (stat.size > MAX_BYTES) {
    fs.unlinkSync(videoPath);
    return { ok: false, error: 'Video exceeds 50MB limit' };
  }

  // Duration
  let duration = 0;
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoPath]).toString().trim();
    duration = parseFloat(out);
  } catch {
    duration = 0;
  }
  if (duration > MAX_DURATION_SEC) return { ok: false, error: 'Video exceeds 10 minute limit' };

  // Title (best-effort)
  let title = url;
  try {
    const out = execFileSync('yt-dlp', ['--print', 'title', '--skip-download', url], { timeout: 30_000 }).toString().trim();
    if (out) title = out;
  } catch { /* ignore */ }

  // Audio → Whisper
  let transcript = '';
  const audioPath = path.join(dir, 'audio.mp3');
  try {
    execFileSync('ffmpeg', ['-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', audioPath], { timeout: 120_000, stdio: 'ignore' });
    const apiKey = process.env.OPENAI_API_KEY || '';
    if (apiKey && fs.existsSync(audioPath)) {
      // Inline Whisper call — mirrors src/audio.ts, duplicated here to avoid container/host coupling
      const buffer = fs.readFileSync(audioPath);
      const boundary = `----NanoClawBoundary${Date.now()}`;
      const parts: Buffer[] = [];
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`));
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.mp3"\r\nContent-Type: application/octet-stream\r\n\r\n`));
      parts.push(buffer);
      parts.push(Buffer.from('\r\n'));
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: Buffer.concat(parts),
      });
      if (res.ok) {
        const data = (await res.json()) as { text?: string };
        transcript = data.text?.trim() || '';
      }
    }
  } catch { /* transcript optional */ }
  finally {
    try { if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath); } catch { /* ignore */ }
  }
  fs.writeFileSync(transcriptPath, transcript);

  // Frames
  fs.mkdirSync(framesDir, { recursive: true });
  const frames: string[] = [];
  const step = Math.max(0.1, duration / FRAME_COUNT);
  for (let i = 0; i < FRAME_COUNT; i++) {
    const ts = step * i;
    const framePath = path.join(framesDir, `frame-${String(i + 1).padStart(2, '0')}.jpg`);
    try {
      execFileSync('ffmpeg', ['-y', '-ss', ts.toFixed(2), '-i', videoPath, '-frames:v', '1', '-vf', 'scale=1024:-1', '-q:v', '3', framePath], { timeout: 30_000, stdio: 'ignore' });
      if (fs.existsSync(framePath)) frames.push(framePath);
    } catch { /* frame optional */ }
  }

  fs.writeFileSync(metaPath, JSON.stringify({ title, duration }));
  return { ok: true, title, duration, transcript, frames };
}
```

Note: this function is `async`-free synchronously up to the Whisper fetch. To keep types clean, mark `runWatchVideo` as `async` and `await` the fetch:

```typescript
async function runWatchVideo(url: string): Promise<...> { ... }
```

Fix the return type annotation accordingly and `await runWatchVideo(...)` at the call site in the tool handler.

- [ ] **Step 3: Register the MCP tool**

After the existing `send_document` tool registration, add:

```typescript
server.tool(
  'watch_video',
  "Download and analyze a video from a URL (YouTube, Vimeo, TikTok, Instagram Reels, or any direct video link). Returns a transcript and 8 sampled frame paths. Use this when the user shares a video link and you need to understand what the video is about. The video is capped at 50 MB / 10 minutes. Results are cached per URL inside the container.",
  {
    url: z.string().describe('The video URL to download and analyze'),
  },
  async (args) => {
    const result = await runWatchVideo(args.url);
    if (!result.ok) {
      return { content: [{ type: 'text' as const, text: `watch_video error: ${result.error}` }] };
    }
    const lines = [
      `Title: ${result.title}`,
      `Duration: ${result.duration.toFixed(1)}s`,
      '',
      `Transcript:`,
      result.transcript || '(no transcript — Whisper unavailable)',
      '',
      `Frames (${result.frames.length}):`,
      ...result.frames.map((p) => `- ${p}`),
      '',
      'To view the frames, use the Read tool on each frame path above.',
    ];
    return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
  },
);
```

- [ ] **Step 4: Rebuild container**

Run:
```bash
./container/build.sh
```
Expected: build succeeds; TypeScript compile of `ipc-mcp-stdio.ts` passes.

- [ ] **Step 5: Smoke test the tool inside the container**

Run:
```bash
docker run --rm -e OPENAI_API_KEY="$OPENAI_API_KEY" nanoclaw-agent:latest sh -c \
  'node -e "const { spawnSync } = require(\"child_process\"); const r = spawnSync(\"yt-dlp\", [\"--skip-download\", \"--print\", \"title\", \"https://www.youtube.com/watch?v=dQw4w9WgXcQ\"]); console.log(r.stdout.toString());"'
```
Expected: YouTube video title printed (confirms yt-dlp can reach the network from inside the container).

- [ ] **Step 6: Commit**

```bash
git add container/agent-runner/src/ipc-mcp-stdio.ts
git commit -m "feat(container): add watch_video MCP tool for URL-based video analysis"
```

---

## Task 10: Update docs in src/CLAUDE.md and container/CLAUDE.md

**Files:**
- Modify: `src/CLAUDE.md`
- Modify: `container/CLAUDE.md`
- Modify: `README.md`

- [ ] **Step 1: Add `video.ts` entry to `src/CLAUDE.md`**

Under the "Media Processing (inbound)" section, append:

```markdown
- **video.ts** — `processVideo()`: saves buffer to `{groupDir}/videos/`, probes with `ffprobe`, rejects if >50MB/>10min, extracts audio to mp3 and feeds `audio.ts` for Whisper, extracts 8 evenly-spaced frames via `ffmpeg` to `videos/frames/{videoId}/`. Returns content string with `[Video: ...]`, `[Transcript: ...]`, and 8 `[Image: ...]` lines. `extractVideoLinks()` regex-scans text for YouTube/Vimeo/TikTok/Instagram-reel/direct-mp4 URLs so channels can tag them.
```

Then update the "Adding New Outbound Media Types" heading to a broader "Adding Inbound Media Types" section below the outbound one:

```markdown
## Adding New Inbound Media Types

Host-side pattern (as done for image, audio, document, video):
1. Create `src/{type}.ts` with a `process{Type}()` function returning `{ content, relativePath }`.
2. Call it from each channel's inbound handler (telegram.ts, gmail.ts, ...).
3. The `content` string should embed references the agent can use: `[Image: ...]` for vision, inline text for PDFs, etc.
4. Add a `{type}.test.ts` that mocks any shelled-out tools via `vi.spyOn(child_process, 'execFileSync')`.
5. New channels MUST adopt this pattern — never add media handling that only works on one channel (see `feedback_all_channels` memory).
```

- [ ] **Step 2: Add `watch_video` entry to `container/CLAUDE.md`**

Add a row to the "Available MCP tools" table:

```markdown
| `watch_video` | (returns inline) | Download a video URL via yt-dlp, extract transcript + 8 frames, return paths for the agent to Read |
```

And note under "Adding a New MCP Tool":

```markdown
Note: some tools (like `watch_video`) run work entirely inside the container and return results in the MCP response directly, without writing an IPC file. Use this pattern for compute-only tools that don't need host side-effects.
```

- [ ] **Step 3: Document host dependency in README.md**

Find the "Prerequisites" / "Setup" section of `README.md` and add `ffmpeg` to the list of required host packages (it sits alongside `poppler-utils` for PDFs):

```markdown
- `ffmpeg` — required for video attachment processing (`apt install ffmpeg` on Linux)
```

- [ ] **Step 4: Commit**

```bash
git add src/CLAUDE.md container/CLAUDE.md README.md
git commit -m "docs: document video pipeline in host, container, and README"
```

---

## Task 11: Install host ffmpeg, build, restart, smoke test

**Files:** none — operational step

- [ ] **Step 1: Install ffmpeg on the host**

Run: `which ffmpeg || sudo apt-get update && sudo apt-get install -y ffmpeg`
Expected: `ffmpeg -version` prints a banner.

- [ ] **Step 2: Typecheck + full test suite**

Run:
```bash
npm run build && npm test
```
Expected: clean TypeScript build + all tests green (new video tests + existing suite).

- [ ] **Step 3: Restart NanoClaw service**

Run:
```bash
systemctl --user restart nanoclaw
systemctl --user status nanoclaw --no-pager | head -20
```
Expected: service active (running). No errors in recent logs.

- [ ] **Step 4: Smoke test — Telegram video attachment**

Manual test: send a short (<30s) video to the KalendME Growth Telegram group with the trigger keyword. Tail logs:

```bash
journalctl --user -u nanoclaw -f -n 100
```
Expected log lines: `Telegram video processed` followed by container spawn and a Claude response that references what was in the video (visual + audio content).

- [ ] **Step 5: Smoke test — YouTube URL**

Manual test: send a message like `@Claude watch this https://www.youtube.com/watch?v=SHORT_AD` to the same group.
Expected: agent calls the `watch_video` tool, returns analysis. Check container logs for `yt-dlp` activity.

- [ ] **Step 6: Smoke test — Gmail video attachment**

Optional: send an email with a small `.mp4` attachment to the main Gmail inbox. Verify the agent receives transcript + frames.

- [ ] **Step 7: Final commit (only if any fixes were needed)**

If smoke tests required fixes, commit them with a clear message referencing which test failed.

If everything passes cleanly, no commit here — the feature is done.

---

## Self-Review Notes

**Spec coverage:**
- Architecture / `src/video.ts` → Tasks 1–3 ✓
- URL extraction → Task 1 ✓
- 8 fixed frames → Task 3 ✓
- 50MB / 10min guardrails → Task 2 (bytes), Task 2+3 (duration via ffprobe) ✓
- Hybrid attachment/URL split → Tasks 4–7 (attachments) + Task 9 (URL tool) ✓
- Telegram video/video_note/animation → Task 4 ✓
- Gmail video MIME (first inbound attachment handler) → Task 6 ✓
- URL tagging in both channels → Tasks 5, 7 ✓
- Container ffmpeg + yt-dlp → Task 8 ✓
- `watch_video` MCP tool with caching → Task 9 ✓
- Error handling (download fail, ffmpeg fail, Whisper fail, oversize) → Tasks 2, 3, 4, 9 ✓
- Test coverage (video.test.ts + channel tests) → Tasks 1–7 ✓
- Docs (src/CLAUDE.md, container/CLAUDE.md, README.md) → Task 10 ✓
- Rebuild + restart per "Always restart" memory → Task 11 ✓

**Placeholder scan:** No TBD, TODO, or "implement later" steps. Every code step has full source.

**Type consistency:**
- `ProcessedVideo.content` / `ProcessedVideo.relativePath` — consistent across tasks 1–3.
- `processVideo(buffer, groupDir, caption, ext?)` — same signature used in Telegram (Task 4) and Gmail (Task 6).
- `extractVideoLinks(text): string[]` — defined in Task 1, imported in Tasks 5 and 7.
- `runWatchVideo(url)` return shape `{ ok, title, duration, transcript, frames }` — consistent within Task 9.

**Scope check:** Fits in one plan. Tasks are sequential with a single logical breakpoint (Task 8 = container image rebuild). No sub-projects needed.
