/**
 * Image-plane texture manager: load ImageBitmap from frustums + showImagePlane + selectedImageId;
 * onTextureMapUpdate(map: imageId → { bitmap, hasAlpha }). Uses blob cache for frustum thumbnails.
 * When imageFile is missing (e.g. ZIP source where getCached is empty), uses resolveImageFromLoadedAsync.
 */

import { createImageCache } from '../../utils/textureCaching.js';
import { resolveImageFromLoaded, resolveImageFromLoadedAsync } from '../../utils/imageFileUtils.js';
import {
  FRUSTUM_TEXTURE_MAX_DIM,
  IDLE_CALLBACK_TIMEOUT_MS,
  IDLE_CALLBACK_FALLBACK_MS,
} from '../../config.js';

function canvasToJpegUrl(canvas) {
  const opts = { type: 'image/jpeg', quality: 0.8 };
  if (canvas instanceof OffscreenCanvas) {
    return canvas.convertToBlob(opts).then((blob) => (blob ? URL.createObjectURL(blob) : null));
  }
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob ? URL.createObjectURL(blob) : null), 'image/jpeg', 0.8);
  }).catch(() => null);
}

const blobUrlCache = createImageCache({
  maxSize: FRUSTUM_TEXTURE_MAX_DIM,
  processCanvas: canvasToJpegUrl,
  dispose: (url) => URL.revokeObjectURL(url),
  idleTimeout: IDLE_CALLBACK_TIMEOUT_MS,
  idleFallback: IDLE_CALLBACK_FALLBACK_MS,
});

/** Blob URL for frustum thumbnail (low-res). */
export function getBlobUrlForFrustumImage(imageFile, imageName) {
  return blobUrlCache.loadImage(imageFile, imageName);
}

/** Clear frustum blob cache (e.g. on new project load). */
export function clearFrustumCache() {
  blobUrlCache.clearCache();
}

function hasAlphaChannel(name) {
  const ext = (name || '').toLowerCase().split('.').pop();
  return ext === 'png' || ext === 'webp';
}

function blobUrlToBitmap(blobUrl) {
  if (!blobUrl) return Promise.resolve(null);
  return fetch(blobUrl)
    .then((r) => r.blob())
    .then((blob) => createImageBitmap(blob))
    .catch(() => null);
}

export class ImageTextureManager {
  /**
   * @param {{ onTextureMapUpdate: (map: Map<number, { bitmap: ImageBitmap, hasAlpha: boolean }>) => void }} options
   */
  constructor(options = {}) {
    this.onTextureMapUpdate = options.onTextureMapUpdate || (() => {});
    /** @type {Map<number, { bitmap: ImageBitmap, hasAlpha: boolean }>} */
    this._map = new Map();
    this._gen = 0;
    this._rafPending = false;
  }

  /** Load textures for visible frustums; call onTextureMapUpdate when done.
   * @param {object} loadedFiles - when imageFile is missing (e.g. ZIP), async resolve is used
   * @param {boolean} allowRasterTextures - false for NoImage / sparse-only: skip image planes
   */
  update(frustums, showImagePlane, selectedImageId, loadedFiles = null, allowRasterTextures = true) {
    const gen = ++this._gen;
    const visible = [];
    if (frustums?.length && allowRasterTextures) {
      for (const f of frustums) {
        const imageId = f.image?.imageId;
        const isSelected = imageId === selectedImageId;
        if (!(showImagePlane || isSelected) || !f.image?.name) continue;
        const resolvedFile = f.imageFile ?? (loadedFiles ? resolveImageFromLoaded(loadedFiles, f.image.name) : null) ?? null;
        if (!resolvedFile && !loadedFiles?.imageSource) continue;
        visible.push({
          imageId,
          imageFile: resolvedFile,
          imageName: f.image.name,
          isSelected,
          loadedFiles: loadedFiles ?? null,
        });
      }
    }

    const done = () => {
      if (gen !== this._gen) return;
      if (!this._rafPending) {
        this._rafPending = true;
        requestAnimationFrame(() => {
          this._rafPending = false;
          this.onTextureMapUpdate(new Map(this._map));
        });
      }
    };

    const setOne = (imageId, bitmap, hasAlpha, file, isSelected) => {
      if (gen !== this._gen) {
        bitmap?.close?.();
        return;
      }
      const prev = this._map.get(imageId);
      if (prev?.bitmap && prev.bitmap !== bitmap) {
        prev.bitmap.close?.();
      }
      if (bitmap) {
        this._map.set(imageId, { bitmap, hasAlpha, file, isSelected });
      } else {
        this._map.delete(imageId);
      }
      done();
    };

    const loadOne = (imageId, file, imageName, isSelected, hasAlpha) => {
      if (!file) return;
      const existing = this._map.get(imageId);
      if (existing && existing.file === file && existing.isSelected === isSelected && existing.bitmap) {
        return;
      }
      if (isSelected) {
        createImageBitmap(file)
          .then((bitmap) => setOne(imageId, bitmap, hasAlpha, file, isSelected))
          .catch(() => {
            getBlobUrlForFrustumImage(file, imageName)
              .then(blobUrlToBitmap)
              .then((bitmap) => setOne(imageId, bitmap, hasAlpha, file, isSelected));
          });
      } else {
        getBlobUrlForFrustumImage(file, imageName)
          .then(blobUrlToBitmap)
          .then((bitmap) => setOne(imageId, bitmap, hasAlpha, file, isSelected));
      }
    };

    for (const { imageId, imageFile, imageName, isSelected, loadedFiles: lf } of visible) {
      const hasAlpha = hasAlphaChannel(imageName);
      if (imageFile) {
        loadOne(imageId, imageFile, imageName, isSelected, hasAlpha);
      } else if (lf) {
        resolveImageFromLoadedAsync(lf, imageName)
          .then((file) => {
            if (gen !== this._gen || !file) return;
            loadOne(imageId, file, imageName, isSelected, hasAlpha);
          })
          .catch(() => {});
      }
    }

    const visibleIds = new Set(visible.map((v) => v.imageId));
    for (const [id, entry] of this._map) {
      if (!visibleIds.has(id)) {
        entry?.bitmap?.close?.();
        this._map.delete(id);
      }
    }
    if (visible.length === 0) {
      for (const entry of this._map.values()) entry?.bitmap?.close?.();
      this._map.clear();
    }
    done();
  }
}
