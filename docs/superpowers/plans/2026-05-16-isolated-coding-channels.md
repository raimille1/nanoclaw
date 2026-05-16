# Isolated Coding Channels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add three isolated coding channels (kwara, nexus, leilaodeimoveis), each with per-channel cloud-credential isolation via a new opt-in `scopedSecrets` mechanism.

**Architecture:** A new tamper-proof host config dir `~/.config/nanoclaw/group-secrets/` holds `_shared.env` (Vercel + GH, shared among the three) and `<folder>.env` (per-channel AWS/Railway/app secrets). A new `ContainerConfig.scopedSecrets` flag makes `container-runner` skip the legacy host-wide credential bleed for that group and instead inject only the merged scoped files via the existing per-container `--env-file`. The three channels are otherwise standard registered groups (RW repo mount + `dockerAccess` + per-group `CLAUDE.md` + the existing `test-environment` skill).

**Tech Stack:** TypeScript, Node, better-sqlite3, vitest, Docker, the OneCLI gateway (unchanged).

**Spec:** `docs/superpowers/specs/2026-05-16-isolated-coding-channels-design.md`

---

## File Structure

| File | Responsibility | Action |
|---|---|---|
| `src/config.ts` | Add `GROUP_SECRETS_DIR` path constant (mirrors `SENDER_ALLOWLIST_PATH`) | Modify |
| `src/group-secrets.ts` | Parse + merge `_shared.env` then `<folder>.env`; return `Record<string,string>`; missing-file tolerant; no `process.env` pollution | Create |
| `src/group-secrets.test.ts` | Unit tests for parse/precedence/missing-file/comments | Create |
| `src/types.ts` | Add `scopedSecrets?: boolean` to `ContainerConfig` | Modify |
| `src/container-runner.ts` | Add `scopedSecrets`/`groupFolder` to `ContainerArgsOptions`; gate legacy AWS + image/GH injection on `!scopedSecrets`; merge scoped secrets when enabled; thread flag from call site | Modify |
| `src/container-runner.test.ts` | Mock `./group-secrets.js`; test suppression + injection under `scopedSecrets` | Modify |
| `container/Dockerfile` | Install `vercel` + `railway` CLIs globally | Modify |
| `CLAUDE.md` (root) | Document `group-secrets/` host config + `scopedSecrets` flag | Modify |
| `src/CLAUDE.md` | Document `group-secrets.ts` module + container-runner behavior | Modify |
| `~/.config/nanoclaw/group-secrets/_shared.env` | Shared Vercel + GH creds (0600, NOT in git, NOT mounted) | Create (host) |
| `~/.config/nanoclaw/group-secrets/telegram_{kwara,nexus,leilao}_coding.env` | Per-channel creds (0600) | Create (host) |
| `groups/telegram_{kwara,nexus,leilao}_coding/<repo>` | Cloned repos, RW-mounted | Create (host) |
| `groups/telegram_{kwara,nexus,leilao}_coding/CLAUDE.md` | Per-channel agent guide | Create |

---

## Task 1: Add `GROUP_SECRETS_DIR` config constant

**Files:**
- Modify: `src/config.ts` (after `SENDER_ALLOWLIST_PATH`, around line 43)

- [ ] **Step 1: Add the constant**

In `src/config.ts`, immediately after the `SENDER_ALLOWLIST_PATH` declaration (the block ending `'sender-allowlist.json',\n);`), add:

```typescript
// Per-group scoped secrets directory. Tamper-proof: stored outside the
// project root and never mounted into any container. Each file is a
// dotenv-style KEY=value list. `_shared.env` is merged into every
// scoped-secrets group; `<folder>.env` overrides it for that group.
export const GROUP_SECRETS_DIR = path.join(
  HOME_DIR,
  '.config',
  'nanoclaw',
  'group-secrets',
);
```

- [ ] **Step 2: Verify it compiles**

Run: `npm run build`
Expected: PASS (no TypeScript errors).

- [ ] **Step 3: Commit**

```bash
git add src/config.ts
git commit -m "feat(config): add GROUP_SECRETS_DIR path constant"
```

---

## Task 2: Create `group-secrets.ts` with tests (TDD)

**Files:**
- Create: `src/group-secrets.ts`
- Test: `src/group-secrets.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/group-secrets.test.ts`:

```typescript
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
    fs.writeFileSync(path.join(dir, '_shared.env'), 'VERCEL_TOKEN=only-shared\n');
    expect(readGroupSecrets('telegram_nexus_coding', dir)).toEqual({
      VERCEL_TOKEN: 'only-shared',
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/group-secrets.test.ts`
Expected: FAIL — cannot resolve `./group-secrets.js` / `readGroupSecrets` not defined.

- [ ] **Step 3: Write minimal implementation**

Create `src/group-secrets.ts`:

```typescript
import fs from 'fs';
import path from 'path';
import { GROUP_SECRETS_DIR } from './config.js';
import { logger } from './logger.js';

/**
 * Parse a dotenv-style file. Ignores blank lines and `#` comments, trims
 * keys/values, strips one layer of matching surrounding quotes. Missing
 * file → {} (debug). Other read errors → {} (warn). Never touches
 * process.env so secrets don't leak to child processes.
 */
function parseEnvFile(filePath: string): Record<string, string> {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    logger.warn({ err, path: filePath }, 'group-secrets: cannot read file');
    return {};
  }

  const result: Record<string, string> = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!key) continue;
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Resolve the scoped secrets for a registered group `folder`.
 * Merge order (later wins): `_shared.env` → `<folder>.env`.
 * `dirOverride` is for tests; production uses GROUP_SECRETS_DIR.
 */
export function readGroupSecrets(
  folder: string,
  dirOverride?: string,
): Record<string, string> {
  const baseDir = dirOverride ?? GROUP_SECRETS_DIR;
  return {
    ...parseEnvFile(path.join(baseDir, '_shared.env')),
    ...parseEnvFile(path.join(baseDir, `${folder}.env`)),
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- src/group-secrets.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/group-secrets.ts src/group-secrets.test.ts
git commit -m "feat(secrets): add readGroupSecrets (shared + per-group env merge)"
```

---

## Task 3: Add `scopedSecrets` to types and thread it through container-runner options

**Files:**
- Modify: `src/types.ts` (`ContainerConfig`, after `useSubscriptionAuth?` ~line 45)
- Modify: `src/container-runner.ts` (`ContainerArgsOptions` ~line 325; call site ~line 528)

- [ ] **Step 1: Add the type field**

In `src/types.ts`, inside `interface ContainerConfig`, immediately after the `useSubscriptionAuth?: boolean;` line, add:

```typescript
  // When true: skip the legacy host-wide credential injection (AWS_*,
  // GITHUB_TOKEN, FAL_KEY, OPENAI_API_KEY, REPLICATE_API_TOKEN) for this
  // group and instead inject ONLY the merged per-group scoped secrets
  // (~/.config/nanoclaw/group-secrets/_shared.env then <folder>.env).
  // OneCLI (Anthropic auth) is unaffected. Used for isolated coding
  // channels that must not share cloud accounts.
  scopedSecrets?: boolean;
```

- [ ] **Step 2: Extend `ContainerArgsOptions`**

In `src/container-runner.ts`, in `interface ContainerArgsOptions`, add two fields after `useSubscriptionAuth?: boolean;`:

```typescript
  scopedSecrets?: boolean;
  groupFolder?: string;
```

- [ ] **Step 3: Destructure the new options**

In `src/container-runner.ts`, in `buildContainerArgs`, change the destructuring line:

```typescript
  const { agentIdentifier, dockerAccess, isolated, useSubscriptionAuth } = opts;
```

to:

```typescript
  const {
    agentIdentifier,
    dockerAccess,
    isolated,
    useSubscriptionAuth,
    scopedSecrets,
    groupFolder,
  } = opts;
```

- [ ] **Step 4: Thread the flag from the call site**

In `src/container-runner.ts`, in the `buildContainerArgs(mounts, containerName, { ... })` call inside `runContainerAgent`, add two properties to the options object (after the `useSubscriptionAuth:` line):

```typescript
      scopedSecrets: group.containerConfig?.scopedSecrets === true,
      groupFolder: group.folder,
```

- [ ] **Step 5: Verify it compiles**

Run: `npm run build`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/types.ts src/container-runner.ts
git commit -m "feat(types): add scopedSecrets flag and thread through container args"
```

---

## Task 4: Gate legacy injection and merge scoped secrets (TDD)

**Files:**
- Modify: `src/container-runner.ts` (the AWS block + image-keys block in `buildContainerArgs`)
- Test: `src/container-runner.test.ts`

- [ ] **Step 1: Write the failing test**

In `src/container-runner.test.ts`, add this mock near the other `vi.mock` calls (after the `vi.mock('./mount-security.js', ...)` block), using `vi.hoisted` for the spy:

```typescript
// Mock group-secrets so scoped-secrets behavior is controllable.
const { readGroupSecretsMock } = vi.hoisted(() => ({
  readGroupSecretsMock: vi.fn((_folder: string) => ({}) as Record<string, string>),
}));
vi.mock('./group-secrets.js', () => ({
  readGroupSecrets: readGroupSecretsMock,
}));
```

Then add this test inside the existing `describe('container-runner timeout behavior', ...)` block, after the `'isolated groups skip host-token env injection'` test:

```typescript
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

      expect(readGroupSecretsMock).toHaveBeenCalledWith('telegram_kwara_coding');

      const spawnArgs = spawnMock.mock.calls[0][1] as string[];
      expect(spawnArgs).toContain('--env-file');

      // Find the env-file body written for this container.
      const envWrite = writeMock.mock.calls.find(
        (c) => typeof c[0] === 'string' && (c[0] as string).includes('nanoclaw-env-'),
      );
      expect(envWrite).toBeTruthy();
      const body = envWrite![1] as string;

      expect(body).toContain('AWS_ACCESS_KEY_ID=AKIA-SCOPED-KWARA');
      expect(body).toContain('VERCEL_TOKEN=vt-shared');
      // Host-wide creds must NOT leak in.
      expect(body).not.toContain('AKIA-HOST-MUST-NOT-LEAK');
      expect(body).not.toContain('ghp-host-must-not-leak');
      expect(body).not.toContain('sk-host-must-not-leak');
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      readGroupSecretsMock.mockReset();
      readGroupSecretsMock.mockReturnValue({});
    }
  });
```

Add `import fs from 'fs';` at the top of `src/container-runner.test.ts` if not already present (the file already mocks `fs`; the default import is needed to read `vi.mocked(fs.writeFileSync)`).

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/container-runner.test.ts -t "scopedSecrets groups inject"`
Expected: FAIL — body still contains host creds / does not contain `AKIA-SCOPED-KWARA` (gating not implemented yet).

- [ ] **Step 3: Implement the gating + merge**

In `src/container-runner.ts`, change the AWS injection guard from:

```typescript
  // Skipped for `isolated` groups so they cannot reach AWS at all.
  if (!isolated) {
    if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
```

to:

```typescript
  // Skipped for `isolated` groups (no AWS at all) and `scopedSecrets`
  // groups (AWS comes only from their own scoped file, below).
  if (!isolated && !scopedSecrets) {
    if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
```

Then change the image-keys/GH guard from:

```typescript
  // Pass image API keys if configured on the host. Skipped for `isolated` groups
  // so they cannot reach FAL/OpenAI/Replicate/GitHub via host-side tokens.
  if (!isolated) {
    for (const key of [
      'FAL_KEY',
      'OPENAI_API_KEY',
      'REPLICATE_API_TOKEN',
      'GITHUB_TOKEN',
    ]) {
      if (process.env[key]) secretEnv[key] = process.env[key]!;
    }
  }
```

to:

```typescript
  // Pass image API keys if configured on the host. Skipped for `isolated`
  // groups and `scopedSecrets` groups (those get GH/etc only from their
  // own scoped file).
  if (!isolated && !scopedSecrets) {
    for (const key of [
      'FAL_KEY',
      'OPENAI_API_KEY',
      'REPLICATE_API_TOKEN',
      'GITHUB_TOKEN',
    ]) {
      if (process.env[key]) secretEnv[key] = process.env[key]!;
    }
  }

  // Scoped-secrets groups: inject ONLY the merged per-group secrets
  // (_shared.env then <folder>.env). This is the sole credential source
  // for these groups — host-wide bleed is suppressed above.
  if (scopedSecrets && groupFolder) {
    const scoped = readGroupSecrets(groupFolder);
    const keyCount = Object.keys(scoped).length;
    if (keyCount === 0) {
      logger.warn(
        { containerName, groupFolder },
        'scopedSecrets enabled but no secrets found for group',
      );
    } else {
      Object.assign(secretEnv, scoped);
      logger.info(
        { containerName, groupFolder, keyCount },
        'Injected per-group scoped secrets',
      );
    }
  }
```

Add the import at the top of `src/container-runner.ts` (with the other local imports):

```typescript
import { readGroupSecrets } from './group-secrets.js';
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- src/container-runner.test.ts`
Expected: PASS (the new test plus all existing container-runner tests — the regression tests for default/isolated/useSubscriptionAuth groups must stay green).

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: PASS (entire suite green).

- [ ] **Step 6: Commit**

```bash
git add src/container-runner.ts src/container-runner.test.ts
git commit -m "feat(secrets): scopedSecrets groups inject only per-group creds"
```

---

## Task 5: Add `vercel` and `railway` CLIs to the container image

**Files:**
- Modify: `container/Dockerfile` (after the GitHub CLI install block, before the `ENV AGENT_BROWSER_EXECUTABLE_PATH` line)

- [ ] **Step 1: Add the install block**

In `container/Dockerfile`, immediately after the GitHub CLI `RUN` block (the one ending `&& rm -rf /var/lib/apt/lists/*`) and before `# Set Chromium path for agent-browser`, insert:

```dockerfile
# Install Vercel and Railway CLIs (scoped-secrets coding channels deploy
# to Vercel; nexus deploys to Railway). Pinned for reproducible builds.
RUN npm install -g vercel@39.2.2 @railway/cli@3.20.0 \
    && vercel --version \
    && railway --version
```

- [ ] **Step 2: Rebuild the container image**

Run: `./container/build.sh`
Expected: build succeeds; the `vercel --version` and `railway --version` lines print versions during build.

- [ ] **Step 3: Verify the CLIs are present**

Run: `docker run --rm --entrypoint sh "$(grep -m1 CONTAINER_IMAGE src/config.ts | sed -E "s/.*'([^']+)'.*/\\1/")" -c "vercel --version && railway --version && aws --version && gh --version"`
Expected: all four print versions.

- [ ] **Step 4: Commit**

```bash
git add container/Dockerfile
git commit -m "feat(container): install vercel and railway CLIs"
```

---

## Task 6: Update documentation

**Files:**
- Modify: `CLAUDE.md` (root) — "Secrets / Credentials / Proxy" section and host-side configs list
- Modify: `src/CLAUDE.md` — module map

- [ ] **Step 1: Update root `CLAUDE.md`**

In `CLAUDE.md`, in the "Secrets / Credentials / Proxy (OneCLI)" section, the "Host-side configs (never mounted into containers)" bullet list currently reads:

```markdown
Host-side configs (never mounted into containers):
- `~/.config/nanoclaw/mount-allowlist.json` — mount security
- `~/.config/nanoclaw/sender-allowlist.json` — sender access control
- `~/.gmail-mcp/` — Gmail OAuth credentials
```

Add one bullet so it becomes:

```markdown
Host-side configs (never mounted into containers):
- `~/.config/nanoclaw/mount-allowlist.json` — mount security
- `~/.config/nanoclaw/sender-allowlist.json` — sender access control
- `~/.config/nanoclaw/group-secrets/` — per-group scoped creds (`_shared.env` + `<folder>.env`); injected only into groups with `containerConfig.scopedSecrets: true`, replacing host-wide AWS/GH/image-key bleed for those groups
- `~/.gmail-mcp/` — Gmail OAuth credentials
```

- [ ] **Step 2: Update `src/CLAUDE.md`**

In `src/CLAUDE.md`, in the "### Security" subsection (right after the `mount-security.ts` bullet), add:

```markdown
- **group-secrets.ts** — `readGroupSecrets(folder, dirOverride?)`: merges `~/.config/nanoclaw/group-secrets/_shared.env` then `<folder>.env` (folder wins). Tamper-proof (host-side, never mounted). Used by `container-runner.ts` when a group sets `containerConfig.scopedSecrets: true` — that group then receives ONLY these secrets (host-wide AWS/GITHUB_TOKEN/FAL/OPENAI/REPLICATE injection is suppressed for it). OneCLI Anthropic auth is unaffected.
```

- [ ] **Step 3: Verify no build impact and commit**

Run: `npm run build`
Expected: PASS (docs only — sanity check).

```bash
git add CLAUDE.md src/CLAUDE.md
git commit -m "docs: document group-secrets host config and scopedSecrets flag"
```

---

## Task 7: Provision the three channels (host setup)

> **Prerequisites supplied by Raimundo (block this task until provided):**
> 1. The three Telegram groups created with the bot added — gives each a JID.
> 2. Real credential values for `_shared.env` and the three `<folder>.env`.
> 3. A OneCLI agent per group (identifier = folder with `_`→`-`, e.g. `telegram-kwara-coding`) OR a decision to use `useSubscriptionAuth`. Mirrors the existing kalendme group requirement.
>
> Steps 1–3 (clone + CLAUDE.md + secrets-file scaffolds) can proceed now; Steps 4–6 (register + restart + verify) need the JIDs and real creds.

**Files:**
- Create: `groups/telegram_kwara_coding/kwara`, `groups/telegram_nexus_coding/nexus`, `groups/telegram_leilao_coding/leilaodeimoveis` (clones)
- Create: `groups/telegram_{kwara,nexus,leilao}_coding/CLAUDE.md`
- Create (host, NOT git): `~/.config/nanoclaw/group-secrets/_shared.env` + three `<folder>.env`

- [ ] **Step 1: Clone the three repos into their own group workspaces**

```bash
TKN=$(node -e "const{readEnvFile}=require('./dist/env.js');const e=readEnvFile(['GITHUB_TOKEN','GH_TOKEN']);process.stdout.write(e.GITHUB_TOKEN||e.GH_TOKEN||'')")
test -n "$TKN" || { echo "No GH token in .env — provide one before cloning"; exit 1; }
mkdir -p groups/telegram_kwara_coding groups/telegram_nexus_coding groups/telegram_leilao_coding
git clone "https://x-access-token:${TKN}@github.com/kwara-tech/kwara.git" groups/telegram_kwara_coding/kwara
git clone "https://x-access-token:${TKN}@github.com/kwara-tech/nexus.git" groups/telegram_nexus_coding/nexus
git clone "https://x-access-token:${TKN}@github.com/leilaodeimoveis/leilaodeimoveis.git" groups/telegram_leilao_coding/leilaodeimoveis
```

Expected: three clones on default branch `production`. Then strip the embedded token from each remote so it isn't persisted in the working tree:

```bash
git -C groups/telegram_kwara_coding/kwara remote set-url origin https://github.com/kwara-tech/kwara.git
git -C groups/telegram_nexus_coding/nexus remote set-url origin https://github.com/kwara-tech/nexus.git
git -C groups/telegram_leilao_coding/leilaodeimoveis remote set-url origin https://github.com/leilaodeimoveis/leilaodeimoveis.git
```

- [ ] **Step 2: Write each per-channel `CLAUDE.md` from the template**

Use this exact template, substituting the `<<TOKEN>>` values from the table below. Produce all three files (do not abbreviate — write each file in full).

Template:

```markdown
# <<TITLE>> — Genesis

You are Genesis working on the **<<REPO>>** repo (`<<SLUG>>`). This group is for coding work: implementing features, fixing bugs, reviewing branches, running tests, and validating changes end-to-end.

## Always-On: Caveman Mode

Caveman mode is always active. Respond terse — cut articles, filler, hedging. Full technical accuracy. Default intensity: **full**.

## Communication

Output goes to the Telegram group. Use `mcp__nanoclaw__send_message` to send progress updates while still working — don't go silent during long operations. Wrap internal reasoning in `<internal>...</internal>`.

Send files with the correct extension (Telegram shows extensionless files as `.dat`). Match the extension to the content; run `file <path>` if unsure.

## Telegram Formatting

`*bold*` (single asterisks), `_italic_`, `•` bullets, ` ``` ` code blocks. No `##` headings, no `[text](url)` links.

## Repo

The repo is mounted **read-write** at `/workspace/extra/<<REPO>>`. **Default branch is `production` — NEVER commit or push to `production`. Always create a feature branch and open a PR.**

**Always read `/workspace/extra/<<REPO>>/CLAUDE.md` first** — it has the canonical build/test/migration commands, ports, and stack notes for this repo. Do not duplicate those here; defer to the repo.

## Credentials & Isolation

This channel is **credential-isolated**. It sees only its own scoped secrets — Vercel + GitHub (shared) and <<CLOUD_DESC>>. It cannot see any other channel's cloud accounts. Shared GitHub CLI (`gh`) and `vercel` are available; <<CLI_NOTE>>.

## Two-Tier Testing

| Tier | Where | For |
|------|-------|-----|
| 1. In-container | This sandbox (`dockerAccess: true`) | `pnpm test`, lint, build, migrations, `docker compose` for tests. No `pnpm dev`, no browser. |
| 2. `test-env` (remote EC2) | 8 GB spot you launch | `pnpm dev` full stack + `agent-browser`, end-to-end UI. |

Decision rule: needs `pnpm dev` running OR a browser → tier 2. Else tier 1.

**Tier 2:** `TEST_ENV=/home/node/.claude/skills/test-environment/test-env`. The EC2 launches in <<EC2_ACCOUNT>>. `$TEST_ENV launch` → `upload` repo → run repo setup → drive with `agent-browser` → **always `$TEST_ENV destroy` when done.** Read the skill at `/home/node/.claude/skills/test-environment/SKILL.md`.

## Second Brain

At session start read `/workspace/group/second-brain/` if present (GENESIS.md, HOME.md, CHANGELOG.md tail). File project decisions and recurring bug patterns; commit + push the second-brain repo after writing.
```

Substitution table:

| Token | `telegram_kwara_coding` | `telegram_nexus_coding` | `telegram_leilao_coding` |
|---|---|---|---|
| `<<TITLE>>` | KalendMe-independent — `Kwara Coding` | `Nexus Coding` | `Leilão de Imóveis Coding` |
| `<<REPO>>` | `kwara` | `nexus` | `leilaodeimoveis` |
| `<<SLUG>>` | `kwara-tech/kwara` | `kwara-tech/nexus` | `leilaodeimoveis/leilaodeimoveis` |
| `<<CLOUD_DESC>>` | `the kwara AWS account (app + test-env EC2)` | `Railway (app) plus kwara's AWS account used ONLY to launch the throwaway test-env EC2 — nexus has no AWS app surface` | `the leilaodeimoveis AWS account (app + Lambda async-jobs + test-env EC2)` |
| `<<CLI_NOTE>>` | `the AWS CLI is scoped to the kwara account` | `the AWS CLI is scoped to kwara's account for EC2 launch only; use the Railway CLI for app/deploy` | `the AWS CLI is scoped to the leilaodeimoveis account` |
| `<<EC2_ACCOUNT>>` | `the kwara AWS account` | `kwara's AWS account (nexus borrows it for ephemeral compute only)` | `the leilaodeimoveis AWS account` |

Write to `groups/telegram_kwara_coding/CLAUDE.md`, `groups/telegram_nexus_coding/CLAUDE.md`, `groups/telegram_leilao_coding/CLAUDE.md`.

- [ ] **Step 3: Scaffold the host secrets files (0600), values filled by Raimundo**

```bash
mkdir -p ~/.config/nanoclaw/group-secrets
umask 077
cat > ~/.config/nanoclaw/group-secrets/_shared.env <<'EOF'
# Shared among the scoped-secrets coding channels ONLY.
VERCEL_TOKEN=REPLACE_ME
GH_TOKEN=REPLACE_ME
GITHUB_TOKEN=REPLACE_ME
EOF
cat > ~/.config/nanoclaw/group-secrets/telegram_kwara_coding.env <<'EOF'
# kwara AWS account — used for the app AND test-env EC2 launch.
AWS_ACCESS_KEY_ID=REPLACE_ME
AWS_SECRET_ACCESS_KEY=REPLACE_ME
AWS_DEFAULT_REGION=REPLACE_ME
# kwara app secrets (add as needed):
EOF
cat > ~/.config/nanoclaw/group-secrets/telegram_nexus_coding.env <<'EOF'
# kwara AWS account — EC2 launch ONLY (nexus has no AWS app surface).
AWS_ACCESS_KEY_ID=REPLACE_ME
AWS_SECRET_ACCESS_KEY=REPLACE_ME
AWS_DEFAULT_REGION=REPLACE_ME
RAILWAY_TOKEN=REPLACE_ME
# nexus app secrets (add as needed):
EOF
cat > ~/.config/nanoclaw/group-secrets/telegram_leilao_coding.env <<'EOF'
# leilaodeimoveis AWS account — app + Lambda + test-env EC2 launch.
AWS_ACCESS_KEY_ID=REPLACE_ME
AWS_SECRET_ACCESS_KEY=REPLACE_ME
AWS_DEFAULT_REGION=REPLACE_ME
# leilaodeimoveis app secrets (add as needed):
EOF
chmod 600 ~/.config/nanoclaw/group-secrets/*.env
ls -l ~/.config/nanoclaw/group-secrets/
```

Expected: four files, mode `-rw-------`. **Raimundo replaces every `REPLACE_ME` with real values before Step 6.**

- [ ] **Step 4: Register the three groups (needs each Telegram JID from Raimundo)**

For each channel, with `JID` = the Telegram chat JID (e.g. `tg:-1001234567890`), `FOLDER`, `NAME`, run:

```bash
node -e '
const { setRegisteredGroup } = require("./dist/db.js");
const jid = process.argv[1], folder = process.argv[2], name = process.argv[3], repo = process.argv[4];
const abs = require("path").resolve("groups", folder, repo);
setRegisteredGroup(jid, {
  name, folder, trigger: "@Genesis",
  added_at: new Date().toISOString(),
  requiresTrigger: false,
  containerConfig: {
    additionalMounts: [{ hostPath: abs, containerPath: repo, readonly: false }],
    dockerAccess: true,
    model: "claude-opus-4-7",
    scopedSecrets: true,
  },
});
console.log("registered", folder);
' "<JID-kwara>" telegram_kwara_coding "Kwara Coding" kwara
# repeat with telegram_nexus_coding / nexus and telegram_leilao_coding / leilaodeimoveis and their JIDs
```

(Run after `npm run build` so `dist/db.js` exists. `trigger`/`requiresTrigger` mirror the existing coding-group convention — adjust trigger word to Raimundo's preference.)

- [ ] **Step 5: Build and restart NanoClaw**

```bash
npm run build && systemctl --user restart nanoclaw
```

Expected: service restarts cleanly (`systemctl --user status nanoclaw` shows active).

- [ ] **Step 6: Manual acceptance per channel**

In each Telegram channel, message the bot: `@Genesis run: aws sts get-caller-identity && echo "GH:" && gh auth status && env | grep -c AWS_ACCESS_KEY_ID`. Verify, per channel:
- kwara → identity is the **kwara** AWS account.
- nexus → identity is the **kwara** AWS account (EC2-launch creds); `RAILWAY_TOKEN` present (`env | grep -c RAILWAY_TOKEN` ≥ 1).
- leilao → identity is the **leilaodeimoveis** AWS account.
- All → `gh auth status` succeeds (shared PAT); each channel's container does NOT contain another channel's keys.

- [ ] **Step 7: Commit the in-repo artifacts**

```bash
git add groups/telegram_kwara_coding/CLAUDE.md groups/telegram_nexus_coding/CLAUDE.md groups/telegram_leilao_coding/CLAUDE.md
git commit -m "feat(channels): per-channel CLAUDE.md for kwara, nexus, leilaodeimoveis"
```

(Do NOT `git add` the cloned repos or the host secrets files — the clones are nested working trees and the secrets live outside the repo. Add the three clone dirs to `.gitignore` if `git status` shows them as untracked: `groups/telegram_kwara_coding/kwara/`, `groups/telegram_nexus_coding/nexus/`, `groups/telegram_leilao_coding/leilaodeimoveis/`.)

---

## Task 8: Final verification

- [ ] **Step 1: Full test suite**

Run: `npm test`
Expected: PASS (all suites, including new `group-secrets.test.ts` and the extended `container-runner.test.ts`).

- [ ] **Step 2: Build**

Run: `npm run build`
Expected: PASS.

- [ ] **Step 3: Regression sanity — existing groups unaffected**

Run: `npm test -- src/container-runner.test.ts`
Expected: PASS — the `default groups still call OneCLI proxy`, `isolated groups skip host-token env injection`, and `useSubscriptionAuth groups bypass the OneCLI proxy` tests all stay green (proves `scopedSecrets` is strictly opt-in and kalendme/others are untouched).

- [ ] **Step 4: Push the branch**

```bash
git push -u origin feat/isolated-coding-channels
```

---

## Self-Review (completed during planning)

- **Spec coverage:** §1 mechanism → Tasks 1–4. §2 credential matrix → Task 7 Step 3 + acceptance Step 6. §3 setup recipe → Task 7. §4 CLAUDE.md template → Task 7 Step 2. §5 test-env (zero skill changes) → no task needed (skill reads `AWS_*`, supplied by Task 4); acceptance Step 6 verifies. §6 container image → Task 5. §7 docs & tests → Tasks 2, 4, 6, 8. Non-goals respected (opt-in flag; no kalendme/OneCLI changes; no encryption; no IAM provisioning).
- **Placeholder scan:** No TODO/TBD in engineering steps. `REPLACE_ME`/`<JID>` in Task 7 are intentional, owner-supplied secret/identifier inputs explicitly flagged as prerequisites, not engineering placeholders.
- **Type consistency:** `readGroupSecrets(folder, dirOverride?)` signature consistent across Tasks 2/4. `scopedSecrets`/`groupFolder` added to `ContainerConfig` (Task 3 Step 1), `ContainerArgsOptions` (Task 3 Step 2), destructured (Task 3 Step 3), passed (Task 3 Step 4), consumed (Task 4 Step 3) — names match throughout.
