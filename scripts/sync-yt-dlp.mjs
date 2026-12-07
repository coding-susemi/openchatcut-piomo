// Provision the official standalone yt-dlp binary used by the server's URL import.
//
// The binary is downloaded from the official yt-dlp GitHub release pinned below,
// checked against the release asset's size and sha256 BEFORE it is installed, and
// then smoke-tested with `--version`. An existing binary is trusted only when its
// provenance record still matches the pin, its bytes still hash to the recorded
// digest, and it actually reports the pinned version. A truncated download or a
// placeholder file therefore fails provisioning instead of being installed.
//
// Output: public/yt-dlp/<platform>/yt-dlp[.exe]
// The <platform> directory is shipped through extraResources (dist/), the same
// way public/whisper-cli is.
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = join(ROOT, 'public', 'yt-dlp');
export const PROVENANCE_SUFFIX = '.provenance.json';
export const VERSION = '2026.12.06';
const BASE = `https://github.com/yt-dlp/yt-dlp/releases/download/${VERSION}`;

// Pinned from the GitHub release API for VERSION:
//   curl -s https://api.github.com/repos/yt-dlp/yt-dlp/releases/tags/2026.12.06 \
//     | jq '.assets[] | select(.name|startswith("yt-dlp")) | "\(.name) \(.size) \(.digest)"'
// Regenerate both fields whenever VERSION moves. A mismatch must fail
// provisioning, never install whatever bytes arrived.
export const PLATFORMS = {
  'win32-x64': {
    asset: 'yt-dlp.exe',
    binary: 'yt-dlp.exe',
    assetBytes: 23_634_477,
    assetSha256: 'ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5',
  },
  'darwin-x64': {
    asset: 'yt-dlp_macos',
    binary: 'yt-dlp',
    assetBytes: 37_491_008,
    assetSha256: '4cc85940e10e5d7f8705d1461dba87fda6d9f703fc3ea3de978349c4492c1417',
  },
  'darwin-arm64': {
    asset: 'yt-dlp_macos',
    binary: 'yt-dlp',
    assetBytes: 37_491_008,
    assetSha256: '4cc85940e10e5d7f8705d1461dba87fda6d9f703fc3ea3de978349c4492c1417',
  },
  'linux-x64': {
    asset: 'yt-dlp_linux',
    binary: 'yt-dlp',
    assetBytes: 41_146_552,
    assetSha256: 'babeaad74de6d6457ea026b3934fff8de57e0d65a353d93895957af07c427046',
  },
};

/** Any real standalone yt-dlp build is tens of MB; this rejects stubs and truncations. */
export const MIN_YTDLP_BINARY_BYTES = 1_000_000;

function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Reject downloaded bytes before they are written anywhere. Pure. */
export function assetProblem(bytes, spec) {
  if (bytes.length !== spec.assetBytes) {
    return `asset is ${bytes.length} bytes, pinned size is ${spec.assetBytes}`;
  }
  const digest = sha256Of(bytes);
  if (digest !== spec.assetSha256) {
    return `asset sha256 ${digest} does not match the pinned ${spec.assetSha256}`;
  }
  return null;
}

/** `yt-dlp --version` prints the release tag (e.g. 2026.12.06) on stdout. Pure. */
export function versionProbeProblem(code, output, expected = VERSION) {
  if (code !== 0) return `\`--version\` exited ${code}`;
  const value = output.trim().split(/\r?\n/)[0] ?? '';
  if (!/^\d{4}\.\d{2}\.\d{2}/.test(value)) return '`--version` output is not a yt-dlp version';
  if (value !== expected) return `binary reports ${value}, pinned version is ${expected}`;
  return null;
}

/**
 * Decide whether an already-provisioned binary can be trusted. Pure;
 * `binary` and `probe` are null when the caller could not gather them.
 */
export function provisionedProblem({ expected, record, binary, probe }) {
  if (!record) return 'no provenance record';
  if (record.source !== 'override') {
    if (record.version !== expected.version) {
      return `provisioned from ${record.version ?? 'an unrecorded version'}, want ${expected.version}`;
    }
    if (record.assetSha256 !== expected.assetSha256) {
      return 'provenance asset digest does not match the pinned digest';
    }
  }
  if (!binary) return 'binary is missing';
  if (binary.bytes < MIN_YTDLP_BINARY_BYTES) {
    return `binary is only ${binary.bytes} bytes (minimum ${MIN_YTDLP_BINARY_BYTES})`;
  }
  if (!binary.executable) return 'binary is not executable';
  if (binary.sha256 !== record.binarySha256) return 'binary does not match its provenance digest';
  return probe?.problem ?? null;
}

async function fetchAsset(url) {
  let response = await fetch(url, { redirect: 'follow' });
  if (response.status === 618) {
    // GitHub's release CDN occasionally answers 618; one cache-busted retry is enough.
    await response.body?.cancel();
    const retryUrl = new URL(url);
    retryUrl.searchParams.set('openchatcut-retry', String(Date.now()));
    response = await fetch(retryUrl.href, { cache: 'no-store', redirect: 'follow' });
  }
  if (!response.ok) throw new Error(`download failed ${response.status} for ${url}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function readProvenance(binPath) {
  try {
    const parsed = JSON.parse(await readFile(binPath + PROVENANCE_SUFFIX, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function inspectBinary(binPath) {
  try {
    const info = await stat(binPath);
    if (!info.isFile()) return null;
    return {
      bytes: info.size,
      executable: process.platform === 'win32' || (info.mode & 0o111) !== 0,
      sha256: sha256Of(await readFile(binPath)),
    };
  } catch {
    return null;
  }
}

async function probeVersion(binPath) {
  const { execFile } = await import('node:child_process');
  return await new Promise((resolve) => {
    execFile(binPath, ['--version'], { timeout: 30_000, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      const output = `${stdout ?? ''}${stderr ?? ''}`;
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ output, problem: versionProbeProblem(code, output) });
    });
  });
}

async function installedRecord(binPath, source, spec, extra = {}) {
  const binary = await inspectBinary(binPath);
  if (!binary) throw new Error(`yt-dlp missing after provisioning: ${binPath}`);
  return {
    version: VERSION,
    platform: `${process.platform}-${process.arch}`,
    source,
    asset: spec.asset ?? null,
    assetSha256: spec.assetSha256 ?? null,
    binaryBytes: binary.bytes,
    binarySha256: binary.sha256,
    recordedAt: new Date().toISOString(),
    ...extra,
  };
}

async function writeProvenance(binPath, record) {
  await writeFile(binPath + PROVENANCE_SUFFIX, `${JSON.stringify(record, null, 2)}\n`);
}

async function provisionFromAsset(binPath, spec, platformKey) {
  const url = `${BASE}/${spec.asset}`;
  console.log(`[yt-dlp] downloading ${url}`);
  const bytes = await fetchAsset(url);
  const problem = assetProblem(bytes, spec);
  if (problem) throw new Error(`refusing ${spec.asset}: ${problem}`);
  const temporary = `${binPath}.${process.pid}.download`;
  await mkdir(dirname(binPath), { recursive: true });
  await writeFile(temporary, bytes);
  await rm(binPath, { force: true });
  await rename(temporary, binPath);
  if (process.platform !== 'win32') await chmod(binPath, 0o755);
  return await installedRecord(binPath, 'asset', spec, { asset: spec.asset });
}

async function provisionFromOverride(override, binPath, spec) {
  console.log(`[yt-dlp] using override ${override}`);
  await mkdir(dirname(binPath), { recursive: true });
  await writeFile(binPath, await readFile(override));
  if (process.platform !== 'win32') await chmod(binPath, 0o755);
  const record = await installedRecord(binPath, 'override', spec, { overridePath: override });
  return { ...record, version: null };
}

async function inspectProvisioned(binPath, spec) {
  const record = await readProvenance(binPath);
  const binary = await inspectBinary(binPath);
  const probe = binary && record?.source !== 'override' ? await probeVersion(binPath) : null;
  return {
    expected: { version: VERSION, assetSha256: spec.assetSha256 },
    record,
    binary,
    probe,
    problem: provisionedProblem({ expected: { version: VERSION, assetSha256: spec.assetSha256 }, record, binary, probe }),
  };
}

async function main() {
  const platformKey = `${process.platform}-${process.arch}`;
  const spec = PLATFORMS[platformKey];
  if (!spec) {
    // The app only packages yt-dlp for the targets listed above; a host build on
    // an unlisted platform must not fail predev/prebuild.
    console.log(`[yt-dlp] no standalone asset for ${platformKey}; skipping provisioning`);
    return;
  }
  const targetDir = join(OUT_DIR, platformKey);
  const binPath = join(targetDir, spec.binary);
  const override = process.env.OPENCHATCUT_YTDLP?.trim();

  if (!override) {
    const state = await inspectProvisioned(binPath, spec);
    if (!state.problem) {
      console.log(`[yt-dlp] ${platformKey} verified at ${binPath} (${VERSION})`);
      return;
    }
    console.log(`[yt-dlp] re-provisioning ${platformKey}: ${state.problem}`);
    const record = await provisionFromAsset(binPath, spec, platformKey);
    await writeProvenance(binPath, record);
    const after = await inspectProvisioned(binPath, spec);
    if (after.problem) {
      await rm(binPath, { force: true });
      await rm(binPath + PROVENANCE_SUFFIX, { force: true });
      throw new Error(`${binPath} failed verification after provisioning: ${after.problem}`);
    }
    console.log(`[yt-dlp] ${platformKey} ready at ${binPath} (${record.binaryBytes} bytes, ${VERSION})`);
    return;
  }

  await mkdir(targetDir, { recursive: true });
  const record = await provisionFromOverride(override, binPath, spec);
  await writeProvenance(binPath, record);
  const after = await inspectProvisioned(binPath, spec);
  if (after.problem) {
    await rm(binPath, { force: true });
    await rm(binPath + PROVENANCE_SUFFIX, { force: true });
    throw new Error(`${binPath} failed verification after override provisioning: ${after.problem}`);
  }
  console.log(`[yt-dlp] ${platformKey} adopted override ${override} at ${binPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[yt-dlp] ${error.message}`);
    process.exitCode = 1;
  });
}
