import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeProfile } from '../runtime-profile.ts';
import { readGflowCredits } from './credits.ts';
import { parseGflowFailure, readGflowResult } from './errors.ts';
import {
  checkCreditsUser, checkDataDownload, checkDataMedia, checkImageResult, checkVideoResult, parseJsonTail,
} from './json.ts';
import { parseGflowModels, resolveModelAlias } from './models.ts';
import { buildGflowImageRequest, buildGflowVideoRequest, capVideoCredits } from './requests.ts';
import type { GflowCliResult } from './types.ts';

const cli = (code: GflowCliResult['code'], payload: unknown): GflowCliResult => ({
  code, stdout: JSON.stringify(payload), stderr: '',
});
const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  assert(result.ok, JSON.stringify(result));
  return result.value;
};

const noisy = '[log] "brace }" and balanced {noise} in preamble\nOutput:\r\n';
const nested = { images: [{ text: 'escaped " [ } and trailing \\' }] };
assert.deepEqual(unwrap(parseJsonTail(`${noisy}${JSON.stringify(nested, null, 2)}\r\n  `)), nested);
assert.deepEqual(unwrap(parseJsonTail('[log] {"ok":1}')), { ok: 1 });
for (const stdout of [
  'INFO compiling pattern "["\r\n{"credits":42}',
  String.raw`INFO pattern "escaped \" then [{" ` + '{"credits":42}',
  String.raw`INFO pattern "backslash \\" ` + '{"credits":42}',
  'INFO compiling pattern [A-Z}]\r\n{"credits":42}',
  '\x1b[32mINFO ready\x1b[0m\r\n{"credits":42}',
]) {
  assert.deepEqual(readGflowCredits({ code: 0, stdout, stderr: '' }), { available: true, balance: 42 }, stdout);
}
// With the forward depth rule an unclosed candidate is never preamble, even
// after prose. Keep the original unmatched-punctuation inputs as rejections.
for (const stdout of [
  'INFO compiling pattern "["; payload: [\r\n  1,\r\n  {"credits":42}',
  'INFO payload:\t[\r\n  1,\r\n  {"credits":42}',
  'INFO pattern [unfinished\r\n{"credits":42}',
  'INFO unmatched [\r\n{"credits":42}',
  '[log] unmatched { in preamble\nOutput:\n{"credits":42}',
  '[log] "brace }" and unmatched { in preamble\nOutput:\r\n' + JSON.stringify(nested, null, 2),
]) {
  assert.deepEqual(parseJsonTail(stdout), { ok: false, error: 'truncated_json' }, stdout);
  assert.deepEqual(readGflowCredits({ code: 0, stdout, stderr: '' }),
    { available: false, balance: null, reason: 'unavailable' }, stdout);
}
assert.deepEqual(parseJsonTail('INFO compiling pattern [A-Z}]'), { ok: false, error: 'invalid_json' });
for (const prefix of ['2026-12-08T00:00:00Z INFO ', '[2026-12-08T00:00:00Z] INFO ']) {
  assert.deepEqual(readGflowCredits({ code: 0, stdout: `${prefix}{"credits":42}`, stderr: '' }),
    { available: true, balance: 42 });
}
const truncatedArray = '[\n  1,\n  {"credits":42}';
assert.deepEqual(readGflowCredits({ code: 0, stdout: truncatedArray, stderr: '' }),
  { available: false, balance: null, reason: 'unavailable' });
const completeArray = '[{"credits":42}]';
for (const prefix of ['[INFO] ', '[WARN] ', '[ERROR] ', '[DEBUG] ', '[TRACE] ', '2026-12-08T00:00:00Z INFO ']) {
  const stdout = prefix + truncatedArray;
  assert.deepEqual(parseJsonTail(stdout), { ok: false, error: 'truncated_json' }, stdout);
  assert.deepEqual(readGflowCredits({ code: 0, stdout, stderr: '' }),
    { available: false, balance: null, reason: 'unavailable' }, stdout);
}
assert.deepEqual(parseJsonTail('[+1,\n  {"credits":42}'), { ok: false, error: 'truncated_json' });
assert.deepEqual(parseJsonTail('[INFO] ' + completeArray), { ok: true, value: [{ credits: 42 }] });
for (const stdout of [
  '[+1,\n  {"credits":42}',
  `\uFEFF${truncatedArray}`,
  '[undefined,\n  {"credits":42}]',
  '[undefined,\n  {"credits":42}',
  '{"credits":1}\n[+1,\n  {"credits":42}',
  '2026-12-08T00:00:00Z INFO [+1,\n  {"credits":42}',
]) {
  assert.equal(parseJsonTail(stdout).ok, false, stdout);
  assert.deepEqual(readGflowCredits({ code: 0, stdout, stderr: '' }),
    { available: false, balance: null, reason: 'unavailable' }, stdout);
}
const taggedCredits = '[INFO] starting\n{"credits":42}';
assert.deepEqual(readGflowCredits({ code: 0, stdout: taggedCredits, stderr: '' }), { available: true, balance: 42 });
assert.deepEqual(unwrap(parseJsonTail(completeArray)), [{ credits: 42 }]);
assert.deepEqual(readGflowCredits({ code: 0, stdout: completeArray, stderr: '' }),
  { available: false, balance: null, reason: 'unavailable' });
for (const broken of [
  truncatedArray, '{"images": [', '{"images": [{"local_path":"x"}]', '{"a":{\n  "b": 1}', '[\n  {"a":1}',
  '{"credits":42}\n{"images": [', 'prefix {"outer":{"credits":42}', '{"x":[1,]}', 'not json',
  '{"message": "unterminated\n{"credits":42}', '[1e,\n  {"credits":42}',
  '[\n  1,\n  {"credits":42}] extra', '[\n  1,\n  {"credits":42},]',
]) assert.equal(parseJsonTail(broken).ok, false, broken);
assert.deepEqual(unwrap(parseJsonTail('{"credits":1}\n[log] result: {"credits":42}')), { credits: 42 });
assert.deepEqual(parseJsonTail('x'.repeat(1024 * 1024) + '{}'), { ok: false, error: 'output_too_large' });
const polluted = unwrap(parseJsonTail('{"extra":{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}}'));
assert.deepEqual(polluted, { extra: {} });
assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);

const videoModel = (name: string, aliases: string[], durations: number[], retires_on: string | null = null) => ({
  name, aliases, durations, max_duration: Math.max(...durations), retires_on, ref_cap: 3,
});
// Pinned to the 0.115.0 catalog and usage docs, not the validators' allowlists.
const imageModels = ['nano2', 'nano-pro', 'image4', 'nano2-lite'];
const imageAspects = ['9:16', '16:9', '1:1', '4:3', '3:4'];
const videoAspects = ['9:16', '16:9'];
const catalog = {
  image: {
    models: imageModels.map((alias) => ({ name: alias.toUpperCase(), aliases: [alias], default: alias === 'nano2' })),
    aspects: imageAspects.map((ratio) => ({ ratio, wire: 'ignored' })),
  },
  video: {
    models: [
      videoModel('omni_flash', ['omni-flash'], [4, 6, 8, 10], '2026-12-07'),
      videoModel('omni_1_2_flash', ['omni-1.2-flash', 'omni-1.2'], Array.from({ length: 13 }, (_, i) => i + 3)),
      videoModel('veo_3_1_lite', ['veo-lite'], [4, 6, 8]),
      videoModel('veo_3_1_fast', ['veo-fast'], [4, 6, 8], '2026-12-07'),
      videoModel('veo_3_1_quality', ['veo-quality'], [4, 6, 8], '2026-12-07'),
      videoModel('veo_3_1_lite_lower_priority', ['veo-lite-lp'], [4, 6, 8]),
    ],
    aspects: videoAspects.map((ratio) => ({ ratio })),
    tiers: ['fast', 'quality'],
  },
  ignored: { extended: true },
};
const before = unwrap(parseGflowModels(noisy + JSON.stringify(catalog), new Date('2026-12-06T23:59:59Z')));
assert(resolveModelAlias(before.video, 'omni-flash'));
const at = new Date('2026-12-07T00:00:00Z');
const models = unwrap(parseGflowModels(JSON.stringify(catalog), at));
assert.deepEqual(models.video.retiredModels.map((m) => m.alias), ['omni-flash', 'veo-fast', 'veo-quality']);
assert.deepEqual(models.video.models.map((m) => m.alias), ['omni-1.2-flash', 'veo-lite', 'veo-lite-lp']);
assert.equal(resolveModelAlias(models.video, 'omni-flash'), undefined);
assert.equal(resolveModelAlias(models.video, 'omni-1.2')?.maxDuration, 15);
assert.deepEqual(resolveModelAlias(models.video, 'veo-lite-lp')?.durations, [4, 6, 8]);
assert.equal(models.video.defaultModel?.alias, 'omni-1.2-flash');
assert.equal(models.image.defaultModel?.alias, 'nano2');
assert.deepEqual(models.image.models.map((model) => model.alias), imageModels);
assert.deepEqual(models.image.aspects, imageAspects);
assert.deepEqual(models.video.aspects, videoAspects);
const malformedCatalog = structuredClone(catalog);
malformedCatalog.video.models[0]!.retires_on = '2026-02-30';
assert.equal(parseGflowModels(JSON.stringify(malformedCatalog), at).ok, false);

const problem = (exit_code: number, fields: Record<string, unknown>) => ({
  status: 'fail', error: { type: 'https://gflow-cli.dev/errors/fixture', title: 'Fixture', exit_code, ...fields },
});
const cap = parseGflowFailure(cli(45, problem(45, { charged: 'no', quoted: 120 })), { postFence: true });
assert.deepEqual(cap, {
  exitCode: 45, charged: 'no', nextAction: 'fix_input', messageKey: 'gflow.error.creditCapExceeded',
  retryable: false, quotedCredits: 120,
});
const drift = cli(23, problem(23, { charged: 'no', next_action: 'none', retryable: false }));
assert.equal(parseGflowFailure(drift)?.charged, 'no');
assert.equal(parseGflowFailure(drift, { postFence: true })?.charged, 'maybe');
assert.equal(parseGflowFailure(drift, { postFence: true })?.nextAction, 'reconcile');
const waf = cli(10, problem(10, { charged: 'no', next_action: 'wait', retryable: false }));
assert.deepEqual(parseGflowFailure(waf), {
  exitCode: 10, charged: 'no', nextAction: 'wait', messageKey: 'gflow.error.waf',
  retryable: false, cooldownSeconds: 1800,
});
const postWaf = {
  exitCode: 10, charged: 'maybe', nextAction: 'reconcile', messageKey: 'gflow.error.waf', retryable: false,
};
assert.deepEqual(parseGflowFailure(waf, { postFence: true }), parseGflowFailure(waf));
const bareWaf = { code: 10, stdout: '', stderr: '' };
assert.deepEqual(parseGflowFailure(bareWaf), postWaf);
assert.deepEqual(parseGflowFailure(bareWaf, { postFence: false }), parseGflowFailure(waf));
assert.deepEqual(parseGflowFailure(bareWaf, { postFence: true }), postWaf);
assert.deepEqual(parseGflowFailure(cli(10, problem(10, { charged: 'unknown' }))), postWaf);
assert.deepEqual(parseGflowFailure(cli(10, problem(10, {
  charged: 'maybe', next_action: 'reconcile', retryable: false,
})), { postFence: false }), postWaf);
assert.deepEqual(parseGflowFailure(cli(10, problem(10, { charged: 'yes' }))), { ...postWaf, charged: 'yes' });
for (const [code, action, retryable] of [
  [11, 'fix_input', false], [28, 'retry', true], [36, 'none', false], [37, 'wait', false],
] as const) {
  const failure = parseGflowFailure({ code, stderr: '', stdout: '' });
  assert.equal(failure?.nextAction, action);
  assert.equal(failure?.charged, 'no');
  assert.equal(failure?.retryable, retryable);
}
assert.equal(parseGflowFailure(cli(45, problem(23, { charged: 'no' })))?.charged, 'maybe');
assert.equal(parseGflowFailure(cli(55, problem(55, { charged: 'yes', next_action: 'retry', retryable: true })))?.charged, 'yes');
assert.equal(parseGflowFailure(cli(55, problem(55, { charged: 'yes', next_action: 'retry', retryable: true })))?.retryable, false);
assert.equal(parseGflowFailure(cli(1, { status: 'fail', media_id: 'clip-0', charged: 'maybe' }))?.mediaId, 'clip-0');

const login = cli(2, problem(2, { charged: 'no', next_action: 'reauth', class: 'NoProfilesError', retryable: false }));
assert.deepEqual(readGflowCredits(login), { available: false, balance: null, reason: 'reauth' });
assert.deepEqual(readGflowCredits({ code: 2, stdout: '', stderr: login.stdout }), readGflowCredits(login));
assert.deepEqual(readGflowCredits(cli(0, { credits: 0, authenticated: true, as_of: 'fixture' })),
  { available: true, balance: 0, asOf: 'fixture' });
assert.deepEqual(readGflowCredits(cli(0, { credits: '50' })), { available: false, balance: null, reason: 'unavailable' });
assert.equal(readGflowCredits(cli(99, { credits: 50 })).available, false);
assert.equal(checkCreditsUser({ credits: -1 }), null);
assert.equal(checkCreditsUser({ credits: 5, authenticated: false }), null);

const image = { media_name: 'img-1', local_path: 'image.png', fife_url: 'https://example.test/image.png', extra: true };
assert(checkImageResult({ status: 'ok', images: [image], ignored: true }));
for (const images of [[], [null], [{ ...image, fife_url: 'file:///x' }], [{ ...image, local_path: 42 }]]) {
  assert.equal(checkImageResult({ status: 'ok', images }), null);
}
assert.equal(checkImageResult({ status: 'ok', partial: true, images: [image] }), null);
const clip = { status: 'ok', succeeded: true, media_id: 'clip-1', local_path: 'clip.mp4', quoted_credits: 10 };
assert(checkVideoResult(clip)); // The CLI uses the same result schema for all three modes.
assert.equal(checkVideoResult({ ...clip, succeeded: false }), null);
assert.equal(checkVideoResult({ ...clip, local_path: null }), null);
assert.equal(readGflowResult(cli(111, clip), checkVideoResult, { postFence: true }).ok, false);
assert.equal(readGflowResult(cli(0, problem(0, { charged: 'no' })), checkVideoResult).ok, false);
assert.equal(readGflowResult(cli(0, clip), checkVideoResult).ok, true);
const media = { media_id: 'clip-1', state: 'generated', local_files: ['clip.mp4'] };
assert(checkDataMedia(media));
assert.equal(checkDataMedia({ ...media, local_files: [null] }), null);
assert.equal(checkDataMedia({ ...media, state: 'ok' }), null);
const download = { media_id: 'clip-1', path: 'clip.mp4', bytes: 100 };
assert(checkDataDownload(download));
assert.equal(checkDataDownload({ ...download, bytes: '100' }), null);

// Use this fixture file as an existing upload: no media is read, created, or sent.
const fixtureFile = fileURLToPath(import.meta.url);
const fixtureDir = dirname(fixtureFile);
const fixtureProfile: RuntimeProfile = {
  mode: 'isolated-dev', id: 'fixture', mediaDir: fixtureDir, rootDir: fixtureDir, authDir: '',
  generationJobStore: '', keystorePath: '', projectStore: {
    legacyStorePath: '', legacyBackupPath: '', directory: '', indexPath: '', quarantineDir: '',
    readyPath: '', tombstonePath: '',
  },
};
const ctx = { outDir: fixtureDir, configuredCap: 30, balance: 21, models, runtimeProfile: fixtureProfile };
const base = { mode: 't2v', model: 'omni-1.2', durationSeconds: 15, maxCredits: 40, aspect: '9:16',
  prompt: '--no-max-credits sunrise' };
const originalStrictZeroSpend = process.env.GFLOW_STRICT_ZERO_SPEND;
delete process.env.GFLOW_STRICT_ZERO_SPEND;
const expect400 = (input: unknown, code: string, options = ctx) => {
  const result = buildGflowVideoRequest(input, options);
  assert(!result.ok);
  assert.deepEqual(result.error, { status: 400, code, messageKey: `gflow.validation.${code}` });
};
const upload = '/media/uploads/contracts.verify.ts';
expect400({ ...base, mode: 'i2v', initialFrame: upload, endFrame: upload }, 'endFrameDuration');
expect400({ ...base, mode: 'i2v' }, 'initialFrameRequired');
expect400({ ...base, endFrame: upload }, 'endFrameNotAllowed');
expect400({ ...base, initialFrame: upload }, 'framesNotAllowed');
expect400({ ...base, refImages: [upload] }, 'referencesNotAllowed');
expect400({ ...base, mode: 'i2v', initialFrame: upload, refImages: [upload] }, 'framesAndRefs');
expect400({ ...base, mode: 'r2v' }, 'referencesRequired');
expect400({ ...base, mode: 'r2v', refImages: [upload], refVideos: [upload] }, 'unsupportedReferenceType');
expect400({ ...base, mode: 'r2v', refImages: [upload], refAudios: [upload] }, 'unsupportedReferenceType');
expect400({ ...base, mode: 'i2v', initialFrame: '/media/uploads/%2e%2e%2fmissing' }, 'invalidUpload');
expect400({ ...base, mode: 'i2v', initialFrame: '/media/uploads/no-such-fixture.png' }, 'invalidUpload');
expect400({ ...base, mode: 'i2v', initialFrame: join(fixtureDir, '..', 'contracts.verify.ts') }, 'invalidUpload');
expect400({ ...base, model: 'veo-lite' }, 'invalidDuration');
expect400({ ...base, model: 'omni-flash' }, 'invalidModel');
expect400({ ...base, maxCredits: 0 }, 'invalidMaxCredits');
expect400(base, 'creditsUnavailable', { ...ctx, balance: 0 });
const strict = { ...ctx, strictZeroSpend: true };
expect400(base, 'strictZeroSpend', strict);
process.env.GFLOW_STRICT_ZERO_SPEND = '1';
expect400(base, 'strictZeroSpend');
assert(buildGflowImageRequest({ aspect: '9:16', prompt: 'B-roll' }, ctx).ok);
delete process.env.GFLOW_STRICT_ZERO_SPEND;
for (const [requested, configured, balance, expected] of [[2, 3, 4, 2], [4, 2, 3, 2], [3, 4, 2, 2]]) {
  assert.equal(unwrap(capVideoCredits(requested, configured!, balance!)), expected);
}
for (const invalid of [-1, 0, 0.5, NaN, Infinity, '10', 2 ** 53]) {
  assert.equal(capVideoCredits(invalid, 30, 40).ok, false);
}
assert.equal(capVideoCredits(10, 0, 40).ok, false);
assert.equal(capVideoCredits(10, 30, null).ok, false);
const args = unwrap(buildGflowVideoRequest(base, ctx));
assert.equal(args.maxCredits, 21);
assert.equal(args.model, 'omni-1.2-flash');
assert.deepEqual(args.argv.slice(args.argv.indexOf('--count'), args.argv.indexOf('--count') + 4),
  ['--count', '1', '--max-credits', '21']);
assert.deepEqual(args.argv.slice(-2), ['--', base.prompt]);
assert(!args.argv.includes('--no-max-credits'));
assert.deepEqual(args.argv.slice(0, 2), ['video', 't2v']);
for (const flag of ['--initial-frame', '--end-frame', '--ref']) assert(!args.argv.includes(flag));
const firstOnly = unwrap(buildGflowVideoRequest({ ...base, mode: 'i2v', initialFrame: upload }, ctx));
assert.deepEqual(firstOnly.argv.slice(-4, -2), ['--initial-frame', realpathSync(fixtureFile)]);
for (const flag of ['--end-frame', '--ref']) assert(!firstOnly.argv.includes(flag));
const paired = unwrap(buildGflowVideoRequest({
  ...base, mode: 'i2v', durationSeconds: 10, initialFrame: upload, endFrame: fixtureFile,
}, ctx));
assert.deepEqual(paired.argv.slice(-6, -2), [
  '--initial-frame', realpathSync(fixtureFile), '--end-frame', realpathSync(fixtureFile),
]);
assert.deepEqual(paired.argv.slice(0, 2), ['video', 'i2v']);
assert(!paired.argv.includes('--ref'));
const r2v = unwrap(buildGflowVideoRequest({ ...base, mode: 'r2v', refImages: [upload, fixtureFile] }, ctx));
assert.deepEqual(r2v.argv.slice(0, 2), ['video', 'r2v']);
assert.deepEqual(r2v.argv.slice(-6, -2), ['--ref', realpathSync(fixtureFile), '--ref', realpathSync(fixtureFile)]);
for (const flag of ['--initial-frame', '--end-frame']) assert(!r2v.argv.includes(flag));
for (const model of imageModels) {
  for (const aspect of imageAspects) {
    const result = unwrap(buildGflowImageRequest({ model, aspect, prompt: 'B-roll', maxCredits: 0 }, strict));
    assert.equal(result.argv[result.argv.indexOf('--model') + 1], model);
    assert.equal(result.argv[result.argv.indexOf('--aspect') + 1], aspect);
    assert(!result.argv.includes('--max-credits'));
    assert.equal(result.argv[result.argv.indexOf('--count') + 1], '1');
  }
}
assert.equal(buildGflowImageRequest({ aspect: '1:1', count: 2, prompt: 'B-roll' }, ctx).ok, false);
assert.equal(buildGflowImageRequest({ aspect: '7:4', prompt: 'B-roll' }, ctx).ok, false);
assert.equal(buildGflowImageRequest({ aspect: '1:1', prompt: ' ' }, ctx).ok, false);
if (originalStrictZeroSpend !== undefined) process.env.GFLOW_STRICT_ZERO_SPEND = originalStrictZeroSpend;

console.log('gflow contracts: parser, outcome, models, credits and argv checks passed (zero credits)');
