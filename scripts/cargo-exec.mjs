#!/usr/bin/env node
// Runs the Cargo toolchain without requiring it on PATH.
//
// Resolution: a set OPENCHATCUT_CARGO is validated and used exclusively (a missing
// path is an error, never a silent fallback); otherwise `cargo` on PATH, then the
// rustup-managed %USERPROFILE%\.cargo\bin\cargo.exe. Build scripts that run with a
// stripped PATH (CI, desktop packaging) then get the same cargo the user's shell would use.
// Every argv is forwarded untouched and cargo's exit code is preserved.
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const env = { ...process.env };
const home = env.USERPROFILE || env.HOME || homedir();
if (!env.CARGO_HOME) env.CARGO_HOME = join(home, '.cargo');
if (!env.RUSTUP_HOME) env.RUSTUP_HOME = join(home, '.rustup');

const windows = process.platform === 'win32';
const exeName = windows ? 'cargo.exe' : 'cargo';
const pathValue = env.PATH ?? env.Path ?? env.path ?? '';

// An explicit override is a contract, not a hint: a typo must fail loudly instead
// of silently running some other cargo. Only unset/empty means "resolve normally".
const override = env.OPENCHATCUT_CARGO;
if (override) {
  let isFile = false;
  try {
    isFile = statSync(override).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    console.error(
      `cargo-exec: OPENCHATCUT_CARGO is set to "${override}", which is not an existing file. `
      + 'Fix or unset OPENCHATCUT_CARGO.',
    );
    process.exit(127);
  }
}

const candidates = [
  override,
  ...pathValue.split(delimiter).filter(Boolean).map((dir) => join(dir, exeName)),
  join(env.CARGO_HOME, 'bin', exeName),
].filter(Boolean);
const seen = new Set();
const cargo = candidates.find((candidate) => {
  const key = windows ? candidate.toLowerCase() : candidate;
  if (seen.has(key) || !existsSync(candidate)) return false;
  seen.add(key);
  return true;
});

if (!cargo) {
  console.error(
    'cargo-exec: cargo not found. Set OPENCHATCUT_CARGO to the cargo executable, '
    + `add its directory to PATH, or install Rust into ${join(env.CARGO_HOME, 'bin')}.`,
  );
  process.exit(127);
}

const result = spawnSync(cargo, process.argv.slice(2), { stdio: 'inherit', env });
if (result.error) {
  console.error(`cargo-exec: failed to run ${cargo}: ${result.error.message}`);
  process.exit(127);
}
if (result.signal) {
  console.error(`cargo-exec: ${cargo} terminated by signal ${result.signal}`);
  process.exit(1);
}
process.exit(result.status ?? 0);
