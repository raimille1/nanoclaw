#!/usr/bin/env python3
"""
Direct OAuth flow for Henri's container — no Claude Code TUI involved.

Generates a PKCE verifier, prints the auth URL, waits for the code at
/tmp/henri-auth-code, exchanges for tokens at platform.claude.com/v1/oauth/token,
and writes the credentials.json in Claude Code's expected format.
"""
import base64
import hashlib
import json
import os
import secrets
import sys
import time
import urllib.parse
import urllib.request

CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize"
TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
REDIRECT_URI = "https://platform.claude.com/oauth/code/callback"
SCOPE = "user:inference"

CREDS_DIR = "/home/ubuntu/nanoclaw/data/sessions/whatsapp_henri/.claude"
CREDS_FILE = os.path.join(CREDS_DIR, ".credentials.json")
URL_FILE = "/tmp/henri-url"
CODE_FILE = "/tmp/henri-auth-code"
STATE_FILE = "/tmp/henri-oauth-state.json"
STATUS_FILE = "/tmp/henri-status"


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def write_status(s: str) -> None:
    with open(STATUS_FILE, "w") as f:
        f.write(s + "\n")


def step1_generate_url() -> tuple[str, str, str]:
    verifier = b64url(secrets.token_bytes(32))
    challenge = b64url(hashlib.sha256(verifier.encode()).digest())
    state = b64url(secrets.token_bytes(24))
    params = {
        "code": "true",
        "client_id": CLIENT_ID,
        "response_type": "code",
        "redirect_uri": REDIRECT_URI,
        "scope": SCOPE,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": state,
    }
    url = AUTHORIZE_URL + "?" + urllib.parse.urlencode(params)
    return url, verifier, state


def step2_exchange(code: str, verifier: str, state: str) -> dict:
    # Code from Anthropic's redirect comes as "<code>#<state>"; strip the state suffix
    actual_code = code.split("#")[0]
    body = json.dumps(
        {
            "code": actual_code,
            "state": state,
            "grant_type": "authorization_code",
            "client_id": CLIENT_ID,
            "redirect_uri": REDIRECT_URI,
            "code_verifier": verifier,
        }
    ).encode()
    req = urllib.request.Request(
        TOKEN_URL,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "claude-code-oauth/2.1.131",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="replace")
        raise SystemExit(f"token exchange failed: HTTP {e.code} — {body}")
    except urllib.error.URLError as e:
        # Network-level failures (DNS, connection refused, timeout) — surface explicitly
        raise SystemExit(f"token exchange failed: network error — {e.reason}")


def step3_write_creds(token_data: dict) -> None:
    os.makedirs(CREDS_DIR, exist_ok=True)
    expires_at_ms = int(time.time() * 1000) + (
        int(token_data.get("expires_in", 3600)) * 1000
    )
    scopes = token_data.get("scope", SCOPE).split() if token_data.get("scope") else [SCOPE]
    creds = {
        "claudeAiOauth": {
            "accessToken": token_data["access_token"],
            "refreshToken": token_data.get("refresh_token", ""),
            "expiresAt": expires_at_ms,
            "scopes": scopes,
        }
    }
    # Add subscription metadata if present in the token response
    for key in ("subscription_type", "subscriptionType", "is_max", "isMax"):
        if key in token_data:
            mapped = {
                "subscription_type": "subscriptionType",
                "is_max": "isMax",
            }.get(key, key)
            creds["claudeAiOauth"][mapped] = token_data[key]
    with open(CREDS_FILE, "w") as f:
        json.dump(creds, f, indent=2)
    os.chmod(CREDS_FILE, 0o600)


def cleanup_temp_files() -> None:
    """Remove all transient files. Verifier is token-equivalent — never linger."""
    for path in (STATE_FILE, URL_FILE, CODE_FILE):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


# Token-response keys safe to log (no secret material)
SAFE_LOG_KEYS = {
    "token_type",
    "expires_in",
    "scope",
    "subscription_type",
    "subscriptionType",
    "is_max",
    "isMax",
    "organization",
    "account",
    "token_uuid",
}


def main() -> int:
    args = sys.argv[1:]
    if args and args[0] == "phase1":
        url, verifier, state = step1_generate_url()
        # Verifier is token-equivalent — write 0600 before populating
        fd = os.open(STATE_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump({"verifier": verifier, "state": state}, f)
        with open(URL_FILE, "w") as f:
            f.write(url + "\n")
        print(url)
        return 0
    if args and args[0] == "phase2":
        if not os.path.exists(STATE_FILE):
            print("error: run phase1 first", file=sys.stderr)
            return 2
        with open(STATE_FILE) as f:
            saved = json.load(f)
        code_input = args[1] if len(args) > 1 else open(CODE_FILE).read().strip()
        token_data = step2_exchange(code_input, saved["verifier"], saved["state"])
        step3_write_creds(token_data)
        write_status("ok")
        # Print only non-secret keys so this is safe to run interactively
        safe_view = {k: v for k, v in token_data.items() if k in SAFE_LOG_KEYS}
        print(json.dumps(safe_view, indent=2))
        cleanup_temp_files()
        return 0
    print("usage: henri-oauth-direct.py phase1 | phase2 [code]", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
