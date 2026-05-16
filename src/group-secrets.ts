import fs from 'fs';
import path from 'path';
import { GROUP_SECRETS_DIR } from './config.js';
import { logger } from './logger.js';

/**
 * Parse a dotenv-style file. Ignores blank lines and `#` comments, trims
 * keys/values, strips one layer of matching surrounding quotes. Missing
 * file (ENOENT) → {} silently. Other read errors → {} (logged warn). Never
 * touches process.env so secrets don't leak to child processes.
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
    if (value) result[key] = value;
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
