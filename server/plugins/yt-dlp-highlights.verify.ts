import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  clampHighlightMaxResults, clampHighlightPad, formatHighlightTime,
} from '../../shared/yt-highlights.ts';
import {
  buildHighlightScanArgs, handleYtDlpHighlights, readHighlightSources,
} from './yt-dlp-highlights.ts';
import {
  heatmapMoments, parseCaptionCues, parseLiveChat, summarizeHighlights,
} from './yt-dlp-highlight-signals.ts';

assert.equal(formatHighlightTime(3723), '1:02:03');
assert.equal(formatHighlightTime(270), '4:30');
assert.equal(formatHighlightTime(-5), '0:00');
assert.equal(clampHighlightPad(30, 20), 30);
assert.equal(clampHighlightPad(-5, 20), 0);
assert.equal(clampHighlightPad(9999, 20), 300);
assert.equal(clampHighlightPad('abc', 20), 20);
assert.equal(clampHighlightMaxResults(50), 12);
assert.equal(clampHighlightMaxResults(0), 1);
assert.equal(clampHighlightMaxResults('nope'), 8);

function chatLine(offsetMs: number, text: string, paid = false): string {
  const renderer = paid
    ? { liveChatPaidMessageRenderer: { message: { runs: [{ text }] }, purchaseAmountText: { simpleText: '$5.00' } } }
    : { liveChatTextMessageRenderer: { message: { runs: [{ text }, { emoji: { shortcuts: [':_win:'] } }] } } };
  return JSON.stringify({
    replayChatItemAction: {
      videoOffsetTimeMsec: String(offsetMs),
      actions: [{ addChatItemAction: { item: renderer } }],
    },
  });
}

const chatLines: string[] = [];
for (let index = 0; index < 40; index += 1) {
  chatLines.push(chatLine(3_000_000 + index * 400, `도끼 보스 ㅋㅋㅋ ${index}`, index === 3));
}
for (let index = 0; index < 4; index += 1) {
  chatLines.push(chatLine(6_000_000 + index * 500, `평범한 채팅 ${index}`));
}
chatLines.push('not json');
chatLines.push('{"replayChatItemAction":{"actions":[]}}');
const liveChat = chatLines.join('\n');
const parsedChat = parseLiveChat(liveChat);
assert.equal(parsedChat.length, 44, 'malformed and offset-less lines are dropped');
assert.equal(parsedChat.filter((message) => message.paid).length, 1);
assert.equal(parsedChat[0]!.atSeconds, 3000);
assert.ok(parsedChat[0]!.reaction, 'reaction tokens mark a chat message');

const vtt = [
  'WEBVTT',
  '',
  'NOTE this is a note, not a cue',
  '',
  '00:50:00.000 --> 00:50:03.000 align:start position:0%',
  '<c.colorE5E5E5>도끼 보스... 마법 신세계 ㅋㅋ</c>',
  '',
  '00:50:04.000 --> 00:50:07.000',
  '헐 진짜 대박!',
  '',
  '100:00:01,500 --> 100:00:04,000',
  'SRT style timestamp',
].join('\n');
const cues = parseCaptionCues(vtt);
assert.equal(cues.length, 3);
assert.equal(cues[0]!.startSeconds, 3000);
assert.equal(cues[0]!.text, '도끼 보스... 마법 신세계 ㅋㅋ');
assert.equal(cues[2]!.startSeconds, 360_001.5, 'SRT comma timestamps are accepted');

const heatmap = [
  { start_time: 1000, end_time: 1010, value: 0.1 },
  { start_time: 3000, end_time: 3010, value: 0.95 },
  { start_time: 6000, end_time: 6010, value: 0.4 },
  { start_time: 7000, end_time: 7010, value: 0.9 },
];
const heatmapPeaks = heatmapMoments(heatmap);
assert.equal(heatmapPeaks.length, 2, 'only strong local maxima survive the heatmap threshold');
assert.ok(heatmapPeaks.every((moment) => moment.score <= 40));

const summary = summarizeHighlights({
  title: '9h member VOD',
  durationSeconds: 7200,
  heatmap,
  liveChat,
  captions: [vtt],
}, { padBeforeSeconds: 20, padAfterSeconds: 40, maxResults: 8 });
assert.equal(summary.ok, true);
assert.ok(summary.candidates && summary.candidates.length >= 2);
assert.deepEqual(summary.signalsUsed, ['heatmap', 'live_chat', 'captions']);
const top = summary.candidates![0]!;
assert.ok(Math.abs(top.peakSeconds - 3007) <= 20, `peak should sit on the 50:00 burst, got ${top.peakSeconds}`);
assert.ok(top.signals.includes('heatmap') && top.signals.includes('live_chat') && top.signals.includes('captions'));
assert.equal(top.startSeconds, top.peakSeconds - 20);
assert.equal(top.endSeconds, top.peakSeconds + 40);
assert.ok(top.chatCount >= 10, `chat count ${top.chatCount}`);
assert.ok(top.sampleComments.length > 0 && top.sampleComments[0]!.includes('도끼'));
assert.ok(top.quote && /도끼|헐/.test(top.quote), `quote ${top.quote}`);
assert.match(top.reason, /heatmap peak \+ chat burst/);
assert.equal(top.startTime, formatHighlightTime(top.startSeconds));
assert.equal(top.id, 'h1');
for (let index = 1; index < summary.candidates!.length; index += 1) {
  const previous = summary.candidates![index - 1]!;
  const current = summary.candidates![index]!;
  assert.ok(Math.abs(current.peakSeconds - previous.peakSeconds) >= 120, 'candidates respect the separation');
}

const limited = summarizeHighlights({
  title: 'x', durationSeconds: 7200, heatmap, liveChat, captions: [vtt],
}, { padBeforeSeconds: 20, padAfterSeconds: 40, maxResults: 1 });
assert.equal(limited.candidates!.length, 1);

const atStart = summarizeHighlights({
  title: 'x', durationSeconds: 100,
  heatmap: [{ start_time: 5, end_time: 15, value: 1 }],
  liveChat: '', captions: [],
}, { padBeforeSeconds: 20, padAfterSeconds: 40, maxResults: 8 });
assert.equal(atStart.candidates![0]!.startSeconds, 0, 'padding clamps at the video start');

const atEnd = summarizeHighlights({
  title: 'x', durationSeconds: 100,
  heatmap: [{ start_time: 95, end_time: 100, value: 1 }],
  liveChat: '', captions: [],
}, { padBeforeSeconds: 20, padAfterSeconds: 40, maxResults: 8 });
assert.equal(atEnd.candidates![0]!.endSeconds, 100, 'padding clamps at the video end');

const empty = summarizeHighlights({
  title: 'clip', durationSeconds: 30, heatmap: [], liveChat: '', captions: [],
}, { padBeforeSeconds: 20, padAfterSeconds: 40, maxResults: 8 });
assert.equal(empty.ok, false);
assert.equal(empty.code, 'no_lightweight_signals');

const args = buildHighlightScanArgs({
  url: 'https://www.youtube.com/watch?v=abc',
  directory: 'C:\\tmp\\occ-hl',
  cookies: { cookiesFile: 'C:\\profile\\yt-cookies.txt' },
  proxyUrl: 'http://127.0.0.1:7890',
  jsRuntime: 'C:\\node\\node.exe',
  remoteComponents: 'ejs:github',
});
assert.ok(args.includes('--ignore-errors'));
assert.ok(args.includes('--skip-download'));
assert.ok(args.includes('--write-subs'));
assert.ok(args.includes('--write-auto-subs'));
assert.ok(args.includes('--write-info-json'));
assert.equal(args[args.indexOf('--sub-langs') + 1], 'live_chat,ko,en');
assert.equal(args[args.indexOf('--sub-format') + 1], 'vtt/best');
assert.ok(args.includes('--cookies') && args.includes('C:\\profile\\yt-cookies.txt'));
assert.ok(args.includes('--js-runtimes') && args.includes('node:C:\\node\\node.exe'));
assert.ok(args.includes('--remote-components') && args.includes('ejs:github'));
assert.deepEqual(args.slice(-2), ['--', 'https://www.youtube.com/watch?v=abc']);
assert.ok(!args.includes('--dump-single-json'), 'simulate would skip writing the subtitle and metadata files');

const firefoxArgs = buildHighlightScanArgs({
  url: 'https://youtu.be/abc', directory: '/tmp', cookies: { cookiesFromBrowser: 'firefox' },
});
assert.ok(firefoxArgs.includes('--cookies-from-browser'));
assert.ok(!firefoxArgs.includes('--js-runtimes'));

const directory = mkdtempSync(join(tmpdir(), 'occ-yt-highlights-verify-'));
try {
  writeFileSync(join(directory, 'VOD-abc.info.json'), JSON.stringify({
    title: '9h member VOD', duration: 7200, heatmap,
  }));
  writeFileSync(join(directory, 'VOD-abc.live_chat.json'), liveChat);
  writeFileSync(join(directory, 'VOD-abc.ko.vtt'), vtt);
  writeFileSync(join(directory, 'VOD-abc.en.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello\n');
  const sources = await readHighlightSources(directory);
  assert.equal(sources.title, '9h member VOD');
  assert.equal(sources.durationSeconds, 7200);
  assert.equal(sources.captions.length, 2);
  const fromDisk = summarizeHighlights(sources, {
    padBeforeSeconds: 20, padAfterSeconds: 40, maxResults: 8,
  });
  assert.equal(fromDisk.ok, true);
  assert.ok(fromDisk.candidates!.length >= 2);
} finally {
  rmSync(directory, { recursive: true, force: true });
}

const partialDirectory = mkdtempSync(join(tmpdir(), 'occ-yt-highlights-partial-'));
try {
  writeFileSync(join(partialDirectory, 'My Stream-abc.ko.vtt'), vtt);
  const partialSources = await readHighlightSources(partialDirectory, { allowMissingInfo: true });
  assert.equal(partialSources.title, 'My Stream-abc');
  assert.equal(partialSources.captions.length, 1);
  const partialSummary = summarizeHighlights(partialSources, {
    padBeforeSeconds: 20, padAfterSeconds: 40, maxResults: 8,
  });
  assert.equal(partialSummary.ok, true);
  assert.deepEqual(partialSummary.signalsUsed, ['captions']);
} finally {
  rmSync(partialDirectory, { recursive: true, force: true });
}

interface MockResponse {
  statusCode: number;
  headersSent: boolean;
  header: Record<string, string>;
  body: string;
  setHeader(name: string, value: string): void;
  end(chunk?: string): void;
}

function mockResponse(): MockResponse {
  return {
    statusCode: 0,
    headersSent: false,
    header: {},
    body: '',
    setHeader(name, value) { this.header[name] = value; },
    end(chunk) { this.body = String(chunk ?? ''); },
  };
}

async function callHandler(
  method: string,
  payload: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]) as unknown as IncomingMessage;
  Object.assign(req, { method, headers: {} });
  const res = mockResponse();
  await handleYtDlpHighlights(req, res as unknown as ServerResponse);
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') as Record<string, unknown> };
}

const wrongMethod = await callHandler('GET', {});
assert.equal(wrongMethod.status, 405);

const notVideoPage = await callHandler('POST', { url: 'https://example.com/watch' });
assert.equal(notVideoPage.status, 400);
assert.match(String(notVideoPage.body.error), /supported video page/);

const unsafeProtocol = await callHandler('POST', { url: 'file:///etc/passwd' });
assert.equal(unsafeProtocol.status, 400);

const badCookieMode = await callHandler('POST', {
  url: 'https://www.youtube.com/watch?v=abc', cookieMode: 'chrome',
});
assert.equal(badCookieMode.status, 400);
assert.match(String(badCookieMode.body.error), /cookieMode/);

console.log('yt-dlp highlight checks passed (parsing, scoring, padding, args, handler guards)');
