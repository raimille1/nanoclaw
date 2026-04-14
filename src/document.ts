import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';

export interface ProcessedDocument {
  content: string;
  relativePath: string;
}

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.csv',
  '.json',
  '.xml',
  '.yaml',
  '.yml',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.ts',
  '.py',
  '.rb',
  '.go',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.rs',
  '.sh',
  '.bat',
  '.ps1',
  '.log',
  '.ini',
  '.conf',
  '.cfg',
  '.toml',
  '.env',
  '.sql',
]);

/**
 * Check if a filename has a known text-based extension.
 */
export function isTextFile(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

/**
 * Save a document buffer to the group attachments dir.
 * Returns the file path and relative path.
 */
function saveAttachment(
  buffer: Buffer,
  filename: string,
  groupDir: string,
): { filePath: string; relativePath: string } {
  const attachDir = path.join(groupDir, 'attachments');
  fs.mkdirSync(attachDir, { recursive: true });

  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const savedName = `${Date.now()}-${safeName}`;
  const filePath = path.join(attachDir, savedName);
  fs.writeFileSync(filePath, buffer);

  return { filePath, relativePath: `attachments/${savedName}` };
}

/**
 * Process a text file: save and read contents directly.
 */
export async function processTextFile(
  buffer: Buffer,
  filename: string,
  groupDir: string,
): Promise<ProcessedDocument | null> {
  if (!buffer || buffer.length === 0) return null;

  const { relativePath } = saveAttachment(buffer, filename, groupDir);

  const text = buffer.toString('utf-8').trim();
  if (text.length === 0) {
    return {
      content: `[File: ${filename} — empty file, saved at ${relativePath}]`,
      relativePath,
    };
  }

  const maxChars = 50_000;
  const truncated =
    text.length > maxChars
      ? text.slice(0, maxChars) +
        `\n\n[... truncated, ${text.length - maxChars} chars omitted. Full file at ${relativePath}]`
      : text;

  const ext = path.extname(filename).toLowerCase().replace('.', '');
  const label = ext.toUpperCase() || 'File';

  return {
    content: `[${label}: ${filename}]\n${truncated}`,
    relativePath,
  };
}

/**
 * Process a PDF document: save the raw file and extract text via pdftotext.
 * Returns a content string with extracted text and a reference to the saved file.
 */
export async function processDocument(
  buffer: Buffer,
  filename: string,
  groupDir: string,
): Promise<ProcessedDocument | null> {
  if (!buffer || buffer.length === 0) return null;

  const { filePath, relativePath } = saveAttachment(buffer, filename, groupDir);

  // Extract text using pdftotext
  try {
    const text = execFileSync('pdftotext', [filePath, '-'], {
      timeout: 30_000,
      maxBuffer: 5 * 1024 * 1024,
    })
      .toString()
      .trim();

    if (text.length > 0) {
      // Truncate very long PDFs to avoid flooding context
      const maxChars = 50_000;
      const truncated =
        text.length > maxChars
          ? text.slice(0, maxChars) +
            `\n\n[... truncated, ${text.length - maxChars} chars omitted. Full PDF at ${relativePath}]`
          : text;

      return {
        content: `[PDF: ${filename}]\n${truncated}`,
        relativePath,
      };
    }
  } catch (err) {
    logger.warn({ filename, err }, 'pdftotext extraction failed');
  }

  // Fallback: file saved but no text extracted (scanned PDF, etc.)
  return {
    content: `[PDF: ${filename} — saved at ${relativePath}, text extraction failed (may be a scanned document)]`,
    relativePath,
  };
}
