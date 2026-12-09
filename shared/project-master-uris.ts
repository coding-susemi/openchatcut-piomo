/** Preview projections can be passed to either document writer. Recover only
 * the managed master carried by our playback URL; never guess from a cache name. */
function masterUri(value: string): string {
  if (!value.includes('preview-proxy') && !value.includes('.vod-')) return value;
  let url: URL;
  try { url = new URL(value, 'http://project.local'); } catch { return value; }
  if (url.pathname === '/api/preview-proxy-file' || url.pathname === '/api/preview-proxy') {
    const master = url.searchParams.get('src');
    if (master && /^\/media\/uploads\/[\w.-]+$/.test(master) && !/\.vod-\d+\.(mp4|webm)$/i.test(master)
      && !master.endsWith('/.') && !master.endsWith('/..')) return master;
    throw new Error('Cannot save a preview URI without its original master; relink the clip');
  }
  if (/\.vod-\d+\.(mp4|webm)$/i.test(url.pathname)) throw new Error('Cannot save a VOD chunk; relink the original master');
  return value;
}

/** Copy-on-write: saves must neither rewrite the live preview nor churn unchanged project objects. */
export function projectMasterUris<T>(value: T): T {
  if (typeof value === 'string') return masterUri(value) as T;
  if (!value || typeof value !== 'object') return value;
  let copy: object | undefined;
  for (const [key, child] of Object.entries(value)) {
    const master = projectMasterUris(child);
    if (master === child) continue;
    copy ??= Array.isArray(value) ? [...value] : { ...value };
    Object.defineProperty(copy, key, { value: master, enumerable:true, configurable:true, writable:true });
  }
  return (copy ?? value) as T;
}
