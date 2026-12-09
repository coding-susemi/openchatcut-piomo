import { createReadStream } from 'node:fs';
import { channel } from 'node:diagnostics_channel';
import { stat } from 'node:fs/promises';
import { captionMoments, chatMoments, parseCaptionCues, parseLiveChat,
  type HighlightMoment, type ScoredTracks } from '../plugins/yt-dlp-highlight-signals.ts';
import { CoreError, requestCore } from './client.ts';
import { withCoreFallback } from './fallback.ts';

const MAX_BYTES = 512 << 20;
const MAX_RECORD = 256 << 10;
const limit = () => new CoreError('limit_reached', 'Highlight scan exceeds the signal processing limit.');

function moment(v: HighlightMoment) {
  return v && ['live_chat', 'captions'].includes(v.signal) && Number.isFinite(v.atSeconds)
    && Number.isFinite(v.score) && Number.isSafeInteger(v.chatCount)
    && Array.isArray(v.samples) && v.samples.every(s => typeof s === 'string')
    && (v.quote === null || typeof v.quote === 'string');
}

export async function scoreTracks(chatPath: string | undefined, captionPaths: string[], signal?: AbortSignal) {
  const result = await withCoreFallback<ScoredTracks>(async () => {
    const { header } = await requestCore('scoreHighlights', { chatPath, captionPaths }, { signal });
    if (!Array.isArray(header.moments) || !header.moments.every(moment) || typeof header.endTick !== 'string'
      || !/^\d+$/.test(header.endTick) || typeof header.bytesRead !== 'number') throw Error('invalid score reply');
    return { moments: header.moments, endSeconds: Number(header.endTick) / 254016000000, bytesRead: header.bytesRead };
  }, async () => {
    let bytesRead = 0;
    let endSeconds = 0;
    const messages: ReturnType<typeof parseLiveChat> = [];
    const cues: ReturnType<typeof parseCaptionCues> = [];
    if (captionPaths.length > 64) throw limit();
    async function scan(path: string, chat: boolean) {
      const info = await stat(path);
      if (!info.isFile() || info.size + bytesRead > MAX_BYTES) throw limit();
      let tail = Buffer.alloc(0);
      let block = '';
      const visit = (b: Buffer) => {
        if (b.length > MAX_RECORD) throw limit();
        const line = b.toString('utf8').trim();
        if (chat) {
          const [m] = parseLiveChat(line);
          if (m) { messages.push(m); endSeconds = Math.max(endSeconds, m.atSeconds); }
        } else if (line) {
          block += line + '\n';
          if (Buffer.byteLength(block) > MAX_RECORD) throw limit();
        } else if (block) {
          const [cue] = parseCaptionCues(block);
          if (cue) { cues.push(cue); endSeconds = Math.max(endSeconds, cue.endSeconds); }
          block = '';
        }
        // JS keeps windows and parsed events on heap rather than spilling.
        if (messages.length + cues.length > 250_000) throw limit();
      };
      for await (const chunk of createReadStream(path, { signal })) {
        bytesRead += chunk.length;
        if (bytesRead > MAX_BYTES) throw limit();
        const buf = Buffer.concat([tail, chunk]);
        let start = 0;
        for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, start)) {
          visit(buf.subarray(start, i));
          start = i + 1;
        }
        tail = buf.subarray(start);
        if (tail.length > MAX_RECORD) throw limit();
      }
      visit(tail);
      if (block) visit(Buffer.alloc(0));
    }
    if (chatPath) await scan(chatPath, true);
    for (const p of captionPaths) await scan(p, false);
    messages.sort((a,b) => a.atSeconds - b.atSeconds);
    cues.sort((a,b) => a.startSeconds - b.startSeconds);
    return { bytesRead, endSeconds, moments: [...chatMoments(messages), ...captionMoments(cues)] };
  }, signal);
  channel('openchatcut.media-core.scoreHighlights').publish({ backend: result.backend, bytesRead: result.value.bytesRead });
  return result;
}
