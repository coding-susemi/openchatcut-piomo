import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ensureLocaleDict, setLocale } from '../../i18n/locale';
import { ProbeFeedback, type ProbeResponse } from './settingsProbeFeedback';

const path = 'C:\\Users\\example\\.local\\bin\\gflow.exe';
const outcomes: readonly ProbeResponse[] = [
  { ok: true, message: 'gflow.available', messageParams: { version: '0.115.0', path }, latencyMs: 599 },
  { ok: false, message: 'gflow.unsaved', messageParams: { fields: 'GFLOW_BIN_PATH' } },
  { ok: false, message: 'gflow.unavailable' },
  { ok: false, message: 'gflow.unsupported' },
  { ok: false, message: 'gflow.failed' },
  // Legacy payloads from the task-5 audit must not leak as raw prose.
  { ok: true, message: `gflow 0.115.0 可用 · ${path} · 599ms` },
  { ok: false, message: 'GFLOW_BIN_PATH 尚未保存 · 请先保存设置，再测试连接（不会用未保存的路径启动 gflow）' },
];
const expected = {
  en: [/is available/, /Save your settings before testing/, /Install gflow/, /Update the CLI/, /test failed/],
  ko: [/사용 가능/, /설정을 저장한 뒤/, /gflow를 설치/, /CLI를 업데이트/, /테스트에 실패/],
  it: [/è disponibile/, /Salva le impostazioni/, /Installa gflow/, /Aggiorna la CLI/, /non è riuscito/],
} as const;

for (const locale of ['en', 'ko', 'it'] as const) {
  await ensureLocaleDict(locale);
  setLocale(locale);
  outcomes.forEach((body, index) => {
    const markup = renderToStaticMarkup(<ProbeFeedback gflow body={body} staged={index === 1} />);
    const result = markup.match(/title="([^"]+)">([✓✗]) ([^<]+)<\/span>/);
    assert.ok(result, `${locale}/${body.message}: renders both a status and tooltip`);
    const [, title, symbol, text] = result;
    assert.doesNotMatch(text, /\p{Script=Han}/u);
    assert.doesNotMatch(title, /\p{Script=Han}/u);
    assert.equal(text, title);
    assert.equal(symbol, index === 0 ? '✓' : '✗');
    assert.match(text, expected[locale][Math.min(index, 4)]);
    if (index === 0) {
      assert.ok(text.includes(path));
      assert.match(text, /0\.115\.0.+599ms/);
    }
    if (index === 1) assert.match(text, /GFLOW_BIN_PATH/);
  });
}

console.log('settingsProbeFeedback.verify: localized gflow text and tooltips (EN/KO/IT) OK');
