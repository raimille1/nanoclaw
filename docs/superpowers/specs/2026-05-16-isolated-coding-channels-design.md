# Isolated Coding Channels — kwara · nexus · leilaodeimoveis

**Date:** 2026-05-16
**Status:** Approved design
**Author:** Genesis (brainstorming session with Raimundo)

## Summary

Add three new "coding channels" — Telegram groups dedicated to feature work,
bug fixing, and end-to-end testing against three independent codebases:

| Channel | Repo | Cloud |
|---|---|---|
| kwara | `kwara-tech/kwara` | own AWS account + Vercel |
| nexus | `kwara-tech/nexus` | Railway + Vercel (no AWS of its own) |
| leilaodeimoveis | `leilaodeimoveis/leilaodeimoveis` | own AWS account (incl. Lambda async-jobs) + Vercel |

All three are pnpm + turbo monorepos with their own root `CLAUDE.md`, default
branch `production`, clone-able with the existing shared GitHub PAT.

They follow the same structural pattern as the existing `telegram_kalendme_coding`
group (registered group + read-write repo mount + `dockerAccess` + per-group
`CLAUDE.md` + the generic `test-environment` skill) **but** with strict
per-channel cloud-credential isolation. Nothing is shared with kalendme or any
existing group. Among the three new channels, **only** the Vercel token and the
GitHub PAT are shared; every other secret (AWS accounts, Railway token, app
secrets) is isolated per channel.

The only real engineering is a small, reusable `scopedSecrets` mechanism. The
rest is a repeatable setup recipe plus three configurations.

## Goals

- Each channel can implement features and run tier-1 (in-container) and tier-2
  (ephemeral EC2 `test-env`) testing against its repo.
- Per-channel cloud creds are isolated: a container for one channel cannot see
  another channel's AWS / Railway / app secrets.
- Vercel token and GitHub PAT are shared among the three new channels.
- test-env EC2 instances launch in: kwara → kwara AWS; nexus → kwara AWS (nexus
  has no AWS of its own); leilaodeimoveis → leilao AWS.
- kalendme and all existing groups are completely untouched (opt-in behavior).

## Non-goals

- No retrofit of kalendme or any existing group.
- No OneCLI redesign (OneCLI continues to inject Anthropic creds per group).
- No encryption-at-rest for secrets — `0600` host files match the existing
  trust model (the host already stores `.env` and a GitHub PAT in plaintext).
- No auto-provisioning of cloud IAM users — Raimundo supplies cred values
  out-of-band.

## Current state (why a new mechanism is needed)

`src/container-runner.ts` injects credentials into every non-`isolated`
group's container from **host-wide** sources via a per-container mode-0600
`--env-file`:

- AWS creds from host env (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/…) or
  EC2 IMDS instance-profile credentials.
- `GITHUB_TOKEN`, `FAL_KEY`, `OPENAI_API_KEY`, `REPLICATE_API_TOKEN` from host
  env.

This means every non-isolated group shares the same AWS account and GitHub
token. The `isolated: true` flag drops these entirely (and also OneCLI, shared
mounts, image keys) — too strong here, because these channels still need AWS
(for test-env) and shared Vercel/GH. We need a middle ground: per-group cloud
creds, isolated, while keeping OneCLI for Anthropic auth.

## Design

### 1. `scopedSecrets` mechanism (host code change)

**Host config directory:** `~/.config/nanoclaw/group-secrets/`

- Not mounted into any container (tamper-proof from agents) — same trust model
  and rationale as `~/.config/nanoclaw/mount-allowlist.json` and
  `sender-allowlist.json`.
- Files are dotenv-style (`KEY=value`, `#` comments, blank lines ignored),
  created mode `0600`.
- `_shared.env` — secrets shared among scoped-secrets groups: `VERCEL_TOKEN`
  and the GitHub PAT (`GITHUB_TOKEN` / `GH_TOKEN`).
- `<folder>.env` — that channel's own creds (keyed by registered group
  `folder`, e.g. `telegram_kwara_coding.env`).

**New flag:** `ContainerConfig.scopedSecrets?: boolean` (added to
`src/types.ts`, documented alongside `isolated` / `useSubscriptionAuth`).

**Behavior in `src/container-runner.ts`** — when `scopedSecrets === true` for
the spawning group:

1. **Skip** the legacy host-wide injection for that group: do not copy
   `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_SESSION_TOKEN`/
   `AWS_DEFAULT_REGION` from host env or IMDS, and do not copy `GITHUB_TOKEN`,
   `FAL_KEY`, `OPENAI_API_KEY`, `REPLICATE_API_TOKEN`.
2. Also skip the host credential **directory** mounts (`~/.aws`, `~/.gmail-mcp`, `~/.google-service-account`) for that group in `buildVolumeMounts` — env-var suppression alone is insufficient because AWS SDK/CLI prefer `~/.aws/credentials`. The `/workspace/global` persona mount is NOT affected (it is not a credential).
3. Instead, read and merge, in this precedence (later wins):
   `_shared.env` → `<folder>.env`. Merge the result into the existing
   `secretEnv` map that is already written to the per-container mode-0600
   `--env-file` (no new injection path — reuse existing plumbing).
4. **Fail-soft:** if `<folder>.env` is missing, log a warning and continue
   (mirrors the existing "no AWS credentials available" path). Missing
   `_shared.env` is also a non-fatal warning.

`scopedSecrets` is independent of and composes with the existing flags:
- It does **not** disable OneCLI — these groups keep OneCLI proxy injection of
  Anthropic credentials (same as kalendme today).
- It is distinct from `isolated` (which drops OneCLI, shared mounts, and all
  host creds). A group setting both is allowed but `isolated` semantics for the
  dropped shared mounts still apply; for these three channels we use
  `scopedSecrets: true` and `isolated` unset.

**New module:** `src/group-secrets.ts` — `readGroupSecrets(folder): Record<string,string>`
that loads + parses + merges `_shared.env` then `<folder>.env`. Mirrors the
style of `src/env.ts` / `src/sender-allowlist.ts` (safe parse, no
`process.env` pollution, missing-file tolerant). Path root resolved from the
same `~/.config/nanoclaw` base used by the other allowlists.

### 2. Per-channel credential matrix

| Channel (`folder`) | `<folder>.env` contents | test-env EC2 account |
|---|---|---|
| `telegram_kwara_coding` | kwara `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_DEFAULT_REGION` (used for both the app and EC2 launch), kwara app secrets | kwara AWS |
| `telegram_nexus_coding` | kwara AWS key/secret/region (**EC2 launch only** — nexus has no AWS app surface), `RAILWAY_TOKEN`, nexus app secrets | kwara AWS |
| `telegram_leilao_coding` | leilao `AWS_*` (app + EC2 launch + Lambda), leilao app secrets | leilao AWS |

`_shared.env` (all three): `VERCEL_TOKEN`, GitHub PAT. Raimundo provides all
values out-of-band; no secret values appear in git or this spec.

### 3. Per-channel setup recipe (one-time per channel)

1. Create the Telegram group; register it with `folder` =
   `telegram_kwara_coding` / `telegram_nexus_coding` / `telegram_leilao_coding`.
2. Clone the repo into **its own group workspace** so it is mounted only into
   that channel's container:
   - `groups/telegram_kwara_coding/kwara`
   - `groups/telegram_nexus_coding/nexus`
   - `groups/telegram_leilao_coding/leilaodeimoveis`
   (`groups/` is the only RW-allowed mount root; per-group folders are mounted
   only into their own container, giving repo isolation.)
3. `container_config`:
   ```json
   {
     "additionalMounts": [
       { "hostPath": "<abs>/groups/<folder>/<repo>",
         "containerPath": "<repo>", "readonly": false }
     ],
     "dockerAccess": true,
     "model": "claude-opus-4-7",
     "scopedSecrets": true
   }
   ```
4. Write `~/.config/nanoclaw/group-secrets/<folder>.env` (mode 0600) plus the
   one-time `_shared.env`.
5. Per-group `CLAUDE.md` from a shared template (see §4).
6. **Prerequisite:** a OneCLI agent for the group (identifier =
   `folder.toLowerCase().replace(/_/g,'-')`) or `useSubscriptionAuth` — same
   requirement kalendme already meets; without it the container has no
   Anthropic creds.

### 4. Per-group `CLAUDE.md` template

A shared template, parameterized per channel. Key contents:

- Two-tier testing model (tier-1 in-container; tier-2 ephemeral EC2 via the
  `test-environment` skill), same shape as the kalendme group's file.
- **Points to the repo's own root `CLAUDE.md`** for canonical build/test/
  migration commands — do not duplicate or hardcode them here (each repo
  documents its own).
- Default branch is `production`: always work on feature branches; never commit
  or push to `production`; open PRs.
- test-env notes: which AWS account/region the EC2 launches in (per matrix);
  nexus uses kwara's AWS purely for the throwaway box.
- Telegram formatting + caveman mode + second-brain bootstrap (consistent with
  existing coding-group conventions).

### 5. test-env: zero skill changes

The `container/skills/test-environment` skill already reads `AWS_*` from the
environment. With `scopedSecrets`, each channel's env-file supplies the correct
per-channel AWS account, so the skill works unchanged.

- nexus has a `docker-compose.yml` → strong tier-1; EC2 mainly for full
  `pnpm dev` + browser, launched in kwara's AWS.
- leilaodeimoveis has Lambda async-jobs → tier-1 dev stack / SAM-local on the
  test-env box; deployed previews exercised via its own AWS account.

### 6. Container image

`container/Dockerfile` already installs `aws` and `gh`. Add `vercel` and
`railway` CLIs (npm global, pinned versions) so the agents can deploy/inspect
Vercel and Railway. This is a container change → requires `./container/build.sh`.

### 7. Documentation & tests

Per standing feedback (keep root/src/container `CLAUDE.md` current; all
abilities across all channels; always build+restart):

- Update root `CLAUDE.md`: host-config list (`group-secrets/` dir), the new
  `scopedSecrets` flag, the three new groups in any group inventory.
- Update `src/CLAUDE.md`: new `group-secrets.ts` module + the container-runner
  behavior change.
- Tests:
  - `src/group-secrets.test.ts`: parse correctness, `_shared` → `<folder>`
    precedence, missing-file fail-soft, comment/blank-line handling.
  - Extend the container-runner test: `scopedSecrets: true` suppresses the
    legacy host-wide env injection and instead injects the merged scoped file;
    `scopedSecrets` unset/false preserves current behavior.
- Manual acceptance per channel: in a spawned container,
  `aws sts get-caller-identity` resolves to the **correct** account, and the
  other channels' creds are absent from the environment.

## Open prerequisites (Raimundo, out of band)

- Provide cred values into `~/.config/nanoclaw/group-secrets/_shared.env` and
  each `<folder>.env`.
- Ensure a OneCLI agent exists per new group (or opt into
  `useSubscriptionAuth`) for Anthropic credentials.
- Create the three Telegram groups so they can be registered.

## Risks & mitigations

| Risk | Mitigation |
|---|---|
| A scoped group accidentally also receives host-wide creds | The skip is gated strictly on `scopedSecrets === true` and unit-tested; default/absent behavior is unchanged. |
| Missing `<folder>.env` silently yields a credential-less container | Fail-soft **with a warning** (matches existing AWS-absent behavior); manual acceptance step catches it. |
| nexus borrowing kwara AWS broadens kwara's blast radius | nexus's `<folder>.env` contains kwara AWS keys scoped to EC2 launch only; document intent; consider a least-privilege EC2-only IAM identity when Raimundo provisions creds. |
| `production` is the default branch — accidental pushes to a live business | CLAUDE.md template hard-states feature-branch-only + PR workflow; no automation pushes to `production`. |
| Container image lacks vercel/railway CLIs | Added to Dockerfile in this work; rebuild enforced. |
| Env-var suppression alone leaves host ~/.aws file mounted | scopedSecrets also drops the host credential directory mounts in buildVolumeMounts; covered by a container-runner regression test. |

## Acceptance criteria

1. `scopedSecrets: true` group: container env contains only `_shared.env` +
   `<folder>.env` values; no host-wide AWS/GH/image-key bleed. Host credential directory mounts (~/.aws, ~/.gmail-mcp, ~/.google-service-account) are also absent for scopedSecrets groups.
2. `scopedSecrets` unset: behavior byte-for-byte unchanged (existing tests pass;
   kalendme and others unaffected).
3. Each of the three channels can run a tier-1 check against its repo and a
   tier-2 `test-env` that launches EC2 in the correct AWS account.
4. Root + `src/` `CLAUDE.md` updated; new + extended tests pass; container image
   rebuilt with vercel/railway CLIs.
