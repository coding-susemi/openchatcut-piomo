// Pure gflow status contract shared by the Settings page and the Agent/PIOMO
// capability gate. /api/gflow/status owns the server-side verification; this
// module only parses that JSON strictly so both consumers agree on readiness:
// a malformed, incomplete, contradictory, or unavailable payload can never be
// advertised as a ready paid provider.

export interface GflowStatus {
  readonly installed: boolean;
  readonly supported: boolean;
  readonly path: string | null;
  readonly version: string | null;
  readonly configured: boolean;
  readonly ready: boolean;
  readonly error?: string;
  readonly models?: unknown;
  readonly credits?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizedString(value: string): string | null {
  return value.trim() ? value.trim() : null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonnegativeInteger(value) && value > 0;
}

/** Base fields emitted by the parsed gflow catalog (or its raw default flag). */
function isModelEntry(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value.name) || !Array.isArray(value.aliases) || value.aliases.length === 0
    || !value.aliases.every(isNonEmptyString)) return false;
  if (value.alias !== undefined && !isNonEmptyString(value.alias)) return false;
  if (value.label !== undefined && !isNonEmptyString(value.label)) return false;
  if (value.default !== undefined && typeof value.default !== 'boolean') return false;
  if (value.isDefault !== undefined && typeof value.isDefault !== 'boolean') return false;
  // Accept either the raw catalog flag or the parsed model flag, but require one.
  return typeof value.default === 'boolean' || typeof value.isDefault === 'boolean';
}

function isVideoModelEntry(value: unknown): boolean {
  if (!isModelEntry(value) || !isRecord(value)) return false;
  if (value.durations !== undefined
    && (!Array.isArray(value.durations) || value.durations.length === 0
      || !value.durations.every(isPositiveInteger))) return false;
  if (value.maxDuration !== undefined && !isPositiveInteger(value.maxDuration)) return false;
  if (value.retiresOn !== undefined && !(value.retiresOn === null || isNonEmptyString(value.retiresOn))) return false;
  if (value.refCap !== undefined && !isNonnegativeInteger(value.refCap)) return false;
  return true;
}

function isModelFamily(value: unknown, checkModel: (entry: unknown) => boolean): boolean {
  if (!isRecord(value)
    || !Array.isArray(value.models) || value.models.length === 0 || !value.models.every(checkModel)
    || !Array.isArray(value.aspects) || value.aspects.length === 0 || !value.aspects.every(isNonEmptyString)) return false;
  // The reviewed contract uses a name string|null; the live server also emits
  // the full parsed model object, so accept it only when it validates too.
  return value.defaultModel === null
    || isNonEmptyString(value.defaultModel)
    || (isRecord(value.defaultModel) && checkModel(value.defaultModel));
}

function isModelsShape(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value) || !isRecord(value.image) || !isRecord(value.video)) return false;
  return isModelFamily(value.image, isModelEntry)
    && isModelFamily(value.video, isVideoModelEntry)
    && Array.isArray(value.video.tiers) && value.video.tiers.every(isNonEmptyString);
}

function isCreditsShape(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value) || typeof value.available !== 'boolean') return false;
  if (value.available === false) {
    return value.balance === null && typeof value.reason === 'string';
  }
  return typeof value.balance === 'number' && Number.isFinite(value.balance)
    && (value.asOf === undefined || typeof value.asOf === 'string');
}

/** Strict /api/gflow/status JSON shape: any mistyped field makes the status unavailable. */
export function parseGflowStatus(value: unknown): GflowStatus | null {
  if (!isRecord(value)) return null;
  const { installed, supported, ready, configured, path, version, error, models, credits } = value;
  if (typeof installed !== 'boolean' || typeof supported !== 'boolean'
    || typeof ready !== 'boolean' || typeof configured !== 'boolean') return null;
  if (!(path === null || typeof path === 'string')) return null;
  if (!(version === null || typeof version === 'string')) return null;
  if (error !== undefined && typeof error !== 'string') return null;
  if (!isModelsShape(models) || !isCreditsShape(credits)) return null;
  return {
    installed,
    supported,
    path: path === null ? null : normalizedString(path),
    version: version === null ? null : normalizedString(version),
    configured,
    ready,
    ...(typeof error === 'string' && error.trim() ? { error: error.trim() } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(credits !== undefined ? { credits } : {}),
  };
}

/**
 * Full readiness contract: installed + supported + configured + ready with a
 * resolved executable and version, a complete non-empty image/video catalog,
 * and available credits with a finite balance. Used by both Settings routing
 * and the Agent/PIOMO capability gate so a contradictory payload cannot be
 * ready in one place and unavailable in the other.
 */
export function isGflowReady(status: GflowStatus | null | undefined): boolean {
  if (!status) return false;
  const models = status.models;
  const credits = status.credits;
  if (models === undefined || !isModelsShape(models)) return false;
  if (credits === undefined || !isCreditsShape(credits)) return false;
  return status.installed === true
    && status.supported === true
    && status.configured === true
    && status.ready === true
    && typeof status.path === 'string' && status.path.length > 0
    && typeof status.version === 'string' && status.version.length > 0
    && (credits as { available: boolean }).available === true;
}
