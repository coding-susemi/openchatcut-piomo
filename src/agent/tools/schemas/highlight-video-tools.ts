import type { AgentToolSchema } from '../../tool-schema';

export const HIGHLIGHT_VIDEO_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    name: 'probe_video_highlights',
    description: [
      'Scan a video page (YouTube, Vimeo, Twitch, …) for highlight moments without downloading the video.',
      'Reads only the YouTube heatmap, live chat replay bursts, and caption speech peaks, merges them, applies padding, and returns ranked candidates with startTime/endTime, score, reason, chatCount, sampleComments, and a caption quote.',
      'Use this FIRST when a user pastes a long VOD or live replay URL and asks for highlights, shorts, or clip-worthy moments; never import a multi-hour video just to find moments.',
      'Returns ok:false with code no_lightweight_signals when the video has no heatmap, chat replay, or captions, so a manual range is needed.',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          format: 'uri',
          description: 'Public video page URL (YouTube watch/live, Vimeo, Twitch VOD, …).',
        },
        padBeforeSeconds: {
          type: 'number',
          description: 'Seconds kept before each peak so the clip starts early; default 20, clamped to 0–300.',
        },
        padAfterSeconds: {
          type: 'number',
          description: 'Seconds kept after each peak so the reaction finishes; default 40, clamped to 0–300.',
        },
        maxResults: {
          type: 'integer',
          description: 'Maximum candidates to return; default 8, max 12.',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'import_url_section',
    description: [
      'Download only one section of a video page into the media pool through the bundled yt-dlp engine (auto cookie mode, so members-only videos reuse the saved Firefox/cookies.txt authentication).',
      'Pass startTime and endTime from a probe_video_highlights candidate; its startTime and endTime are trimmed and padded already. Both fields are required together.',
      'Omitting the range imports the entire video, so omit it only for short clips.',
      'Returns the new assetId, measured probe metadata, and the timeline item id when addToTimeline=true (default false keeps it in the media pool).',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          format: 'uri',
          description: 'Public video page URL.',
        },
        startTime: {
          type: 'string',
          description: 'Section start (12:30, 1:02:03, or seconds). Requires endTime.',
        },
        endTime: {
          type: 'string',
          description: 'Section end (14:00, 1:04:05.5, or seconds). Requires startTime.',
        },
        name: {
          type: 'string',
          description: 'Optional media-pool display name.',
        },
        addToTimeline: {
          type: 'boolean',
          description: 'When true, append the imported asset to the active timeline; default false adds it to the media pool only.',
        },
      },
      required: ['url'],
    },
  },
];

export const HIGHLIGHT_VIDEO_TOOL_NAMES = new Set(
  HIGHLIGHT_VIDEO_TOOL_SCHEMAS.map((tool) => tool.name),
);
