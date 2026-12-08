import { useEffect, useRef, useState } from 'react';
import type { GenerationDraft } from './generationPanelModel';
import type { GenerationPanelController } from './useGenerationPanel';

function readBalance(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { available, balance, asOf } = value as Record<string, unknown>;
  if (available !== true || typeof balance !== 'number' || !Number.isSafeInteger(balance) || balance < 0
    || (asOf !== undefined && (typeof asOf !== 'string' || !Number.isFinite(Date.parse(asOf))))) return null;
  return { balance, asOf: typeof asOf === 'string' ? asOf : undefined };
}

// Advisory only. The request has neither a resolution nor a subscription tier.
// Flow Help, "Manage your Google Flow credits", 2026-12-08: show the alternatives;
// never send these figures to the server as a balance, a cap or a price quote.
export function estimateCredits(d: GenerationDraft) {
  if (d.mode === 'broll') return { kind: 'image', low: 0, high: 0 } as const;
  if (d.videoModel === 'omni-1.2-flash') {
    const base = Math.min(d.duration, 10) + 2 * Math.max(d.duration - 10, 0);
    return { kind: 'omni', low: base, high: 3 * base } as const;
  }
  return d.videoModel === 'veo-lite-lp' ? { kind: 'veo-lp', low: 0, high: 0 } as const
    : { kind: 'veo', low: 5, high: 10 } as const;
}

type Status = GenerationPanelController['cap']['status'];
type Balance = ReturnType<typeof readBalance>;
type Refresh = { source: Status; phase: 'loading' | 'error' | 'ready'; last: Balance };

export function useGenerationBalance(source: Status, recheckStatus?: () => void) {
  const [result, setResult] = useState<Refresh | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); active.current = null; }, [source]);
  const state = result?.source === source ? result : null;
  const last = state ? state.last : readBalance(source?.credits);
  const phase = state?.phase ?? (last ? 'ready' : 'unknown');
  const refresh = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setResult({ source, phase: 'loading', last });
    try {
      const res = await fetch('/api/gflow/credits/refresh', {
        method: 'POST', cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });
      const next = res.ok ? readBalance(await res.json()) : null;
      if (controller.signal.aborted) return;
      setResult({ source, phase: next ? 'ready' : 'error', last: next ?? last });
      if (next) recheckStatus?.();
    } catch {
      if (!controller.signal.aborted) setResult({ source, phase: 'error', last });
    } finally {
      if (active.current === controller) active.current = null;
    }
  };
  return { last, phase, refresh, current: phase === 'ready' ? last : null };
}
