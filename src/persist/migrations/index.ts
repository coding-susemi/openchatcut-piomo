import { CURRENT_PROJECT_VERSION, MAX_READABLE_DEVELOPMENT_VERSION, PROJECT_TIMEBASE } from '../../../shared/project-version.js';
import { v3ToV8, v8Timeline } from './v3-to-v8.js';
import type { ProjectDoc } from '../../editor/types.js';
import { fitTimelineItems } from '../../editor/clipFit.js';
import { sequenceGraphError } from '../../editor/sequenceGraph.js';
import { sourceRevisionOf } from '../../editor/mediaSourceRevision.js';
import {
  dedupeAssets,
  isDesignStyle,
  isProjectShape,
  isTimelineState,
  normalizeFolders,
  normalizeTimelineTracks,
  timelineToV1,
} from './normalize.js';
import type { ProjectMigrationOptions, ProjectMigrationResult, ProjectMigrationStep } from './types.js';
import { v1ToV2 } from './v1-to-v2.js';
import { v2ToV3 } from './v2-to-v3.js';
import { normalizeDevelopmentBackgroundFillPresets } from './v6-to-v7.js';
import { backfillProjectCaptionIdentity } from './captionIdentity.js';

const migrations: readonly ProjectMigrationStep[] = [v1ToV2, v2ToV3, v3ToV8];
const migrationByVersion = new Map(migrations.map((migration) => [migration.fromVersion, migration]));

function startingDocument(value: unknown): { value: unknown; version: number } | null {
  if (isTimelineState(value) && !isProjectShape(value)) return { value: timelineToV1(value), version: 1 };
  if (!isProjectShape(value)) return null;
  if (value.version === undefined) return { value: { ...value, version: 1 }, version: 1 };
  if (typeof value.version !== 'number' || !Number.isInteger(value.version)) return null;
  if (value.version < 1 || value.version > CURRENT_PROJECT_VERSION) return null;
  return { value, version: value.version };
}

function collapseDevelopmentVersion(value: unknown, version: number): unknown {
  if (!isProjectShape(value) || version < 4 || version > MAX_READABLE_DEVELOPMENT_VERSION) {
    throw new Error('invalid development ProjectDoc');
  }
  const compatible = normalizeDevelopmentBackgroundFillPresets(value);
  if (!isProjectShape(compatible)) throw new Error('invalid development ProjectDoc');
  return { ...compatible, version: 3 };
}

function finalize(value: unknown): ProjectDoc | null {
  if (!isProjectShape(value) || value.version !== CURRENT_PROJECT_VERSION) return null;
  if ('timebase' in value && value.timebase !== PROJECT_TIMEBASE) return null;
  const mediaFolders = normalizeFolders(value.mediaFolders);
  const folderIds = new Set(mediaFolders.map((folder) => folder.id));
  const assets = dedupeAssets(Array.isArray(value.assets) ? value.assets : []).map((asset) => (
    asset.folderId && !folderIds.has(asset.folderId) ? { ...asset, folderId: undefined } : asset
  ));
  // Smoothly push back to the legal range: illegal fade/out-of-bounds keyframes can only be repaired here, without waiting for the user to move the clip first.
  const sourceRevisionBySrc = new Map(assets.map((asset) => [asset.src, sourceRevisionOf(asset)]));
  const timelines = value.timelines.map(normalizeTimelineTracks).map(tl => v8Timeline(tl, 'timebase' in value)).map(fitTimelineItems).map((timeline) => ({
    ...timeline,
    items: timeline.items.map((item) => (
      item.sourceRevision || !item.src || !sourceRevisionBySrc.has(item.src)
        ? item
        : { ...item, sourceRevision: sourceRevisionBySrc.get(item.src) }
    )),
  }));
  const { designStyle: _designStyle, ...preserved } = value;
  const doc = {
    ...preserved,
    version: CURRENT_PROJECT_VERSION,
    timebase: PROJECT_TIMEBASE,
    assets,
    mediaFolders,
    timelines,
    activeTimelineId: timelines.some((timeline) => timeline.id === value.activeTimelineId)
      ? value.activeTimelineId
      : timelines[0].id,
    ...(isDesignStyle(value.designStyle) ? { designStyle: value.designStyle } : {}),
  } as ProjectDoc;
  const enriched = backfillProjectCaptionIdentity(doc);
  return sequenceGraphError(enriched) ? null : enriched;
}

/** Pure, ordered migration runner. It never mutates or persists the source value. */
export function runProjectMigrations(
  input: unknown,
  options: ProjectMigrationOptions = {},
): ProjectMigrationResult | null {
  const start = startingDocument(input);
  if (!start) return null;
  const sourceVersion = start.version;
  const totalSteps = sourceVersion === 8 ? 0 : sourceVersion > 3 ? 2 : 4 - sourceVersion;
  const appliedSteps: string[] = [];
  let value = start.value;
  let version = start.version;

  try {
    if (version >= 4 && version <= MAX_READABLE_DEVELOPMENT_VERSION) {
      value = collapseDevelopmentVersion(value, version);
      const fromVersion = version;
      version = 3;
      appliedSteps.push(`dev-v${fromVersion}-to-v3`);
      try {
        options.onProgress?.({
          fromVersion,
          toVersion: 3,
          completedSteps: 1,
          totalSteps,
        });
      } catch {
        // Progress observers must never make a valid document fail migration.
      }
    }
    while (version < CURRENT_PROJECT_VERSION) {
      const migration = migrationByVersion.get(version);
      if (!migration || migration.toVersion <= version) return null;
      value = migration.migrate(value);
      version = migration.toVersion;
      appliedSteps.push(migration.id);
      try {
        options.onProgress?.({
          fromVersion: migration.fromVersion,
          toVersion: migration.toVersion,
          completedSteps: appliedSteps.length,
          totalSteps,
        });
      } catch {
        // Progress observers must never make a valid document fail migration.
      }
    }
    const doc = finalize(value);
    return doc ? { doc, sourceVersion, appliedSteps } : null;
  } catch {
    return null;
  }

}

export type { ProjectMigrationOptions, ProjectMigrationProgress, ProjectMigrationResult } from './types.js';
