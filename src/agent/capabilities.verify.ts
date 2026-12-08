// capabilities.verify.ts — mode-aware provider routing: on/off partition, fallback
// (no vite define) fallback of the configured-capabilities manifest.
//   npx tsx src/agent/capabilities.verify.ts
import assert from 'node:assert/strict';
import {
  applyGflowReady, applyLiveKeyStatus, applyLiveModels, capabilitiesPrompt, CONFIGURED_CAPS,
  currentCaps, gflowReadyFromStatus, type CapabilityKey,
} from './capabilities';
// The Settings parser is the other consumer of /api/gflow/status; both paths
// must agree on every payload.
import { isGflowReady, parseGflowStatus } from '../components/settings/settingsGflowVendor';

const ALL_OFF: Record<CapabilityKey, boolean> = {
  image: false, voice: false, video: false, music: false, sound: false,
  stock: false, transcription: false, sandbox: false, web: false,
};

// ── all-off: every gated tool listed as 未配置, none marked available ──
const off = capabilitiesPrompt(ALL_OFF);
assert.ok(off.includes('submit_image') && off.includes('submit_voice') && off.includes('run_code'), 'lists gated tools');
assert.ok(off.includes('(no key-gated capabilities)'), 'no capability marked available when all off');
assert.ok(off.includes('push_asset'), 'includes a fallback hint for an off capability');

// ── mixed: image + transcription on → they sit in the ✅ section, voice in the ⬜ section ──
const mixed = capabilitiesPrompt({ ...ALL_OFF, image: true, transcription: true });
const onIdx = mixed.indexOf('✅');
const offIdx = mixed.indexOf('⬜');
assert.ok(onIdx >= 0 && offIdx > onIdx, 'both sections present, ✅ before ⬜');
const onLine = mixed.slice(onIdx, offIdx);
assert.ok(onLine.includes('submit_image') && onLine.includes('transcribe_track'), 'configured caps in ✅ section');
assert.ok(!onLine.includes('submit_voice'), 'unconfigured cap NOT in ✅ section');
assert.ok(mixed.slice(offIdx).includes('submit_voice'), 'unconfigured cap in ⬜ section');

// ── vendor granularity + routing semantics ──
// single configured vendor → named with its tool arg and "直接用"
applyLiveKeyStatus({ KLING_API_KEY: { configured: true } });
const vendored = capabilitiesPrompt({ ...ALL_OFF, video: true });
assert.ok(vendored.includes('Kling(model=kling) — use it directly'), 'single vendor → use directly');
assert.ok(!vendored.includes('seedance2'), 'unconfigured vendor NOT listed');

applyLiveKeyStatus({ FAL_KEY: { configured: true } });
const falRouted = capabilitiesPrompt({ ...ALL_OFF, image: true, video: true });
assert.ok(falRouted.includes('Fal.ai(model=fal)'), 'Fal key enables an explicit provider');
assert.ok(!falRouted.includes('Seedance(model=seedance2)'), 'Fal does not impersonate native providers');
assert.ok(falRouted.includes('No Fal model selected'), 'unset Fal default asks for a model');
applyLiveModels({ FAL_IMAGE_MODEL: 'nano-banana-2' });
const falDefault = capabilitiesPrompt({ ...ALL_OFF, image: true });
assert.ok(falDefault.includes('Saved Fal model: nano-banana-2'), 'selected Fal model reaches the assistant');
applyLiveKeyStatus({ FAL_KEY: { configured: true }, AGNES_IMAGE_API_KEY: { configured: true } });
applyLiveModels({ PREFERRED_IMAGE_VENDOR: 'agnes-image', FAL_IMAGE_MODEL: 'nano-banana-2' });
const agnesNotFal = capabilitiesPrompt({ ...ALL_OFF, image: true });
assert.ok(agnesNotFal.includes('user default: Agnes Image(model=agnes-image)'), 'Agnes stays the image default beside a Fal key');
assert.ok(agnesNotFal.includes('Fal image models (only when calling model=fal'),
  'the Fal catalog stays reachable beside another default, scoped to model=fal');
applyLiveKeyStatus({ FAL_KEY: { configured: true }, AGNES_IMAGE_API_KEY: { configured: true }, IMAGE_API_KEY: { configured: true } });
applyLiveModels({});
assert.ok(capabilitiesPrompt({ ...ALL_OFF, image: true }).includes('Fal image models'),
  'several image vendors and no saved default still list the Fal models');
applyLiveModels({});

// one minimax key lights all its vendor rows
applyLiveKeyStatus({ MINIMAX_API_KEY: { configured: true } });
const mm = capabilitiesPrompt({ ...ALL_OFF, video: true, image: true, voice: true, music: true });
assert.ok(mm.includes('Hailuo(model=hailuo)') && mm.includes('MiniMax(model=image-01)')
  && mm.includes('MiniMax(provider=minimax)'), 'one minimax key lights all its vendor rows');

applyLiveKeyStatus({ ATLASCLOUD_API_KEY: { configured: true } });
const atlas = capabilitiesPrompt({ ...ALL_OFF, music: true });
assert.ok(atlas.includes('Atlas Cloud(provider=atlas)'), 'Atlas key lights the Atlas music route');

// Doubao needs its API key: unconfigured status hides the vendor
applyLiveKeyStatus({});
const half = capabilitiesPrompt({ ...ALL_OFF, voice: true });
assert.ok(!half.includes('Doubao(provider=doubao)'), 'doubao without API key stays hidden');

// saved Doubao default speaker reaches the agent so it can be passed verbatim
applyLiveKeyStatus({ DOUBAO_TTS_API_KEY: { configured: true }, DOUBAO_TTS_VOICE_ID: { configured: true } });
applyLiveModels({ DOUBAO_TTS_VOICE_ID: 'S_5wulnA7i2' });
const doubaoDefault = capabilitiesPrompt({ ...ALL_OFF, voice: true });
assert.ok(doubaoDefault.includes('Doubao(provider=doubao)'), 'configured Doubao is selectable');
assert.ok(doubaoDefault.includes('Doubao default speaker ID: S_5wulnA7i2'), 'saved speaker reaches the agent');
applyLiveKeyStatus({});
applyLiveModels({});

// several vendors + NO user default → agent must ask before first use
applyLiveKeyStatus({ KLING_API_KEY: { configured: true }, SEEDANCE_API_KEY: { configured: true } });
applyLiveModels({});
const askFirst = capabilitiesPrompt({ ...ALL_OFF, video: true });
assert.ok(askFirst.includes('ask_followup_questions'), 'no default + several vendors → ask the user first');
assert.ok(askFirst.includes('Seedance(model=seedance2)') && askFirst.includes('Kling(model=kling)'), 'options listed');

// user default set → use it, never ask
applyLiveModels({ PREFERRED_VIDEO_VENDOR: 'kling' });
const preferred = capabilitiesPrompt({ ...ALL_OFF, video: true });
assert.ok(preferred.includes('user default: Kling(model=kling) — use it without asking again'), 'user default honored');
assert.ok(!preferred.includes('ask_followup_questions'), 'no ask when default set');

// default points at an UNCONFIGURED vendor → falls back to ask (not blindly honored)
applyLiveModels({ PREFERRED_VIDEO_VENDOR: 'hailuo' });
const stalePref = capabilitiesPrompt({ ...ALL_OFF, video: true });
assert.ok(stalePref.includes('ask_followup_questions'), 'default for unconfigured vendor → ask instead');

// several vendors + AUTO mode (user delegated) → agent picks freely, no forced ask
applyLiveKeyStatus({ KLING_API_KEY: { configured: true }, SEEDANCE_API_KEY: { configured: true } });
applyLiveModels({});
const autoMode = capabilitiesPrompt({ ...ALL_OFF, video: true }, 'auto');
assert.ok(!autoMode.includes('ask_followup_questions'), 'auto mode → no forced ask before first use');
assert.ok(autoMode.includes('pick the most suitable one yourself'), 'auto mode → agent picks and states the reason');

// several vendors + MANUAL mode → still asks (regression)
const manualMode = capabilitiesPrompt({ ...ALL_OFF, video: true }, 'manual');
assert.ok(manualMode.includes('ask_followup_questions'), 'manual mode → ask before first use');

// the provider-choice rule names the routing ladder and pins choice to the list
assert.ok(autoMode.includes('user default → single provider → ask once in manual mode → pick freely in auto mode'),
  'provider-choice rule documents the routing ladder');
assert.ok(autoMode.includes('Never use a provider that is not in the list above'), 'choice pinned to configured list');
assert.ok(autoMode.includes('guide them to Settings'), 'unconfigured capability points to Settings');

// ── tsx (no vite define): CONFIGURED_CAPS falls back to all-false without throwing ──
assert.equal(typeof CONFIGURED_CAPS.image, 'boolean', 'CONFIGURED_CAPS resolves under tsx (all-false fallback, no ReferenceError)');
assert.equal(CONFIGURED_CAPS.image, false, 'fallback is all-false outside Vite');

applyLiveKeyStatus({ LLM_OFOX_API_KEY: { configured: true }, IMAGE_API_KEY: { configured: true } });
applyLiveModels({ PREFERRED_VIDEO_VENDOR: 'ofox' });
const ofox = capabilitiesPrompt({ ...ALL_OFF, video: true, image: true });
assert.ok(ofox.includes('Video generation(submit_video · user default: OFox(model=ofox)'));
assert.ok(ofox.includes('Image generation(submit_image · available: gpt-image(model=gpt-image-2) — use it directly)'));
applyLiveKeyStatus({});
assert.ok(!capabilitiesPrompt({ ...ALL_OFF, video: true }).includes('OFox(model=ofox)'), 'unconfigured OFox stays hidden');

applyLiveKeyStatus({ AGNES_IMAGE_API_KEY: { configured: true }, AGNES_VIDEO_API_KEY: { configured: true } });
applyLiveModels({ PREFERRED_IMAGE_VENDOR: 'agnes-image', PREFERRED_VIDEO_VENDOR: 'agnes-video' });
const agnes = capabilitiesPrompt({ ...ALL_OFF, image: true, video: true });
assert.ok(agnes.includes('user default: Agnes Image(model=agnes-image) — use it without asking again'));
assert.ok(agnes.includes('user default: Agnes Video(model=agnes-video) — use it without asking again'));
applyLiveKeyStatus({});
applyLiveModels({});

console.log('capabilities.verify: ok');

applyLiveModels({ WEB_SEARCH_PROVIDER: 'disabled' });
assert.match(capabilitiesPrompt(ALL_OFF), /page reading are disabled by the server/);
applyLiveModels({});
assert.match(capabilitiesPrompt(ALL_OFF), /use Firecrawl and require FIRECRAWL_API_KEY\. The anonymous Parallel Search MCP and keyless Keenable are used only when the user sets WEB_SEARCH_PROVIDER=parallel or keenable/,
  'keyless providers stay opt-in when the setting is empty');
applyLiveModels({ WEB_SEARCH_PROVIDER: 'firecrawl' });
assert.match(capabilitiesPrompt(ALL_OFF), /explicitly use Firecrawl and require FIRECRAWL_API_KEY/);
applyLiveModels({ WEB_SEARCH_PROVIDER: 'parallel' });
assert.match(capabilitiesPrompt(ALL_OFF), /explicitly use anonymous Parallel/);
applyLiveModels({ WEB_SEARCH_PROVIDER: 'keenable' });
assert.match(capabilitiesPrompt(ALL_OFF), /explicitly use Keenable without a search key/);
applyLiveModels({});

// ── stock routing names the tool's real argument and explains Firecrawl's fallback ──
applyLiveKeyStatus({ PEXELS_API_KEY: { configured: true } });
const stock = capabilitiesPrompt({ ...ALL_OFF, stock: true });
assert.ok(stock.includes('Pexels(platforms=pexels) — use it directly'),
  'stock routing names platforms=, the argument search_stock_media accepts');
assert.ok(!stock.includes('Pexels(provider=pexels)'),
  'no stock routing tag names a provider arg the tool does not accept');

applyLiveKeyStatus({ FIRECRAWL_API_KEY: { configured: true } });
const firecrawlStock = capabilitiesPrompt({ ...ALL_OFF, stock: true });
assert.ok(firecrawlStock.includes('only FIRECRAWL_API_KEY is configured'),
  'a Firecrawl-only stock setup explains its fallback role instead of listing no provider');
assert.ok(firecrawlStock.includes('do not pass platforms=firecrawl'),
  'Firecrawl is not advertised as a platforms value');
applyLiveKeyStatus({});

// ── gflow readiness is a verified status fact, never a saved binary path ──
const readyImageModel = { name: 'nano2', aliases: ['nano2'], label: 'Nano Banana 2', isDefault: true };
const readyVideoModel = {
  name: 'omni-1.2-flash', aliases: ['omni-1.2-flash'], isDefault: true,
  durations: [3, 5, 10, 15], maxDuration: 15, retiresOn: null,
};
const readyStatus = {
  installed: true, supported: true, configured: true, ready: true,
  path: 'C:\\Tools\\gflow.exe', version: '0.115.0',
  models: {
    image: { models: [readyImageModel], aspects: ['9:16', '16:9'], defaultModel: 'nano2' },
    video: {
      models: [readyVideoModel], aspects: ['9:16', '16:9'], tiers: ['fast', 'quality'],
      defaultModel: 'omni-1.2-flash',
    },
  },
  credits: { available: true, balance: 120, asOf: '2026-12-08T00:00:00Z' },
};
assert.equal(gflowReadyFromStatus(readyStatus), true, 'the full ready contract verifies gflow');
assert.ok(parseGflowStatus(readyStatus), 'Settings parses the same ready payload');
assert.equal(isGflowReady(parseGflowStatus(readyStatus)), true, 'Settings readiness agrees');
assert.equal(gflowReadyFromStatus(null), false, 'absent status is not ready');
assert.equal(gflowReadyFromStatus({ ready: true }), false, 'a partial status is not ready');
assert.equal(gflowReadyFromStatus({ ...readyStatus, ready: false }), false, 'not-ready status stays off');
assert.equal(gflowReadyFromStatus({ ...readyStatus, path: '' }), false, 'a blank executable path is not ready');
assert.equal(gflowReadyFromStatus({ ...readyStatus, version: 42 }), false, 'a mistyped version is not ready');
assert.equal(gflowReadyFromStatus({ ...readyStatus, configured: false }), false,
  'ready without configured trust fails closed');
assert.equal(gflowReadyFromStatus({ ...readyStatus, models: null }), false,
  'ready without a model catalog fails closed');
assert.equal(gflowReadyFromStatus({ ...readyStatus, credits: { available: false } }), false,
  'ready without available credits fails closed');
assert.equal(gflowReadyFromStatus({
  installed: true, supported: true, path: 'gflow.exe', version: '0.115.0',
  ready: true, configured: false, models: null, credits: { available: false },
}), false, 'contradictory ready:true status fails closed');

// Exact review repros: incomplete families and a non-finite balance must be
// rejected by BOTH the Settings parser and the Agent readiness gate.
const incompleteCatalog = { ...readyStatus, models: { image: {}, video: {} } };
assert.equal(parseGflowStatus(incompleteCatalog), null, 'Settings rejects the incomplete catalog');
assert.equal(gflowReadyFromStatus(incompleteCatalog), false, 'Agent rejects the incomplete catalog');
applyGflowReady(gflowReadyFromStatus(incompleteCatalog));
assert.equal(currentCaps().image, false, 'incomplete catalog never enables image generation');
assert.equal(currentCaps().video, false, 'incomplete catalog never enables video generation');
assert.ok(!capabilitiesPrompt().includes('gflow(model=gflow)'), 'incomplete catalog stays out of the prompt');

const stringBalance = { ...readyStatus, credits: { available: true, balance: '120' } };
assert.equal(parseGflowStatus(stringBalance), null, 'Settings rejects a string credit balance');
assert.equal(gflowReadyFromStatus(stringBalance), false, 'Agent rejects a string credit balance');
applyGflowReady(gflowReadyFromStatus(stringBalance));
assert.equal(currentCaps().image, false, 'string balance never enables image generation');
assert.equal(currentCaps().video, false, 'string balance never enables video generation');
assert.ok(!capabilitiesPrompt().includes('gflow(model=gflow)'), 'string balance stays out of the prompt');

const emptyFamilies = {
  ...readyStatus,
  models: {
    image: { models: [], aspects: ['16:9'], defaultModel: null },
    video: { models: [], aspects: ['16:9'], tiers: [], defaultModel: null },
  },
};
assert.equal(parseGflowStatus(emptyFamilies), null, 'Settings rejects empty model families');
assert.equal(gflowReadyFromStatus(emptyFamilies), false, 'Agent rejects empty model families');
const emptyAspects = {
  ...readyStatus,
  models: {
    image: { models: [readyImageModel], aspects: [], defaultModel: null },
    video: { models: [readyVideoModel], aspects: [], tiers: [], defaultModel: null },
  },
};
assert.equal(parseGflowStatus(emptyAspects), null, 'Settings rejects empty aspect lists');
assert.equal(gflowReadyFromStatus(emptyAspects), false, 'Agent rejects empty aspect lists');
const infiniteBalance = { ...readyStatus, credits: { available: true, balance: Number.POSITIVE_INFINITY } };
assert.equal(parseGflowStatus(infiniteBalance), null, 'Settings rejects an infinite credit balance');
assert.equal(gflowReadyFromStatus(infiniteBalance), false, 'Agent rejects an infinite credit balance');

const agreementPayloads = {
  ready: readyStatus,
  incompleteCatalog,
  stringBalance,
  emptyFamilies,
  emptyAspects,
  infiniteBalance,
  notConfigured: { ...readyStatus, configured: false },
  unavailableCredits: { ...readyStatus, credits: { available: false, balance: null, reason: 'reauth' } },
  malformedPath: { ...readyStatus, path: 42 },
};
for (const [name, payload] of Object.entries(agreementPayloads)) {
  assert.equal(gflowReadyFromStatus(payload), isGflowReady(parseGflowStatus(payload)),
    `Agent readiness matches Settings parse for ${name}`);
}

applyLiveKeyStatus({ GFLOW_BIN_PATH: { configured: true } });
applyLiveModels({});
applyGflowReady(false);
assert.equal(currentCaps().image, false, 'a saved gflow path alone never enables image generation');
assert.equal(currentCaps().video, false, 'a saved gflow path alone never enables video generation');
assert.ok(!capabilitiesPrompt().includes('gflow(model=gflow)'), 'unverified gflow stays out of the prompt');

applyGflowReady(true);
assert.equal(currentCaps().image, true, 'verified gflow makes image generation available');
assert.equal(currentCaps().video, true, 'verified gflow makes video generation available');
const gflowPrompt = capabilitiesPrompt();
assert.ok(gflowPrompt.includes('Image generation(submit_image') && gflowPrompt.includes('gflow(model=gflow)'),
  'PIOMO/Agent sees verified gflow image routing');
assert.ok(gflowPrompt.includes('Video generation(submit_video') && gflowPrompt.includes('gflow(model=gflow)'),
  'PIOMO/Agent sees verified gflow video routing');

applyGflowReady(false);
assert.equal(currentCaps().image, false);
assert.equal(currentCaps().video, false);
assert.ok(!capabilitiesPrompt().includes('gflow(model=gflow)'), 'applyGflowReady(false) withdraws gflow');
applyLiveKeyStatus({});
