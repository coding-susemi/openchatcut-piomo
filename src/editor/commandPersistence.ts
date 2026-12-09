import type { CommandCheckpoint } from './commandBus.js';
import type { ProjectDoc } from './projectTypes.js';

// A single project-store value carries the content and its command history. Do
// not put the envelope into undo snapshots (doing so recursively copies history).
type Header = Omit<CommandCheckpoint, 'doc'>;
type Stored = ProjectDoc & { commandHistory?: Header };
const checkpoints = new WeakMap<ProjectDoc, Header>();
export function forgetCheckpoint(doc: ProjectDoc) { checkpoints.delete(doc); }
export function rememberCheckpoint(checkpoint: CommandCheckpoint) {
  const { doc, ...header } = checkpoint;
  checkpoints.set(doc, header);
}
export function hydrateCommandDocument(value: ProjectDoc): ProjectDoc {
  const { commandHistory, ...doc } = value as Stored;
  if (!commandHistory) return value;
  if (commandHistory.checkpointVersion !== 1 || !Number.isSafeInteger(commandHistory.revision)
    || commandHistory.revision < 0 || !Array.isArray(commandHistory.receipts)
    || !Array.isArray(commandHistory.past) || !Array.isArray(commandHistory.future)) throw new Error('Invalid command checkpoint');
  checkpoints.set(doc, commandHistory);
  return doc;
}
export function commandCheckpoint(doc: ProjectDoc, projectId: string): CommandCheckpoint | undefined {
  const header = checkpoints.get(doc) ?? (doc as Stored).commandHistory;
  if (!header || header.projectId !== projectId) return undefined;
  return { ...header, doc: hydrateCommandDocument(doc) };
}
export function storedCommandDocument(doc: ProjectDoc, projectId: string): ProjectDoc {
  const checkpoint = commandCheckpoint(doc, projectId);
  if (!checkpoint) return doc;
  const { doc: content, ...commandHistory } = checkpoint;
  return { ...content, commandHistory } as Stored;
}
