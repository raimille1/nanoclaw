import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';
import { readEnvFile } from './env.js';

export interface ProcessedAudio {
  content: string;
  relativePath: string;
}

/**
 * Transcribe audio using OpenAI Whisper API.
 * Returns the transcript text, or null if transcription is unavailable.
 */
async function transcribeWithWhisper(
  filePath: string,
  apiKey: string,
): Promise<string | null> {
  try {
    const fileBuffer = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);

    // Build multipart/form-data manually to avoid extra dependencies
    const boundary = `----NanoClawBoundary${Date.now()}`;
    const parts: Buffer[] = [];

    // model field
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`,
      ),
    );

    // file field
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
    );
    parts.push(fileBuffer);
    parts.push(Buffer.from('\r\n'));

    // closing boundary
    parts.push(Buffer.from(`--${boundary}--\r\n`));

    const body = Buffer.concat(parts);

    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });

    if (!res.ok) {
      const errText = await res.text();
      logger.warn(
        { status: res.status, body: errText },
        'Whisper API request failed',
      );
      return null;
    }

    const data = (await res.json()) as { text?: string };
    return data.text?.trim() || null;
  } catch (err) {
    logger.warn({ err }, 'Whisper transcription failed');
    return null;
  }
}

/**
 * Process an audio/voice message: save the file and transcribe it.
 * Works for any channel — just pass the raw audio buffer.
 *
 * Returns a content string like `[Voice: transcript text]` or
 * `[Voice message — saved at attachments/...]` if transcription is unavailable.
 */
export async function processAudio(
  buffer: Buffer,
  groupDir: string,
  ext = 'ogg',
): Promise<ProcessedAudio | null> {
  if (!buffer || buffer.length === 0) return null;

  // Save the raw audio file
  const attachDir = path.join(groupDir, 'attachments');
  fs.mkdirSync(attachDir, { recursive: true });

  const filename = `voice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
  const filePath = path.join(attachDir, filename);
  fs.writeFileSync(filePath, buffer);

  const relativePath = `attachments/${filename}`;

  // Try to transcribe
  const envVars = readEnvFile(['OPENAI_API_KEY']);
  const apiKey = process.env.OPENAI_API_KEY || envVars.OPENAI_API_KEY || '';

  if (!apiKey) {
    logger.debug('No OPENAI_API_KEY — skipping voice transcription');
    return {
      content: `[Voice message — saved at ${relativePath}]`,
      relativePath,
    };
  }

  const transcript = await transcribeWithWhisper(filePath, apiKey);

  if (transcript) {
    return {
      content: `[Voice: ${transcript}]`,
      relativePath,
    };
  }

  return {
    content: `[Voice message — saved at ${relativePath}]`,
    relativePath,
  };
}
