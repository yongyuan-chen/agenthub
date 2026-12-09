// Client-side image-attachment pipeline for the chat composer: validates,
// downscales via canvas so the user never has to manually resize, and
// base64-encodes for the wire. Kept out of task.jsx to keep the resize loop
// out of the component.
import { MAX_IMAGES_PER_MESSAGE, MAX_ATTACHMENT_TOTAL_RAW_BYTES, ALLOWED_IMAGE_MIME_TYPES } from '../../shared/protocol.mjs';

// Fixed per-image budget rather than dynamically re-splitting the total
// across however many attachments currently exist — simpler (no need to
// re-encode already-added images when a new one arrives) and still generous
// per image; 4 images at this budget sums to exactly the shared total.
const PER_IMAGE_BUDGET_BYTES = Math.floor(MAX_ATTACHMENT_TOTAL_RAW_BYTES / MAX_IMAGES_PER_MESSAGE);
const MIN_DIMENSION = 200;
const QUALITY_FLOOR = 0.5;
const MAX_ITERATIONS = 12;

let nextId = 1;

function encodeAtSize(bitmap, width, height, outputType, quality) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  // JPEG has no alpha: a transparent screenshot would otherwise come out black.
  if (outputType === 'image/jpeg') {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  return new Promise(resolve => canvas.toBlob(resolve, outputType, quality));
}

// iPhone photos are HEIC, which only Safari decodes natively — Chrome, Edge
// and Firefox (including the AgentHub desktop app, a Chrome app) refuse it.
// On Windows the browser often doesn't even know the type and reports '', so
// the file name counts too.
export function looksLikeHeic(file) {
  return /^image\/hei[cf](-sequence)?$/i.test(file?.type || '') || /\.hei[cf]$/i.test(file?.name || '');
}

// The HEIC decoder (libheif in WebAssembly, ~800KB gzipped) is its own chunk,
// fetched only the first time a browser that can't open HEIC meets one.
async function decodeImage(file) {
  try {
    return await createImageBitmap(file);
  } catch (e) {
    if (!looksLikeHeic(file)) throw e;
    const { heicTo } = await import('heic-to');
    return heicTo({ blob: file, type: 'bitmap' });
  }
}

// Re-encodes through a canvas until the blob is a type the cloud accepts and
// fits under budgetBytes: lowers quality first, then the longest edge.
// Anything that isn't JPEG/WEBP goes out as JPEG — that covers formats the
// cloud refuses (GIF, BMP, AVIF, HEIC — see decodeImage) and
// oversized PNGs. A PNG has no quality knob, so shrinking it to fit meant
// cutting a retina screenshot down to a fraction of its size until the text
// was unreadable, or giving up. Returns null if it still doesn't fit at the
// floor; throws if the browser can't decode the file at all.
async function encodeToFit(file, budgetBytes) {
  const bitmap = await decodeImage(file);
  let width = bitmap.width;
  let height = bitmap.height;
  let outputType = file.type === 'image/webp' || file.type === 'image/jpeg' ? file.type : 'image/jpeg';
  let quality = 0.85;
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const blob = await encodeAtSize(bitmap, width, height, outputType, quality);
    // Safari can't encode WEBP and silently hands back a PNG instead.
    if (blob && blob.type !== outputType && outputType !== 'image/jpeg') {
      outputType = 'image/jpeg';
      continue;
    }
    if (blob && blob.size <= budgetBytes && ALLOWED_IMAGE_MIME_TYPES.includes(blob.type)) return blob;
    if (quality > QUALITY_FLOOR) {
      quality = Math.max(QUALITY_FLOOR, quality - 0.15);
    } else if (width > MIN_DIMENSION && height > MIN_DIMENSION) {
      width = Math.round(width * 0.8);
      height = Math.round(height * 0.8);
    } else {
      break;
    }
  }
  return null;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1));
    reader.onerror = () => reject(reader.error || new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}

// Returns {id, mediaType, data (base64, no data: prefix), previewUrl,
// sizeBytes, name} on success, or {id, name, error} if the file can't be
// used (the browser can't decode it, or it's too large even after
// re-encoding down to the floor).
export async function addAttachment(file) {
  const id = `att-${nextId++}`;
  let blob = file;
  if (!ALLOWED_IMAGE_MIME_TYPES.includes(file.type) || file.size > PER_IMAGE_BUDGET_BYTES) {
    try {
      blob = await encodeToFit(file, PER_IMAGE_BUDGET_BYTES);
    } catch {
      return { id, name: file.name, error: `浏览器无法读取这种图片(${file.type || '未知格式'}),请截图或另存为 PNG/JPG 后再试` };
    }
    if (!blob) return { id, name: file.name, error: '图片过大,无法压缩到可发送大小' };
  }
  try {
    const data = await blobToBase64(blob);
    const previewUrl = URL.createObjectURL(blob);
    return { id, mediaType: blob.type || file.type, data, previewUrl, sizeBytes: blob.size, name: file.name };
  } catch (e) {
    return { id, name: file.name, error: e.message || '图片读取失败' };
  }
}

export function revoke(attachment) {
  if (attachment?.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
}
