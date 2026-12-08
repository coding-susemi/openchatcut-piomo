import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyAuthoritativeLocalProvider, applyExplicitGflowSettings } from './vite.config.ts';

const inherited = { LLM_PROVIDER: 'openai' };
applyAuthoritativeLocalProvider(
  inherited,
  'export LLM_PROVIDER = "deepseek" # checkout selection wins\n',
);
assert.equal(
  inherited.LLM_PROVIDER,
  'deepseek',
  '.env.local uses dotenv quoting/export/comment syntax and overrides inherited process env',
);

const singleQuoted = { LLM_PROVIDER: 'openai' };
applyAuthoritativeLocalProvider(singleQuoted, "LLM_PROVIDER='anthropic' # quoted provider\n");
assert.equal(singleQuoted.LLM_PROVIDER, 'anthropic');

const absent = { LLM_PROVIDER: 'gemini' };
applyAuthoritativeLocalProvider(absent, 'OTHER_SETTING=value\n');
const explicitlyEmpty = { LLM_PROVIDER: 'openai' };
applyAuthoritativeLocalProvider(explicitlyEmpty, 'LLM_PROVIDER= # use repository default\n');
assert.equal(
  explicitlyEmpty.LLM_PROVIDER,
  '',
  'an explicit local provider setting still shadows inherited process env when empty',
);

assert.equal(absent.LLM_PROVIDER, 'gemini', 'an absent local provider preserves inherited selection');

// gflow paths are saved-only: ambient env is stripped (case-insensitively) and
// only values from the profile's explicit settings file are re-applied.
{
  const dir = mkdtempSync(join(tmpdir(), 'openchatcut-gflow-env-'));
  try {
    const profilePath = join(dir, 'settings.env');
    writeFileSync(profilePath, 'GFLOW_BIN_PATH=C:/Tools/gflow-saved.exe\nGFLOW_HOME_DIR=C:/Users/creator\n');
    const env: Record<string, string> = {
      GFLOW_BIN_PATH: 'C:/ambient/gflow.exe',
      GFLOW_HOME_DIR: 'C:/ambient/home',
      GFLOW_PROFILE: 'ambient-profile',
      gflow_bin_path: 'C:/ambient/lower.exe',
      gflow_home_dir: 'C:/ambient/lower-home',
      KEEP: 'yes',
    };
    applyExplicitGflowSettings(env, { mode: 'isolated-dev', keystorePath: profilePath });
    assert.equal(env.GFLOW_BIN_PATH, 'C:/Tools/gflow-saved.exe', 'saved gflow path wins over ambient');
    assert.equal(env.GFLOW_HOME_DIR, 'C:/Users/creator', 'saved gflow home wins over ambient');
    assert.equal(env.GFLOW_PROFILE, undefined, 'ambient-only gflow keys are removed');
    assert.equal(env.gflow_bin_path, undefined, 'lowercase ambient gflow keys are removed');
    assert.equal(env.gflow_home_dir, undefined, 'lowercase ambient gflow home is removed');
    assert.equal(env.KEEP, 'yes', 'unrelated settings are untouched');

    const empty: Record<string, string> = {
      GFLOW_BIN_PATH: 'C:/ambient/gflow.exe', gflow_home_dir: 'C:/ambient/home', KEEP: 'yes',
    };
    applyExplicitGflowSettings(empty, { mode: 'isolated-dev', keystorePath: join(dir, 'missing.env') });
    assert.equal(
      Object.keys(empty).filter((key) => key.toUpperCase().startsWith('GFLOW_')).length,
      0,
      'no saved file means no gflow setting survives',
    );
    assert.equal(empty.KEEP, 'yes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('Vite dotenv provider precedence verification passed');
