#!/usr/bin/env tsx
/**
 * One-off: register a private, isolated, subscription-auth WhatsApp group.
 *
 * Bypasses setup/register.ts because that script (a) doesn't accept
 * containerConfig and (b) destructively rewrites assistant name across every
 * group's CLAUDE.md.
 *
 * Usage:
 *   tsx scripts/register-henri.ts <phone-digits> [--name=<name>] [--folder=<folder>]
 *
 * Example:
 *   tsx scripts/register-henri.ts 5511997057576 --name=Henri --folder=whatsapp_henri
 */
import { initDatabase, setRegisteredGroup } from '../src/db.js';

interface Args {
  phone: string;
  name: string;
  folder: string;
}

function parseArgs(argv: string[]): Args {
  const positional = argv.filter((a) => !a.startsWith('--'));
  const flags = Object.fromEntries(
    argv
      .filter((a) => a.startsWith('--'))
      .map((a) => {
        const [k, v] = a.replace(/^--/, '').split('=');
        return [k, v ?? 'true'] as const;
      }),
  );
  const phone = positional[0];
  if (!phone || !/^\d{8,15}$/.test(phone)) {
    throw new Error(
      'phone number is required and must be digits-only with country code (e.g. 5511997057576)',
    );
  }
  return {
    phone,
    name: flags.name || 'Henri',
    folder: flags.folder || 'whatsapp_henri',
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const jid = `${args.phone}@s.whatsapp.net`;

  initDatabase();
  setRegisteredGroup(jid, {
    name: args.name,
    folder: args.folder,
    trigger: '',
    added_at: new Date().toISOString(),
    requiresTrigger: false,
    isMain: false,
    containerConfig: {
      isolated: true,
      useSubscriptionAuth: true,
    },
  });

  console.log(`Registered ${jid} → ${args.folder} (isolated, subscription-auth)`);
}

try {
  main();
} catch (err) {
  console.error('register-henri failed:', err instanceof Error ? err.message : err);
  process.exit(1);
}
