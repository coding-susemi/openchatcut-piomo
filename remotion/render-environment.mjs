import { makeCancelSignal } from '@remotion/renderer';
import { resolveRenderTimeout } from './render-timeout.mjs';

export const COMPOSITION_ID = 'timeline';
export const renderTimeoutInMilliseconds = () => resolveRenderTimeout();
export const browserExecutable = () => process.env.CC_BROWSER_EXECUTABLE || undefined;
export const binariesDirectory = () => process.env.CC_REMOTION_BINARIES_DIR || null;

export function remotionCancelSignal(signal) {
  if (!signal) return undefined;
  const cancellation = makeCancelSignal();
  if (signal.aborted) cancellation.cancel();
  else signal.addEventListener('abort', cancellation.cancel, { once: true });
  return cancellation.cancelSignal;
}
