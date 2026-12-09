// Fails when an ArtCraft brand asset is referenced or copied into the repository.
//
// OpenChatCut ports FilmCraft's architecture and behavior only; the upstream
// ArtCraft brand marks are trademarks and are not part of the MIT OR Apache-2.0
// grant. A stray logo path, mark name, or copied asset must not enter the tree.
// The FilmCraft notice in THIRD_PARTY_NOTICES/ is attribution prose, so its file
// contents are exempt (its path is still checked).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const self = 'scripts/brand-audit.verify.mjs';
const skippedDirs = new Set(['.git', '.omo', 'node_modules']);
// Attribution prose, not a brand asset; only its filename is inspected.
const noticesDir = 'THIRD_PARTY_NOTICES/';
const patterns = ['docs/brand/', 'artcraft-logo', 'artcraft-mark'];
const posix = (path) => path.split(sep).join('/');
const violations = [];

const checkPath = (rel) => {
  for (const pattern of patterns) {
    if (rel.toLowerCase().includes(pattern)) violations.push(`${rel}: path contains ${pattern}`);
  }
};

const scanFile = (rel, full) => {
  checkPath(rel);
  if (rel.startsWith(noticesDir)) return;
  const buffer = readFileSync(full);
  if (buffer.includes(0)) return; // binary asset: its path was checked above
  const lines = buffer.toString('utf8').split('\n');
  lines.forEach((line, index) => {
    for (const pattern of patterns) {
      if (line.toLowerCase().includes(pattern)) violations.push(`${rel}:${index + 1}: ${pattern}`);
    }
  });
};

const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = posix(relative(root, full));
    if (entry.isDirectory()) {
      if (skippedDirs.has(entry.name) || rel === 'rust/target' || rel.startsWith('rust/target/')) continue;
      walk(full);
    } else if (entry.isFile() && rel !== self) {
      scanFile(rel, full);
    }
  }
};
walk(root);

violations.sort();
assert.deepEqual(
  violations,
  [],
  `${violations.length} ArtCraft brand asset reference(s) found. Remove the reference or the copied asset:\n`
  + violations.join('\n'),
);

console.log('brand audit passed: no ArtCraft brand assets referenced or copied');
