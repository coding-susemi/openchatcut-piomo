import { isProjectShape } from '../persist/migrations/normalize.js';
import type { TranscriptWord } from '../transcript/types.js';
import { commandHash } from './commandHash.js';
import { sequenceGraphError } from './sequenceGraph.js';
import { applyContent, requireId, targetTimeline, type ContentCommand } from './commandRegistry.js';
import type { ProjectDoc } from './projectTypes.js';
import { initialSession, viewOf, applySession, isSessionCommand, reconcileSession, type SessionCommand, type SessionState } from './sessionStore.js';

export interface ProjectSnapshot {
  readonly projectId: string;
  readonly doc: ProjectDoc;
  readonly revision: number;
}

// History is project-scoped, not implicitly timeline-scoped.
type HistoryCommand = { type: 'undo' } | { type: 'redo' };
export type DocumentReplacement = { type: 'replaceDocument'; beforeDigest: string; doc: ProjectDoc };
export type PlannedCommand = ContentCommand | SessionCommand | HistoryCommand | DocumentReplacement;
type Creates = 'add' | 'track.create' | 'duplicate' | 'setItemTranscript';
export type CommandInput = Exclude<PlannedCommand, { type: Creates }>
  | (Omit<ContentCommand<'add'>, 'itemId'> & { itemId?: string })
  | (Omit<ContentCommand<'track.create'>, 'trackId'> & { trackId?: string })
  | (Omit<ContentCommand<'duplicate'>, 'newItemId'> & { newItemId?: string })
  | (Omit<ContentCommand<'setItemTranscript'>, 'words' | 'generationId'> & {
    words: readonly TranscriptWord[]; generationId?: string;
  });

/** One envelope = one transaction, receipt and (at most) one content revision. */
export interface CommandV1 {
  readonly version: 1;
  readonly projectId: string;
  readonly commandId: string;
  readonly expectedRevision: number;
  readonly commands: readonly PlannedCommand[];
  readonly gestureId?: string;
  readonly payloadDigest: string;
}
type Payload = Pick<CommandV1, 'commands' | 'gestureId'>;
export interface PlanOptions {
  commandId?: string;
  expectedRevision?: number;
  gestureId?: string;
  allocateId?: (kind: string) => string;
}

export function checkRevision(revision: number) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Expected a nonnegative safe integer revision');
}

// Commands cross browser, offline and MCP boundaries: hash exactly JSON data, not
// toJSON hooks, lossy JSON.stringify(undefined/NaN), or object insertion order.
function canonical(value: unknown, parents = new Set<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (!value || typeof value !== 'object' || parents.has(value)) throw new Error('Expected acyclic JSON data');
  parents.add(value);
  let json: string;
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new Error('Expected dense JSON array');
    const entries: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const field = Object.getOwnPropertyDescriptor(value, i);
      if (!field || !('value' in field)) throw new Error('Expected JSON array element');
      entries.push(canonical(field.value, parents));
    }
    json = `[${entries.join(',')}]`;
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) throw new Error('Expected plain JSON object');
    const entries = Object.keys(value).sort().map(key => {
      const field = Object.getOwnPropertyDescriptor(value, key)!;
      if (!('value' in field)) throw new Error('Expected JSON field');
      return `${JSON.stringify(key)}:${canonical(field.value, parents)}`;
    });
    json = `{${entries.join(',')}}`;
  }
  parents.delete(value);
  return json;
}

function payloadJson({ commands, gestureId }: Payload) {
  return canonical(gestureId === undefined ? { commands } : { commands, gestureId });
}
export const localPayloadDigest = (payload: Payload) => commandHash(payloadJson(payload));
export function documentDigest(doc: ProjectDoc) {
  // Legacy documents have optional undefined props. Use their persisted JSON
  // representation; navigation/selection is a view, not a content precondition.
  return commandHash(canonical(JSON.parse(JSON.stringify({ ...doc, activeTimelineId: '',
    timelines: doc.timelines.map(t => ({ ...t, selectedId: null, selectedIds: [] })) }))));
}
export async function payloadDigest(payload: Payload): Promise<string> {
  // expectedRevision is a precondition, not part of the edit. A retry of the same
  // payload must receive its ORIGINAL receipt, even after intervening revisions.
  const json = payloadJson(payload);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export class CommandStepError extends Error {
  readonly index: number;
  constructor(index: number, message: string) {
    super(message);
    this.index = index;
  }
}

function validateList(commands: readonly PlannedCommand[]) {
  if (!Array.isArray(commands) || !commands.length) throw new Error('Expected a nonempty command list');
  commands.forEach((c, i) => {
    if (!c || typeof c.type !== 'string') throw new CommandStepError(i, 'Missing command type');
    if (c.type === 'undo' || c.type === 'redo') {
      if (commands.length !== 1) throw new CommandStepError(i, 'History must be a standalone command');
    }
  });
}

/** Detach at submission, before the first await. Never apply a caller's mutable array
 * after checking a digest of its old contents. Targets are checked on staged state. */
export function readCommand(value: unknown): CommandV1 {
  const c: CommandV1 = JSON.parse(canonical(value));
  if (c?.version !== 1) throw new Error('Expected CommandV1');
  requireId(c.projectId, 'projectId');
  requireId(c.commandId, 'commandId');
  checkRevision(c.expectedRevision);
  if (c.gestureId !== undefined) requireId(c.gestureId, 'gestureId');
  if (typeof c.payloadDigest !== 'string') throw new Error('Missing payloadDigest');
  validateList(c.commands);
  return c;
}

/** Shared dry run / transaction body. No changes escape if a later member throws. */
export function stageCommands(doc: ProjectDoc, session: SessionState, commands: readonly PlannedCommand[]) {
  validateList(commands);
  for (const [i, cmd] of commands.entries()) {
    try {
      if (cmd.type === 'undo' || cmd.type === 'redo') continue; // bus owns the history
      if (cmd.type === 'replaceDocument') {
        if (documentDigest(doc) !== cmd.beforeDigest) throw new Error('Replacement preimage mismatch');
        const next = cmd.doc;
        if (!isProjectShape(next) || 'commandHistory' in next || next.version !== doc.version || !Array.isArray(next.assets) || !Array.isArray(next.mediaFolders)
          || !Array.isArray(next.timelines) || !next.timelines.length
          || next.timelines.some(t => !t.id || !Array.isArray(t.items) || new Set(t.items.map(i => i.id)).size !== t.items.length)
          || new Set(next.timelines.map(t => t.id)).size !== next.timelines.length
          || !next.timelines.some(t => t.id === next.activeTimelineId) || sequenceGraphError(next)) throw new Error('Invalid replacement document');
        doc = next;
        const previous = reconcileSession(session, next), imported = initialSession(next);
        const views = { ...previous.views };
        for (const t of next.timelines) views[t.id] = { ...viewOf(previous, t.id), selectedIds: viewOf(imported, t.id).selectedIds };
        session = { activeTimelineId: next.activeTimelineId, views };
      } else if (isSessionCommand(cmd)) {
        session = applySession(session, targetTimeline(doc, cmd.timelineId), cmd);
      } else {
        doc = applyContent(doc, cmd);
        if (cmd.type === 'remove') session = reconcileSession(session, doc);
      }
    } catch (error) {
      throw new CommandStepError(i, error instanceof Error ? error.message : 'Invalid command');
    }
  }
  return { doc, session };
}

function allocate(c: CommandInput, fresh: (kind: string) => string): PlannedCommand {
  // Only absent IDs are generated; an explicitly invalid ID must fail validation.
  const id = (provided: string | undefined, kind: string) => provided === undefined ? fresh(kind) : provided;
  switch (c.type) {
    case 'add': return { ...c, itemId: id(c.itemId, 'item') };
    case 'track.create': return { ...c, trackId: id(c.trackId, 'track') };
    case 'duplicate': return { ...c, newItemId: id(c.newItemId, 'item') };
    case 'setItemTranscript': return {
      ...c, generationId: id(c.generationId, 'tg'),
      words: c.words.map(word => ({ ...word, id: id(word.id, 'tw') })),
    };
    default: return c;
  }
}

/** Plan against a captured project snapshot. Neither retries nor replay re-plan. */
function prepare(
  snapshot: ProjectSnapshot, input: CommandInput | readonly CommandInput[], options: PlanOptions = {},
) {
  requireId(snapshot.projectId, 'projectId');
  checkRevision(snapshot.revision);
  const expectedRevision = options.expectedRevision === undefined ? snapshot.revision : options.expectedRevision;
  checkRevision(expectedRevision);
  // Fix every ID at plan time so applying the edits is pure: replay never consults an allocator or clock.
  const fresh = options.allocateId ?? (kind => `${kind}_${crypto.randomUUID()}`);
  const commandId = options.commandId === undefined ? fresh('cmd') : options.commandId;
  requireId(commandId, 'commandId');
  if (options.gestureId !== undefined) requireId(options.gestureId, 'gestureId');
  const drafts: CommandInput[] = JSON.parse(canonical(Array.isArray(input) ? input : [input]));
  const commands = drafts.map(c => allocate(c, fresh));
  stageCommands(snapshot.doc, { activeTimelineId: snapshot.doc.activeTimelineId, views: {} }, commands);
  const payload = { commands, ...(options.gestureId === undefined ? {} : { gestureId: options.gestureId }) };
  return { version: 1 as const, projectId: snapshot.projectId, commandId, expectedRevision, ...payload };
}
export async function plan(...args: Parameters<typeof prepare>): Promise<CommandV1> {
  const cmd = prepare(...args);
  return { ...cmd, payloadDigest: await payloadDigest(cmd) };
}
export function planLocal(...args: Parameters<typeof prepare>): CommandV1 {
  const cmd = prepare(...args);
  return { ...cmd, payloadDigest: localPayloadDigest(cmd) };
}
