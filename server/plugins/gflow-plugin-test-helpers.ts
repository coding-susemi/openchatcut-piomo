// Shared fakes for the gflow plugin suites. No network, CLI, or LLM is touched.
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createGflowStatusService, type GflowStatusDependencies } from './gflow.ts';
import type { GflowCliResult, GflowInstallationInfo, GflowProcessRunner } from '../gflow/types.ts';

export const NOW = new Date('2026-12-08T09:00:00Z');
export const MODELS = {
  status: 'ok',
  image: {
    models: [
      { name: 'Nano Banana 2', aliases: ['nano2', 'nano-banana-2'], default: true },
      { name: 'Nano Pro', aliases: ['nano-pro'] },
    ],
    aspects: [{ ratio: '9:16' }, { ratio: '16:9' }, { ratio: '1:1' }, { ratio: '4:3' }, { ratio: '3:4' }],
  },
  video: {
    models: [
      { name: 'Omni 1.2 Flash', aliases: ['omni-1.2-flash'], max_duration: 15, durations: [3, 4, 6, 8, 10, 15], default: true },
      { name: 'Veo Lite', aliases: ['veo-lite', 'veo-lite-lp'], max_duration: 8, durations: [4, 6, 8] },
      { name: 'Retired Omni', aliases: ['omni-flash'], max_duration: 10, durations: [4, 6, 8, 10], retires_on: '2026-12-07' },
    ],
    aspects: [{ ratio: '9:16' }, { ratio: '16:9' }],
    tiers: ['flash', 'lite'],
  },
};
export const CREDITS: GflowCliResult = {
  code: 0,
  stdout: JSON.stringify({ status: 'ok', credits: 100, as_of: '2026-12-08T08:00:00Z' }),
  stderr: '',
};
export const INSTALLED: GflowInstallationInfo = {
  installed: true, supported: true, path: 'C:\\Tools\\gflow.exe', version: '0.115.0',
};

export class CaptureResponse {
  statusCode = 200;
  readonly headers = new Map<string, string>();
  body = '';
  writableEnded = false;
  destroyed = false;
  setHeader(name: string, value: string): void { this.headers.set(name.toLowerCase(), value); }
  once(): this { return this; }
  end(chunk?: unknown): void {
    if (chunk !== undefined && chunk !== null) {
      this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    }
    this.writableEnded = true;
  }
  json(): Record<string, unknown> { return JSON.parse(this.body) as Record<string, unknown>; }
}

export type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
export async function call(
  handler: Handler, method: string, url: string, body?: unknown,
): Promise<CaptureResponse> {
  const text = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(text ? [Buffer.from(text)] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = text
    ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }
    : {};
  const res = new CaptureResponse();
  await handler(req, res as unknown as ServerResponse);
  return res;
}

export interface RunnerHarness {
  readonly runner: GflowProcessRunner;
  readonly calls: string[][];
  creditsCalls(): number;
}
export function runnerHarness(options: {
  readonly gate?: Promise<void>;
  readonly onCredits?: () => void;
  readonly models?: GflowCliResult;
  readonly credits?: GflowCliResult;
} = {}): RunnerHarness {
  const calls: string[][] = [];
  return {
    calls,
    creditsCalls: () => calls.filter((call) => call[0] === 'credits').length,
    runner: {
      async run(argv) {
        calls.push([...argv]);
        if (argv[0] === 'models') {
          return options.models ?? { code: 0, stdout: JSON.stringify(MODELS), stderr: '' };
        }
        if (argv[0] === 'credits') {
          options.onCredits?.();
          if (options.gate) await options.gate;
          return options.credits ?? CREDITS;
        }
        throw new Error(`unexpected gflow argv: ${argv.join(' ')}`);
      },
    },
  };
}

export function statusService(overrides: Partial<GflowStatusDependencies> = {}) {
  const harness = runnerHarness();
  let runners = 0;
  const service = createGflowStatusService({
    inspect: async () => INSTALLED,
    createRunner: () => { runners += 1; return harness.runner; },
    now: () => NOW,
    ...overrides,
  });
  return { service, harness, runners: () => runners };
}
