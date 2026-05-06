#!/usr/bin/env tsx
/**
 * One-off: register Henri's WhatsApp LID JID so the channel actually delivers
 * his messages. Background:
 *
 * Henri's first DM arrived with chat_jid `244443852603424@lid` rather than
 * the phone JID `5511997057576@s.whatsapp.net` we registered. Baileys'
 * signalRepository.lidMapping had no PN→LID mapping yet (first contact),
 * so the LID-to-phone translation in whatsapp.ts:448-481 returned the LID
 * unchanged. Result: groups[chatJid] lookup missed, message was silently
 * dropped before reaching the orchestrator.
 *
 * Fix: register the LID JID too. Both rows point to the same folder, so the
 * session and CLAUDE.md are shared.
 */
import { initDatabase, setRegisteredGroup } from '../src/db.js';

const HENRI_LID_JID = '244443852603424@lid';

initDatabase();
setRegisteredGroup(HENRI_LID_JID, {
  name: 'Henri',
  folder: 'whatsapp_henri',
  trigger: '',
  added_at: new Date().toISOString(),
  requiresTrigger: false,
  isMain: false,
  containerConfig: {
    isolated: true,
    useSubscriptionAuth: true,
  },
});
console.log(`Registered ${HENRI_LID_JID} → whatsapp_henri`);
