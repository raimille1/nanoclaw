# NanoClaw

Personal Claude assistant. See [README.md](README.md) for philosophy and setup. See [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) for architecture decisions.

This is a customized fork. The upstream repo provides the core; skills are merged as branches. Run `/update-nanoclaw` to pull upstream changes.

## Architecture Overview

Single Node.js process (`src/index.ts`) that:
1. Connects to messaging channels (Telegram, Gmail, etc.) via self-registering channel plugins
2. Receives messages, stores them in SQLite, checks triggers
3. Spawns isolated Docker containers running Claude Agent SDK for each conversation
4. Routes agent output back to the originating channel
5. Processes IPC messages from containers (send_message, send_image, send_audio, send_document, schedule_task, register_group)

```
User -> Channel (Telegram/Gmail) -> index.ts (orchestrator) -> Docker container (Claude Agent SDK)
                                                              <- IPC files (JSON) <- container MCP tools
```

## Key Directories

| Directory | Purpose |
|-----------|---------|
| `src/` | Host-side TypeScript source. See [src/CLAUDE.md](src/CLAUDE.md) |
| `container/` | Container image, agent runner, and skills. See [container/CLAUDE.md](container/CLAUDE.md) |
| `groups/` | Per-group workspaces. `global/CLAUDE.md` = non-main template, `main/CLAUDE.md` = main template |
| `store/` | SQLite database (`messages.db`) |
| `data/` | Runtime state: IPC dirs, sessions, env |
| `setup/` | Interactive setup wizard (CLI) |
| `docs/` | Architecture docs (SPEC.md, SECURITY.md, REQUIREMENTS.md, etc.) |
| `.claude/skills/` | Claude Code skill definitions (SKILL.md files) |

## Key Files (host side)

| File | Purpose |
|------|---------|
| `src/index.ts` | Main orchestrator: state, message loop, agent invocation, session mgmt |
| `src/channels/registry.ts` | Channel factory registry (`registerChannel()` / `getChannelFactory()`) |
| `src/channels/telegram.ts` | Telegram bot via grammy. Sends text, images, audio, documents |
| `src/channels/gmail.ts` | Gmail via googleapis OAuth2. Sends text and attachments (MIME multipart) |
| `src/channels/index.ts` | Barrel import that triggers channel self-registration |
| `src/ipc.ts` | Watches `data/ipc/{group}/messages/` and `tasks/` for container output |
| `src/router.ts` | `formatMessages()` (XML), `formatOutbound()`, `stripInternalTags()`, `findChannel()` |
| `src/config.ts` | All constants: paths, timeouts, trigger patterns, timezone |
| `src/container-runner.ts` | Spawns Docker containers with mounts, parses streaming output |
| `src/container-runtime.ts` | Docker availability checks, orphan cleanup, host gateway |
| `src/group-queue.ts` | Per-group concurrency (max 5 containers), pending message/task queue |
| `src/task-scheduler.ts` | Cron/interval/once scheduler loop |
| `src/db.ts` | SQLite: messages, sessions, registered_groups, tasks, token_usage |
| `src/types.ts` | Core interfaces: `Channel`, `RegisteredGroup`, `NewMessage`, etc. |
| `src/image.ts` | Inbound image processing (sharp resize to 1024px, JPEG) |
| `src/audio.ts` | Inbound audio processing + Whisper transcription (optional) |
| `src/document.ts` | Inbound PDF text extraction via pdftotext |
| `src/sender-allowlist.ts` | Per-chat sender access control (trigger mode / drop mode) |
| `src/mount-security.ts` | Validates additional mounts against `~/.config/nanoclaw/mount-allowlist.json` |
| `src/nightly-consolidation.ts` | 2 AM "REM sleep" — aggregates daily messages into second-brain notes |
| `src/usage-guard.ts` | Usage tracking per group (currently disabled — see memory) |
| `src/remote-control.ts` | `claude remote-control` session management |
| `src/session-commands.ts` | Intercepts `/compact` and other session commands |
| `src/logger.ts` | Structured logging with colors and levels |
| `src/env.ts` | Safe `.env` reader (doesn't leak into process.env) |
| `src/timezone.ts` | IANA timezone validation and formatting |
| `src/group-folder.ts` | Path validation and resolution (prevents traversal) |

## Channel Interface

All channels implement `Channel` from `src/types.ts`:

```typescript
interface Channel {
  name: string;
  connect(): Promise<void>;
  sendMessage(jid: string, text: string): Promise<void>;
  isConnected(): boolean;
  ownsJid(jid: string): boolean;
  disconnect(): Promise<void>;
  setTyping?(jid: string, isTyping: boolean): Promise<void>;
  sendImage?(jid: string, filePath: string, caption?: string, threadId?: string): Promise<void>;
  sendAudio?(jid: string, filePath: string, caption?: string, threadId?: string): Promise<void>;
  sendDocument?(jid: string, filePath: string, caption?: string, threadId?: string): Promise<void>;
  syncGroups?(force: boolean): Promise<void>;
}
```

JID prefixes: `tg:` (Telegram), `gmail:` (Gmail), `wa:` (WhatsApp), `dc:` (Discord), `slack:` (Slack).

## Media Capabilities

| Direction | Type | Telegram | Gmail | WhatsApp |
|-----------|------|----------|-------|----------|
| Inbound | Image | Resize + vision (sharp) | - | Resize + vision (sharp) |
| Inbound | Audio | Whisper transcription | - | Whisper transcription |
| Inbound | Video | Transcript + 8 frames (50MB cap) | - | Transcript + 8 frames (50MB cap) |
| Inbound | PDF | pdftotext extraction | - | pdftotext extraction |
| Inbound | Sticker | Emoji placeholder | - | `[Sticker]` placeholder |
| Outbound | Image | `sendPhoto` | - | - |
| Outbound | Audio | `sendVoice` | MIME attachment | - |
| Outbound | Document | `sendDocument` | MIME attachment | - |

Container agents use MCP tools: `send_message`, `send_image`, `send_audio`, `send_document`.

External MCP servers in the container: `gmail` (email), `fli` (Google Flights search — no API key needed).

## IPC Protocol

Container writes JSON files to `/workspace/ipc/messages/` or `/workspace/ipc/tasks/`. Host polls every 1s.

**Message types** (in `messages/`): `message`, `image`, `audio`, `document`
**Task types** (in `tasks/`): `schedule_task`, `pause_task`, `resume_task`, `cancel_task`, `update_task`, `refresh_groups`, `register_group`, `start_long_task`, `checkpoint_long_task`, `complete_long_task`

Authorization: Main group can send to any JID. Other groups can only send to their own JID.

### Long-running tasks

Multi-hour work survives container exits via a plan.md file + interval-scheduled resume. See [docs/superpowers/specs/2026-04-21-long-running-tasks-design.md](docs/superpowers/specs/2026-04-21-long-running-tasks-design.md).

- Agent calls `start_long_task(goal, first_steps)` → host creates row in `long_tasks`, writes `{group}/tasks/{id}/plan.md`, schedules a 60s interval task.
- Each tick, agent reads plan.md, does one step, calls `checkpoint(task_id, progress_note, next_action)`. Host updates plan and pings user.
- `complete_long_task(task_id, result, status)` stops the loop.
- Watchdog enforces iteration cap (200), duration cap (24h), and pings user after 30 min of silent heartbeat.

## Secrets / Credentials / Proxy (OneCLI)

API keys, OAuth tokens, and auth credentials are managed by the OneCLI gateway (`http://localhost:10254`). It handles secret injection into containers at request time. No keys are ever passed directly. Run `onecli --help`.

Host-side configs (never mounted into containers):
- `~/.config/nanoclaw/mount-allowlist.json` — mount security
- `~/.config/nanoclaw/sender-allowlist.json` — sender access control
- `~/.config/nanoclaw/group-secrets/` — per-group scoped creds (`_shared.env` + `<folder>.env`); for groups with `containerConfig.scopedSecrets: true`, replaces host-wide AWS/GH/image-key env injection AND suppresses the host `~/.aws` / `~/.gmail-mcp` / `~/.google-service-account` directory mounts (OneCLI Anthropic auth unaffected)
- `~/.gmail-mcp/` — Gmail OAuth credentials

## Skills

Four types. See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

- **Feature skills** — merge `skill/*` branches (e.g. `/add-telegram`, `/add-slack`)
- **Utility skills** — ship code files alongside SKILL.md (e.g. `/claw`)
- **Operational skills** — instruction-only, on `main` (e.g. `/setup`, `/debug`)
- **Container skills** — loaded inside agent at runtime (`container/skills/`)

Key skills: `/setup`, `/customize`, `/debug`, `/update-nanoclaw`, `/init-onecli`

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before creating PRs or adding skills. It covers accepted change types, skill guidelines, SKILL.md format, and the pre-submission checklist.

## Development

```bash
npm run dev          # Run with hot reload (tsx watch)
npm run build        # Compile TypeScript
npm test             # Run vitest
./container/build.sh # Rebuild agent container image
```

Service management (Linux/systemd):
```bash
systemctl --user start nanoclaw
systemctl --user stop nanoclaw
systemctl --user restart nanoclaw
```

## IMPORTANT: Always Restart After Changes

After ANY of these changes, you MUST `npm run build && systemctl --user restart nanoclaw`:
- Editing source files in `src/`
- Registering or modifying groups in the database
- Changing sender-allowlist or mount-allowlist configs
- Modifying `.env`
- Changing group CLAUDE.md files (picked up on next container spawn, but restart ensures clean state)

After changes ONLY inside `container/agent-runner/` or `container/skills/`, you MUST also rebuild the container: `./container/build.sh`

Do this automatically — never ask the user to restart.

## Container Build Cache

BuildKit caches aggressively. `--no-cache` alone doesn't invalidate COPY steps. To force clean rebuild: prune the builder, then re-run `./container/build.sh`.

## Dependencies

**Runtime:** better-sqlite3, grammy (Telegram), googleapis + google-auth-library (Gmail), sharp (images), cron-parser, @onecli-sh/sdk
**Container:** @anthropic-ai/claude-agent-sdk, @modelcontextprotocol/sdk, zod, cron-parser
**Dev:** TypeScript, vitest, eslint, prettier, tsx, husky

## Test Files

17 test files in `src/` covering: db, migrations, channels (telegram, gmail, registry), routing, formatting, timezone, IPC auth, container runner/runtime, group queue/folder, task scheduler, sender allowlist, remote control, session commands. Run with `npm test`.
