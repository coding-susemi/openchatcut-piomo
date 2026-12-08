import { isNonnegativeInteger, isRecord, isText, parseJsonTail } from './json.ts';
import type { GflowCliResult } from './types.ts';

type Charged = 'no' | 'maybe' | 'yes';
type NextAction = 'retry' | 'retry_after' | 'wait' | 'reauth' | 'fix_input' | 'reconcile' | 'none';

export interface GflowFailure {
  readonly exitCode: number | null;
  readonly charged: Charged;
  readonly nextAction: NextAction;
  readonly retryable: boolean;
  readonly messageKey: `gflow.error.${string}`;
  readonly quotedCredits?: number | null;
  readonly mediaId?: string;
  /** Advisory only, not a retry timer or a guarantee that the block will clear. */
  readonly cooldownSeconds?: number;
}

export interface GflowOutcomeContext {
  /** True after the durable dispatch fence; false only when known pre-dispatch. Omit if unknown. */
  readonly postFence?: boolean;
}

const actions: readonly NextAction[] = ['retry', 'retry_after', 'wait', 'reauth', 'fix_input', 'reconcile', 'none'];

// gflow 0.115.0 offline `docs errors`, Every type and Raise-site overrides.
// Exit 23 and WAF are tightened below for OpenChatCut's paid submission policy.
const exitDefaults: ReadonlyMap<number, readonly [string, Charged, NextAction]> = new Map([
  [11, ['configuration', 'no', 'fix_input']],
  [23, ['uiSelectorDrift', 'maybe', 'none']],
  [28, ['uiModeUnavailable', 'no', 'retry']],
  [36, ['flowHostMigrated', 'no', 'none']],
  [37, ['insufficientCredits', 'no', 'wait']],
  [45, ['creditCapExceeded', 'no', 'fix_input']],
]);

function problemRecord(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value) || value.status !== 'fail') return null;
  if (!isRecord(value.error)) return value; // Result-shaped video failures.
  // UnexpectedError omits `type`; normal RFC 9457 envelopes include it.
  return isText(value.error.title) && (isText(value.error.type) || value.error.class === 'UnexpectedError')
    ? value.error : null;
}

function chargedOf(value: unknown): Charged | undefined {
  return value === 'no' || value === 'maybe' || value === 'yes' ? value : undefined;
}

function mediaIdOf(problem: Record<string, unknown> | null): string | undefined {
  if (!problem) return undefined;
  if (isText(problem.media_id)) return problem.media_id;
  if (isText(problem.operation_id)) return problem.operation_id;
  return Array.isArray(problem.completed_media_ids) ? problem.completed_media_ids.findLast(isText) : undefined;
}

function buildFailure(
  exitCode: number | null, key: string, charged: Charged, nextAction: NextAction,
  problem: Record<string, unknown> | null,
): GflowFailure {
  const mediaId = mediaIdOf(problem);
  const quoted = problem?.quoted;
  return {
    exitCode, charged, nextAction, messageKey: `gflow.error.${key}`,
    retryable: nextAction === 'retry' || nextAction === 'retry_after',
    ...(mediaId !== undefined ? { mediaId } : {}),
    ...(exitCode === 45 ? { quotedCredits: isNonnegativeInteger(quoted) ? quoted : null } : {}),
    // `gflow docs account-safety` reports an observed ~30 min cooldown.
    ...(exitCode === 10 && nextAction === 'wait' ? { cooldownSeconds: 30 * 60 } : {}),
  };
}

function failureForPayload(
  code: number | null, value: unknown, { postFence }: GflowOutcomeContext,
): GflowFailure | null {
  if (code === 0 && (!isRecord(value) || value.status !== 'fail')) return null;
  const problem = problemRecord(value);
  if (problem && 'exit_code' in problem && problem.exit_code !== code) {
    return buildFailure(code, 'unknown', 'maybe', 'reconcile', null);
  }
  const statedCharge = chargedOf(problem?.charged);
  const statedAction = actions.find((action) => action === problem?.next_action);

  if (code === 10) {
    // gflow 0.115.0 DIRECT_TRANSPORT.md / BROWSER_MODES.md: a final
    // pre-submit refusal is uncharged; failures after submit need reconciliation.
    // Prefer an explicit outcome. Bare WafRejectionError defaults to maybe
    // unless the caller positively knows it was still before dispatch.
    const charged = statedCharge ?? (postFence === false ? 'no' : 'maybe');
    return buildFailure(code, 'waf', charged, charged === 'no' ? 'wait' : 'reconcile', problem);
  }
  if (code === 23 && postFence) return buildFailure(code, 'uiSelectorDrift', 'maybe', 'reconcile', problem);
  if (code === 45) {
    // Count-one cap refusal is pre-submit. Do not downplay conflicting evidence of billing.
    return statedCharge && statedCharge !== 'no'
      ? buildFailure(code, 'creditCapExceeded', statedCharge, 'reconcile', problem)
      : buildFailure(code, 'creditCapExceeded', 'no', 'fix_input', problem);
  }
  if (statedAction === 'reauth' && statedCharge === 'no') {
    return buildFailure(code, 'reauth', 'no', 'reauth', problem);
  }
  const mapping = code === null ? undefined : exitDefaults.get(code);
  if (!mapping) {
    return buildFailure(code, 'unknown', statedCharge === 'yes' ? 'yes' : 'maybe', 'reconcile', problem);
  }
  const [key, defaultCharge, defaultAction] = mapping;
  // Exit 11 can also be a failed post-submit output write; without an envelope
  // after the fence, the bare exit code cannot prove that no submit occurred.
  const charged = statedCharge ?? (code === 11 && postFence ? 'maybe' : defaultCharge);
  const action = statedAction ?? defaultAction;
  if (charged !== 'no') return buildFailure(code, key, charged, 'reconcile', problem);
  const retry = action === 'retry' || action === 'retry_after';
  const safeAction = retry && (postFence || (problem && problem.retryable !== true)) ? 'none' : action;
  return buildFailure(code, key, charged, safeAction, problem);
}

function readOutput(result: GflowCliResult) {
  const stdout = parseJsonTail(result.stdout);
  if (stdout.ok && (result.code === 0 || (isRecord(stdout.value) && stdout.value.status === 'fail'))) return stdout;
  // A separately captured stderr is only a fallback for failure classification.
  const stderr = parseJsonTail(result.stderr);
  return stderr.ok && isRecord(stderr.value) && stderr.value.status === 'fail' ? stderr : stdout;
}

export function parseGflowFailure(result: GflowCliResult, context: GflowOutcomeContext = {}): GflowFailure | null {
  const parsed = readOutput(result);
  return failureForPayload(result.code, parsed.ok ? parsed.value : undefined, context);
}

/** Service boundary: success requires exit 0 AND a checked success payload. */
export function readGflowResult<T>(
  result: GflowCliResult, check: (value: unknown) => T | null, context: GflowOutcomeContext = {},
): { ok: true; value: T } | { ok: false; error: GflowFailure } {
  const parsed = readOutput(result);
  const failure = failureForPayload(result.code, parsed.ok ? parsed.value : undefined, context);
  if (failure) return { ok: false, error: failure };
  const value = parsed.ok ? check(parsed.value) : null;
  if (value !== null) return { ok: true, value };
  return { ok: false, error: buildFailure(result.code, 'invalidOutput', context.postFence ? 'maybe' : 'no',
    context.postFence ? 'reconcile' : 'none', null) };
}
