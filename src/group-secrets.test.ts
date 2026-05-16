import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readGroupSecrets } from './group-secrets.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-test-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('readGroupSecrets', () => {
  it('returns empty object when nothing exists', () => {
    expect(readGroupSecrets('telegram_kwara_coding', dir)).toEqual({});
  });

  it('parses a folder file (KEY=value, ignores comments and blanks)', () => {
    fs.writeFileSync(
      path.join(dir, 'telegram_kwara_coding.env'),
      '# comment\n\nAWS_ACCESS_KEY_ID=AKIA123\n  AWS_DEFAULT_REGION = us-east-1 \n',
    );
    expect(readGroupSecrets('telegram_kwara_coding', dir)).toEqual({
      AWS_ACCESS_KEY_ID: 'AKIA123',
      AWS_DEFAULT_REGION: 'us-east-1',
    });
  });

  it('strips matching surrounding quotes', () => {
    fs.writeFileSync(
      path.join(dir, 'telegram_kwara_coding.env'),
      'VERCEL_TOKEN="vt-quoted"\nGH_TOKEN=\'ghp-quoted\'\n',
    );
    expect(readGroupSecrets('telegram_kwara_coding', dir)).toEqual({
      VERCEL_TOKEN: 'vt-quoted',
      GH_TOKEN: 'ghp-quoted',
    });
  });

  it('skips keys with empty values', () => {
    fs.writeFileSync(
      path.join(dir, 'telegram_kwara_coding.env'),
      'EMPTY_KEY=\nREAL_KEY=abc\n',
    );
    expect(readGroupSecrets('telegram_kwara_coding', dir)).toEqual({
      REAL_KEY: 'abc',
    });
  });

  it('does not strip a lone quote character', () => {
    fs.writeFileSync(path.join(dir, 'telegram_kwara_coding.env'), 'X="\n');
    expect(readGroupSecrets('telegram_kwara_coding', dir)).toEqual({ X: '"' });
  });

  it('merges _shared.env then folder file, folder wins on conflict', () => {
    fs.writeFileSync(
      path.join(dir, '_shared.env'),
      'VERCEL_TOKEN=shared-vt\nGH_TOKEN=shared-gh\n',
    );
    fs.writeFileSync(
      path.join(dir, 'telegram_kwara_coding.env'),
      'GH_TOKEN=group-gh\nAWS_ACCESS_KEY_ID=AKIA999\n',
    );
    expect(readGroupSecrets('telegram_kwara_coding', dir)).toEqual({
      VERCEL_TOKEN: 'shared-vt',
      GH_TOKEN: 'group-gh',
      AWS_ACCESS_KEY_ID: 'AKIA999',
    });
  });

  it('returns shared-only when folder file is absent', () => {
    fs.writeFileSync(
      path.join(dir, '_shared.env'),
      'VERCEL_TOKEN=only-shared\n',
    );
    expect(readGroupSecrets('telegram_nexus_coding', dir)).toEqual({
      VERCEL_TOKEN: 'only-shared',
    });
  });
});
