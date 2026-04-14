/**
 * Gmail OAuth token refresh and re-authentication.
 *
 * Two levels of robustness:
 *  1. ensureGmailTokensFresh() — proactively refreshes the access token
 *     before a container spawn so the mounted credentials are always valid.
 *  2. gmailReauth() — full re-auth flow when the refresh token itself has
 *     expired. Generates an OAuth consent URL, starts a temporary HTTP
 *     server for the callback, and sends the URL to the user via their
 *     main channel so they can click and authorize.
 */

import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { URL } from 'url';

import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';

import { logger } from './logger.js';

const CRED_DIR = path.join(os.homedir(), '.gmail-mcp');
const KEYS_PATH = path.join(CRED_DIR, 'gcp-oauth.keys.json');
const TOKENS_PATH = path.join(CRED_DIR, 'credentials.json');

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.settings.basic',
];

// Port for the temporary OAuth callback server
const CALLBACK_PORT = 18492;
// How long to wait for the user to complete OAuth (5 minutes)
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;

function loadOAuth2Client(): OAuth2Client | null {
  if (!fs.existsSync(KEYS_PATH) || !fs.existsSync(TOKENS_PATH)) {
    return null;
  }

  const keys = JSON.parse(fs.readFileSync(KEYS_PATH, 'utf-8'));
  const clientConfig = keys.installed || keys.web || keys;
  const { client_id, client_secret } = clientConfig;

  // Use localhost callback for re-auth flow
  return new google.auth.OAuth2(
    client_id,
    client_secret,
    `http://localhost:${CALLBACK_PORT}/oauth/callback`,
  );
}

/**
 * Force-refresh the Gmail access token and persist to disk.
 * Call before mounting credentials into a container.
 *
 * Returns true if tokens are now fresh, false if refresh failed
 * (caller should trigger full re-auth).
 */
export async function ensureGmailTokensFresh(): Promise<boolean> {
  if (!fs.existsSync(KEYS_PATH) || !fs.existsSync(TOKENS_PATH)) {
    logger.debug('Gmail credentials not found, skipping token refresh');
    return false;
  }

  try {
    const tokens = JSON.parse(fs.readFileSync(TOKENS_PATH, 'utf-8'));

    // Check if access token is still valid (with 5-min buffer)
    const expiryDate = tokens.expiry_date || 0;
    const bufferMs = 5 * 60 * 1000;
    if (expiryDate > Date.now() + bufferMs) {
      logger.debug('Gmail access token still valid, no refresh needed');
      return true;
    }

    if (!tokens.refresh_token) {
      logger.warn('Gmail credentials missing refresh_token');
      return false;
    }

    const client = loadOAuth2Client();
    if (!client) return false;

    client.setCredentials(tokens);

    // Force token refresh
    const { credentials } = await client.refreshAccessToken();

    // Merge new tokens and persist
    const updated = { ...tokens, ...credentials };
    fs.writeFileSync(TOKENS_PATH, JSON.stringify(updated, null, 2));

    logger.info(
      { expiryDate: credentials.expiry_date },
      'Gmail access token refreshed before container spawn',
    );
    return true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Detect refresh token expiry / revocation
    if (
      msg.includes('invalid_grant') ||
      msg.includes('Token has been expired or revoked')
    ) {
      logger.error(
        'Gmail refresh token expired or revoked — full re-auth needed',
      );
    } else {
      logger.error({ err }, 'Failed to refresh Gmail access token');
    }
    return false;
  }
}

/**
 * Start full OAuth re-authorization flow.
 *
 * 1. Generates a consent URL.
 * 2. Calls sendUrl() so the caller can deliver it to the user (e.g. via Telegram).
 * 3. Starts a temporary HTTP server to receive the OAuth callback.
 * 4. Exchanges the auth code for tokens, persists them.
 *
 * Returns true if re-auth completed, false on timeout or error.
 */
export async function gmailReauth(
  sendUrl: (url: string) => Promise<void>,
): Promise<boolean> {
  const client = loadOAuth2Client();
  if (!client) {
    logger.error('Cannot start Gmail re-auth: OAuth keys not found');
    return false;
  }

  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent', // Force new refresh token
    scope: SCOPES,
  });

  logger.info('Gmail re-auth flow started, sending auth URL to user');
  await sendUrl(authUrl);

  return new Promise<boolean>((resolve) => {
    let resolved = false;

    const server = http.createServer(async (req, res) => {
      if (resolved) {
        res.writeHead(200);
        res.end('Already processed.');
        return;
      }

      const reqUrl = new URL(
        req.url || '/',
        `http://localhost:${CALLBACK_PORT}`,
      );

      if (reqUrl.pathname !== '/oauth/callback') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const code = reqUrl.searchParams.get('code');
      const error = reqUrl.searchParams.get('error');

      if (error) {
        logger.error({ error }, 'Gmail OAuth callback returned error');
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h2>Authorization failed.</h2><p>You can close this tab.</p>');
        resolved = true;
        server.close();
        resolve(false);
        return;
      }

      if (!code) {
        res.writeHead(400);
        res.end('Missing authorization code');
        return;
      }

      try {
        const { tokens } = await client.getToken(code);
        fs.mkdirSync(CRED_DIR, { recursive: true });
        fs.writeFileSync(TOKENS_PATH, JSON.stringify(tokens, null, 2));

        logger.info('Gmail re-auth successful, new tokens saved');

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          '<h2>Gmail re-authorized successfully!</h2><p>You can close this tab. NanoClaw will use the new credentials automatically.</p>',
        );

        resolved = true;
        server.close();
        resolve(true);
      } catch (err) {
        logger.error({ err }, 'Failed to exchange Gmail auth code for tokens');
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end('<h2>Token exchange failed.</h2><p>Check NanoClaw logs.</p>');
        resolved = true;
        server.close();
        resolve(false);
      }
    });

    server.listen(CALLBACK_PORT, '0.0.0.0', () => {
      logger.info(
        { port: CALLBACK_PORT },
        'Gmail OAuth callback server listening',
      );
    });

    server.on('error', (err) => {
      logger.error({ err }, 'Gmail OAuth callback server error');
      if (!resolved) {
        resolved = true;
        resolve(false);
      }
    });

    // Timeout — don't leave the server running forever
    setTimeout(() => {
      if (!resolved) {
        logger.warn('Gmail re-auth timed out (user did not complete OAuth)');
        resolved = true;
        server.close();
        resolve(false);
      }
    }, AUTH_TIMEOUT_MS);
  });
}
