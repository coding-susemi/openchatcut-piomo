import {
  formatHighlightTime,
  type HighlightSignal, type VideoHighlightCandidate, type VideoHighlightsResponse,
} from '../../shared/yt-highlights.ts';

const SIGNAL_ORDER: readonly HighlightSignal[] = ['heatmap', 'live_chat', 'captions'];
const CHAT_WINDOW_SECONDS = 15;
const CAPTION_WINDOW_SECONDS = 10;
const MOMENT_SEPARATION_SECONDS = 60;
const COMBINE_WINDOW_SECONDS = 45;
const MIN_CANDIDATE_SEPARATION_SECONDS = 120;
const MAX_MOMENTS_PER_SIGNAL = 40;
const NO_SIGNALS_MESSAGE = 'This video has no heatmap, no live chat replay, and no captions, so a lightweight highlight scan cannot find moments. Import a section manually or download the full video.';

interface HeatmapBucket {
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly value: number;
}

interface ParsedChatMessage {
  readonly atSeconds: number;
  readonly text: string;
  readonly paid: boolean;
  readonly reaction: boolean;
}

interface CaptionCue {
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly text: string;
}

export interface ParsedHighlightSources {
  readonly scored?: ScoredTracks;
  readonly title: string;
  readonly durationSeconds: number;
  readonly heatmap: readonly unknown[];
  readonly liveChat: string;
  readonly captions: readonly string[];
}

export interface ScoredTracks {
  readonly moments: readonly HighlightMoment[];
  readonly endSeconds: number;
  readonly bytesRead: number;
}

export interface HighlightMoment {
  readonly atSeconds: number;
  readonly score: number;
  readonly signal: HighlightSignal;
  readonly chatCount: number;
  readonly samples: readonly string[];
  readonly quote: string | null;
}

export interface HighlightSummaryOptions {
  readonly padBeforeSeconds: number;
  readonly padAfterSeconds: number;
  readonly maxResults: number;
}

export type Json = Record<string, unknown>;

export function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
}

export function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseHeatmapBuckets(raw: unknown): HeatmapBucket[] {
  if (!Array.isArray(raw)) return [];
  const buckets: HeatmapBucket[] = [];
  for (const entry of raw) {
    const bucket = asObject(entry);
    if (!bucket) continue;
    const start = finiteNumber(bucket.start_time);
    const end = finiteNumber(bucket.end_time);
    const value = finiteNumber(bucket.value);
    if (start === null || end === null || value === null || value <= 0 || end <= start) continue;
    buckets.push({ startSeconds: start, endSeconds: end, value });
  }
  return buckets;
}

function capMoments(
  moments: readonly HighlightMoment[],
  limit: number,
  separationSeconds: number,
): HighlightMoment[] {
  const kept: HighlightMoment[] = [];
  for (const moment of [...moments].sort((a, b) => b.score - a.score || a.atSeconds - b.atSeconds)) {
    if (kept.length >= limit) break;
    // 555.8 - 495.8 rounds just below 60. Compare on the input clock.
    if (kept.some((other) => Math.abs(Math.round(other.atSeconds * 1000) - Math.round(moment.atSeconds * 1000))
      < separationSeconds * 1000)) continue;
    kept.push(moment);
  }
  return kept.sort((a, b) => a.atSeconds - b.atSeconds);
}

export function heatmapMoments(raw: unknown): HighlightMoment[] {
  const buckets = parseHeatmapBuckets(raw);
  if (!buckets.length) return [];
  const max = Math.max(...buckets.map((bucket) => bucket.value));
  const threshold = max * 0.55;
  const moments: HighlightMoment[] = [];
  buckets.forEach((bucket, index) => {
    if (bucket.value < threshold) return;
    const previous = buckets[index - 1]?.value ?? Number.NEGATIVE_INFINITY;
    const next = buckets[index + 1]?.value ?? Number.NEGATIVE_INFINITY;
    if (bucket.value < previous || bucket.value < next) return;
    moments.push({
      atSeconds: (bucket.startSeconds + bucket.endSeconds) / 2,
      score: (40 * bucket.value) / max,
      signal: 'heatmap',
      chatCount: 0,
      samples: [],
      quote: null,
    });
  });
  return capMoments(moments, MAX_MOMENTS_PER_SIGNAL, MOMENT_SEPARATION_SECONDS);
}

const CHAT_REACTION = new RegExp(
  '(?:ㅋ{2,}|ㅎ{2,}|ㄷ{2,}|레전드|미쳤|대박|헐|ㄹㅇ|개웃|미친|:[\\w가-힣]{1,24}:|!{2,}|(?:^|\\s)와(?:\\s|$))',
  'u',
);

function rendererText(renderer: Json | null): string {
  if (!renderer) return '';
  const message = asObject(renderer.message);
  const runs = Array.isArray(message?.runs) ? message.runs : [];
  if (runs.length) {
    return runs.map((rawRun) => {
      const run = asObject(rawRun);
      if (!run) return '';
      if (typeof run.text === 'string') return run.text;
      const emoji = asObject(run.emoji);
      const shortcuts = Array.isArray(emoji?.shortcuts) ? emoji.shortcuts : [];
      return typeof shortcuts[0] === 'string' ? shortcuts[0] : '';
    }).join('').trim();
  }
  if (typeof message?.simpleText === 'string') return message.simpleText.trim();
  const amount = asObject(renderer.purchaseAmountText);
  return typeof amount?.simpleText === 'string' ? amount.simpleText.trim() : '';
}

export function parseLiveChat(raw: string): ParsedChatMessage[] {
  const messages: ParsedChatMessage[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let entry: Json | null;
    try {
      entry = asObject(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (!entry) continue;
    const replay = asObject(entry.replayChatItemAction);
    const offset = finiteNumber(replay?.videoOffsetTimeMsec ?? entry.videoOffsetTimeMsec);
    if (offset === null || offset < 0) continue;
    const actions = Array.isArray(replay?.actions) ? replay.actions : [];
    const addAction = actions.map(asObject).find((action) => action && action.addChatItemAction);
    const addChat = asObject(addAction?.addChatItemAction);
    const item = asObject(addChat?.item) ?? asObject(asObject(entry.addChatItemAction)?.item);
    if (!item) continue;
    const rendererKey = Object.keys(item).find(
      (key) => key.startsWith('liveChat') && key.endsWith('Renderer'),
    );
    if (!rendererKey) continue;
    const renderer = asObject(item[rendererKey]);
    const paid = rendererKey === 'liveChatPaidMessageRenderer' || rendererKey === 'liveChatPaidStickerRenderer';
    const text = rendererText(renderer);
    if (!text && !paid) continue;
    const finalText = text || 'superchat';
    messages.push({
      atSeconds: offset / 1000,
      text: finalText,
      paid,
      reaction: paid || CHAT_REACTION.test(finalText),
    });
  }
  return messages.sort((a, b) => a.atSeconds - b.atSeconds);
}

function bestChatSamples(
  messages: readonly ParsedChatMessage[],
  startSeconds: number,
  endSeconds: number,
): string[] {
  const seen = new Set<string>();
  const picked: string[] = [];
  // Restoring a window from its center (e.g. 548.3 + 7.5 - 7.5) can
  // round past its first message. Replay offsets are integer milliseconds.
  const start = Math.round(startSeconds * 1000) / 1000;
  const end = Math.round(endSeconds * 1000) / 1000;
  const ranked = messages
    .filter((message) => message.atSeconds >= start && message.atSeconds < end)
    .sort((a, b) => Number(b.paid) - Number(a.paid)
      || Number(b.reaction) - Number(a.reaction)
      || b.text.length - a.text.length);
  for (const message of ranked) {
    const text = message.text.replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    picked.push(text);
    if (picked.length >= 3) break;
  }
  return picked;
}

export function chatMoments(messages: readonly ParsedChatMessage[]): HighlightMoment[] {
  if (!messages.length) return [];
  const reactionPrefix = [0];
  const paidPrefix = [0];
  for (const message of messages) {
    reactionPrefix.push(reactionPrefix[reactionPrefix.length - 1]! + Number(message.reaction));
    paidPrefix.push(paidPrefix[paidPrefix.length - 1]! + Number(message.paid));
  }
  const windows: { start: number; index: number; right: number; raw: number }[] = [];
  let right = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const start = messages[index]!.atSeconds;
    const end = (Math.round(start * 1000) + CHAT_WINDOW_SECONDS * 1000) / 1000;
    if (right < index) right = index;
    while (right < messages.length && messages[right]!.atSeconds < end) right += 1;
    const count = right - index;
    const reactions = reactionPrefix[right]! - reactionPrefix[index]!;
    const paid = paidPrefix[right]! - paidPrefix[index]!;
    windows.push({ start, index, right, raw: count + reactions * 2 + paid * 3 });
  }
  const max = windows.reduce((best, window) => Math.max(best, window.raw), 0);
  if (max <= 0) return [];
  const threshold = Math.max(3, max * 0.35);
  const moments = capMoments(windows
    .filter((window) => window.raw >= threshold)
    .map((window) => ({
      atSeconds: window.start + CHAT_WINDOW_SECONDS / 2,
      score: (55 * window.raw) / max,
      signal: 'live_chat' as const,
      chatCount: window.right - window.index,
      samples: [],
      quote: null,
    })), MAX_MOMENTS_PER_SIGNAL, MOMENT_SEPARATION_SECONDS);
  return moments.map((moment) => ({
    ...moment,
    samples: bestChatSamples(
      messages,
      moment.atSeconds - CHAT_WINDOW_SECONDS / 2,
      moment.atSeconds + CHAT_WINDOW_SECONDS / 2,
    ),
  }));
}

function parseCueTime(raw: string): number | null {
  const value = raw.trim().split(/\s+/)[0] ?? '';
  const match = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = Number(match[4]!.padEnd(3, '0'));
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

export function parseCaptionCues(raw: string): CaptionCue[] {
  const cues: CaptionCue[] = [];
  for (const block of raw.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) continue;
    const [startRaw, endRaw] = lines[timingIndex]!.split('-->').map((part) => part.trim());
    const start = parseCueTime(startRaw ?? '');
    if (start === null) continue;
    const end = parseCueTime(endRaw ?? '') ?? start;
    const text = lines.slice(timingIndex + 1).join(' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    cues.push({ startSeconds: start, endSeconds: Math.max(start, end), text });
  }
  return cues.sort((a, b) => a.startSeconds - b.startSeconds);
}

const CAPTION_REACTION = /(?:헐|어\?|와|미쳤|대박|레전드|웃|죽|클리어|성공|실패|\?|!)/u;

export function captionMoments(cues: readonly CaptionCue[]): HighlightMoment[] {
  if (!cues.length) return [];
  const windows: { start: number; count: number; raw: number; quote: string }[] = [];
  for (let index = 0; index < cues.length; index += 1) {
    const start = cues[index]!.startSeconds;
    let right = index;
    while (right < cues.length && cues[right]!.startSeconds < start + CAPTION_WINDOW_SECONDS) right += 1;
    let reactions = 0;
    let exclamations = 0;
    let quote = '';
    for (let cursor = index; cursor < right; cursor += 1) {
      const cue = cues[cursor]!;
      const matches = cue.text.match(CAPTION_REACTION);
      if (matches) reactions += 1;
      exclamations += (cue.text.match(/[?!]/g) ?? []).length;
      if (!quote && matches) quote = cue.text;
    }
    windows.push({ start, count: right - index, raw: right - index + reactions * 2 + exclamations, quote });
  }
  const max = windows.reduce((best, window) => Math.max(best, window.raw), 0);
  if (max <= 0) return [];
  const threshold = Math.max(2, max * 0.4);
  const moments = windows
    .filter((window) => window.raw >= threshold)
    .map((window) => ({
      atSeconds: window.start + 2,
      score: (30 * window.raw) / max,
      signal: 'captions' as const,
      chatCount: 0,
      samples: [],
      quote: window.quote ? window.quote.slice(0, 160) : null,
    }));
  return capMoments(moments, MAX_MOMENTS_PER_SIGNAL, MOMENT_SEPARATION_SECONDS);
}

function resolveDuration(
  source: ParsedHighlightSources,
  messages: readonly ParsedChatMessage[],
  cues: readonly CaptionCue[],
): number {
  if (source.durationSeconds > 0) return source.durationSeconds;
  const bucketEnd = parseHeatmapBuckets(source.heatmap).reduce((max, bucket) => Math.max(max, bucket.endSeconds), 0);
  const chatEnd = messages[messages.length - 1]?.atSeconds ?? 0;
  const cueEnd = cues[cues.length - 1]?.endSeconds ?? 0;
  return Math.max(bucketEnd, chatEnd, cueEnd, source.scored?.endSeconds ?? 0);
}

function candidateReason(signals: readonly HighlightSignal[], chatCount: number): string {
  return signals.map((signal) => {
    if (signal === 'heatmap') return 'heatmap peak';
    if (signal === 'live_chat') return `chat burst (${chatCount} messages)`;
    return 'streamer reaction';
  }).join(' + ');
}

function mergeMoments(
  moments: readonly HighlightMoment[],
  options: HighlightSummaryOptions & { readonly durationSeconds: number },
): VideoHighlightCandidate[] {
  const rankedMoments = [...moments].sort((a, b) => b.score - a.score || a.atSeconds - b.atSeconds);
  const clusters: { anchor: HighlightMoment; members: HighlightMoment[] }[] = [];
  for (const moment of rankedMoments) {
    const host = clusters.find(
      (cluster) => Math.abs(cluster.anchor.atSeconds - moment.atSeconds) <= COMBINE_WINDOW_SECONDS,
    );
    if (host) host.members.push(moment);
    else clusters.push({ anchor: moment, members: [moment] });
  }
  const duration = options.durationSeconds > 0 ? options.durationSeconds : 0;
  const candidates = clusters.map((cluster) => {
    const bestBySignal = new Map<HighlightSignal, HighlightMoment>();
    for (const moment of cluster.members) {
      const current = bestBySignal.get(moment.signal);
      if (!current || moment.score > current.score) bestBySignal.set(moment.signal, moment);
    }
    const signals = SIGNAL_ORDER.filter((signal) => bestBySignal.has(signal));
    const chat = bestBySignal.get('live_chat');
    const captions = bestBySignal.get('captions');
    let peak = cluster.anchor.atSeconds;
    if (duration > 0) peak = Math.min(peak, Math.max(0, duration - 1));
    const startSeconds = Math.max(0, Math.round(peak - options.padBeforeSeconds));
    const paddedEnd = Math.round(peak + options.padAfterSeconds);
    const endSeconds = Math.max(
      startSeconds + 1,
      duration > 0 ? Math.min(duration, paddedEnd) : paddedEnd,
    );
    const score = [...bestBySignal.values()].reduce((sum, moment) => sum + moment.score, 0)
      + Math.max(0, bestBySignal.size - 1) * 5;
    return {
      id: '',
      peakSeconds: Math.round(peak),
      startSeconds,
      endSeconds,
      startTime: formatHighlightTime(startSeconds),
      endTime: formatHighlightTime(endSeconds),
      score: Math.round(score),
      reason: candidateReason(signals, chat?.chatCount ?? 0),
      signals,
      chatCount: chat?.chatCount ?? 0,
      sampleComments: chat?.samples ?? [],
      quote: captions?.quote ?? null,
    } satisfies VideoHighlightCandidate;
  });
  const accepted: VideoHighlightCandidate[] = [];
  for (const candidate of candidates.sort((a, b) => b.score - a.score || a.peakSeconds - b.peakSeconds)) {
    if (accepted.some(
      (other) => Math.abs(other.peakSeconds - candidate.peakSeconds) < MIN_CANDIDATE_SEPARATION_SECONDS,
    )) continue;
    accepted.push(candidate);
    if (accepted.length >= options.maxResults) break;
  }
  return accepted.map((candidate, index) => ({ ...candidate, id: `h${index + 1}` }));
}

export function summarizeHighlights(
  source: ParsedHighlightSources,
  options: HighlightSummaryOptions,
): VideoHighlightsResponse {
  const messages = parseLiveChat(source.liveChat);
  const cues = parseCaptionCues(source.captions.join('\n\n'));
  const heatmap = heatmapMoments(source.heatmap);
  const chat = source.scored?.moments.filter(m => m.signal === 'live_chat') ?? chatMoments(messages);
  const captions = source.scored?.moments.filter(m => m.signal === 'captions') ?? captionMoments(cues);
  const durationSeconds = resolveDuration(source, messages, cues);
  const signalsUsed = SIGNAL_ORDER.filter((signal) => {
    if (signal === 'heatmap') return heatmap.length > 0;
    if (signal === 'live_chat') return chat.length > 0;
    return captions.length > 0;
  });
  if (!signalsUsed.length) {
    return {
      ok: false,
      code: 'no_lightweight_signals',
      error: NO_SIGNALS_MESSAGE,
      title: source.title,
      durationSeconds,
      signalsUsed,
      candidates: [],
    };
  }
  return {
    ok: true,
    title: source.title,
    durationSeconds,
    signalsUsed,
    candidates: mergeMoments([...heatmap, ...chat, ...captions], { ...options, durationSeconds }),
  };
}
