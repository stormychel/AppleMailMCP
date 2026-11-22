//
//  node-check.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 22/11/2026.
//
//  Imported first by every entry point (#128). node:sqlite on an older Node
//  lacks APIs db.ts relies on (enableDefensive), which surfaced as a TypeError
//  deep in a session. Fail at startup with the version found instead.
//

/** Same range as package.json "engines": ^24.12.0 || >=25.1.0. */
export function nodeSupported(version: string): boolean {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  if (major === 24) return minor >= 12;
  if (major === 25) return minor >= 1;
  return major > 25;
}

if (!nodeSupported(process.versions.node)) {
  process.stderr.write(
    `AppleMailMCP needs Node >= 24.12 (or >= 25.1), found ${process.versions.node} at ${process.execPath}.\n` +
      `Register the servers with a supported node by its absolute path, e.g. /opt/homebrew/opt/node/bin/node.\n`,
  );
  process.exit(1);
}
