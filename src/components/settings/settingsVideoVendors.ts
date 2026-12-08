// Video and music vendor groups, split out of settingsSchema.ts to stay under
// the 500-line source ceiling. Display-only data plus the shared MiniMax /
// BytePlus / Fal page builders the image group reuses.
import { FAL_MODELS } from '../../../shared/fal-models';
import {
  modelPicker,
  modelText,
  routeSelect,
  secret,
  text,
  type SettingsField,
  type SettingsGroup,
  type SettingsVendorPage,
} from './settingsFields';
import type { VendorId } from './vendorIcons';

const MINIMAX_NOTE = 'MiniMax 同一个 Key，配置一次全能力（生图 / 配音 / 视频 / 音乐）通用。';
export const minimaxPage = (cap: string, modelField: SettingsField, title = 'MiniMax', vendor: VendorId = 'minimax'): SettingsVendorPage => ({
  key: `${cap}/${vendor}`, vendor, title, note: MINIMAX_NOTE,
  fields: [
    secret('MINIMAX_API_KEY', 'API Key'),
    text('MINIMAX_BASE_URL', 'Base URL', '默认 https://api.minimaxi.com'),
    modelField,
  ],
});

// BytePlus ModelArk serves image (Seedream) and video (Seedance) from the same Key/Base URL,
// separate from LLM_BYTEPLUS_* (Agent chat) — same sharing convention as MiniMax above.
const BYTEPLUS_NOTE = 'BytePlus ModelArk 同一个 Key，图生 / 视频生成通用；与「Agent 大脑」的 BytePlus 配置各自独立。';
export const byteplusPage = (cap: string, modelField: SettingsField, title = 'BytePlus · ModelArk'): SettingsVendorPage => ({
  key: `${cap}/byteplus`, vendor: 'byteplus', title, note: BYTEPLUS_NOTE,
  fields: [
    secret('BYTEPLUS_API_KEY', 'API Key'),
    text('BYTEPLUS_BASE_URL', 'Base URL', '默认 https://ark.ap-southeast.bytepluses.com/api/v3'),
    modelField,
  ],
});

export const falPage = (cap: 'image' | 'video'): SettingsVendorPage => ({
  key: `${cap}/fal`, vendor: 'fal', title: 'Fal.ai',
  note: '选择 Fal.ai 作为默认厂商，然后选择模型。聊天中指定的模型优先于此默认值。',
  fields: [
    secret('FAL_KEY', 'API Key'),
    {
      name: cap === 'image' ? 'FAL_IMAGE_MODEL' : 'FAL_VIDEO_MODEL',
      label: cap === 'image' ? '生图模型' : '视频模型', kind: 'select',
      options: [
        { value: '', label: '每次询问（默认）' },
        ...FAL_MODELS.filter((model) => model.kind === cap).map(({ id, label }) => ({ value: id, label })),
      ],
    },
  ],
});

export const VIDEO_SETTINGS_GROUP: SettingsGroup = {
  key: 'video', title: '生视频', hint: 'submit_video · 文 / 图生视频，任一厂商即可。',
  route: routeSelect('PREFERRED_VIDEO_VENDOR', [
    { value: 'fal', label: 'Fal.ai' },
    { value: 'seedance2', label: 'Seedance' },
    { value: 'kling', label: '可灵' },
    { value: 'hailuo', label: 'MiniMax 海螺' },
    { value: 'byteplus', label: 'BytePlus · Seedance' },
    { value: 'grok-imagine-video', label: 'xAI Grok Imagine' },
    { value: 'gemini-omni', label: 'Google · Gemini Omni' },
    { value: 'ofox', label: 'OFox · 多模型' },
    { value: 'agnes-video', label: 'Agnes Video' },
    { value: 'gflow', label: 'gflow · Flow' },
  ]),
  vendors: [
    falPage('video'),
    { key: 'video/seedance', vendor: 'seedance', title: 'Seedance · 火山', fields: [
      secret('SEEDANCE_API_KEY', 'API Key'),
      text('SEEDANCE_BASE_URL', 'Base URL', '默认 https://ark.cn-beijing.volces.com/api/v3'),
      modelText('SEEDANCE_VIDEO_MODEL', '视频模型', 'doubao-seedance-2-0-260128'),
    ] },
    { key: 'video/kling', vendor: 'kling', title: '可灵 Kling', fields: [
      secret('KLING_API_KEY', 'API Key'),
      text('KLING_BASE_URL', 'Base URL', '默认 https://api-singapore.klingai.com'),
      modelText('KLING_VIDEO_MODEL', '视频模型', 'kling-v3-omni'),
    ] },
    minimaxPage('video', modelPicker('MINIMAX_VIDEO_MODEL', '视频模型', 'MiniMax-Hailuo-02',
      ['MiniMax-Hailuo-02', 'MiniMax-Hailuo-2.3', 'MiniMax-Hailuo-2.3-Fast', 'S2V-01']), 'MiniMax 海螺', 'hailuo'),
    byteplusPage('video', modelText('BYTEPLUS_VIDEO_MODEL', '视频模型', 'seedance-1-5-pro-251215',
      '测试连接后可直接选择接口返回的模型，也可以手动填写模型 ID。', true), 'BytePlus · Seedance'),
    { key: 'video/xai', vendor: 'xai', title: 'xAI · Grok Imagine (视频)',
      note: '使用 xAI 订阅会话（SuperGrok / X Premium+，优先）或 LLM_XAI_API_KEY 生成视频。文生视频：1–15 秒，自带音轨，480p / 720p / 1080p。',
      fields: [
        modelText('XAI_VIDEO_MODEL', '视频模型', 'grok-imagine-video-1.5',
          '测试连接后可直接选择接口返回的模型，也可以手动填写模型 ID。', true),
      ] },
    { key: 'video/gemini-omni', vendor: 'gemini', title: 'Google · Gemini Omni Flash',
      note: '使用 GEMINI_API_KEY（与 Nano Banana 生图相同）。文生视频 / 图生视频 / 首尾帧 / 最多 6 张参考图；比例仅 16:9 与 9:16；分辨率 360p / 720p / 1080p / 4k；时长 3–15 秒（首尾帧 3–10 秒，不填默认 10 秒）。默认模型 gemini-omni-1.2-flash。',
      fields: [
        secret('GEMINI_API_KEY', 'API Key'),
        text('GEMINI_BASE_URL', 'Base URL', '默认 https://generativelanguage.googleapis.com'),
        modelText('GEMINI_OMNI_VIDEO_MODEL', '视频模型', 'gemini-omni-1.2-flash',
          'Google AI Studio / Gemini API 的 Omni 视频模型 ID。'),
      ] },
    { key: 'video/ofox', vendor: 'ofox', title: 'OFox · 多模型网关',
      note: '使用 LLM_OFOX_API_KEY（在 Agent 供应商里配置 OFox）生成视频。一个 Key 覆盖 Seedance、Wan 等视频模型；支持文生视频、首帧/首尾帧图生视频与图片参考（最多 9 张）；时长/分辨率按模型由 API 校验，2–30 秒。',
      fields: [
        modelText('OFOX_VIDEO_MODEL', '视频模型', 'bytedance/seedance-2.0-fast',
          '测试连接后可直接选择接口返回的模型，也可以手动填写模型 ID。', true),
      ] },
    { key: 'video/agnes', vendor: 'agnes', title: 'Agnes AI',
      note: 'Agnes Video 2.5 Flash，文生视频、首尾帧控制与图片/音频参考。固定 720P，时长 4–12 秒。',
      fields: [
        secret('AGNES_VIDEO_API_KEY', 'API Key'),
        text('AGNES_VIDEO_BASE_URL', 'Base URL', '默认 https://apihub.agnes-ai.com/v1'),
        modelText('AGNES_VIDEO_MODEL', '视频模型', 'agnes-video-2.5-flash'),
      ] },
  ],
};

export const MUSIC_SETTINGS_GROUP: SettingsGroup = {
  key: 'music', title: '生音乐', hint: 'submit_music · 文字 / 成片生成配乐，任一厂商即可。',
  route: routeSelect('PREFERRED_MUSIC_VENDOR', [
    { value: 'mureka', label: 'Mureka' },
    { value: 'minimax', label: 'MiniMax' },
    { value: 'atlas', label: 'Atlas Cloud' },
    { value: 'sonilo', label: 'Sonilo' },
  ]),
  vendors: [
    { key: 'music/mureka', vendor: 'mureka', title: 'Mureka', fields: [
      secret('MUREKA_API_KEY', 'API Key'),
      text('MUREKA_BASE_URL', 'Base URL', '默认 https://api.mureka.ai'),
      modelText('MUREKA_MUSIC_MODEL', '音乐模型', 'auto'),
    ] },
    minimaxPage('music', modelPicker('MINIMAX_MUSIC_MODEL', '音乐模型', 'music-2.6',
      ['music-3.0', 'music-2.6', 'music-3.0-free', 'music-2.6-free', 'music-cover', 'music-cover-free'])),
    { key: 'music/atlas', vendor: 'atlas', title: 'Atlas Cloud', fields: [
      secret('ATLASCLOUD_API_KEY', 'API Key'),
      text('ATLASCLOUD_API_BASE', 'Base URL', '默认 https://api.atlascloud.ai/api/v1'),
      modelPicker('ATLASCLOUD_MUSIC_MODEL', '音乐模型', 'minimax/music-2.6', ['minimax/music-2.6']),
    ] },
    { key: 'music/sonilo', vendor: 'sonilo', title: 'Sonilo',
      note: '按成片生成：把渲染好的视频交给 Sonilo，配乐跟着画面节奏走（可选一句风格提示，不填也行）。'
        + '配乐自带授权、可商用（以条款为准）；每条音轨附 license_id 留档。'
        + '同一个 Key 也用于按成片生成音效（submit_sound，免版税）。',
      fields: [
        secret('SONILO_API_KEY', 'API Key'),
        text('SONILO_BASE_URL', 'Base URL', '默认 https://api.sonilo.com'),
      ] },
  ],
};
