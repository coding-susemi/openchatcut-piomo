// Enhance cases for server/plugins/gflow-enhance.ts. Imported by
// gflow-plugin.verify.ts. Every LLM call is an injected fake.
import assert from 'node:assert/strict';
import {
  GFLOW_ENHANCE_MAX_DRAFT_CHARS,
  composeGflowEnhancePrompt,
  createGflowEnhanceHandler,
  createGflowEnhanceService,
  parseGflowEnhanceInput,
  parseGflowEnhanceOutput,
  type GflowEnhanceGenerateOptions,
  type GflowEnhanceSections,
} from './gflow-enhance.ts';
import { call } from './gflow-plugin-test-helpers.ts';

const SECTIONS: GflowEnhanceSections = {
  visual: 'A lone cyclist crossing a rain-soaked Seoul intersection at night, neon reflections on the asphalt',
  camera: 'Low tracking shot at street level, 35mm lens, shallow depth of field',
  lighting: 'Cyan and magenta neon practicals, hard rim light, deep shadows',
  motion: 'Slow forward dolly as the cyclist passes, rain falling',
  style: 'Cinematic color grade, subtle film grain, anamorphic flare',
};
const VALID_TEXT = `Here is the prompt:\n\`\`\`json\n${JSON.stringify(SECTIONS)}\n\`\`\``;
const STILL_SECTIONS = {
  visual: 'A cyclist pausing under neon in the rain, Seoul alley at night',
  framing: 'Static low-angle medium shot, 35mm lens, centered composition',
  lighting: 'Cyan and magenta neon practicals, hard rim light, deep shadows',
  style: 'Cinematic color grade, subtle film grain, anamorphic flare',
};
const STILL_TEXT = JSON.stringify(STILL_SECTIONS);
const LLM_KEYS: Record<string, string> = {
  LLM_PROVIDER: 'openai',
  LLM_OPENAI_API_KEY: 'sk-test',
  LLM_OPENAI_MODEL: 'gpt-5',
  GFLOW_BIN_PATH: 'C:\\Tools\\gflow.exe',
};
function enhanceService(
  keys: Record<string, string>, output: string | Error = VALID_TEXT,
) {
  const calls: GflowEnhanceGenerateOptions[] = [];
  const service = createGflowEnhanceService({
    getKey: (name) => keys[name] ?? '',
    generate: async (options) => {
      calls.push(options);
      if (output instanceof Error) throw output;
      return { text: output };
    },
  });
  return { service, calls };
}

// ── Video enhance: direct AI SDK path with an injected generateText ──
{
  const draft = Object.freeze({ prompt: '서울 밤거리, 비 내리는 네온 골목을 자전거로 지나가는 사람', draftRevision: 7, framingOnly: false });
  const { service, calls } = enhanceService(LLM_KEYS);
  const result = await service.enhance(draft);
  assert.equal(result.status, 'enhanced');
  if (result.status === 'enhanced') {
    assert.equal(result.draftRevision, 7);
    assert.deepEqual(result.sections, SECTIONS);
    assert.equal(result.prompt, composeGflowEnhancePrompt(SECTIONS));
    assert.ok(result.prompt.startsWith('A lone cyclist'));
    assert.ok(!/[\uac00-\ud7af]/.test(result.prompt), 'the enhanced prompt is English');
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.maxRetries, 0);
  assert.ok(calls[0]?.abortSignal instanceof AbortSignal);
  assert.match(calls[0]?.system ?? '', /Return ONLY a JSON object/);
  assert.match(calls[0]?.prompt ?? '', /서울 밤거리/);
  assert.equal(draft.prompt, '서울 밤거리, 비 내리는 네온 골목을 자전거로 지나가는 사람', 'client draft is untouched');
}

// ── Stills: framing-only payload, no camera/motion fields in the result ──
{
  const { service, calls } = enhanceService(LLM_KEYS, STILL_TEXT);
  const result = await service.enhance({ prompt: '정지 이미지: 비 오는 골목', draftRevision: 2, framingOnly: true });
  assert.equal(result.status, 'enhanced');
  if (result.status === 'enhanced') {
    assert.deepEqual(Object.keys(result.sections).sort(), ['framing', 'lighting', 'style', 'visual']);
    assert.ok(!('camera' in result.sections), 'still payload must not contain a camera field');
    assert.ok(!('motion' in result.sections), 'still payload must not contain a motion field');
    assert.deepEqual(result.sections, STILL_SECTIONS);
    assert.equal(result.prompt, composeGflowEnhancePrompt(STILL_SECTIONS));
    assert.ok(!/dolly|track|motion/i.test(result.prompt), 'no camera movement leaks into the still prompt');
  }
  assert.match(calls[0]?.system ?? '', /STILL IMAGE/);
  assert.match(calls[0]?.system ?? '', /Never output camera or motion fields/);
  assert.match(calls[0]?.prompt ?? '', /framingOnly: true/);
}
{
  // Reviewer repro: a video-shaped result must never leak camera/motion into a still payload.
  const { service, calls } = enhanceService(LLM_KEYS, VALID_TEXT);
  const result = await service.enhance({ prompt: '정지 이미지', draftRevision: 1, framingOnly: true });
  assert.deepEqual(result, { status: 'unchanged', draftRevision: 1, prompt: '정지 이미지', reason: 'invalid_output' });
  assert.match(calls[0]?.system ?? '', /STILL IMAGE/);
}
{
  // Exact reviewer repro: camera movement hidden in `visual`, not `framing`.
  const repro = {
    visual: 'A portrait as the camera tracks forward',
    framing: 'Centered close-up with an 85mm lens',
    lighting: 'Natural light',
    style: 'Soft grain',
  };
  const { service } = enhanceService(LLM_KEYS, JSON.stringify(repro));
  const result = await service.enhance({ prompt: '정지 이미지', draftRevision: 1, framingOnly: true });
  assert.deepEqual(result, {
    status: 'unchanged', draftRevision: 1, prompt: '정지 이미지', reason: 'invalid_output',
  }, 'camera movement in visual must not pass through');
}
{
  // Static framing vocabulary is allowed: "camera angle" is not camera movement.
  const valid = {
    ...STILL_SECTIONS,
    framing: 'Low camera angle, centered close-up with an 85mm lens',
    style: 'Still frame, soft grain',
  };
  const { service } = enhanceService(LLM_KEYS, JSON.stringify(valid));
  const result = await service.enhance({ prompt: '정지 이미지', draftRevision: 1, framingOnly: true });
  assert.equal(result.status, 'enhanced');
  if (result.status === 'enhanced' && 'framing' in result.sections) {
    assert.deepEqual(Object.keys(result.sections).sort(), ['framing', 'lighting', 'style', 'visual']);
    assert.equal(result.sections.framing, valid.framing);
    assert.equal(result.prompt, composeGflowEnhancePrompt(valid));
    assert.match(result.prompt, /Low camera angle/);
  }
}
{
  // Shot transitions are not static framing, even in style.
  for (const style of [
    'Hard cut to a wider shot',
    'Cross-dissolve into the next scene',
    'Wipe to black',
    'Fade to white',
    'A smooth transition',
  ]) {
    const { service } = enhanceService(LLM_KEYS, JSON.stringify({ ...STILL_SECTIONS, style }));
    const result = await service.enhance({ prompt: '정지 이미지', draftRevision: 1, framingOnly: true });
    assert.deepEqual(result, {
      status: 'unchanged', draftRevision: 1, prompt: '정지 이미지', reason: 'invalid_output',
    }, `${style} must not pass through`);
  }
}
{
  // Temporal action verbs are rejected even when they hide in visual.
  const { service } = enhanceService(LLM_KEYS, JSON.stringify({
    ...STILL_SECTIONS, visual: 'the subject sprints across the room',
  }));
  const result = await service.enhance({ prompt: '정지 이미지', draftRevision: 1, framingOnly: true });
  assert.deepEqual(result, {
    status: 'unchanged', draftRevision: 1, prompt: '정지 이미지', reason: 'invalid_output',
  }, 'sprinting subject must not pass through');
}
{
  // Violations in any accepted still section are rejected, not just framing.
  const violations: Array<['visual' | 'framing' | 'lighting' | 'style', string]> = [
    ['framing', 'Slow dolly-in toward the subject'],
    ['lighting', 'A zooming key light follows the subject'],
    ['style', 'Shaky handheld grain'],
    ['visual', 'A portrait as the subject leaps'],
  ];
  for (const [key, text] of violations) {
    const { service } = enhanceService(LLM_KEYS, JSON.stringify({ ...STILL_SECTIONS, [key]: text }));
    const result = await service.enhance({ prompt: '정지 이미지', draftRevision: 1, framingOnly: true });
    assert.deepEqual(result, {
      status: 'unchanged', draftRevision: 1, prompt: '정지 이미지', reason: 'invalid_output',
    }, `${key} motion must not pass through`);
  }
}
{
  // Movement sneaking into framing also violates the still contract.
  const { service } = enhanceService(LLM_KEYS, JSON.stringify({ ...STILL_SECTIONS, framing: 'Slow dolly-in toward the subject' }));
  const result = await service.enhance({ prompt: '정지 이미지', draftRevision: 1, framingOnly: true });
  assert.equal(result.reason, 'invalid_output');
}
{
  // A valid framing-only payload carrying stray camera/motion keys drops them.
  const { service } = enhanceService(LLM_KEYS, JSON.stringify({ ...STILL_SECTIONS, camera: 'Rapid dolly', motion: 'leaps' }));
  const result = await service.enhance({ prompt: '정지 이미지', draftRevision: 1, framingOnly: true });
  assert.equal(result.status, 'enhanced');
  if (result.status === 'enhanced') {
    assert.ok(!('camera' in result.sections));
    assert.ok(!('motion' in result.sections));
    assert.equal(result.prompt, composeGflowEnhancePrompt(STILL_SECTIONS));
    assert.ok(!/dolly|leap/i.test(result.prompt), 'stray keys never reach the prompt');
  }
}
{
  const { service } = enhanceService({
    LLM_PROVIDER: 'xai-oauth', LLM_XAI_OAUTH_API_KEY: 'mirrored-token', LLM_XAI_OAUTH_MODEL: 'grok-4.6',
  });
  const result = await service.enhance({ prompt: '밤하늘', draftRevision: 1, framingOnly: false });
  assert.equal(result.status, 'enhanced', 'xai-oauth falls back to the mirrored session token');
}

// ── Abort + bounded timeout ──
{
  const controller = new AbortController();
  const service = createGflowEnhanceService({
    getKey: (name) => LLM_KEYS[name] ?? '',
    generate: (options) => new Promise<never>((_, reject) => {
      options.abortSignal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }),
  });
  const pending = service.enhance({ prompt: '중단', draftRevision: 1, framingOnly: false }, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, {
    status: 'unchanged', draftRevision: 1, prompt: '중단', reason: 'unavailable',
  });
}
{
  // The production bound is 20s; a 1ms bound proves late provider output is discarded.
  const service = createGflowEnhanceService({
    getKey: (name) => LLM_KEYS[name] ?? '',
    timeoutMs: 1,
    generate: async (options) => {
      // Hold the loop past the deadline, then answer as a slow provider would.
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(options.abortSignal.aborted, true, 'timeout signal fired');
      return { text: VALID_TEXT };
    },
  });
  const result = await service.enhance({ prompt: '시간 초과', draftRevision: 2, framingOnly: false });
  assert.deepEqual(result, {
    status: 'unchanged', draftRevision: 2, prompt: '시간 초과', reason: 'unavailable',
  });
}

// ── Enhance unchanged paths ──
{
  for (const keys of [{}, { GFLOW_BIN_PATH: 'C:\\Tools\\gflow.exe' }]) {
    const { service, calls } = enhanceService(keys);
    const result = await service.enhance({ prompt: '고양이가 창가에 앉아 있다', draftRevision: 4, framingOnly: false });
    assert.deepEqual(result, {
      status: 'unchanged', draftRevision: 4, prompt: '고양이가 창가에 앉아 있다', reason: 'not_configured',
    });
    assert.equal(calls.length, 0, 'no LLM call without a configured provider');
  }
}
{
  const { service } = enhanceService(LLM_KEYS, new Error('provider down'));
  const result = await service.enhance({ prompt: '바다', draftRevision: 1, framingOnly: false });
  assert.deepEqual(result, { status: 'unchanged', draftRevision: 1, prompt: '바다', reason: 'unavailable' });
}
{
  for (const output of [
    'not json at all',
    JSON.stringify({ ...SECTIONS, lighting: '' }),
    JSON.stringify({ ...SECTIONS, style: '한국어 스타일' }),
    JSON.stringify({ visual: SECTIONS.visual }),
  ]) {
    const { service } = enhanceService(LLM_KEYS, output);
    const result = await service.enhance({ prompt: '도시', draftRevision: 9, framingOnly: false });
    assert.deepEqual(result, { status: 'unchanged', draftRevision: 9, prompt: '도시', reason: 'invalid_output' });
  }
  assert.equal(parseGflowEnhanceOutput('{"visual":"ok"}'), null);
  const stillParsed = parseGflowEnhanceOutput(STILL_TEXT, true);
  assert.ok(stillParsed && !('camera' in stillParsed));
}

// ── Input validation: shape, size, control characters ──
{
  const cases: Array<[unknown, RegExp]> = [
    [null, /JSON object/],
    [{ prompt: 1, draftRevision: 0 }, /prompt must be a string/],
    [{ prompt: '   ', draftRevision: 0 }, /must not be empty/],
    [{ prompt: 'x'.repeat(GFLOW_ENHANCE_MAX_DRAFT_CHARS + 1), draftRevision: 0 }, /at most/],
    [{ prompt: 'x\u0000y', draftRevision: 0 }, /control characters/],
    [{ prompt: 'x', draftRevision: -1 }, /draftRevision/],
    [{ prompt: 'x', draftRevision: 1.5 }, /draftRevision/],
    [{ prompt: 'x', draftRevision: 0, framingOnly: 'yes' }, /framingOnly/],
  ];
  for (const [body, pattern] of cases) {
    const parsed = parseGflowEnhanceInput(body);
    assert.equal(parsed.ok, false, JSON.stringify(body));
    if (!parsed.ok) assert.match(parsed.error, pattern);
  }
  const valid = parseGflowEnhanceInput({ prompt: ' 비 오는 골목 ', draftRevision: 0 });
  assert.deepEqual(valid, {
    ok: true, value: { prompt: ' 비 오는 골목 ', draftRevision: 0, framingOnly: false },
  });
}

// ── HTTP enhance handler ──
{
  const { service } = enhanceService(LLM_KEYS);
  const handler = createGflowEnhanceHandler(service);
  const ok = await call(handler, 'POST', '/enhance', {
    prompt: '서울 밤거리', draftRevision: 3, framingOnly: false,
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().status, 'enhanced');
  assert.equal(ok.json().draftRevision, 3);

  const notConfigured = await call(
    createGflowEnhanceHandler(enhanceService({}).service),
    'POST',
    '/generate/gflow/enhance',
    { prompt: '서울', draftRevision: 1 },
  );
  assert.equal(notConfigured.statusCode, 200);
  assert.equal(notConfigured.json().status, 'unchanged');
  assert.equal(notConfigured.json().reason, 'not_configured');

  const invalid = await call(handler, 'POST', '/enhance', { prompt: '', draftRevision: 0 });
  assert.equal(invalid.statusCode, 400);
  assert.match(JSON.stringify(invalid.json()), /must not be empty/);

  const oversized = await call(handler, 'POST', '/enhance', {
    prompt: 'x'.repeat(20_000), draftRevision: 0,
  });
  assert.equal(oversized.statusCode, 413);

  assert.equal((await call(handler, 'GET', '/enhance')).statusCode, 405);
  assert.equal((await call(handler, 'POST', '/other', {})).statusCode, 404);
}

console.log('gflowEnhance.verify: video/still/enhance/abort/timeout/input passed');
