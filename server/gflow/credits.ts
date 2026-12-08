import { readGflowResult } from './errors.ts';
import { checkCreditsUser } from './json.ts';
import type { GflowCliResult } from './types.ts';

export type GflowCredits =
  | { readonly available: true; readonly balance: number; readonly asOf?: string }
  | { readonly available: false; readonly balance: null; readonly reason: 'reauth' | 'unavailable' };

/** Interpret a captured `credits user --json` result; performs no I/O. */
export function readGflowCredits(result: GflowCliResult): GflowCredits {
  const parsed = readGflowResult(result, checkCreditsUser);
  if (!parsed.ok) {
    return {
      available: false, balance: null, reason: parsed.error.nextAction === 'reauth' ? 'reauth' : 'unavailable',
    };
  }
  return {
    available: true, balance: parsed.value.credits,
    ...(parsed.value.as_of !== undefined ? { asOf: parsed.value.as_of } : {}),
  };
}
