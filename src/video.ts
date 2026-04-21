import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { logger } from './logger.js';
import { processAudio } from './audio.js';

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
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 15_000 },
    )
      .toString()
      .trim();
    const n = parseFloat(out);
    return Number.isFinite(n) ? n : null;
  } catch (err) {
    logger.warn({ filePath, err }, 'ffprobe failed');
    return null;
  }
}

const FRAME_COUNT = 8;

function extractAudio(videoPath: string, outPath: string): boolean {
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-i',
        videoPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        '32k',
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
          '-ss',
          ts.toFixed(2),
          '-i',
          videoPath,
          '-frames:v',
          '1',
          '-vf',
          'scale=1024:-1',
          '-q:v',
          '3',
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

function saveVideo(
  buffer: Buffer,
  groupDir: string,
  ext: string,
): { filePath: string; videoId: string; relativePath: string } {
  const videoDir = path.join(groupDir, 'videos');
  fs.mkdirSync(videoDir, { recursive: true });
  const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || 'mp4';
  const videoId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const filename = `${videoId}.${safeExt}`;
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
    try {
      fs.unlinkSync(filePath);
    } catch {
      /* ignore */
    }
    return {
      content: `[Video: too large — max 50MB/10min]${trailingCaption}`,
      relativePath: '',
    };
  }

  // Transcript
  let transcriptLine = '[Transcript: unavailable]';

  let effectiveDuration = duration ?? 0;
  if (duration === null) {
    logger.warn(
      { filePath },
      'ffprobe unavailable — frames will cluster at start',
    );
    effectiveDuration = 0;
    transcriptLine = '[Transcript: unavailable — could not read duration]';
  }

  const audioPath = path.join(path.dirname(filePath), `${videoId}.mp3`);
  try {
    if (extractAudio(filePath, audioPath)) {
      const audioBuffer = fs.readFileSync(audioPath);
      const audioResult = await processAudio(audioBuffer, groupDir, 'mp3');
      if (audioResult) {
        if (audioResult.content.startsWith('[Voice: ')) {
          const transcript = audioResult.content.slice('[Voice: '.length, -1);
          transcriptLine = `[Transcript: ${transcript}]`;
        }
        try {
          const savedPath = path.join(groupDir, audioResult.relativePath);
          if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    try {
      if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
    } catch {
      /* ignore */
    }
  }

  // Frames
  const framesDir = path.join(groupDir, 'videos', 'frames', videoId);
  const framePaths = extractFrames(filePath, effectiveDuration, framesDir);

  const lines: string[] = [
    `[Video: ${relativePath}]${trailingCaption}`.trimEnd(),
    transcriptLine,
  ];
  for (const p of framePaths) {
    lines.push(`[Image: videos/frames/${videoId}/${path.basename(p)}]`);
  }

  return {
    content: lines.join('\n'),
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
