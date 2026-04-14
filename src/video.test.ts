import { describe, it, expect } from 'vitest';
import { extractVideoLinks } from './video.js';

describe('extractVideoLinks', () => {
  it('finds YouTube watch URLs', () => {
    const text = 'check this ad https://www.youtube.com/watch?v=dQw4w9WgXcQ cool right?';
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
    const text = 'a https://vimeo.com/12345 b https://www.tiktok.com/@x/video/987 c https://www.instagram.com/reel/CxYz/';
    expect(extractVideoLinks(text)).toEqual([
      'https://vimeo.com/12345',
      'https://www.tiktok.com/@x/video/987',
      'https://www.instagram.com/reel/CxYz/',
    ]);
  });

  it('finds direct video file URLs', () => {
    expect(extractVideoLinks('file https://cdn.example.com/ad.mp4 and https://x.org/clip.webm')).toEqual([
      'https://cdn.example.com/ad.mp4',
      'https://x.org/clip.webm',
    ]);
  });

  it('returns empty array when no video URLs present', () => {
    expect(extractVideoLinks('hello world https://example.com/page')).toEqual([]);
  });

  it('deduplicates repeated URLs', () => {
    const text = 'https://youtu.be/x and again https://youtu.be/x';
    expect(extractVideoLinks(text)).toEqual(['https://youtu.be/x']);
  });

  it('returns empty array for empty or null-ish input', () => {
    expect(extractVideoLinks('')).toEqual([]);
  });

  it('strips trailing punctuation from URLs', () => {
    expect(extractVideoLinks('Watch https://youtu.be/abc123.')).toEqual(['https://youtu.be/abc123']);
    expect(extractVideoLinks('See https://youtu.be/abc123, cool')).toEqual(['https://youtu.be/abc123']);
  });
});
