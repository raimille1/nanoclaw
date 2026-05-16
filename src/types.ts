export interface AdditionalMount {
  hostPath: string; // Absolute path on host (supports ~ for home)
  containerPath?: string; // Optional — defaults to basename of hostPath. Mounted at /workspace/extra/{value}
  readonly?: boolean; // Default: true for safety
}

/**
 * Mount Allowlist - Security configuration for additional mounts
 * This file should be stored at ~/.config/nanoclaw/mount-allowlist.json
 * and is NOT mounted into any container, making it tamper-proof from agents.
 */
export interface MountAllowlist {
  // Directories that can be mounted into containers
  allowedRoots: AllowedRoot[];
  // Glob patterns for paths that should never be mounted (e.g., ".ssh", ".gnupg")
  blockedPatterns: string[];
  // If true, non-main groups can only mount read-only regardless of config
  nonMainReadOnly: boolean;
}

export interface AllowedRoot {
  // Absolute path or ~ for home (e.g., "~/projects", "/var/repos")
  path: string;
  // Whether read-write mounts are allowed under this root
  allowReadWrite: boolean;
  // Optional description for documentation
  description?: string;
}

export interface ContainerConfig {
  additionalMounts?: AdditionalMount[];
  timeout?: number; // Default: 300000 (5 minutes)
  dockerAccess?: boolean; // Mount Docker socket for Docker-in-Docker capability. Grants root-equivalent host access — opt in only for trusted groups.
  model?: string; // Claude model to use (e.g. 'claude-opus-4-7', 'claude-sonnet-4-6')
  // When true: drop the /workspace/global mount and all host credential mounts/env
  // (Gmail, AWS, Google service account, FAL/OPENAI/REPLICATE/GITHUB host tokens).
  // Combine with a OneCLI agent in `selective` mode for end-to-end isolation.
  isolated?: boolean;
  // When true: skip the OneCLI proxy entirely for this group. The container
  // talks directly to api.anthropic.com using a Claude Code OAuth credentials
  // file at data/sessions/{folder}/.claude/.credentials.json (already mounted
  // read-write at /home/node/.claude/). Token refresh happens in-container and
  // writes back to the host. Use to bind a group to a specific Claude Code
  // subscription instead of the proxy-injected default key.
  useSubscriptionAuth?: boolean;
  // When true: skip the legacy host-wide credential injection (AWS_*,
  // GITHUB_TOKEN, FAL_KEY, OPENAI_API_KEY, REPLICATE_API_TOKEN) for this
  // group and instead inject ONLY the merged per-group scoped secrets
  // (~/.config/nanoclaw/group-secrets/_shared.env then <folder>.env).
  // OneCLI (Anthropic auth) is unaffected. Used for isolated coding
  // channels that must not share cloud accounts.
  scopedSecrets?: boolean;
}

export interface RegisteredGroup {
  name: string;
  folder: string;
  trigger: string;
  added_at: string;
  containerConfig?: ContainerConfig;
  requiresTrigger?: boolean; // Default: true for groups, false for solo chats
  isMain?: boolean; // True for the main control group (no trigger, elevated privileges)
}

export interface NewMessage {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  is_from_me?: boolean;
  is_bot_message?: boolean;
  thread_id?: string;
  reply_to_message_id?: string;
  reply_to_message_content?: string;
  reply_to_sender_name?: string;
}

export interface ScheduledTask {
  id: string;
  group_folder: string;
  chat_jid: string;
  prompt: string;
  script?: string | null;
  schedule_type: 'cron' | 'interval' | 'once';
  schedule_value: string;
  context_mode: 'group' | 'isolated';
  next_run: string | null;
  last_run: string | null;
  last_result: string | null;
  status: 'active' | 'paused' | 'completed';
  created_at: string;
}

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

export interface TaskRunLog {
  task_id: string;
  run_at: string;
  duration_ms: number;
  status: 'success' | 'error';
  result: string | null;
  error: string | null;
}

// --- Channel abstraction ---

export interface Channel {
  name: string;
  connect(): Promise<void>;
  sendMessage(jid: string, text: string): Promise<void>;
  isConnected(): boolean;
  ownsJid(jid: string): boolean;
  disconnect(): Promise<void>;
  // Optional: typing indicator. Channels that support it implement it.
  setTyping?(jid: string, isTyping: boolean): Promise<void>;
  // Optional: send an image file back to the user. filePath is an absolute path on the host.
  sendImage?(
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ): Promise<void>;
  // Optional: send an audio file (voice note) back to the user. filePath is an absolute path on the host.
  sendAudio?(
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ): Promise<void>;
  // Optional: send a document file back to the user. filePath is an absolute path on the host.
  sendDocument?(
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ): Promise<void>;
  // Optional: sync group/chat names from the platform.
  syncGroups?(force: boolean): Promise<void>;
}

// Callback type that channels use to deliver inbound messages
export type OnInboundMessage = (chatJid: string, message: NewMessage) => void;

// Callback for chat metadata discovery.
// name is optional — channels that deliver names inline (Telegram) pass it here;
// channels that sync names separately (via syncGroups) omit it.
export type OnChatMetadata = (
  chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
) => void;
