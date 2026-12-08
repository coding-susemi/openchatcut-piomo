// gflow Settings page + live readiness client. gflow is a local CLI (Google Flow),
// not an HTTP provider: the page configures the binary/home/profile and the spend
// guard, while /api/gflow/status owns installed/version/readiness. The status client
// fails closed: an absent or malformed endpoint leaves gflow unconfigured and never
// changes any other vendor page.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { t } from '../../i18n/locale';
import {
  directory,
  modelPicker,
  type SettingsField,
  type SettingsVendorPage,
} from './settingsFields';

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

export interface GflowSettingsController {
  readonly status: GflowStatus | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: (silent?: boolean) => Promise<GflowStatus | null>;
}

const GFLOW_STATUS_URL = '/api/gflow/status';
const GFLOW_STATUS_TIMEOUT_MS = 5_000;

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
    || !Array.isArray(value.models) || !value.models.every(checkModel)
    || !Array.isArray(value.aspects) || !value.aspects.every(isNonEmptyString)) return false;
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

/** Strict todo-7 JSON shape: any mistyped field makes the whole status unavailable. */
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

/** Only a fully typed installed+supported+ready status with version and path may be ready. */
export function isGflowReady(status: GflowStatus | null | undefined): boolean {
  return Boolean(status
    && status.installed === true
    && status.supported === true
    && status.ready === true
    && typeof status.path === 'string' && status.path.length > 0
    && typeof status.version === 'string' && status.version.length > 0);
}

const GFLOW_ROUTE_FIELDS = new Set(['PREFERRED_IMAGE_VENDOR', 'PREFERRED_VIDEO_VENDOR']);

/** True for the routing selects whose 'gflow' option is readiness-gated. */
export function isGflowRouteField(name: string): boolean {
  return GFLOW_ROUTE_FIELDS.has(name);
}

export function isGflowRouteValue(name: string, value: string): boolean {
  return value === 'gflow' && isGflowRouteField(name);
}

/** Render a disabled <option> when gflow is not ready; other options are untouched. */
export function gflowRouteOptionDisabled(
  fieldName: string, value: string, status: GflowStatus | null | undefined,
): boolean {
  return isGflowRouteValue(fieldName, value) && !isGflowReady(status);
}

/** null means the requested gflow selection must be ignored and the shown value kept. */
export function resolveGflowRouteSelection(
  fieldName: string, requested: string, status: GflowStatus | null | undefined,
): string | null {
  if (!isGflowRouteValue(fieldName, requested)) return requested;
  return isGflowReady(status) ? requested : null;
}

/** Drop any staged gflow routing value once readiness is false, so Save cannot persist it. */
export function withoutUnreadyGflowRoutes(
  values: Record<string, string>, status: GflowStatus | null | undefined,
): Record<string, string> {
  if (isGflowReady(status)) return values;
  const stale = Object.keys(values).filter((name) => isGflowRouteValue(name, values[name] ?? ''));
  if (stale.length === 0) return values;
  const next = { ...values };
  for (const name of stale) delete next[name];
  return next;
}

function useMountedRef(): RefObject<boolean> {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

export function useGflowSettings(): GflowSettingsController {
  const mounted = useMountedRef();
  const [status, setStatus] = useState<GflowStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async (silent = false): Promise<GflowStatus | null> => {
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const response = await fetch(GFLOW_STATUS_URL, {
        cache: 'no-store', signal: AbortSignal.timeout(GFLOW_STATUS_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(String(response.status));
      const parsed = parseGflowStatus(await response.json().catch(() => null));
      if (!parsed) throw new Error('malformed status');
      if (mounted.current) {
        setStatus(parsed);
        setLoading(false);
        setError(null);
      }
      return parsed;
    } catch {
      // Fail closed: a vanished/not-ready endpoint clears readiness instead of
      // leaving a stale "ready" state and never affects other vendors.
      if (mounted.current) {
        setStatus(null);
        setLoading(false);
        setError(t('无法读取 gflow 状态（服务端未就绪）'));
      }
      return null;
    }
  }, [mounted]);
  useEffect(() => {
    // Initial state already has loading=true; this avoids a synchronous setState
    // inside the effect while still probing the endpoint as soon as the dialog opens.
    void refresh(true);
  }, [refresh]);
  return { status, loading, error, refresh };
}

export function gflowStatusLabel(status: GflowStatus | null, loading: boolean, error: string | null): string {
  if (loading && !status) return t('检测中…');
  if (!status) return error ? t('状态不可用') : t('状态未知');
  if (!status.installed) return t('未安装');
  if (!status.supported) return t('版本不受支持');
  return isGflowReady(status) ? t('已就绪') : t('未就绪');
}

export function gflowStatusDetail(status: GflowStatus | null, error: string | null): string {
  if (!status) {
    return error
      ? t('{message}；gflow 保持禁用，不影响其它厂商。', { message: error })
      : t('无法读取 /api/gflow/status；gflow 保持禁用，不影响其它厂商。');
  }
  if (!status.installed) {
    const reason = status.error ? ` · ${status.error}` : '';
    return t('未检测到 gflow CLI{reason}。请安装 gflow，或保存有效的 gflow.exe 路径（仅 .exe）。', { reason });
  }
  if (!status.supported) {
    const reason = status.error ? ` · ${status.error}` : '';
    return t('gflow 已安装但版本不可用{reason}。请升级到支持 --version 的 0.115.0 或更高版本。', { reason });
  }
  if (!isGflowReady(status)) {
    const reason = status.error ? ` · ${status.error}` : '';
    return t('gflow 已安装但尚未就绪{reason}。保存配置后点“重新检测”。', { reason });
  }
  return [status.version ? t('版本 {version}', { version: status.version }) : '',
    status.path ? t('路径 {path}', { path: status.path }) : '']
    .filter(Boolean).join(' · ');
}

const GFLOW_BIN_PATH_FIELD: SettingsField = {
  name: 'GFLOW_BIN_PATH',
  label: 'gflow.exe 路径',
  kind: 'text',
  defaultLabel: '自动检测（PATH / %USERPROFILE%\\.local\\bin）',
  note: 'Windows 仅支持 .exe，不支持 .cmd/.bat/.ps1。留空时自动检测；修改后先保存，再测试连接——测试不会用未保存的路径启动进程。',
};

const GFLOW_HOME_DIR_FIELD: SettingsField = directory(
  'GFLOW_HOME_DIR',
  'HOME 目录（可选）',
  '自动检测宿主 HOME',
  '覆盖 gflow 子进程的 HOME/USERPROFILE，用于隔离 CLI 凭据与配置；留空时使用宿主 HOME。修改后先保存再测试。',
);

const GFLOW_PROFILE_FIELD: SettingsField = {
  name: 'GFLOW_PROFILE',
  label: 'Profile（可选）',
  kind: 'text',
  defaultLabel: '默认 profile',
  note: 'gflow CLI 使用的账号 profile 名称；留空使用 CLI 默认值。Profile 切换不需要保存凭据，凭据仍由 gflow 自己管理。',
};

const GFLOW_MAX_CREDITS_FIELD: SettingsField = {
  name: 'GFLOW_MAX_CREDITS',
  label: '视频积分上限',
  kind: 'text',
  defaultLabel: '30',
  note: '每条视频请求确认的 --max-credits 上限，实际值还受单次请求与当前 Flow 余额约束。',
};

const GFLOW_STRICT_ZERO_SPEND_FIELD: SettingsField = {
  name: 'GFLOW_STRICT_ZERO_SPEND',
  label: '严格零积分',
  kind: 'select',
  note: '启用后拒绝任何会消耗 Flow 积分的视频调用，只允许 B-roll 图片（图片走每日分配，不计视频积分）。',
  options: [
    { value: '', label: '关闭（允许视频，受积分上限约束）' },
    { value: '1', label: '启用（仅 B-roll 图片）' },
  ],
};

/** Settings page for the local gflow CLI; both image and video routes share it. */
export const GFLOW_VENDOR_PAGE: SettingsVendorPage = {
  key: 'image/gflow',
  vendor: 'gflow',
  title: 'gflow · Flow',
  connection: 'gflow',
  note: '通过本机 gflow CLI 调用 Google Flow。零积分状态检测只运行有界的 gflow --version，不读取、不提交、不消耗 Flow 积分；'
    + '未安装或版本不支持时只有 gflow 不可用，其它厂商不受影响。',
  fields: [
    GFLOW_BIN_PATH_FIELD,
    GFLOW_HOME_DIR_FIELD,
    GFLOW_PROFILE_FIELD,
    GFLOW_MAX_CREDITS_FIELD,
    GFLOW_STRICT_ZERO_SPEND_FIELD,
    modelPicker('GFLOW_DEFAULT_IMAGE_MODEL', '默认生图模型', 'nano2',
      ['nano2', 'nano-pro', 'nano2-lite', 'image4']),
    modelPicker('GFLOW_DEFAULT_VIDEO_MODEL', '默认视频模型', 'omni-1.2-flash',
      ['omni-1.2-flash', 'veo-lite', 'veo-lite-lp']),
  ],
};
