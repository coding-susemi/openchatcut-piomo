export { HIGHLIGHT_VIDEO_TOOL_NAMES, HIGHLIGHT_VIDEO_TOOL_SCHEMAS } from './schemas/highlight-video-tools';

import type { AgentContext } from '../context';
import { normalizeRange } from '../../../shared/yt-dlp';
import { importMediaFromUrl } from '../../media/urlImport';
import type { VideoHighlightsResponse } from '../../../shared/yt-highlights';

type Args = Record<string, unknown>;

function finiteNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function stringArg(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export async function execHighlightVideoTool(
  name: string,
  args: Args,
  ctx: AgentContext,
): Promise<unknown> {
  if (name === 'probe_video_highlights') {
    const url = stringArg(args.url);
    if (!/^https?:\/\//i.test(url)) return { error: 'url must be a public http(s) video page URL' };
    let payload: VideoHighlightsResponse;
    let status: number;
    try {
      const response = await fetch('/api/ytdlp/highlights', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          padBeforeSeconds: finiteNumber(args.padBeforeSeconds),
          padAfterSeconds: finiteNumber(args.padAfterSeconds),
          maxResults: finiteNumber(args.maxResults),
          cookieMode: 'auto',
        }),
      });
      status = response.status;
      payload = (await response.json().catch(() => ({}))) as VideoHighlightsResponse;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if (payload.ok !== true) {
      return {
        error: payload.error || `highlight scan failed (${status})`,
        ...(payload.code
          ? {
            code: payload.code,
            hint: payload.code === 'no_lightweight_signals'
              ? 'This video has no heatmap, chat replay, or captions. Ask the user for manual timestamps, or import a short section they name.'
              : 'If this needs a membership or sign-in, ask the user to sign in to Firefox or upload cookies.txt in the URL import dialog, then retry.',
          }
          : {}),
      };
    }
    return {
      ok: true,
      url,
      title: payload.title,
      durationSeconds: payload.durationSeconds,
      signalsUsed: payload.signalsUsed,
      candidates: (payload.candidates ?? []).map((candidate) => ({
        id: candidate.id,
        startTime: candidate.startTime,
        endTime: candidate.endTime,
        peakSeconds: candidate.peakSeconds,
        score: candidate.score,
        reason: candidate.reason,
        signals: candidate.signals,
        chatCount: candidate.chatCount,
        sampleComments: candidate.sampleComments,
        quote: candidate.quote,
      })),
      next: 'Confirm or pick the strongest candidates, then call import_url_section with each candidate startTime/endTime. Only set addToTimeline when the user wants the clips placed on the timeline now.',
    };
  }

  if (name === 'import_url_section') {
    const url = stringArg(args.url);
    if (!/^https?:\/\//i.test(url)) return { error: 'url must be a public http(s) video page URL' };
    const range = normalizeRange(
      args.startTime === undefined || args.startTime === null ? undefined : args.startTime,
      args.endTime === undefined || args.endTime === null ? undefined : args.endTime,
    );
    if (range.error) return { error: range.error };
    try {
      const asset = await importMediaFromUrl({
        url,
        ...(range.range ? { startTime: String(args.startTime), endTime: String(args.endTime) } : {}),
        fps: ctx.getState().fps,
        name: stringArg(args.name) || undefined,
        cookieMode: 'auto',
      });
      ctx.commands.addAsset(asset);
      const itemId = args.addToTimeline === true ? ctx.commands.addMediaItem(asset) : undefined;
      return {
        ok: true,
        assetId: asset.id,
        name: asset.name,
        kind: asset.kind,
        src: asset.src,
        durationInFrames: asset.durationInFrames,
        width: asset.width,
        height: asset.height,
        ...(range.range ? { range: range.range } : {}),
        ...(itemId ? { itemId } : {}),
        addedTo: itemId ? 'media-pool-and-timeline' : 'media-pool',
        next: itemId
          ? 'The section is in the pool and on the timeline. Transcribe, reframe to 9:16, or add captions only if the user asks.'
          : 'The section is in the media pool. Use edit_item or timeline tools to place it, or transcribe and reframe if the user asked for shorts.',
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  return { error: `unknown tool ${name}` };
}
