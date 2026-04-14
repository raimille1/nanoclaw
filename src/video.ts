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
      found.add(match[0].replace(/[.,)\]>]+$/, ''));
    }
  }
  return Array.from(found);
}
