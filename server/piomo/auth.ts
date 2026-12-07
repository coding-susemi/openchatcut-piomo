import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

function authStoreCandidates(): string[] {
  const dirs = [
    process.env.PI_CODING_AGENT_DIR,
    process.env.PI_AGENT_DIR,
    join(homedir(), '.pi', 'agent'),
    join(homedir(), '.omo', 'agent'),
  ].filter((dir): dir is string => Boolean(dir));
  return [...new Set(dirs.map((dir) => join(dir, 'auth.json')))];
}

/**
 * Returns provider ids only. Values in auth.json are live credentials and must
 * never leave this function.
 */
export async function readPiomoAuthenticatedProviders(): Promise<ReadonlySet<string>> {
  for (const path of authStoreCandidates()) {
    try {
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      return new Set(
        Object.keys(parsed).filter((key) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)),
      );
    } catch {
      continue;
    }
  }
  return new Set();
}
