// Browser-side verifier. No provider, CLI, HTTP server, or project data.
import { createRoot } from 'react-dom/client';
import { ensureLocaleDict, setLocale } from '../i18n/locale';
import { GenerationPanel } from './GenerationPanel';
import { estimateCredits } from './useGenerationBalance';
import { initialDraft } from './generationPanelModel';

const check: (condition: unknown, why: string) => asserts condition = (ok, why) => {
  if (!ok) throw new Error(why);
};
const field = <T extends HTMLElement>(selector: string) => {
  const el = document.querySelector<T>(selector);
  check(el, `Missing ${selector}`);
  return el;
};
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
async function waitFor(predicate: () => boolean, why: string) {
  const deadline = performance.now() + 3500;
  while (!predicate()) {
    check(performance.now() < deadline, `Timed out: ${why}`);
    await tick();
  }
}
const content = () => field('main').textContent ?? '';
const textarea = () => field<HTMLTextAreaElement>('textarea');
const cap = () => field<HTMLInputElement>('[data-credit=cap]');
const approval = () => field<HTMLInputElement>('input[type=checkbox]');
const submit = () => field<HTMLButtonElement>('.cc-gen-submit');
const button = (action: string) => field<HTMLButtonElement>(`[data-enhance=${action}]`);
const refresh = () => field<HTMLButtonElement>('.cc-gen-credit-row button').click();
async function input(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

export async function verify() {
  const log: string[] = [], forbidden: string[] = [];
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const pending: ((value: unknown) => void)[] = [];
  let snapshot: unknown = { available: true, balance: 123, asOf: '2026-12-08T00:00:00Z' };
  let nextBalance: unknown = snapshot;
  let ready = true;
  let nextStatus: Promise<Response> | undefined;
  const model = (name: string) => ({ name, aliases: [name], isDefault: true });
  const envelope = () => ({
    installed: true, supported: true, path: 'fixture', version: '0.115.0', configured: true, ready,
    credits: snapshot, models: {
      image: { models: [model('nano2')], aspects: ['9:16'], defaultModel: null },
      video: { models: [{ ...model('omni-1.2-flash'), durations: [5, 15], maxDuration: 15 }],
        aspects: ['9:16'], tiers: [], defaultModel: null },
    },
  });
  const fixtureResponse = (body: unknown) => ({ status: 200, ok: true, json: async () => body }) as Response;
  globalThis.fetch = async (url, opts) => {
    const path = String(url);
    const body = opts?.body ? JSON.parse(String(opts.body)) : {};
    calls.push({ url: path, body });
    if (path === '/api/gflow/status' && !opts?.method) return nextStatus ?? fixtureResponse(envelope());
    if (path === '/api/gflow/credits/refresh' && opts?.method === 'POST') {
      if (nextBalance instanceof Error) throw nextBalance;
      return fixtureResponse(nextBalance);
    }
    if (path === '/generate/gflow/enhance' && opts?.method === 'POST') {
      // Deliberately ignore abort: an old server response may arrive anyway.
      const data = await new Promise(resolve => pending.push(resolve));
      return fixtureResponse(data);
    }
    forbidden.push(path);
    throw new Error(`Unexpected request: ${path}`);
  };

  setLocale('ko');
  await ensureLocaleDict('ko');
  const root = createRoot(field('main'));
  let instance = 0;
  async function mount() {
    const prior = calls.length;
    root.render(<GenerationPanel key={++instance} projectId="fixture" assets={[]} />);
    await waitFor(() => calls.length > prior && !!document.querySelector('textarea'), 'mount status fixture');
    await tick();
  }
  const original = '  노을빛 기차역\n  ';
  const video = { visual: 'A station.', camera: 'Wide shot.', lighting: 'Sunset.', motion: 'A train arrives.', style: 'Film.' };
  const still = { visual: 'A station.', framing: 'Wide frame.', lighting: 'Sunset.', style: 'Film.' };
  const enhanced = (revision: unknown, sections = video) => ({
    status: 'enhanced', draftRevision: revision, sections, prompt: Object.values(sections).join(' '),
  });
  const request = async () => {
    const before = pending.length;
    const previous = textarea().value;
    button('request').click();
    await waitFor(() => pending.length === before + 1, 'one preview POST');
    const body = calls.at(-1)!.body;
    check(body.prompt === previous && typeof body.draftRevision === 'number', 'captured prompt and revision');
    return { body, finish: pending.at(-1)! };
  };
  const preview = () => !!document.querySelector('[data-enhance=apply]');
  try {
    await mount();
    const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')];
    check(tabs.length === 4, 'all generation modes present');
    for (const tab of tabs) {
      tab.click(); await tick(); tab.focus();
      check(document.activeElement === tab && tab.ariaSelected === 'true', 'mode selected and focused');
      tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      check(document.activeElement === textarea(), `${tab.textContent}: Tab must focus the generation prompt`);
    }
    tabs[0].click(); await tick();
    log.push('PASS: Tab from each of four selected modes focuses the prompt');
    await input(textarea(), original);
    check(field('[data-credit=balance]').textContent === '123', 'separate live balance');
    check(field('time').getAttribute('datetime') === '2026-12-08T00:00:00Z', 'asOf not fabricated');
    check(field('[data-credit=estimate]').textContent === '360p: 5 · 720p: 15', 'separate resolution estimates');
    check(cap().value === '30' && !approval().checked && submit().disabled, 'separate cap=30; explicit confirmation');
    const verifyEstimate = (name: string, duration: number, lo: number, hi: number) => {
      const e = estimateCredits({ ...initialDraft, videoModel: name, duration });
      check(e.low === lo && e.high === hi, `${name}: ${duration}s estimate`);
    };
    verifyEstimate('omni-1.2-flash', 15, 20, 60); verifyEstimate('veo-lite', 8, 5, 10);
    verifyEstimate('veo-lite-lp', 4, 0, 0);
    approval().click(); await tick();
    check(!submit().disabled, 'video enabled only after confirmation');
    await input(cap(), '3');
    check(content().includes('한도가 예상 사용량보다 낮을 수 있습니다.') && !approval().checked && submit().disabled, 'cap warning, revoke approval');
    await input(cap(), ''); check(approval().disabled && submit().disabled, 'empty cap never authorizes');
    await input(cap(), '30'); approval().click(); await tick();
    log.push('PASS: separate balance=123 + asOf, model/resolution estimates, cap=30; cap edit warns and revokes consent');

    const first = await request();
    check(first.body.framingOnly === false, 'video framingOnly=false');
    await input(textarea(), '수정된 원본');
    const newer = await request();
    check(Number(newer.body.draftRevision) > Number(first.body.draftRevision), 'revision advanced on typing');
    newer.finish(enhanced(newer.body.draftRevision));
    await waitFor(preview, 'current preview');
    first.finish({ ...enhanced(first.body.draftRevision), prompt: 'STALE' });
    await tick();
    check(!content().includes('STALE') && textarea().value === '수정된 원본', 'late response cannot replace preview or draft');
    check([...document.querySelectorAll('dt')].map(el => el.textContent).join() === '시각,카메라,조명,움직임,스타일', 'video sections');
    button('keep').click(); await tick();
    check(!preview() && textarea().value === '수정된 원본', 'keep original does not edit');
    const wrong = await request();
    wrong.finish(enhanced(Number(wrong.body.draftRevision) - 1));
    await waitFor(() => !button('request').disabled, 'mismatched echo discarded');
    check(!preview(), 'mismatched echo never actionable');
    const next = await request();
    next.finish(enhanced(next.body.draftRevision)); await waitFor(preview, 'apply preview');
    approval().click(); await tick();
    button('apply').click(); await tick();
    check(textarea().value === Object.values(video).join(' ') && !approval().checked && !preview(), 'explicit apply alone changes draft');
    log.push('PASS: stale in-flight response and mismatched echo discarded; Keep preserves draft; Apply changes textarea and revokes approval');

    approval().click(); await tick();
    for (const [reason, message] of [
      ['not_configured', '모델이 설정되지'], ['unavailable', '지금은 다듬을 수 없습니다'], ['invalid_output', '올바른 미리보기'],
    ]) {
      const r = await request();
      r.finish({ status: 'unchanged', draftRevision: r.body.draftRevision, prompt: 'DO NOT APPLY', reason });
      await waitFor(() => content().includes(message), reason);
      check(!preview() && !submit().disabled && textarea().value === Object.values(video).join(' '), 'non-blocking unchanged');
    }
    const bad = await request();
    bad.finish({ status: 'enhanced', prompt: 'Missing sections', sections: {}, draftRevision: bad.body.draftRevision });
    await waitFor(() => !button('request').disabled, 'malformed enhancement');
    check(!preview() && !submit().disabled, 'malformed preview non-blocking');
    log.push('PASS: all three unchanged reasons and malformed enhancement keep original and leave approved generation available');

    for (const malformed of [undefined, null, '123', Infinity, -1, 0.5]) {
      nextBalance = { available: true, balance: malformed };
      refresh(); await waitFor(() => content().includes('마지막으로 확인한 잔액'), 'last known/retry');
      check(approval().disabled && submit().disabled && field('[data-credit=balance]').textContent === '123', 'invalid refresh fails closed');
      nextBalance = snapshot;
      refresh(); await waitFor(() => !approval().disabled, 'successful retry');
      check(!approval().checked && submit().disabled, 'retry cannot reauthorize');
    }
    nextBalance = new Error('offline'); refresh();
    await waitFor(() => approval().disabled && content().includes('마지막으로 확인한 잔액'), 'network failure');
    nextBalance = { available: true, balance: 0 }; refresh();
    await waitFor(() => content().includes('잔액이 0'), 'zero balance');
    check(approval().disabled && submit().disabled, 'zero balance blocks video');
    document.querySelectorAll<HTMLButtonElement>('[role=tab]')[3].click(); await tick();
    check(content().includes('0 Flow 영상 크레딧 · 일일 이미지 할당량 별도') && !submit().disabled
      && !document.querySelector('[data-credit=cap],input[type=checkbox]'), 'zero-cost still separate quota/no cap or approval');
    const img = await request();
    check(img.body.framingOnly === true, 'still framingOnly=true');
    img.finish({ status: 'enhanced', draftRevision: img.body.draftRevision, sections: still, prompt: Object.values(still).join(' ') });
    await waitFor(preview, 'still preview');
    check([...document.querySelectorAll('dt')].map(el => el.textContent).join() === '시각,구도,조명,스타일', 'still framing, no camera or motion');
    log.push('PASS: bad/missing/infinite balances and refresh failure retain last known value but block spending; retry and zero-balance still verified');
    for (const raw of [undefined, { available: true, balance: Infinity }, { available: true, balance: '5' }, { available: false, balance: null, reason: 'unavailable' }]) {
      snapshot = raw; await mount(); await input(textarea(), original);
      check(field('[data-credit=balance]').textContent === '잔액을 확인할 수 없음' && approval().disabled && submit().disabled, 'malformed initial balance');
    }
    const unavailable = () => !!document.querySelector('.cc-gen-status[data-state=unavailable]');
    for (const outcome of ['ready', 'not-ready', 'offline'] as const) {
      snapshot = { available: false, balance: null, reason: 'unavailable' };
      ready = false;
      nextStatus = undefined;
      await mount(); await input(textarea(), original);
      check(unavailable() && approval().disabled && submit().disabled, 'credit-unavailable initial status');
      const recheck = Promise.withResolvers<Response>();
      nextStatus = recheck.promise;
      nextBalance = { available: true, balance: 123 };
      const start = calls.length;
      refresh();
      await waitFor(() => calls.length === start + 2, 'successful refresh must trigger full status recheck');
      check(calls[start].url === '/api/gflow/credits/refresh' && calls[start + 1].url === '/api/gflow/status',
        'exactly one refresh followed by one status recheck');
      check(field('[data-credit=balance]').textContent === '123' && approval().disabled && submit().disabled,
        'balance alone authorizes nothing while full status is pending');
      ready = outcome === 'ready';
      snapshot = nextBalance;
      if (outcome === 'offline') recheck.reject(new Error('status offline'));
      else recheck.resolve(fixtureResponse(envelope()));
      await waitFor(() => !field<HTMLButtonElement>('.cc-gen-refresh').disabled, 'recheck settled');
      check(unavailable() === !ready && approval().disabled === !ready && !approval().checked && submit().disabled,
        `recheck ${outcome}: full status decides banner and consent, never approval or submission`);
      check(textarea().value === original, 'status recheck preserves the draft');
      log.push(`PASS: refresh balance=123 -> pending status disables consent -> ${outcome}: unavailable banner=${!ready}, consent enabled=${ready}, no automatic approval`);
    }
    check(!forbidden.length, `Unexpected generation or other requests: ${forbidden.join(', ')}`);
    log.push(`PASS: real React controls, ${calls.length} mocked reads/preview requests; 0 generation requests; 0 real network; 0 Flow credits`);
    return log;
  } finally { root.unmount(); }
}
