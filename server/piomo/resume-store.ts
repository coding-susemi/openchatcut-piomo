/**
 * PIOMO CLI session ids, remembered between Agent runs so a follow-up message
 * can reuse senpi's transcript instead of cold-starting with the whole history.
 * In-memory only: a server restart costs one cold start, nothing more.
 */
const MAX_ENTRIES = 64;
const sessions = new Map<string, string>();

export interface PiomoSessionScope {
  readonly projectId: string;
  readonly sessionGeneration: string;
  readonly model: string;
}

export function piomoSessionKey(scope: PiomoSessionScope): string {
  return `${scope.projectId}\0${scope.sessionGeneration}\0${scope.model}`;
}

export function recallPiomoSession(key: string): string | null {
  const sessionId = sessions.get(key);
  if (sessionId === undefined) return null;
  sessions.delete(key);
  sessions.set(key, sessionId);
  return sessionId;
}

export function rememberPiomoSession(key: string, sessionId: string): void {
  if (!sessionId) return;
  sessions.delete(key);
  sessions.set(key, sessionId);
  while (sessions.size > MAX_ENTRIES) {
    const oldest = sessions.keys().next();
    if (oldest.done) break;
    sessions.delete(oldest.value);
  }
}

export function forgetPiomoSession(key: string): void {
  sessions.delete(key);
}

export function resetPiomoSessionsForTest(): void {
  sessions.clear();
}

export function piomoSessionCountForTest(): number {
  return sessions.size;
}
