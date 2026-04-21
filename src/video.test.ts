import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { extractVideoLinks, processVideo } from './video.js';
import * as child_process from 'child_process';
import fsModule from 'fs';
import path from 'path';
import os from 'os';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

describe('extractVideoLinks', () => {
  it('finds YouTube watch URLs', () => {
    const text =
      'check this ad https://www.youtube.com/watch?v=dQw4w9WgXcQ cool right?';
    expect(extractVideoLinks(text)).toEqual([
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
  });

  it('finds youtu.be short URLs', () => {
    expect(extractVideoLinks('see https://youtu.be/abc123')).toEqual([
      'https://youtu.be/abc123',
    ]);
  });

  it('finds vimeo, tiktok, instagram reel URLs', () => {
    const text =
      'a https://vimeo.com/12345 b https://www.tiktok.com/@x/video/987 c https://www.instagram.com/reel/CxYz/';
    expect(extractVideoLinks(text)).toEqual([
      'https://vimeo.com/12345',
      'https://www.tiktok.com/@x/video/987',
      'https://www.instagram.com/reel/CxYz/',
    ]);
  });

  it('finds direct video file URLs', () => {
    expect(
      extractVideoLinks(
        'file https://cdn.example.com/ad.mp4 and https://x.org/clip.webm',
      ),
    ).toEqual(['https://cdn.example.com/ad.mp4', 'https://x.org/clip.webm']);
  });

  it('returns empty array when no video URLs present', () => {
    expect(extractVideoLinks('hello world https://example.com/page')).toEqual(
      [],
    );
  });

  it('deduplicates repeated URLs', () => {
    const text = 'https://youtu.be/x and again https://youtu.be/x';
    expect(extractVideoLinks(text)).toEqual(['https://youtu.be/x']);
  });

  it('returns empty array for empty or null-ish input', () => {
    expect(extractVideoLinks('')).toEqual([]);
  });

  it('strips trailing punctuation from URLs', () => {
    expect(extractVideoLinks('Watch https://youtu.be/abc123.')).toEqual([
      'https://youtu.be/abc123',
    ]);
    expect(extractVideoLinks('See https://youtu.be/abc123, cool')).toEqual([
      'https://youtu.be/abc123',
    ]);
  });
});

describe('processVideo — size/duration guardrails', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fsModule.mkdtempSync(path.join(os.tmpdir(), 'video-test-'));
  });

  afterEach(() => {
    fsModule.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('returns oversize placeholder when buffer > 50MB', async () => {
    const big = Buffer.alloc(51 * 1024 * 1024);
    const result = await processVideo(big, tmpDir, '');
    expect(result?.content).toContain('[Video: too large');
    expect(result?.content).toContain('max 50MB/10min');
  });

  it('returns oversize placeholder when duration > 600s', async () => {
    const small = Buffer.from('fake mp4 bytes');
    // Mock ffprobe to return 700 seconds
    vi.spyOn(child_process, 'execFileSync').mockImplementation(((cmd: any) => {
      if (cmd === 'ffprobe') return Buffer.from('700.0\n');
      return Buffer.from('');
    }) as any);
    const result = await processVideo(small, tmpDir, '');
    expect(result?.content).toContain('[Video: too large');
  });

  it('returns null on empty buffer', async () => {
    const result = await processVideo(Buffer.alloc(0), tmpDir, '');
    expect(result).toBeNull();
  });

  it('appends caption when provided on oversize reject', async () => {
    const big = Buffer.alloc(51 * 1024 * 1024);
    const result = await processVideo(big, tmpDir, 'my ad');
    expect(result?.content).toContain('my ad');
  });

  it('deletes video file after duration reject', async () => {
    const small = Buffer.from('fake mp4 bytes');
    vi.spyOn(child_process, 'execFileSync').mockImplementation(((cmd: any) => {
      if (cmd === 'ffprobe') return Buffer.from('700.0\n');
      return Buffer.from('');
    }) as any);
    await processVideo(small, tmpDir, '');
    // videos dir exists but should have no files
    const videoDir = path.join(tmpDir, 'videos');
    const files = fsModule
      .readdirSync(videoDir)
      .filter((f) => !f.startsWith('.'));
    expect(files.length).toBe(0);
  });

  it('rejects dangerous ext values', async () => {
    const small = Buffer.from('fake');
    vi.spyOn(child_process, 'execFileSync').mockImplementation(((cmd: any) => {
      if (cmd === 'ffprobe') return Buffer.from('10.0\n');
      return Buffer.from('');
    }) as any);
    const result = await processVideo(small, tmpDir, '', '../../../etc/evil');
    // Saved file must stay inside videos/
    const videoDir = path.join(tmpDir, 'videos');
    const entries = fsModule.readdirSync(videoDir, { withFileTypes: true });
    const files = entries.filter((e) => e.isFile()).map((e) => e.name);
    expect(files.length).toBe(1);
    expect(files[0]).not.toContain('..');
    expect(files[0]).not.toContain('/');
    // relativePath in result must also stay inside videos/
    expect(result!.relativePath.startsWith('videos/')).toBe(true);
    expect(result!.relativePath).not.toContain('..');
  });
});

describe('processVideo — full pipeline', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fsModule.mkdtempSync(path.join(os.tmpdir(), 'video-test-'));
  });

  afterEach(() => {
    fsModule.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('returns [Video] + 8 [Image: ...] frame references on success', async () => {
    const buffer = Buffer.from('fake video');
    vi.mocked(child_process.execFileSync).mockImplementation(((
      cmd: any,
      args: any,
    ) => {
      if (cmd === 'ffprobe') return Buffer.from('30.0\n');
      if (cmd === 'ffmpeg') {
        const argList = args as string[];
        const out = argList.find(
          (a) => a.endsWith('.jpg') || a.endsWith('.mp3'),
        );
        if (out) fsModule.writeFileSync(out, Buffer.from('fake'));
        return Buffer.from('');
      }
      return Buffer.from('');
    }) as any);

    delete process.env.OPENAI_API_KEY;

    const result = await processVideo(buffer, tmpDir, 'ad clip');
    expect(result).not.toBeNull();
    expect(result!.content).toContain('[Video: videos/');
    expect(result!.content).toContain('ad clip');
    expect(result!.content).toContain('[Transcript: unavailable]');
    const frameMatches = result!.content.match(
      /\[Image: videos\/frames\/[^\]]+\]/g,
    );
    expect(frameMatches?.length).toBe(8);
  });

  it('marks transcript when ffprobe fails', async () => {
    const buffer = Buffer.from('fake video');
    vi.mocked(child_process.execFileSync).mockImplementation(((
      cmd: any,
      args: any,
    ) => {
      if (cmd === 'ffprobe') throw new Error('ffprobe missing');
      if (cmd === 'ffmpeg') {
        const argList = args as string[];
        const out = argList.find(
          (a) => a.endsWith('.jpg') || a.endsWith('.mp3'),
        );
        if (out) fsModule.writeFileSync(out, Buffer.from('fake'));
        return Buffer.from('');
      }
      return Buffer.from('');
    }) as any);
    delete process.env.OPENAI_API_KEY;

    const result = await processVideo(buffer, tmpDir, '');
    expect(result!.content).toContain(
      '[Transcript: unavailable — could not read duration]',
    );
  });

  it('falls back to frames-only when audio extraction fails', async () => {
    const buffer = Buffer.from('fake video');
    vi.mocked(child_process.execFileSync).mockImplementation(((
      cmd: any,
      args: any,
    ) => {
      if (cmd === 'ffprobe') return Buffer.from('20.0\n');
      if (cmd === 'ffmpeg') {
        const argList = args as string[];
        if (argList.some((a) => a.endsWith('.mp3'))) {
          throw new Error('audio extract failed');
        }
        const out = argList.find((a) => a.endsWith('.jpg'));
        if (out) fsModule.writeFileSync(out, Buffer.from('fake'));
        return Buffer.from('');
      }
      return Buffer.from('');
    }) as any);
    delete process.env.OPENAI_API_KEY;

    const result = await processVideo(buffer, tmpDir, '');
    expect(result!.content).toContain('[Transcript: unavailable]');
    expect(result!.content.match(/\[Image: videos\/frames\//g)?.length).toBe(8);
  });

  it('emits only successfully extracted frame references', async () => {
    const buffer = Buffer.from('fake video');
    let frameCount = 0;
    vi.mocked(child_process.execFileSync).mockImplementation(((
      cmd: any,
      args: any,
    ) => {
      if (cmd === 'ffprobe') return Buffer.from('40.0\n');
      if (cmd === 'ffmpeg') {
        const argList = args as string[];
        const out = argList.find((a) => a.endsWith('.jpg'));
        if (out) {
          frameCount++;
          // Fail frames 3, 5, 7 — expect only 5 lines in output
          if ([3, 5, 7].includes(frameCount)) throw new Error('frame failed');
          fsModule.writeFileSync(out, Buffer.from('fake'));
        }
        const audioOut = argList.find((a) => a.endsWith('.mp3'));
        if (audioOut) fsModule.writeFileSync(audioOut, Buffer.from('fake'));
        return Buffer.from('');
      }
      return Buffer.from('');
    }) as any);
    delete process.env.OPENAI_API_KEY;

    const result = await processVideo(buffer, tmpDir, '');
    expect(result!.content.match(/\[Image: videos\/frames\//g)?.length).toBe(5);
  });
});
