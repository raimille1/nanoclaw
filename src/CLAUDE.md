# src/ — Host-side Source

All TypeScript source for the NanoClaw host process. Compiled with `npm run build` (tsc) to `dist/`.

## Module Map

### Entry Point
- **index.ts** (~930 lines) — Main orchestrator. Loads state from SQLite, connects channels, runs message loop, manages sessions, spawns containers. The central wiring point where all modules converge. Key functions: `processMessages()`, `runAgent()`, `startMessageLoop()`.

### Channels (`channels/`)
Self-registering plugins. Each channel module calls `registerChannel()` on import, which `channels/index.ts` triggers by importing them.

- **channels/registry.ts** — Factory registry. `registerChannel(name, factory)`, `getChannelFactory(name)`.
- **channels/index.ts** — Barrel import. Currently loads: Gmail, Telegram.
- **channels/telegram.ts** — `TelegramChannel` class using grammy. JID prefix: `tg:`. Supports: text (4096 char split), images (`sendPhoto`), audio (`sendVoice`), documents (`sendDocument`). Inbound: handles text (with video-URL tagging via `extractVideoLinks`), photos (resize+vision), voice/audio (Whisper transcription), video/video_note/animation (transcript + 8 frames via `processVideo`; rejects >50MB before download), documents (PDF extraction), stickers, locations, contacts.
- **channels/gmail.ts** — `GmailChannel` class using googleapis. JID prefix: `gmail:`. OAuth2 from `~/.gmail-mcp/`. Polls unread every 60s with exponential backoff. Sends replies as RFC 2822 email. Supports attachments via MIME multipart (audio, documents). Delivers to main group only.
- **channels/whatsapp.ts** — `WhatsAppChannel` class using `@whiskeysockets/baileys`. JID prefix: `wa:` (or LID `@lid` / phone `@s.whatsapp.net` raw). Inbound: text (`conversation`, `extendedTextMessage`), images (download via `downloadMediaMessage` + `processImage`), audio/voice (Whisper via `processAudio`), video (`processVideo` with 50MB pre-check), documents (PDF/image/text via `processDocument` / `processImage` / `processTextFile`), stickers. Falls back to `[Image]` / `[Voice message]` / `[Document: name]` / `[Sticker]` placeholders if download or processing fails. Outbound: text only (no native image/audio/document send yet).

**To add a new channel:** Create `channels/{name}.ts`, implement `Channel` interface, call `registerChannel()` at module scope, add import to `channels/index.ts`.

### Message Processing
- **router.ts** — `formatMessages()` converts `NewMessage[]` to XML with timezone context. `formatOutbound()` strips `<internal>` tags. `findChannel()` resolves JID to channel. `routeOutbound()` sends through matched channel.
- **session-commands.ts** — Intercepts `/compact` (and future commands) before they reach the agent. Checks authorization (main group or is_from_me).

### Container Management
- **container-runner.ts** — `runContainerAgent()`: builds docker run command with volume mounts (project, group, IPC, .claude), environment vars (via OneCLI), stdin JSON input, streaming output parsing. Returns `ContainerOutput` (result, sessionId, token usage).
- **container-runtime.ts** — `ensureDockerRunning()`, `cleanupOrphanContainers()`, host gateway detection for Linux. Runtime abstraction layer.
- **group-queue.ts** — `GroupQueue` class. Manages per-group concurrency (max 5 from `MAX_CONCURRENT_CONTAINERS`). Queues pending messages and tasks. Tracks active containers per group. Handles idle timeout and stdin piping.

### Database
- **db.ts** — SQLite via better-sqlite3. Tables: `messages`, `sessions`, `registered_groups`, `scheduled_tasks`, `task_run_log`, `chats`, `token_usage`. Key functions: `storeMessage()`, `getNewMessages()`, `createTask()`, `getAllTasks()`, `trackTokenUsage()`. Schema migrations run on init.
- **long-tasks-db.ts** — CRUD for `long_tasks` table (insert, heartbeat, iteration, status, active list).

### Long Tasks
- **plan-file.ts** — Read/write `{group}/tasks/{id}/plan.md` (initial write, checkpoint append with <NEXT> marker).
- **long-task-watchdog.ts** — `runWatchdogTick()`: iteration cap, duration cap, stale heartbeat → user ping. Called from scheduler loop.

### IPC
- **ipc.ts** — `startIpcWatcher()` polls `data/ipc/{group}/messages/` and `tasks/` every 1s. Processes JSON files written by containers. `IpcDeps` interface requires: `sendMessage`, `sendImage`, `sendAudio`, `sendDocument`, `registeredGroups`, `registerGroup`, `syncGroups`, etc. Authorization enforced per message.

### Scheduling
- **task-scheduler.ts** — `startSchedulerLoop()` checks for due tasks every 60s. `computeNextRun()` handles cron (with timezone), interval, and once schedules. Spawns containers with task prompts, logs results to `task_run_log`.

### Media Processing (inbound)
- **image.ts** — `processImage()`: resize to max 1024px with sharp, save as JPEG (quality 85). `parseImageReferences()`: extract `[Image: path]` references from message content.
- **audio.ts** — `processAudio()`: save raw audio, transcribe via OpenAI Whisper if `OPENAI_API_KEY` set. Returns `[Voice: transcript]` or file path fallback.
- **document.ts** — `processDocument()`: save PDF, extract text via `pdftotext` CLI (max 50k chars). Returns `[PDF: filename]\n{text}`.
- **video.ts** — `processVideo()`: saves buffer to `{groupDir}/videos/`, probes duration via `ffprobe`, rejects if >50MB/>10min, extracts audio to mp3 and routes through `audio.ts` for Whisper transcription, then extracts 8 evenly-spaced 1024px JPEG frames via `ffmpeg` to `videos/frames/{videoId}/`. Returns content string: `[Video: ...]`, `[Transcript: ...]`, plus one `[Image: videos/frames/...]` per successfully-extracted frame (fed to Claude as vision blocks via `parseImageReferences`). `extractVideoLinks()` regex-scans text for YouTube, youtu.be, Vimeo, TikTok, Instagram reels, and direct video URLs so channels can tag them for the `watch_video` container tool.

### Security
- **sender-allowlist.ts** — Per-chat sender access control. Modes: `trigger` (all messages stored, only allowed senders trigger agent) and `drop` (non-allowed messages discarded). Config at `~/.config/nanoclaw/sender-allowlist.json`.
- **mount-security.ts** — Validates `additionalMounts` in group configs against allowlist at `~/.config/nanoclaw/mount-allowlist.json`. Default blocked: .ssh, .gnupg, .aws, credentials, .env files.
- **group-secrets.ts** — `readGroupSecrets(folder, dirOverride?)`: merges `~/.config/nanoclaw/group-secrets/_shared.env` then `<folder>.env` (folder wins). Tamper-proof (host-side, never mounted). Used by `container-runner.ts` when a group sets `containerConfig.scopedSecrets: true` — that group then receives ONLY these secrets; host-wide AWS/GITHUB_TOKEN/FAL/OPENAI/REPLICATE env injection AND the host `~/.aws` / `~/.gmail-mcp` / `~/.google-service-account` directory mounts are suppressed for it. OneCLI Anthropic auth and the `/workspace/global` persona mount are unaffected.
- **group-folder.ts** — `isValidGroupFolder()`: prevents path traversal (no `.`, `/`, `\`). `resolveGroupFolderPath()`: resolves to absolute path within GROUPS_DIR.

### Gmail Authentication
- **gmail-auth.ts** — Gmail OAuth token management. `ensureGmailTokensFresh()` proactively refreshes access tokens before container spawns. `gmailReauth()` runs full OAuth re-auth flow when refresh token expires: generates consent URL, starts temp HTTP callback server on port 18492, sends URL to user via main channel, exchanges code for new tokens. Called automatically from IPC `gmail_reauth` handler and pre-container spawn.

### Subscription Auth
- **subscription-auth.ts** — Pre-spawn refresh for groups with `useSubscriptionAuth: true` (which bypass OneCLI and bind to a Claude Code OAuth credentials file mounted into the container at `/home/node/.claude/.credentials.json`). The embedded Claude CLI only refreshes reactively after a 401 and can silently fail to persist; we proactively refresh against `platform.claude.com/v1/oauth/token` when the access token is within 5 min of expiry. Called from `runContainerAgent()`.

### Utilities
- **config.ts** — All constants: `ASSISTANT_NAME`, `POLL_INTERVAL` (2s), `IPC_POLL_INTERVAL` (1s), `SCHEDULER_POLL_INTERVAL` (60s), `IDLE_TIMEOUT` (30min), `MAX_CONCURRENT_CONTAINERS` (5), `CONTAINER_IMAGE`, `TIMEZONE`, path constants.
- **env.ts** — `readEnvFile()`: parses `.env` safely without polluting process.env.
- **logger.ts** — Structured logger with levels (debug, info, warn, error, fatal). Color-coded output.
- **timezone.ts** — `isValidTimezone()`, `resolveTimezone()`, `formatLocalTime()` using Intl API.
- **types.ts** — All shared interfaces. See root CLAUDE.md for Channel interface details.

### Optional Features
- **nightly-consolidation.ts** — "REM sleep". Runs at 2 AM, aggregates messages from all groups, spawns container to update second-brain notes.
- **usage-guard.ts** — Token usage tracking per group. Extra-usage detection (currently disabled).
- **remote-control.ts** — Manages `claude remote-control` sessions for web-based access.

## Adding New Outbound Media Types

Pattern to follow (as done for audio/document):
1. Add optional method to `Channel` interface in `types.ts`
2. Implement in each channel (telegram.ts, gmail.ts, etc.)
3. Add MCP tool in `container/agent-runner/src/ipc-mcp-stdio.ts`
4. Add IPC type handler in `ipc.ts` (copy the image pattern)
5. Wire deps in `index.ts` `startIpcWatcher()` call
6. Update test mocks in `ipc-auth.test.ts`

## Adding New Inbound Media Types

Host-side pattern (as done for image, audio, document, video):
1. Create `src/{type}.ts` with a `process{Type}()` function returning `{ content, relativePath }`.
2. Call it from each channel's inbound handler (telegram.ts, etc.). Pre-check file size and reject oversized attachments before downloading.
3. The `content` string should embed references the agent can use: `[Image: ...]` for vision (handled by `parseImageReferences`), inline text for PDFs, transcripts for audio/video.
4. Add a `{type}.test.ts` that mocks any shelled-out tools via `vi.spyOn(child_process, 'execFileSync')` (plus `vi.mock('child_process', ...)` at the top for ESM compatibility).
5. Any process that shells out to a system binary (ffmpeg, ffprobe, pdftotext, yt-dlp) must be installed on the host — document in README.
6. New channels MUST adopt this pattern — never add media handling that only works on one channel (see `feedback_all_channels` memory).
