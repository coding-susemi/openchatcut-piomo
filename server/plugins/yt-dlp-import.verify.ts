import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildYtDlpArgs, formatYtDlpSection, isVideoPageHost, mediaKindFromImport, normalizeRange, parseTimecode,
} from '../../shared/yt-dlp.ts';
import { ytDlpBin } from '../media-binaries.ts';
import { runYtDlp } from './yt-dlp-binary.ts';
import { shouldUseYtDlp, ytDlpFailureMessage } from './yt-dlp-import.ts';

assert.equal(parseTimecode('12:30'), 750);
assert.equal(parseTimecode('1:02:03'), 3723);
assert.equal(parseTimecode('1:02:03.5'), 3723.5);
assert.equal(parseTimecode('90'), 90);
assert.equal(parseTimecode('90.5'), 90.5);
assert.equal(parseTimecode(750), 750);
assert.equal(parseTimecode('1:75'), null);
assert.equal(parseTimecode('12:30:'), null);
assert.equal(parseTimecode(''), null);
assert.equal(parseTimecode('abc'), null);
assert.equal(parseTimecode(-1), null);

assert.deepEqual(normalizeRange(undefined, undefined), { range: null });
assert.deepEqual(normalizeRange('12:30', '14:00'), { range: { startSeconds: 750, endSeconds: 840 } });
assert.deepEqual(normalizeRange(750, 840), { range: { startSeconds: 750, endSeconds: 840 } });
assert.equal(normalizeRange('12:30', undefined).error, 'startTime and endTime must be provided together');
assert.equal(normalizeRange(undefined, '14:00').error, 'startTime and endTime must be provided together');
assert.match(normalizeRange('14:00', '12:30').error ?? '', /later than startTime/);
assert.match(normalizeRange('12:30', '12:30').error ?? '', /later than startTime/);
assert.match(normalizeRange('nope', '14:00').error ?? '', /invalid startTime/);

assert.equal(formatYtDlpSection({ startSeconds: 750, endSeconds: 840 }), '*0:12:30-0:14:00');
assert.equal(formatYtDlpSection({ startSeconds: 0, endSeconds: 5.5 }), '*0:00:00-0:00:05.500');

const args = buildYtDlpArgs({
  url: 'https://www.youtube.com/watch?v=abc123',
  outputTemplate: '/tmp/%(title)s-%(id)s.%(ext)s',
  ffmpegPath: 'C:\\ffmpeg\\ffmpeg.exe',
  range: { startSeconds: 750, endSeconds: 840 },
  proxyUrl: 'http://127.0.0.1:7890',
});
assert.deepEqual(args.slice(-2), ['--', 'https://www.youtube.com/watch?v=abc123']);
assert.ok(args.includes('*0:12:30-0:14:00'));
assert.ok(args.includes('--force-keyframes-at-cuts'));
assert.ok(args.includes('--ffmpeg-location'));
assert.ok(args.includes('C:\\ffmpeg\\ffmpeg.exe'));
assert.ok(args.includes('--proxy'));
assert.ok(args.includes('http://127.0.0.1:7890'));
assert.ok(args.includes('--no-playlist'));
assert.ok(args.includes('--merge-output-format'));
assert.ok(args.includes('--windows-filenames'));
assert.ok(!args.includes('--restrict-filenames'));

const noRange = buildYtDlpArgs({
  url: 'https://youtu.be/abc123',
  outputTemplate: '/tmp/a.%(ext)s',
  ffmpegPath: 'ffmpeg',
});
assert.ok(!noRange.includes('--download-sections'));
assert.ok(!noRange.includes('--proxy'));

assert.equal(isVideoPageHost('https://www.youtube.com/watch?v=abc'), true);
assert.equal(isVideoPageHost('https://youtu.be/abc'), true);
assert.equal(isVideoPageHost('https://m.youtube.com/watch?v=abc'), true);
assert.equal(isVideoPageHost('https://cdn.example.com/a.mp4'), false);
assert.equal(isVideoPageHost('https://example.com/watch'), false);

assert.equal(shouldUseYtDlp('https://cdn.example.com/a.mp4', null), false);
assert.equal(shouldUseYtDlp('https://cdn.example.com/a.mp4', { startSeconds: 1, endSeconds: 2 }), true);
assert.equal(shouldUseYtDlp('https://www.youtube.com/watch?v=abc', null), true);

assert.equal(mediaKindFromImport('video/mp4', 'x'), 'video');
assert.equal(mediaKindFromImport('audio/mpeg', 'x'), 'audio');
assert.equal(mediaKindFromImport('image/jpeg', 'x'), 'image');
assert.equal(mediaKindFromImport(null, 'clip.m4a'), 'audio');
assert.equal(mediaKindFromImport(undefined, 'photo.webp'), 'image');
assert.equal(mediaKindFromImport('', 'clip.webm'), 'video');

assert.match(ytDlpFailureMessage("Sign in to confirm you're not a bot", ''), /sign-in or bot check/);
assert.match(ytDlpFailureMessage('ERROR: Private video', ''), /not downloadable/);
assert.match(ytDlpFailureMessage('ERROR: Unsupported URL', ''), /could not find a downloadable video/);
assert.match(ytDlpFailureMessage('ERROR: something odd', ''), /something odd/);

const root = mkdtempSync(join(tmpdir(), 'yt-dlp-verify-'));
try {
  const override = join(root, 'custom-yt-dlp.exe');
  writeFileSync(override, 'binary');
  process.env.OPENCHATCUT_YTDLP = override;
  assert.equal(ytDlpBin(), override);
  delete process.env.OPENCHATCUT_YTDLP;
  const resolved = ytDlpBin();
  assert.match(resolved, /yt-dlp[\\/][^\\/]+[\\/]yt-dlp(?:\.exe)?$/);
  if (existsSync(resolved)) {
    const version = await runYtDlp(resolved, ['--version'], { timeoutMs: 30_000 });
    assert.equal(version.code, 0, version.stderr);
    assert.match(version.stdout.trim(), /^\d{4}\.\d{2}\.\d{2}/);
    console.log(`yt-dlp binary smoke: ${version.stdout.trim()} (${resolved})`);
  } else {
    console.log(`yt-dlp binary is not provisioned at ${resolved}; run npm run sync:yt-dlp for the binary smoke`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('yt-dlp import checks passed (timecodes, ranges, args, host routing, binary smoke)');
