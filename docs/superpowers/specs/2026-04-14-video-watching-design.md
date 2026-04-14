# Video Watching — Design Spec

**Date:** 2026-04-14
**Status:** Draft — pending implementation plan
**Scope:** Add video understanding to all NanoClaw channels (Telegram, Gmail, future channels). Primary driver: KalendME Growth (marketing) group needs to analyze ads, YouTube links, and short video attachments.

## Goal

Let the agent "watch" videos sent as attachments OR referenced by URL (YouTube, Vimeo, TikTok, Instagram, direct `.mp4`, etc.). Understanding must cover both **audio** (what's said) and **visuals** (what's shown), because marketing analysis depends on both.

## Non-Goals

- Real-time video streaming.
- Video generation or editing.
- Full-frame analysis (every frame). 8 sampled frames is the ceiling.
- Videos over 50MB or 10 minutes. Rejected with a placeholder.

## Approach: Decomposition (audio + frames)

Claude has no native video input. Two options were considered:

1. **Decomposition** — Extract audio → Whisper transcript + sample N frames → vision. Cheap, no new API key, reuses existing image/audio pipelines.
2. **Gemini video API** — Native understanding. Best quality but adds a new API provider and cost path.

**Chosen: Decomposition.** It fits existing NanoClaw patterns (host-side media processing like `image.ts`, `audio.ts`, `document.ts`) and needs zero new API keys.

## Frame Sampling Strategy

**Fixed count: 8 frames evenly distributed.**

- Predictable token cost per video (8 image blocks).
- Covers short marketing videos (15s–2min) and longer podcasts equally.
- Simple `ffmpeg` filter: `select='not(mod(n, total_frames/8))'`.
- Not scene-detection: adds complexity without clear benefit at this scale.

## Size / Duration Limits

**Hard caps: 50 MB, 10 minutes.**

- Whisper API limit is 25 MB anyway; staying under 50 MB avoids chunked upload logic.
- Enforced via `ffprobe` (duration) and file size check before processing.
- Also passed to `yt-dlp` via `--max-filesize 50M --match-filter 'duration<=600'` for URL path.
- Oversized videos stored as placeholder: `[Video: too large — max 50MB/10min]`.

## Processing Strategy (Hybrid)

| Source | Where | Trigger |
|---|---|---|
| Attachments (Telegram video / video_note / animation, Gmail `video/*` MIME) | Host side (`src/video.ts`) | Auto on inbound, before agent spawns |
| URLs (YouTube, Vimeo, direct video) | Container MCP tool (`watch_video`) | Lazy — only if agent calls the tool |

**Why hybrid:**
- Attachments follow the existing pattern (`processImage`, `processAudio`, `processDocument`). Agent always gets full context.
- URLs are often shared casually; lazy processing avoids wasting tokens when the agent doesn't need them.

## Architecture

### New host module: `src/video.ts`

```typescript
export async function processVideo(
  buffer: Buffer,
  groupDir: string,
  caption: string,
): Promise<{ content: string; relativePath: string } | null>;

export function extractVideoLinks(text: string): string[];
```

**`processVideo` pipeline:**

1. Save raw video → `{groupDir}/videos/{YYYY-MM-DD-HHmmss}-{hash}.mp4`
2. `ffprobe` → read duration + size.
3. Reject if `>10min` or `>50MB` → return `[Video: too large — max 50MB/10min]`.
4. `ffmpeg -vn -acodec libmp3lame` → extract audio → feed to existing `audio.ts` Whisper path.
5. `ffmpeg -vf "select=..."` → 8 evenly-spaced JPEGs (max 1024px wide) → `videos/frames/{videoId}/frame-01.jpg` … `frame-08.jpg`.
6. Return content string:
   ```
   [Video: videos/2026-04-14-ad.mp4]
   [Transcript: ...whisper output...]
   [Image: videos/frames/abc/frame-01.jpg]
   [Image: videos/frames/abc/frame-02.jpg]
   ...
   ```
7. The existing `parseImageReferences()` in `image.ts` already loads `[Image: path]` references as vision blocks — frames flow in automatically.

**`extractVideoLinks`:**
- Regex-scans text for: `youtube.com/watch`, `youtu.be/`, `vimeo.com/`, `tiktok.com/`, `instagram.com/reel`, and generic `https?://.+\.(mp4|mov|webm|mkv)`.
- Returns matched URLs so channels can tag the message.

### New container tool: `watch_video`

Added to `container/agent-runner/src/ipc-mcp-stdio.ts` as a local MCP tool (no IPC file — runs inside the container).

```typescript
watch_video({ url: string }): {
  title: string;
  duration: number;
  transcript: string;
  frames: string[]; // absolute workspace paths
}
```

Pipeline:
1. Compute `urlhash = sha1(url)`.
2. Cache dir: `/workspace/videos/cache/{urlhash}/`. Return cached result if exists.
3. `yt-dlp -f 'best[filesize<50M]/best' --max-filesize 50M --match-filter 'duration<=600' -o video.mp4 <url>`.
4. Reuse same `ffmpeg` + Whisper pipeline as host (shared shell script inside container).
5. Write `transcript.txt` and `frames/*.jpg` to cache dir.
6. Return structured result. Agent can pass frame paths to its own Read tool for vision.

### Channel wiring

**Telegram (`src/channels/telegram.ts`):**
- Replace placeholder `this.bot.on('message:video', ...)` (line 265) with real handler using `downloadHttps` + `processVideo`.
- Add `this.bot.on('message:video_note', ...)` (round selfie videos).
- Add `this.bot.on('message:animation', ...)` (GIFs are small MP4s on Telegram).
- Pre-check `file_size` from grammy before downloading; reject oversized early.
- On text messages, call `extractVideoLinks(content)` and append `[Video link: URL — use watch_video tool to analyze]` tags.

**Gmail (`src/channels/gmail.ts`):**
- Gmail currently extracts text/plain parts only (lines 452-460) and does NOT process inbound attachments at all. This spec adds the first inbound attachment path for Gmail.
- New MIME walker: iterate `payload.parts` recursively, detect `video/*` MIME parts, download via `users.messages.attachments.get`, call `processVideo`.
- Scope note: to keep this spec focused, only video attachments are added. Gmail inbound images/PDFs/audio remain out of scope and can be added as a follow-up skill (same walker, different dispatch).
- URL-tagging runs on the extracted text/plain body.

**Future channels:**
- Shared `src/video.ts` means new channels only need to plug `processVideo` into their media handler and call `extractVideoLinks` on text.
- Update `src/CLAUDE.md` "Adding Inbound Media Types" section to document the pattern.

### Container / Dockerfile changes

**Host machine (where NanoClaw runs):**
- Requires `ffmpeg` and `ffprobe` installed (`apt install ffmpeg`).
- Documented in setup skill + README.
- Follows existing pattern of `pdftotext` being a host dep in `document.ts`.

**Container image (`container/Dockerfile`):**
- Add `ffmpeg` and `yt-dlp` to apt/pip install layer.
- Needed only for the `watch_video` tool path.

**No new npm deps.** Uses `child_process.spawn` like `document.ts`.

## Data Flow Diagrams

### Attachment path
```
Telegram video msg
  → telegram.ts event handler
  → downloadHttps(file_url)
  → processVideo(buffer, groupDir, caption)
     ├─ ffprobe size/duration check
     ├─ ffmpeg → mp3 → processAudio (Whisper)
     └─ ffmpeg → 8 × jpeg frames
  → storeMessage(content: "[Video: ...] [Transcript: ...] [Image: ...] × 8")
  → container spawns
  → parseImageReferences injects frames as vision blocks
  → Claude sees transcript + 8 frames
```

### URL path
```
Text msg "check this ad: https://youtu.be/xyz"
  → extractVideoLinks → tags content [Video link: URL]
  → storeMessage
  → container spawns
  → agent decides whether to call watch_video(url)
  → MCP tool runs yt-dlp → ffmpeg → Whisper → frames into /workspace/videos/cache/
  → tool returns { transcript, frames: [...] }
  → agent Read()s frame paths as vision if needed
```

## Error Handling

| Failure | Behaviour |
|---|---|
| Download fail (Telegram) | `[Video: download failed]` placeholder, caption preserved |
| `ffmpeg` fail | `[Video: processing failed]` placeholder |
| Whisper fail / `OPENAI_API_KEY` missing | Frames only, `[Transcript: unavailable]` tag, warn log |
| Oversized (size or duration) | `[Video: too large — max 50MB/10min]`, no processing |
| `yt-dlp` fail (container) | Tool returns `{ error: "..." }`, agent informs user |
| Invalid URL | Tool returns error, no retry |

## Testing

**New / updated tests:**

- `src/video.test.ts` — mock `child_process.spawn` (ffmpeg, ffprobe). Cover: normal path, oversize reject, audio fail (frames-only), URL extraction regex.
- `src/channels/telegram.test.ts` — add video/video_note/animation event handler tests.
- `src/channels/gmail.test.ts` — add `video/*` MIME part test.
- Container tool tested manually (requires Docker + real ffmpeg + yt-dlp).

## Out of Scope / Follow-ups

- Caching / deduplication across groups (only cached per-container-run for now).
- Frame count tuning per video length.
- Scene-detection sampling.
- Gemini native video fallback for high-value content.
- Video outbound (agent generating/sending videos).

## Files Touched (expected)

**New:**
- `src/video.ts`
- `src/video.test.ts`
- `docs/superpowers/specs/2026-04-14-video-watching-design.md` (this file)

**Modified:**
- `src/channels/telegram.ts` — real video handlers, URL extraction
- `src/channels/telegram.test.ts` — video tests
- `src/channels/gmail.ts` — video MIME handling, URL extraction
- `src/channels/gmail.test.ts` — video tests
- `src/CLAUDE.md` — document video pipeline
- `container/Dockerfile` — add ffmpeg + yt-dlp
- `container/agent-runner/src/ipc-mcp-stdio.ts` — `watch_video` MCP tool
- `container/CLAUDE.md` — document new tool
- `README.md` / setup docs — note ffmpeg host dep
