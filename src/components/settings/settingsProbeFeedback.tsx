import { useT } from '../../i18n/locale';
import { ON, testMsg, WARN } from './settingsVendorPane.styles';

export interface ProbeResponse {
  ok: boolean;
  message: string;
  messageParams?: Record<string, string>;
  latencyMs?: number;
  models?: string[];
}

export function ProbeFeedback({ gflow, body, staged }: {
  gflow: boolean; body: ProbeResponse; staged: boolean;
}) {
  const t = useT();
  let message: string;
  if (gflow) {
    const params = body.messageParams;
    if (body.ok && body.message === 'gflow.available' && typeof params?.version === 'string'
      && typeof params.path === 'string' && typeof body.latencyMs === 'number') {
      message = t('gflow {version} is available · {path} · {latency}ms', {
        version: params.version, path: params.path, latency: body.latencyMs,
      });
    } else if (!body.ok && body.message === 'gflow.unsaved' && typeof params?.fields === 'string') {
      message = t('{fields} not saved. Save your settings before testing; the test never uses unsaved paths.', { fields: params.fields });
    } else if (!body.ok && body.message === 'gflow.unavailable') {
      message = t('gflow is unavailable. Install gflow or save a valid executable path (.exe on Windows).');
    } else if (!body.ok && body.message === 'gflow.unsupported') {
      message = t('gflow is installed but its version could not be verified. Update the CLI and retry.');
    } else {
      // Old servers, unrecognized codes and errors never fall back to gflow server prose.
      message = t('The gflow connection test failed. Try again.');
      return <ResultText ok={false} message={message} />;
    }
  } else {
    // Other providers still use the legacy prose contract.
    message = t(body.message);
  }
  const suffix = staged && body.ok ? t('（按当前输入测试，记得保存）') : '';
  return <ResultText ok={body.ok} message={message + suffix} />;
}

function ResultText({ ok, message }: { ok: boolean; message: string }) {
  return (
    <span style={{ ...testMsg, color: ok ? ON : WARN }} title={message}>
      {ok ? '✓ ' : '✗ '}{message}
    </span>
  );
}
