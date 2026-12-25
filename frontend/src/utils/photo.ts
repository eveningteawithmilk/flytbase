import { MESSAGE_LIMITS } from '@cockpit/protocol';

/**
 * Resizes and compresses a selected image file on the device to roughly 200 KB (or smaller)
 * using an HTML canvas and JPEG encoding before sending over Socket.IO.
 */
export async function shrinkPhotoToDataUrl(
  file: File,
  targetBytes = MESSAGE_LIMITS.TARGET_PHOTO_BYTES,
): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read image'));
      el.src = objectUrl;
    });

    const maxDimCandidates = [1280, 960, 720, 480];
    const qualityCandidates = [0.8, 0.65, 0.5, 0.35];
    let best = '';

    for (const maxDim of maxDimCandidates) {
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
      const height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.drawImage(img, 0, 0, width, height);

      for (const quality of qualityCandidates) {
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        best = dataUrl;
        if (dataUrl.length <= targetBytes) {
          return dataUrl;
        }
      }
    }

    if (best.length > MESSAGE_LIMITS.MAX_PHOTO_DATA_URL_BYTES) {
      throw new Error('Photo is still too large after shrinking. Please pick a smaller image.');
    }
    return best;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
