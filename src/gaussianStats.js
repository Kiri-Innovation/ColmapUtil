import { useCallback, useEffect, useMemo, useState } from 'react';

const validCount = value => Number.isSafeInteger(value) && value >= 0;

function compact(value, units) {
  if (!validCount(value)) return null;
  let unit = 0, scaled = value;
  while (scaled >= 1000 && unit < units.length - 1) { scaled /= 1000; unit++; }
  let rounded = unit ? Math.round(scaled * 10) / 10 : scaled;
  if (rounded >= 1000 && unit < units.length - 1) { rounded /= 1000; unit++; }
  return `${rounded}${units[unit]}`;
}

export const formatFileSize = bytes => compact(bytes, ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB']);
export const formatPointCount = count => {
  const value = compact(count, ['', 'K', 'M', 'B', 'T', 'P', 'E']);
  return value === null ? null : `${value} points`;
};

export function trustedGaussianCount(model) {
  if (!model?.loaded) return null;
  // Native FTGS/KiriV carries an effective count, excluding texture padding.
  if (validCount(model.gaussianCount)) return model.gaussianCount;
  // Static PLY passes vertices.length to its worker. Legacy SplaTV has only
  // texture slots: never label those as an exact Gaussian count.
  return model.plyRenderType === '3dgs' && validCount(model.vertexCount) ? model.vertexCount : null;
}

// Reuse the viewer's existing one-byte probe, with no HEAD or additional fetch.
export async function readFileSize(url, signal) {
  try {
    // Keep this partial stat response out of the full-model HTTP cache entry.
    const response = await fetch(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal });
    try {
      const range = response.headers.get('content-range');
      let raw = null;
      if (response.status === 206) raw = /^bytes 0-0\/(\d+)$/.exec(range || '')?.[1];
      else if (response.status === 200) raw = response.headers.get('content-length');
      else if (response.status === 416 && range === 'bytes */0') raw = '0';
      const size = /^\d+$/.test(raw || '') ? Number(raw) : null;
      return validCount(size) ? size : null;
    } finally {
      // Cancel even if Range was ignored: do not download a second full model.
      await response.body?.cancel().catch(() => {});
    }
  } catch { return null; }
}

export function useGaussianStats(src, sceneManager) {
  const [stats, setStats] = useState(null);
  const lifetime = useMemo(() => ({ active: false, failed: false }), [src, sceneManager]);
  useEffect(() => {
    lifetime.active = true;
    lifetime.failed = false;
    const controller = new AbortController();
    setStats({ lifetime, fileSize: null, vertexCount: null });
    if (src) readFileSize(src, controller.signal).then(fileSize => {
      if (lifetime.active && !lifetime.failed) setStats(previous => ({ ...previous, fileSize }));
    });
    return () => { lifetime.active = false; controller.abort(); };
  }, [src, lifetime]);

  const loaded = useCallback(() => {
    if (!lifetime.active || lifetime.failed) return false;
    const vertexCount = trustedGaussianCount(sceneManager?.getObject('benchmark-splatv'));
    setStats(previous => ({ ...previous, vertexCount, progress: null }));
    return true;
  }, [sceneManager, lifetime]);
  const failed = useCallback(error => {
    if (!lifetime.active) return false;
    lifetime.failed = true;
    setStats({ lifetime, fileSize: null, vertexCount: null,
      progress: { phase: error?.name === 'AbortError' ? 'cancelled' : 'error' } });
    return true;
  }, [lifetime]);
  const downloadProgress = useCallback(value => {
    if (!lifetime.active || lifetime.failed || value.modelUrl !== src) return;
    setStats(previous => ({ ...previous, progress: value }));
  }, [src, lifetime]);
  // Hide the previous source synchronously, before the next effect runs.
  const current = stats?.lifetime === lifetime ? stats : null;
  return { fileSize: current?.fileSize ?? null, vertexCount: current?.vertexCount ?? null,
    progress: current?.progress ?? null, downloadProgress, loaded, failed };
}
