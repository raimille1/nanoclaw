# container/ — Agent Container

Everything that runs inside the Docker container when an agent processes a message or task.

## Build

```bash
./container/build.sh          # Build nanoclaw-agent:latest
docker builder prune && ./container/build.sh  # Force clean rebuild (COPY cache issue)
```

**Base image:** node:22-slim (Debian). Installs: chromium, docker.io, fonts, ffmpeg, imagemagick, jq, poppler-utils, python3, AWS CLI v2, yt-dlp, agent-browser, claude-code.

**Entry point:** `entrypoint.sh` reads JSON from stdin, compiles agent-runner TypeScript, runs it.

## Agent Runner (`agent-runner/`)

The process that runs inside the container. Receives a `ContainerInput` JSON on stdin, invokes Claude Agent SDK, and streams results back.

### agent-runner/src/index.ts
- Reads `ContainerInput`: `{ prompt, sessionId, groupFolder, chatJid, isMain, assistantName, script?, imageAttachments? }`
- Calls Claude Agent SDK `query()` with the prompt and optional image attachments (as base64 content blocks)
- Streams output wrapped in `---NANOCLAW_OUTPUT_START---` / `---NANOCLAW_OUTPUT_END---` markers
- Returns `ContainerOutput`: `{ status, result, newSessionId, error, tokenUsage }`
- Polls `/workspace/ipc/input/` for additional messages piped during execution
- Closes on `_close` sentinel file

### agent-runner/src/ipc-mcp-stdio.ts
Standalone MCP server that the Claude agent inside the container uses as a tool provider. Runs as a stdio transport.

**Context from env vars:** `NANOCLAW_CHAT_JID`, `NANOCLAW_GROUP_FOLDER`, `NANOCLAW_IS_MAIN`

**Available MCP tools:**

| Tool | IPC Type | Description |
|------|----------|-------------|
| `send_message` | `message` | Send text immediately while still running |
| `send_image` | `image` | Send image file (relative to /workspace/group/) |
| `send_audio` | `audio` | Send audio/voice file (ogg, mp3, wav, m4a, opus) |
| `send_document` | `document` | Send document file (PDF, spreadsheet, any type) |
| `schedule_task` | `schedule_task` | Create cron/interval/once scheduled task |
| `list_tasks` | (reads file) | List scheduled tasks from current_tasks.json |
| `pause_task` | `pause_task` | Pause a scheduled task |
| `resume_task` | `resume_task` | Resume a paused task |
| `cancel_task` | `cancel_task` | Delete a scheduled task |
| `update_task` | `update_task` | Modify task prompt/schedule |
| `register_group` | `register_group` | Register new chat (main only) |
| `watch_video` | (returns inline) | Download a video URL via yt-dlp, extract transcript + 8 frames, return paths for the agent to Read. Caps at 50 MB / 10 min. Caches per URL hash at `/workspace/videos/cache/{id}/`. |
| `start_long_task` | `start_long_task` | Begin multi-hour work that auto-resumes across context exhaustion. |
| `checkpoint` | `checkpoint_long_task` | Record progress and hand control back to scheduler. |
| `complete_long_task` | `complete_long_task` | Mark long task done/failed; stops the resume loop. |

All tools write JSON to `/workspace/ipc/messages/` or `/workspace/ipc/tasks/`. Host polls these directories.

### Dependencies
- `@anthropic-ai/claude-agent-sdk` ^0.2.76
- `@modelcontextprotocol/sdk` ^1.12.1
- `zod` ^4.0.0
- `cron-parser` ^5.0.0

## Container Workspace Layout

```
/workspace/
  group/           — Group's persistent workspace (read-write)
    second-brain/  — Structured memory (Obsidian-style)
    attachments/   — Downloaded media
    conversations/ — Chat history
    logs/          — Agent logs
  project/         — NanoClaw project root (read-only)
  global/          — Global CLAUDE.md (read-only)
  extra/           — Additional mounts from containerConfig
  ipc/
    messages/      — Outbound: agent writes JSON, host reads
    tasks/         — Outbound: task management IPC
    input/         — Inbound: host writes, agent reads (piping)
    available_groups.json  — Group list snapshot
    current_tasks.json     — Task list snapshot
```

## Skills (`skills/`)

Container skills are loaded into the agent's environment at runtime.

| Skill | Purpose |
|-------|---------|
| `agent-browser/` | Web browser automation (open, click, fill, screenshot, PDF) |
| `capabilities/` | System capabilities report (main only) |
| `status/` | Quick health check (main only) |
| `slack-formatting/` | Slack mrkdwn formatting reference |
| `nanobanana/` | Custom skill |
| `test-environment/` | Ephemeral EC2 instances for heavy workloads |

## External MCP Servers

| Server | Command | Purpose |
|--------|---------|---------|
| `gmail` | `npx -y @gongrzhe/server-gmail-autoauth-mcp` | Gmail read/send via OAuth |
| `fli` | `fli-mcp` | Google Flights search (no API key needed) |

Tools are namespaced as `mcp__<server>__<tool>` (e.g., `mcp__fli__search_flights`).

## Adding a New MCP Tool

1. Add `server.tool()` call in `agent-runner/src/ipc-mcp-stdio.ts`
2. Use `writeIpcFile(MESSAGES_DIR, data)` for message-type tools or `writeIpcFile(TASKS_DIR, data)` for task-type tools
3. Set appropriate `type` field in the JSON data
4. Add corresponding handler in host-side `src/ipc.ts`
5. Rebuild container: `./container/build.sh`

**Compute-only tools** (like `watch_video`) run work entirely inside the container and return results in the MCP response directly, without writing an IPC file. Use this pattern when the tool's side effects don't need to be visible to the host. The host-side `src/ipc.ts` gets no new handler — the container's Whisper/ffmpeg/yt-dlp calls stay sandboxed.
