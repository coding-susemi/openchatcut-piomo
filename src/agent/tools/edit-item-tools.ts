export { EDIT_ITEM_TOOL_SCHEMAS, EDIT_ITEM_TOOL_NAMES } from './schemas/edit-item-tools';
import type { AgentContext } from '../context';
import { editorCommandBus, makeDraft } from '../../editor/store';
import type { DraftEngine } from '../../editor/store';
import { plan as planCommands, type CommandInput } from '../../editor/commandPlan';
import { executeAtomicEditBatch } from './edit-item-batch';
import type { EditItemOperation } from './edit-item-batch';
import { commitPlan, mediaWindowCommand } from './edit-item-commit';
import type { Args, OpResult } from './edit-item-shared';
import { validateAdd, validateDelete, validateUpdate } from './edit-item-validate';

interface EditItemDraft {
  engine: DraftEngine;
  context: AgentContext;
}

function validateOperation(draft: EditItemDraft, operation: EditItemOperation): OpResult {
  if (operation.bucket === 'adds') return {
    ...validateAdd(draft.context, operation.entry), timelineId: draft.engine.getDoc().activeTimelineId,
  };
  if (operation.bucket === 'updates') return validateUpdate(draft.context, operation.entry);
  return validateDelete(draft.context, operation.entry);
}

export async function execEditItemTool(
  name: string,
  args: Args,
  ctx: AgentContext,
): Promise<unknown> {
  if (name !== 'edit_item') return { error: `unknown tool ${name}` };
  const ripple = args.ripple === true;
  const owner = editorCommandBus(ctx.commands), snapshot = owner?.getSnapshot();
  const commandRevision = snapshot?.revision ?? ctx.commands.commandRevision();
  const { expectedRevision, ...batchArgs } = args;
  if (expectedRevision !== undefined && commandRevision !== expectedRevision) {
    return { ok: false, status: 'stale', error: 'expectedRevision mismatch' };
  }
  const placements: CommandInput[] = [];
  const publication: { doc?: ReturnType<DraftEngine['getDoc']>; exact: boolean } = { exact: true };
  const result = executeAtomicEditBatch<EditItemDraft>(batchArgs, {
    createDraft: () => {
      const engine = makeDraft(ctx.getDoc());
      return {
        engine,
        context: {
          ...ctx,
          commands: engine.commands,
          getState: engine.getState,
          getDoc: engine.getDoc,
        },
      };
    },
    validate: validateOperation,
    apply: (draft, plan) => {
      const before = draft.engine.getDoc();
      const applied = commitPlan(draft.context, plan, ripple);
      if (plan.plan === 'addMedia' && typeof plan.srcInTick === 'string' && !applied.error) {
        const itemId = (applied.placed as { itemId: string }).itemId;
        placements.push(mediaWindowCommand(before, before.activeTimelineId, plan, itemId),
          { type: 'select', timelineId: before.activeTimelineId, itemId });
      } else publication.exact = false;
      return applied;
    },
    publish: (draft) => {
      publication.doc = draft.engine.getDoc();
    },
  });
  if (!result.ok || !publication.doc) return result;
  if (owner && snapshot && publication.exact) {
    const receipt = await owner.apply(await planCommands(snapshot, placements));
    return receipt.status === 'applied' ? { ...result, receipt } : { ok: false, error: receipt.reason, ...receipt };
  }
  try { return { ...result, receipt: ctx.commands.replaceDocument(publication.doc, commandRevision) }; }
  catch (error) { return { ok: false, status: error && typeof error === 'object' && 'outcome' in error ? error.outcome : 'invalid', error: String(error) }; }
}
