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

function saveVideo(
  buffer: Buffer,
  groupDir: string,
  ext: string,
): { filePath: string; _videoId: string; relativePath: string } {
  const videoDir = path.join(groupDir, 'videos');
  fs.mkdirSync(videoDir, { recursive: true });
  const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || 'mp4';
  const _videoId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const filename = `${_videoId}.${safeExt}`;
  const filePath = path.join(videoDir, filename);
  fs.writeFileSync(filePath, buffer);
  return { filePath, _videoId, relativePath: `videos/${filename}` };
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

  const { filePath, relativePath } = saveVideo(buffer, groupDir, ext);

  const duration = probeDuration(filePath);
  if (duration !== null && duration > MAX_DURATION_SEC) {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    return {
      content: `[Video: too large — max 50MB/10min]${trailingCaption}`,
      relativePath: '',
    };
  }

  // Full audio + frame pipeline is added in Task 3.
  return {
    content: `[Video: ${relativePath}]${trailingCaption}`.trimEnd(),
    relativePath,
  };
}

export function extractVideoLinks(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  for (const pattern of VIDEO_URL_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      found.add(match[0].replace(/[.,)\]>]+$/, ''));
    }
  }
  return Array.from(found);
}
