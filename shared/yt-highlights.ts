// Browser-safe contract shared by the URL dialog, the agent tools, and the
// server, which keeps UI imports free of server code.
export type HighlightSignal = 'heatmap' | 'live_chat' | 'captions';

export interface VideoHighlightCandidate {
  readonly id: string;
  readonly peakSeconds: number;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly startTime: string;
  readonly endTime: string;
  readonly score: number;
  readonly reason: string;
  readonly signals: HighlightSignal[];
  readonly chatCount: number;
  readonly sampleComments: readonly string[];
  readonly quote: string | null;
}

export interface VideoHighlightsPayload {
  readonly title: string;
  readonly durationSeconds: number;
  readonly signalsUsed: HighlightSignal[];
  readonly candidates: VideoHighlightCandidate[];
}

export interface VideoHighlightsResponse extends Partial<VideoHighlightsPayload> {
  readonly ok?: boolean;
  readonly code?: string;
  readonly error?: string;
}

export const HIGHLIGHT_PAD_LIMIT_SECONDS = 300;
export const HIGHLIGHT_DEFAULT_PAD_BEFORE_SECONDS = 20;
export const HIGHLIGHT_DEFAULT_PAD_AFTER_SECONDS = 40;
export const HIGHLIGHT_DEFAULT_MAX_RESULTS = 8;
export const HIGHLIGHT_MAX_RESULTS = 12;

export interface HighlightPadPreset {
  readonly id: string;
  readonly beforeSeconds: number;
  readonly afterSeconds: number;
  readonly label: string;
}

export const HIGHLIGHT_PAD_PRESETS: readonly HighlightPadPreset[] = [
  { id: 'tight', beforeSeconds: 15, afterSeconds: 15, label: '紧凑（前后各 15 秒）' },
  { id: 'default', beforeSeconds: 20, afterSeconds: 40, label: '推荐（前 20 秒 / 后 40 秒）' },
  { id: 'wide', beforeSeconds: 45, afterSeconds: 45, label: '较宽（前后各 45 秒）' },
  { id: 'widest', beforeSeconds: 60, afterSeconds: 60, label: '最宽（前后各 60 秒）' },
];

export function formatHighlightTime(secondsRaw: number): string {
  const seconds = Math.max(0, Math.round(Number.isFinite(secondsRaw) ? secondsRaw : 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

export function clampHighlightPad(value: unknown, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(HIGHLIGHT_PAD_LIMIT_SECONDS, Math.round(number)));
}

export function clampHighlightMaxResults(
  value: unknown,
  fallback: number = HIGHLIGHT_DEFAULT_MAX_RESULTS,
): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1, Math.min(HIGHLIGHT_MAX_RESULTS, Math.round(number)));
}
