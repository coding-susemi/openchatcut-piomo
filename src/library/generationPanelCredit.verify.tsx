import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { resolveGenerationCreditCopy, type GenerationCreditCopyKey } from './generationCreditCopy';

// Pre-load: the central dictionary has not resolved these keys yet, so t(key)
// returns the Chinese source. The feature fallback must stay localized in the
// UI languages that have one.
const preloadKeys: GenerationCreditCopyKey[] = [
  '未配置润色模型。可以继续使用原提示词。', 'Flow 余额', '上次确认的余额',
];
for (const key of preloadKeys) {
  for (const locale of ['en', 'ko'] as const) {
    const text = resolveGenerationCreditCopy(key, key, locale);
    assert.notEqual(text, key, `${locale} pre-load surfaced the Chinese key: ${key}`);
    assert.doesNotMatch(text, /[\u3400-\u9fff]/u, `${locale} pre-load surfaced Chinese text: ${key}`);
  }
}

// Use the project's installed Electron, never a browser downloader. CSP and
// the session filter refuse all network, even if the fixture fetch mock breaks.
const project = fileURLToPath(new URL('../../', import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), 'openchatcut-credit-test-'));
try {
  const result = await build({
    stdin: { contents: `import {verify} from './src/library/generationPanelCredit.fixture';
      window.verifyCreditPanel = verify;`, resolveDir: project },
    absWorkingDir: project, jsx: 'automatic', tsconfig: 'tsconfig.app.json', platform: 'browser', bundle: true,
    write: false, minify: true, define: { 'process.env.NODE_ENV': '"production"' },
  });
  writeFileSync(join(fixture, 'fixture.js'), result.outputFiles[0].contents);
  writeFileSync(join(fixture, 'fixture.html'), `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'none'">
    <main></main><script src="fixture.js"></script>`);
  writeFileSync(join(fixture, 'main.cjs'), `
    const {app,BrowserWindow,session} = require('electron');
    app.disableHardwareAcceleration();
    app.setPath('userData', __dirname);
    app.commandLine.appendSwitch('disable-background-networking');
    app.whenReady().then(async () => {
      const blocked = [];
      session.defaultSession.webRequest.onBeforeRequest((req,cb) => {
        const network = /^(https?|wss?):/.test(req.url);
        if (network) blocked.push(req.url);
        cb({cancel:network});
      });
      const win = new BrowserWindow({show:false,webPreferences:{sandbox:true,backgroundThrottling:false}});
      await win.loadFile(require('node:path').join(__dirname,'fixture.html'));
      const output = await win.webContents.executeJavaScript('window.verifyCreditPanel()');
      if (blocked.length) throw Error('Forbidden network requests: '+blocked.length);
      console.log(output.join('\\n'));
      app.exit(0);
    }).catch(e=>{console.error(e);app.exit(1)});
  `);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(createRequire(import.meta.url)('electron') as string, [join(fixture, 'main.cjs')], {
    env, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  process.stdout.write(run.stdout ?? ''); process.stderr.write(run.stderr ?? '');
  if (run.error) throw run.error;
  assert.equal(run.status, 0, `Electron verifier failed${run.signal ? `: ${run.signal}` : ''}`);
} finally { rmSync(fixture, { recursive: true, force: true, maxRetries: 5 }); }
