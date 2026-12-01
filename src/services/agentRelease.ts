import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/*
 * The Windows agent this panel hands out.
 *
 * Two callers ask the same question - a technician on the Setup page
 * (/api/cafe/agent/download, /agent/installer) and an agent checking for an
 * update (/agent/manifest) - and both must name one build, so the answer is
 * computed here once, the way firmwareStore does it for the AirCoins boards.
 *
 * cafe-client/dist/version.txt is written by cafe-client/build.ps1 from the same
 * constant the agent reports about itself, so the panel cannot offer a "new"
 * build that is the one already running on the PC.
 */

export const AGENT_EXE = 'Aircoins_cafeclient.exe';
export const AGENT_SETUP = 'Aircoins_cafeclient-Setup.exe';

const appRoot = path.join(__dirname, '..', '..');
// A checkout, a compiled dist/ tree, and an npm start from the repo root.
const distDirs = [
  path.join(appRoot, 'cafe-client', 'dist'),
  path.join(__dirname, '..', 'cafe-client', 'dist'),
  path.join(process.cwd(), 'cafe-client', 'dist'),
];

export interface AgentRelease {
  product: string;
  version: string;
  size: number;
  sha256: string;
  builtAt: string;
  /** Absolute path of the exe to stream, or '' when nothing was built. */
  file: string;
  /** Absolute path of the setup exe, or '' when it was never built. */
  installer: string;
}

let cache: { key: string; release: AgentRelease } | null = null;

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function stamp(file: string): string {
  if (!file) return '-';
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return '-';
  }
}

/** The folder build.ps1 writes to, or '' when the panel has no build yet. */
export function agentDistDir(): string {
  for (const dir of distDirs) {
    if (isFile(path.join(dir, AGENT_EXE))) return dir;
  }
  return '';
}

/** Full path of one of the agent artifacts by plain file name, or ''. */
export function releaseFile(name: string): string {
  const dir = agentDistDir();
  if (!dir) return '';
  const full = path.join(dir, path.basename(name));
  return isFile(full) ? full : '';
}

/**
 * Everything the manifest route and the download route need, cached on the
 * mtime+size of both artifacts so a heartbeat never re-reads the file.
 */
export function readRelease(): AgentRelease | null {
  const file = releaseFile(AGENT_EXE);
  if (!file) return null;
  const installer = releaseFile(AGENT_SETUP);

  const key = `${stamp(file)}|${stamp(installer)}`;
  if (cache && cache.key === key) return cache.release;

  let version = '';
  let sha256 = '';
  let builtAt = '';
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return null;
  }

  try {
    const text = fs.readFileSync(path.join(path.dirname(file), 'version.txt'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const at = line.indexOf('=');
      if (at <= 0) continue;
      const field = line.slice(0, at).trim().toLowerCase();
      const value = line.slice(at + 1).trim();
      if (field === 'version') version = value;
      else if (field === 'sha256') sha256 = value.toLowerCase();
      else if (field === 'builtat') builtAt = value;
    }
  } catch {
    // No version.txt (an exe copied onto the box by hand): the bytes are still
    // servable, they just have to be hashed here so an agent can verify them.
  }

  if (!sha256) {
    try {
      sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch {
      return null;
    }
  }

  const release: AgentRelease = {
    product: 'AirCoins Cafe Client',
    // A build with no version.txt is still something to hand out; 0.0.0 makes
    // every installed agent report it as an upgrade rather than a downgrade.
    version: version || '0.0.0',
    size,
    sha256,
    builtAt,
    file,
    installer,
  };
  cache = { key, release };
  return release;
}

/** 1.10.0 is newer than 1.9.9, which a string comparison gets backwards. */
export function compareVersions(a: string, b: string): number {
  const left = String(a || '').trim().replace(/^v/i, '').split(/[.\-+]/).map((part) => parseInt(part, 10) || 0);
  const right = String(b || '').trim().replace(/^v/i, '').split(/[.\-+]/).map((part) => parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isNewer(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0;
}

/** What the panel tells the world it can hand out. */
export function agentReleaseVersion(): string {
  const release = readRelease();
  return release ? release.version : '0.0.0';
}
