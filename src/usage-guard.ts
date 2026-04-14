/**
 * Usage guard: warns when Claude Pro is in extra-usage (billing) mode.
 *
 * Detection: scans container stderr for "extra usage" messages printed by the
 * Claude CLI. State is stored in memory and cleared when the reset time passes
 * (or after a conservative 5-hour fallback window).
 *
 * When extra mode is detected the user is sent a confirmation prompt and
 * can reply "yes" to approve the run, or "no" to cancel.
 */

// ─── Extra-usage state ────────────────────────────────────────────────────────

/** Patterns emitted by the Claude CLI when extra usage is active. */
const EXTRA_USAGE_PATTERNS = [
  // "You're now using extra usage · Your session limit resets 8pm (UTC)"
  /now using extra usage/i,
  // "Now using extra usage"
  /extra usage/i,
];

/**
 * Parse the reset time from a Claude CLI extra-usage message.
 * Known format: "resets 8pm (UTC)" or "resets 8:30pm (UTC)"
 * Also handles: "resets at HH:MM", "resets in Xh Ym"
 */
function parseResetInfo(
  line: string,
): { label: string; resetAt: Date | null } | null {
  // "resets 8pm (UTC)" or "resets 8:30pm (UTC)" — the actual CLI format
  const directMatch = line.match(
    /resets\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm))\s*(?:\(([^)]+)\))?/i,
  );
  if (directMatch) {
    const timeStr = directMatch[1].trim();
    const tz = directMatch[2]?.trim() ?? 'UTC';
    const label = `resets ${timeStr} (${tz})`;
    // Parse as UTC time today (or tomorrow if in the past)
    const today = new Date();
    const dateStr = `${today.toDateString()} ${timeStr} UTC`;
    let resetAt = new Date(dateStr);
    if (!isNaN(resetAt.getTime()) && resetAt.getTime() < Date.now()) {
      // Already passed today — must be tomorrow
      resetAt = new Date(resetAt.getTime() + 24 * 3600 * 1000);
    }
    return { label, resetAt: isNaN(resetAt.getTime()) ? null : resetAt };
  }

  // "resets at HH:MM" or "resets at H:MM AM/PM"
  const atMatch = line.match(/resets?\s+at\s+([\d:]+\s*(?:am|pm)?)/i);
  if (atMatch) {
    const timeStr = atMatch[1].trim();
    const label = `resets at ${timeStr}`;
    const today = new Date();
    const parsed = new Date(`${today.toDateString()} ${timeStr}`);
    return { label, resetAt: isNaN(parsed.getTime()) ? null : parsed };
  }

  // "resets in Xh Ym"
  const inMatch = line.match(/resets?\s+in\s+([\dh\s]+(?:m(?:in)?)?)/i);
  if (inMatch) {
    const raw = inMatch[1].trim();
    const label = `resets in ${raw}`;
    const hours = parseInt(raw.match(/(\d+)\s*h/i)?.[1] ?? '0');
    const mins = parseInt(raw.match(/(\d+)\s*m/i)?.[1] ?? '0');
    const ms = (hours * 3600 + mins * 60) * 1000;
    const resetAt = ms > 0 ? new Date(Date.now() + ms) : null;
    return { label, resetAt };
  }

  return null;
}

interface ExtraUsageState {
  /** Raw message fragment from the CLI, for display. */
  message: string;
  /** Human-readable reset label, e.g. "resets at 5:00 PM". */
  resetLabel: string | null;
  /** Absolute time when extra mode ends. Null = use fallback. */
  resetAt: Date | null;
  /** When we first detected it (for fallback expiry). */
  detectedAt: number;
}

// 5-hour conservative fallback if we can't parse a reset time
const FALLBACK_EXTRA_WINDOW_MS = 5 * 60 * 60 * 1000;

let extraUsageState: ExtraUsageState | null = null;

function isExtraUsageStateExpired(): boolean {
  if (!extraUsageState) return true;
  if (extraUsageState.resetAt) {
    return Date.now() >= extraUsageState.resetAt.getTime();
  }
  // Fallback: assume 5-hour window
  return Date.now() >= extraUsageState.detectedAt + FALLBACK_EXTRA_WINDOW_MS;
}

/**
 * Called by the container runner with the accumulated stderr of a completed
 * run. Detects extra-usage messages and updates module state.
 *
 * Looks for any line matching EXTRA_USAGE_PATTERNS, then scans that line
 * AND its neighbours for a reset time. This is flexible: if Claude CLI
 * changes wording or splits info across lines, we still catch it.
 */
export function reportExtraUsageFromStderr(stderr: string): void {
  if (!stderr) return;

  const lines = stderr.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!EXTRA_USAGE_PATTERNS.some((p) => p.test(line))) continue;

    // Found an extra-usage line — search this line and nearby lines for reset info
    const window = lines.slice(Math.max(0, i - 1), i + 3).join(' ');
    const resetInfo = parseResetInfo(window);

    extraUsageState = {
      message: line.trim(),
      resetLabel: resetInfo?.label ?? null,
      resetAt: resetInfo?.resetAt ?? null,
      detectedAt: Date.now(),
    };
    return;
  }

  // No extra-usage message found — clear expired state so we return to allowed mode
  if (extraUsageState && isExtraUsageStateExpired()) {
    extraUsageState = null;
  }
}

// ─── Usage guard API (consumed by index.ts) ───────────────────────────────────

// Confirmation expires after 10 minutes
const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

interface PendingConfirmation {
  prompt: string;
  imageAttachments: Array<{ relativePath: string; mediaType: string }>;
  expiresAt: number;
}

const pending = new Map<string, PendingConfirmation>();

// Parked: extra-usage detection doesn't work reliably yet.
// The CLI suppresses rate-limit warnings in --print mode, and the Agent SDK
// doesn't surface them. Revisit if needed — credentials file does reflect
// subscription tier changes (rateLimitTier field).
export function isUsageGuardEnabled(): boolean {
  return false;
}

export interface BudgetStatus {
  allowed: boolean;
  inExtraMode: boolean;
  resetLabel: string | null;
  resetAt: Date | null;
}

export function getBudgetStatus(): BudgetStatus {
  if (extraUsageState && !isExtraUsageStateExpired()) {
    return {
      allowed: false,
      inExtraMode: true,
      resetLabel: extraUsageState.resetLabel,
      resetAt: extraUsageState.resetAt,
    };
  }
  return { allowed: true, inExtraMode: false, resetLabel: null, resetAt: null };
}

/** Store a pending confirmation for a chat that is in extra-usage mode. */
export function setPendingConfirmation(
  chatJid: string,
  prompt: string,
  imageAttachments: Array<{ relativePath: string; mediaType: string }>,
): void {
  pending.set(chatJid, {
    prompt,
    imageAttachments,
    expiresAt: Date.now() + CONFIRMATION_TTL_MS,
  });
}

/** Retrieve and clear a pending confirmation if it hasn't expired. */
export function consumePendingConfirmation(
  chatJid: string,
): PendingConfirmation | undefined {
  const entry = pending.get(chatJid);
  if (!entry) return undefined;
  pending.delete(chatJid);
  if (Date.now() > entry.expiresAt) return undefined;
  return entry;
}

export function hasPendingConfirmation(chatJid: string): boolean {
  const entry = pending.get(chatJid);
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    pending.delete(chatJid);
    return false;
  }
  return true;
}

export function clearPendingConfirmation(chatJid: string): void {
  pending.delete(chatJid);
}

/** Returns true if the message text is an affirmative confirmation reply. */
export function isConfirmation(content: string): boolean {
  const t = content.trim().toLowerCase();
  return ['yes', 'y', 'proceed', 'confirm', 'ok', 'go ahead', 'go'].includes(t);
}

/** Returns true if the message text is a cancellation reply. */
export function isCancellation(content: string): boolean {
  const t = content.trim().toLowerCase();
  return ['no', 'n', 'cancel', 'stop', 'abort', 'nope'].includes(t);
}

export function formatExtraModeWarning(status: BudgetStatus): string {
  const resetPart = status.resetLabel ? ` (${status.resetLabel})` : '';
  return (
    `⚠️ Claude is in extra-usage mode${resetPart} — this run will be billed beyond your Pro plan.\n` +
    `Reply "yes" to proceed anyway, or "no" to cancel.`
  );
}

/** No-op: token tracking removed in favour of stderr-based detection. */
export function trackUsage(
  _groupFolder: string,
  _chatJid: string,
  _tokenUsage: { inputTokens: number; outputTokens: number } | undefined,
): void {
  // Token counting no longer used for budget enforcement.
}
