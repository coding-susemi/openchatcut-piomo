import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildYtDlpArgs, formatYtDlpSection, isVideoPageHost, isYtDlpCookieMode, mediaKindFromImport,
  normalizeRange, parseTimecode, validateNetscapeCookies, YT_DLP_COOKIES_MAX_BYTES,
} from '../../shared/yt-dlp.ts';
import { ytDlpBin } from '../media-binaries.ts';
import { runYtDlp, resolveNodeRuntime } from './yt-dlp-binary.ts';
import {
  shouldRetryYtDlpWithCookies, shouldUseYtDlp, ytDlpFailure, ytDlpFailureMessage,
} from './yt-dlp-import.ts';
import {
  deleteYtCookies, hasFirefoxProfileIn, readYtCookiesStatus, saveYtCookies,
  YtCookiesValidationError, ytCookiesPath,
} from './yt-dlp-cookies.ts';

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

assert.equal(isYtDlpCookieMode('auto'), true);
assert.equal(isYtDlpCookieMode('none'), true);
assert.equal(isYtDlpCookieMode('firefox'), true);
assert.equal(isYtDlpCookieMode('cookies-file'), true);
assert.equal(isYtDlpCookieMode('chrome'), false);
assert.equal(isYtDlpCookieMode(undefined), false);

const cookieFileArgs = buildYtDlpArgs({
  url: 'https://youtu.be/abc123',
  outputTemplate: '/tmp/a.%(ext)s',
  ffmpegPath: 'ffmpeg',
  cookiesFile: 'C:\\profiles\\yt-cookies.txt',
});
assert.deepEqual(cookieFileArgs.slice(-4), [
  '--cookies', 'C:\\profiles\\yt-cookies.txt', '--', 'https://youtu.be/abc123',
]);
const firefoxArgs = buildYtDlpArgs({
  url: 'https://youtu.be/abc123',
  outputTemplate: '/tmp/a.%(ext)s',
  ffmpegPath: 'ffmpeg',
  cookiesFromBrowser: 'firefox',
});
assert.deepEqual(firefoxArgs.slice(-4), [
  '--cookies-from-browser', 'firefox', '--', 'https://youtu.be/abc123',
]);
const bothAuthArgs = buildYtDlpArgs({
  url: 'https://youtu.be/abc123',
  outputTemplate: '/tmp/a.%(ext)s',
  ffmpegPath: 'ffmpeg',
  cookiesFile: 'jar.txt',
  cookiesFromBrowser: 'firefox',
});
assert.ok(bothAuthArgs.includes('--cookies'));
assert.ok(!bothAuthArgs.includes('--cookies-from-browser'));
const jsRuntimeArgs = buildYtDlpArgs({
  url: 'https://youtu.be/abc123',
  outputTemplate: '/tmp/a.%(ext)s',
  ffmpegPath: 'ffmpeg',
  jsRuntime: 'C:\\Program Files\\nodejs\\node.exe',
  remoteComponents: 'ejs:github',
});
assert.deepEqual(jsRuntimeArgs.slice(-6), [
  '--js-runtimes', 'node:C:\\Program Files\\nodejs\\node.exe',
  '--remote-components', 'ejs:github', '--', 'https://youtu.be/abc123',
]);
const noJsRuntimeArgs = buildYtDlpArgs({
  url: 'https://youtu.be/abc123',
  outputTemplate: '/tmp/a.%(ext)s',
  ffmpegPath: 'ffmpeg',
});
assert.ok(!noJsRuntimeArgs.includes('--js-runtimes'));
assert.ok(!noJsRuntimeArgs.includes('--remote-components'));
const nodeRuntime = resolveNodeRuntime();
assert.ok(nodeRuntime && existsSync(nodeRuntime), 'node runtime must resolve to an existing executable');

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
assert.match(
  ytDlpFailureMessage('ERROR: [youtube] x: Join this channel to get access to members-only content', ''),
  /members-only/i,
);
assert.equal(
  ytDlpFailure('ERROR: [youtube] x: Join this channel to get access to members-only content', '').code,
  'members_only',
);
assert.equal(ytDlpFailure('ERROR: Failed to decrypt with DPAPI', '').code, 'cookie_auth_required');
assert.equal(
  ytDlpFailure(
    'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser\nERROR: [youtube] x: Join this channel to get access to members-only content',
    '',
  ).code,
  'cookie_auth_required',
);
assert.match(
  ytDlpFailureMessage('WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated', ''),
  /rotated/i,
);
assert.equal(ytDlpFailure("Sign in to confirm you're not a bot", '').code, 'sign_in_required');
assert.equal(ytDlpFailure('ERROR: something odd', '').code, 'ytdlp_failed');
assert.equal(shouldRetryYtDlpWithCookies('members_only'), true);
assert.equal(shouldRetryYtDlpWithCookies('sign_in_required'), true);
assert.equal(shouldRetryYtDlpWithCookies('cookie_auth_required'), true);
assert.equal(shouldRetryYtDlpWithCookies('ytdlp_failed'), false);
assert.match(
  ytDlpFailureMessage('WARNING: [youtube] No supported JavaScript runtime could be found; n challenge solving failed', ''),
  /JavaScript runtime/,
);

const cookieFixture = '# Netscape HTTP Cookie File\n'
  + '.youtube.com\tTRUE\t/\tTRUE\t1900000000\tSID\tvalue123\n'
  + '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1900000000\tHSID\tvalue456\n';
assert.deepEqual(validateNetscapeCookies(cookieFixture), { ok: true, lineCount: 2 });
assert.equal(validateNetscapeCookies('').ok, false);
assert.equal(validateNetscapeCookies('<html>not cookies</html>').ok, false);
assert.equal(validateNetscapeCookies('.youtube.com\tTRUE\t/\tTRUE\t1900000000\tSID').ok, false);
assert.equal(validateNetscapeCookies(cookieFixture.replace(/\t/g, ' ')).ok, false);
assert.equal(validateNetscapeCookies(cookieFixture, 10).ok, false);
assert.ok(YT_DLP_COOKIES_MAX_BYTES >= 512 * 1024);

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

  const cookieRoot = join(root, 'cookie-profile');
  assert.equal((await readYtCookiesStatus(cookieRoot)).hasCookiesFile, false);
  const savedCookies = await saveYtCookies(cookieFixture, cookieRoot);
  assert.equal(savedCookies.lineCount, 2);
  const cookieStatus = await readYtCookiesStatus(cookieRoot);
  assert.equal(cookieStatus.hasCookiesFile, true);
  assert.equal(cookieStatus.lineCount, 2);
  assert.equal(typeof cookieStatus.hasFirefoxProfile, 'boolean');
  assert.equal(readFileSync(ytCookiesPath(cookieRoot), 'utf8'), cookieFixture);
  await assert.rejects(
    () => saveYtCookies('<html>not cookies</html>', cookieRoot),
    (error: unknown) => error instanceof YtCookiesValidationError,
  );
  assert.equal(readFileSync(ytCookiesPath(cookieRoot), 'utf8'), cookieFixture);
  await deleteYtCookies(cookieRoot);
  assert.equal((await readYtCookiesStatus(cookieRoot)).hasCookiesFile, false);

  const profilesRoot = join(root, 'firefox-profiles');
  mkdirSync(profilesRoot);
  assert.equal(await hasFirefoxProfileIn([profilesRoot]), false);
  mkdirSync(join(profilesRoot, 'abc123.default-release'));
  assert.equal(await hasFirefoxProfileIn([profilesRoot]), true);
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('yt-dlp import checks passed (timecodes, ranges, args, cookies, host routing, binary smoke)');
