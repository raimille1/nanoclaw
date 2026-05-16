import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import fs from 'fs';

// Sentinel markers must match container-runner.ts
const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

// Mock config
vi.mock('./config.js', () => ({
  CONTAINER_IMAGE: 'nanoclaw-agent:latest',
  CONTAINER_MAX_OUTPUT_SIZE: 10485760,
  CONTAINER_TIMEOUT: 1800000, // 30min
  DATA_DIR: '/tmp/nanoclaw-test-data',
  GROUPS_DIR: '/tmp/nanoclaw-test-groups',
  IDLE_TIMEOUT: 1800000, // 30min
  ONECLI_URL: 'http://localhost:10254',
  TIMEZONE: 'America/Los_Angeles',
}));

// Mock logger
vi.mock('./logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock fs
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: vi.fn(() => false),
      mkdirSync: vi.fn(),
      writeFileSync: vi.fn(),
      readFileSync: vi.fn(() => ''),
      readdirSync: vi.fn(() => []),
      statSync: vi.fn(() => ({ isDirectory: () => false })),
      copyFileSync: vi.fn(),
    },
  };
});

// Mock mount-security
vi.mock('./mount-security.js', () => ({
  validateAdditionalMounts: vi.fn(() => []),
}));

// Mock group-secrets so scoped-secrets behavior is controllable.
const { readGroupSecretsMock } = vi.hoisted(() => ({
  readGroupSecretsMock: vi.fn(
    (_folder: string) => ({}) as Record<string, string>,
  ),
}));
vi.mock('./group-secrets.js', () => ({
  readGroupSecrets: readGroupSecretsMock,
}));

// Mock container-runtime
vi.mock('./container-runtime.js', () => ({
  CONTAINER_RUNTIME_BIN: 'docker',
  hostGatewayArgs: () => [],
  readonlyMountArgs: (h: string, c: string) => ['-v', `${h}:${c}:ro`],
  stopContainer: vi.fn(),
}));

// Mock OneCLI SDK. Use vi.hoisted so the spy is available inside the mock
// factory (vi.mock is itself hoisted above top-level statements).
const { onecliApplyContainerConfig } = vi.hoisted(() => ({
  onecliApplyContainerConfig: vi.fn().mockResolvedValue(true),
}));
vi.mock('@onecli-sh/sdk', () => ({
  OneCLI: class {
    applyContainerConfig = onecliApplyContainerConfig;
    createAgent = vi.fn().mockResolvedValue({ id: 'test' });
    ensureAgent = vi
      .fn()
      .mockResolvedValue({ name: 'test', identifier: 'test', created: true });
  },
}));

// Create a controllable fake ChildProcess
function createFakeProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    pid: number;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = vi.fn();
  proc.pid = 12345;
  return proc;
}

let fakeProc: ReturnType<typeof createFakeProcess>;

// Mock child_process.spawn
vi.mock('child_process', async () => {
  const actual =
    await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: vi.fn(() => fakeProc),
    exec: vi.fn(
      (_cmd: string, _opts: unknown, cb?: (err: Error | null) => void) => {
        if (cb) cb(null);
        return new EventEmitter();
      },
    ),
    // Block the real IMDS path so env-file tests don't pick up AWS creds
    // from the host EC2 instance profile.
    execSync: vi.fn(() => {
      throw new Error('execSync disabled in test');
    }),
  };
});

import { runContainerAgent, ContainerOutput } from './container-runner.js';
import type { RegisteredGroup } from './types.js';
import * as childProcess from 'child_process';

const testGroup: RegisteredGroup = {
  name: 'Test Group',
  folder: 'test-group',
  trigger: '@Andy',
  added_at: new Date().toISOString(),
};

const testInput = {
  prompt: 'Hello',
  groupFolder: 'test-group',
  chatJid: 'test@g.us',
  isMain: false,
};

function emitOutputMarker(
  proc: ReturnType<typeof createFakeProcess>,
  output: ContainerOutput,
) {
  const json = JSON.stringify(output);
  proc.stdout.push(`${OUTPUT_START_MARKER}\n${json}\n${OUTPUT_END_MARKER}\n`);
}

describe('container-runner timeout behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fakeProc = createFakeProcess();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('timeout after output resolves as success', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // Emit output with a result
    emitOutputMarker(fakeProc, {
      status: 'success',
      result: 'Here is my response',
      newSessionId: 'session-123',
    });

    // Let output processing settle
    await vi.advanceTimersByTimeAsync(10);

    // Fire the hard timeout (IDLE_TIMEOUT + 30s = 1830000ms)
    await vi.advanceTimersByTimeAsync(1830000);

    // Emit close event (as if container was stopped by the timeout)
    fakeProc.emit('close', 137);

    // Let the promise resolve
    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('success');
    expect(result.newSessionId).toBe('session-123');
    expect(onOutput).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'Here is my response' }),
    );
  });

  it('timeout with no output resolves as error', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // No output emitted — fire the hard timeout
    await vi.advanceTimersByTimeAsync(1830000);

    // Emit close event
    fakeProc.emit('close', 137);

    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('error');
    expect(result.error).toContain('timed out');
    expect(onOutput).not.toHaveBeenCalled();
  });

  it('writes secret env vars to --env-file, not command-line flags', async () => {
    const secret = 'sk-test-do-not-leak-to-ps-aux';
    const prevOpenAI = process.env.OPENAI_API_KEY;
    const prevFal = process.env.FAL_KEY;
    const prevGithub = process.env.GITHUB_TOKEN;
    const prevReplicate = process.env.REPLICATE_API_TOKEN;
    const prevAwsAk = process.env.AWS_ACCESS_KEY_ID;
    const prevAwsSk = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.OPENAI_API_KEY = secret;
    delete process.env.FAL_KEY;
    delete process.env.GITHUB_TOKEN;
    delete process.env.REPLICATE_API_TOKEN;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;

    try {
      const spawnMock = vi.mocked(childProcess.spawn);
      spawnMock.mockClear();

      const resultPromise = runContainerAgent(
        testGroup,
        testInput,
        () => {},
        vi.fn(async () => {}),
      );

      emitOutputMarker(fakeProc, { status: 'success', result: 'ok' });
      await vi.advanceTimersByTimeAsync(10);
      fakeProc.emit('close', 0);
      await vi.advanceTimersByTimeAsync(10);
      await resultPromise;

      const spawnArgs = spawnMock.mock.calls[0][1] as string[];
      const joined = spawnArgs.join(' ');
      expect(joined).not.toContain(secret);
      expect(joined).not.toContain('OPENAI_API_KEY=');
      expect(spawnArgs).toContain('--env-file');
      const envFileIdx = spawnArgs.indexOf('--env-file');
      const envFilePath = spawnArgs[envFileIdx + 1];
      expect(envFilePath).toMatch(/nanoclaw-env-/);
    } finally {
      if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAI;
      if (prevFal !== undefined) process.env.FAL_KEY = prevFal;
      if (prevGithub !== undefined) process.env.GITHUB_TOKEN = prevGithub;
      if (prevReplicate !== undefined)
        process.env.REPLICATE_API_TOKEN = prevReplicate;
      if (prevAwsAk !== undefined) process.env.AWS_ACCESS_KEY_ID = prevAwsAk;
      if (prevAwsSk !== undefined)
        process.env.AWS_SECRET_ACCESS_KEY = prevAwsSk;
    }
  });

  it('omits --env-file when no secret env vars are configured', async () => {
    const prevOpenAI = process.env.OPENAI_API_KEY;
    const prevFal = process.env.FAL_KEY;
    const prevGithub = process.env.GITHUB_TOKEN;
    const prevReplicate = process.env.REPLICATE_API_TOKEN;
    const prevAwsAk = process.env.AWS_ACCESS_KEY_ID;
    const prevAwsSk = process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.FAL_KEY;
    delete process.env.GITHUB_TOKEN;
    delete process.env.REPLICATE_API_TOKEN;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;

    try {
      const spawnMock = vi.mocked(childProcess.spawn);
      spawnMock.mockClear();

      const resultPromise = runContainerAgent(
        testGroup,
        testInput,
        () => {},
        vi.fn(async () => {}),
      );

      emitOutputMarker(fakeProc, { status: 'success', result: 'ok' });
      await vi.advanceTimersByTimeAsync(10);
      fakeProc.emit('close', 0);
      await vi.advanceTimersByTimeAsync(10);
      await resultPromise;

      const spawnArgs = spawnMock.mock.calls[0][1] as string[];
      expect(spawnArgs).not.toContain('--env-file');
    } finally {
      if (prevOpenAI !== undefined) process.env.OPENAI_API_KEY = prevOpenAI;
      if (prevFal !== undefined) process.env.FAL_KEY = prevFal;
      if (prevGithub !== undefined) process.env.GITHUB_TOKEN = prevGithub;
      if (prevReplicate !== undefined)
        process.env.REPLICATE_API_TOKEN = prevReplicate;
      if (prevAwsAk !== undefined) process.env.AWS_ACCESS_KEY_ID = prevAwsAk;
      if (prevAwsSk !== undefined)
        process.env.AWS_SECRET_ACCESS_KEY = prevAwsSk;
    }
  });

  it('isolated groups skip host-token env injection (FAL/OPENAI/etc)', async () => {
    const prev = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      FAL_KEY: process.env.FAL_KEY,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      REPLICATE_API_TOKEN: process.env.REPLICATE_API_TOKEN,
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    };
    process.env.OPENAI_API_KEY = 'sk-must-not-leak-into-isolated';
    process.env.FAL_KEY = 'fal-must-not-leak';
    process.env.GITHUB_TOKEN = 'ghp-must-not-leak';
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;

    try {
      const spawnMock = vi.mocked(childProcess.spawn);
      spawnMock.mockClear();

      const isolatedGroup: RegisteredGroup = {
        ...testGroup,
        folder: 'wa-isolated',
        containerConfig: { isolated: true },
      };

      const resultPromise = runContainerAgent(
        isolatedGroup,
        { ...testInput, groupFolder: 'wa-isolated' },
        () => {},
        vi.fn(async () => {}),
      );

      emitOutputMarker(fakeProc, { status: 'success', result: 'ok' });
      await vi.advanceTimersByTimeAsync(10);
      fakeProc.emit('close', 0);
      await vi.advanceTimersByTimeAsync(10);
      await resultPromise;

      // Isolated groups must not pull host tokens. Without any tokens being
      // passed, --env-file should not even be present (no secrets to write).
      const spawnArgs = spawnMock.mock.calls[0][1] as string[];
      expect(spawnArgs).not.toContain('--env-file');
      // Defense in depth: assert the host secrets aren't smuggled inline either.
      const joined = spawnArgs.join(' ');
      expect(joined).not.toContain('sk-must-not-leak-into-isolated');
      expect(joined).not.toContain('fal-must-not-leak');
      expect(joined).not.toContain('ghp-must-not-leak');
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('scopedSecrets groups inject merged scoped secrets and skip host-wide creds', async () => {
    const prev = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    };
    process.env.OPENAI_API_KEY = 'sk-host-must-not-leak';
    process.env.GITHUB_TOKEN = 'ghp-host-must-not-leak';
    process.env.AWS_ACCESS_KEY_ID = 'AKIA-HOST-MUST-NOT-LEAK';
    process.env.AWS_SECRET_ACCESS_KEY = 'host-secret-must-not-leak';

    readGroupSecretsMock.mockReturnValue({
      AWS_ACCESS_KEY_ID: 'AKIA-SCOPED-KWARA',
      AWS_SECRET_ACCESS_KEY: 'scoped-kwara-secret',
      VERCEL_TOKEN: 'vt-shared',
    });

    // Make existsSync return true for credential dirs so that WITHOUT Fix 1
    // those dirs would be mounted (causing the assertions below to FAIL).
    // After Fix 1 the guard skips them even when existsSync returns true.
    // Declared before the try block so it's accessible in the finally block.
    const existsSpy = vi
      .mocked(fs.existsSync)
      .mockImplementation((p: fs.PathLike) =>
        String(p).includes('.aws') ||
        String(p).includes('.gmail-mcp') ||
        String(p).includes('google-service-account'),
      );

    try {
      const spawnMock = vi.mocked(childProcess.spawn);
      spawnMock.mockClear();
      const writeMock = vi.mocked(fs.writeFileSync);
      writeMock.mockClear();

      const scopedGroup: RegisteredGroup = {
        ...testGroup,
        folder: 'telegram_kwara_coding',
        containerConfig: { scopedSecrets: true },
      };

      const resultPromise = runContainerAgent(
        scopedGroup,
        { ...testInput, groupFolder: 'telegram_kwara_coding' },
        () => {},
        vi.fn(async () => {}),
      );

      emitOutputMarker(fakeProc, { status: 'success', result: 'ok' });
      await vi.advanceTimersByTimeAsync(10);
      fakeProc.emit('close', 0);
      await vi.advanceTimersByTimeAsync(10);
      await resultPromise;

      expect(readGroupSecretsMock).toHaveBeenCalledWith(
        'telegram_kwara_coding',
      );

      const spawnArgs = spawnMock.mock.calls[0][1] as string[];
      expect(spawnArgs).toContain('--env-file');

      const envWrite = writeMock.mock.calls.find(
        (c) =>
          typeof c[0] === 'string' &&
          (c[0] as string).includes('nanoclaw-env-'),
      );
      expect(envWrite).toBeTruthy();
      const body = envWrite![1] as string;

      expect(body).toContain('AWS_ACCESS_KEY_ID=AKIA-SCOPED-KWARA');
      expect(body).toContain('VERCEL_TOKEN=vt-shared');
      expect(body).not.toContain('AKIA-HOST-MUST-NOT-LEAK');
      expect(body).not.toContain('ghp-host-must-not-leak');
      expect(body).not.toContain('sk-host-must-not-leak');

      // The host ~/.aws / gmail / google credential dirs must NOT be
      // bind-mounted into a scopedSecrets container (filesystem leak).
      const argsJoined = spawnArgs.join(' ');
      expect(argsJoined).not.toContain('/home/node/.aws');
      expect(argsJoined).not.toContain('.gmail-mcp');
      expect(argsJoined).not.toContain('google-service-account');
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      readGroupSecretsMock.mockReset();
      readGroupSecretsMock.mockReturnValue({});
      // Restore existsSync to the file-level default (returns false).
      existsSpy.mockReturnValue(false);
    }
  });

  it('useSubscriptionAuth groups bypass the OneCLI proxy', async () => {
    const spawnMock = vi.mocked(childProcess.spawn);
    spawnMock.mockClear();
    onecliApplyContainerConfig.mockClear();

    const subAuthGroup: RegisteredGroup = {
      ...testGroup,
      folder: 'wa-subauth',
      containerConfig: { useSubscriptionAuth: true },
    };

    const resultPromise = runContainerAgent(
      subAuthGroup,
      { ...testInput, groupFolder: 'wa-subauth' },
      () => {},
      vi.fn(async () => {}),
    );

    emitOutputMarker(fakeProc, { status: 'success', result: 'ok' });
    await vi.advanceTimersByTimeAsync(10);
    fakeProc.emit('close', 0);
    await vi.advanceTimersByTimeAsync(10);
    await resultPromise;

    expect(onecliApplyContainerConfig).not.toHaveBeenCalled();
  });

  it('default groups still call OneCLI proxy (regression check)', async () => {
    const spawnMock = vi.mocked(childProcess.spawn);
    spawnMock.mockClear();
    onecliApplyContainerConfig.mockClear();

    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      vi.fn(async () => {}),
    );

    emitOutputMarker(fakeProc, { status: 'success', result: 'ok' });
    await vi.advanceTimersByTimeAsync(10);
    fakeProc.emit('close', 0);
    await vi.advanceTimersByTimeAsync(10);
    await resultPromise;

    expect(onecliApplyContainerConfig).toHaveBeenCalledTimes(1);
  });

  it('normal exit after output resolves as success', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // Emit output
    emitOutputMarker(fakeProc, {
      status: 'success',
      result: 'Done',
      newSessionId: 'session-456',
    });

    await vi.advanceTimersByTimeAsync(10);

    // Normal exit (no timeout)
    fakeProc.emit('close', 0);

    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('success');
    expect(result.newSessionId).toBe('session-456');
  });
});
