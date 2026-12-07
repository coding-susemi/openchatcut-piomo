import assert from 'node:assert/strict';
import { parsePiomoModelList } from '../plugins/piomo-agent';
import {
  piomoDefaultModelId,
  piomoModelsForProvider,
  piomoProviderOrder,
  piomoVisibleProviders,
  type PiomoAgentModel,
} from '../../shared/piomo-agent';

const HEADER = 'provider                    model                                                          context  max-out  thinking  images';

{
  const rows: string[] = [HEADER];
  for (let index = 0; index < 650; index += 1) {
    rows.push(`bulk-${String(index % 60).padStart(2, '0')}  model-${index}  1M  64K  yes  no`);
  }
  const models = parsePiomoModelList(rows.join('\n'), new Set(), '');
  assert.equal(models.length, 650, 'every listed model survives parsing');
  assert.equal(models.some((model) => model.provider === 'bulk-59'), true, 'late providers are not cut off');
  assert.equal(models.some((model) => model.model === 'model-649'), true, 'the final row is present');
}

const LIST = [
  HEADER,
  'alibaba-token-plan          deepseek-v3.2                                                  131.1K   65.5K    yes       no',
  'ollama                      deepseek-v4.1-flash                                            1M       393.2K   yes       yes',
  'opencode-go                 beam-free                                                      1.0M     131.1K   yes       no',
  'opencode-go                 deepseek-v4.1-flash                                            1M       384K     yes       yes',
  'chatgpt-subscription        gpt-5.5                                                        272K     128K     yes       yes',
  'antigravity-ocx             google-antigravity/claude-opus-5-5                             1M       64K      no        yes',
  'opencode                    claude-fable-5                                                 1M       128K     yes       yes',
].join('\n');

const authenticated = new Set(['opencode-go', 'chatgpt-subscription', 'ollama', 'opencode']);

{
  const models = parsePiomoModelList(LIST, authenticated, '');
  const deepseek = models.find((model) => model.id === 'opencode-go/deepseek-v4.1-flash');
  assert.ok(deepseek);
  assert.equal(deepseek.contextWindowTokens, 1_000_000);
  assert.equal(deepseek.maxOutputTokens, 384_000);
  assert.equal(deepseek.supportsThinking, true);
  assert.equal(deepseek.supportsImages, true);
  assert.equal(deepseek.authenticated, true);
  assert.equal(deepseek.subscription, true);
  const antigravity = models.find((model) => model.id === 'antigravity-ocx/google-antigravity/claude-opus-5-5');
  assert.ok(antigravity);
  assert.equal(antigravity.contextWindowTokens, 1_000_000);
  assert.equal(antigravity.maxOutputTokens, 64_000);
  assert.equal(antigravity.supportsThinking, false);
  assert.equal(antigravity.supportsImages, true);
  assert.equal(antigravity.subscription, true);
  const alibaba = models.find((model) => model.id === 'alibaba-token-plan/deepseek-v3.2');
  assert.equal(alibaba?.contextWindowTokens, 131_100);
  assert.equal(alibaba?.maxOutputTokens, 65_500);
  assert.equal(alibaba?.authenticated, false);
}

{
  const models = parsePiomoModelList(LIST, authenticated, '');
  assert.deepEqual(
    piomoProviderOrder(models).slice(0, 3),
    ['opencode-go', 'chatgpt-subscription', 'antigravity-ocx'],
    'subscription providers lead the list',
  );
  assert.deepEqual(
    models.slice(0, 2).map((model) => model.provider),
    ['opencode-go', 'opencode-go'],
    'the subscription block is first',
  );
  assert.equal(models.find((model) => model.isDefault)?.id, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(piomoDefaultModelId(models), 'opencode-go/deepseek-v4.1-flash');
}

{
  const models = parsePiomoModelList(LIST, authenticated, 'chatgpt-subscription/gpt-5.5');
  assert.equal(models.find((model) => model.isDefault)?.id, 'chatgpt-subscription/gpt-5.5');
  assert.equal(models.filter((model) => model.isDefault).length, 1);
}

{
  const models = parsePiomoModelList(LIST, authenticated, '');
  assert.deepEqual(
    piomoVisibleProviders(models, false),
    ['opencode-go', 'chatgpt-subscription', 'antigravity-ocx'],
    'the default scope is exactly the three subscription groups',
  );
  assert.deepEqual(
    piomoVisibleProviders(models, false, 'ollama').slice(-1),
    ['ollama'],
    'a saved non-subscription provider stays visible so the current value is not blank',
  );
  assert.equal(piomoVisibleProviders(models, true).length, 6, 'show-all reveals every provider');
}

{
  const models: PiomoAgentModel[] = parsePiomoModelList(LIST, authenticated, 'opencode-go/deepseek-v4.1-flash');
  const opencodeGo = piomoModelsForProvider(models, 'opencode-go');
  assert.deepEqual(opencodeGo.map((model) => model.model), ['deepseek-v4.1-flash', 'beam-free']);
}

console.log('piomo models verify passed');
