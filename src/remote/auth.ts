//
//  auth.ts
//  AppleMailMCP
//
//  Path and bearer checks. Both compare SHA-256 digests so the time taken does
//  not depend on how much of the secret matched, or on its length.
//

import { createHash, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";

export const KEYCHAIN_SERVICE = "applemail-remote";
export const KEYCHAIN_ACCOUNT = "bearer";
export const KEYCHAIN_SECRET_ACCOUNT = "secret-path";
export const TOKEN_ENV = "APPLEMAIL_REMOTE_TOKEN";
export const SECRET_PATH_ENV = "APPLEMAIL_REMOTE_SECRET_PATH";

export function credentialsMatch(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function bearerOk(header: string | undefined, token: string): boolean {
  if (!token) return false;
  const given = (header ?? "").replace(/^Bearer\s+/i, "").trim();
  return credentialsMatch(given, token);
}

export function pathOk(pathname: string, secret: string): boolean {
  return credentialsMatch(pathname, `/${secret}/mcp`);
}

export function tokenIsStrong(token: string): boolean {
  return token.length >= 16 && token.length <= 512;
}

export function secretIsStrong(secret: string): boolean {
  return /^[A-Za-z0-9_-]{16,128}$/.test(secret);
}

function keychainItem(account: string): string {
  if (process.platform !== "darwin") return "";
  try {
    const out = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
    );
    return out.trim();
  } catch {
    return "";
  }
}

/**
 * Token from APPLEMAIL_REMOTE_TOKEN, otherwise the login keychain on macOS.
 * Never logs the value. Does not copy a keychain token into process.env.
 */
export function loadToken(): string {
  return process.env[TOKEN_ENV] || keychainItem(KEYCHAIN_ACCOUNT);
}

/**
 * Secret path from APPLEMAIL_REMOTE_SECRET_PATH, otherwise the login keychain.
 * GrokBotMCP kept it in a .env beside the code; a deploy here replaces the
 * code directory, so it lives beside the token instead.
 */
export function loadSecretPath(): string {
  return process.env[SECRET_PATH_ENV] || keychainItem(KEYCHAIN_SECRET_ACCOUNT);
}

/** Drop secrets from the process environment so children and `ps e` cannot see them. */
export function unsetSecrets(): void {
  delete process.env[TOKEN_ENV];
  delete process.env[SECRET_PATH_ENV];
}

export function tokenPresent(): boolean {
  if (tokenIsStrong(process.env[TOKEN_ENV] ?? "")) return true;
  if (process.platform !== "darwin") return false;
  try {
    execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT],
      { stdio: "ignore", timeout: 5000 },
    );
    return true;
  } catch {
    return false;
  }
}
