// Image preparation: resize, thumbnails, format checks. Runs fully on the device.

export const MAX_EDGE = 2000;
const THUMB_EDGE = 400;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('This browser cannot read this image'));
    img.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('The image could not be prepared'))),
        type,
        quality
      );
    } catch (err) {
      reject(err);
    }
  });
}

function fit(width, height, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function draw(img, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  return canvas;
}

function release(canvas) {
  canvas.width = 0;
  canvas.height = 0;
}

// Read the format from the first bytes so damaged or fake files are rejected.
export function imageTypeFromBytes(bytes) {
  if (!bytes || bytes.length < 12) return '';
  const b = bytes;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return 'image/webp';
  }
  const brand = String.fromCharCode(b[4], b[5], b[6], b[7]);
  if (brand === 'ftyp') {
    const code = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis'].includes(code)) {
      return 'image/heic';
    }
  }
  return '';
}

async function makeThumb(img, srcW, srcH) {
  const small = fit(srcW, srcH, THUMB_EDGE);
  const canvas = draw(img, small.width, small.height);
  try {
    return await canvasToBlob(canvas, 'image/jpeg', 0.8);
  } finally {
    release(canvas);
  }
}

// Photo from the phone: keep the handwriting readable, shrink huge files.
export async function processImage(file) {
  if (!(file instanceof Blob)) throw new Error('Not an image file');

  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) throw new Error('This browser cannot read this image');

    const big = fit(srcW, srcH, MAX_EDGE);
    const canvas = draw(img, big.width, big.height);
    let out;
    try {
      out = await canvasToBlob(canvas, 'image/jpeg', 0.9);
    } catch (err) {
      out = await canvasToBlob(canvas, 'image/jpeg', 0.8);
    }
    release(canvas);

    return {
      blob: out,
      thumb: await makeThumb(img, srcW, srcH),
      type: 'image/jpeg',
      width: big.width,
      height: big.height,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Photo from a backup ZIP: keep the original file data, make only a new thumbnail.
export async function prepareImported(blob) {
  if (!(blob instanceof Blob)) throw new Error('Not an image file');
  const head = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
  const type = imageTypeFromBytes(head) || blob.type || 'image/jpeg';

  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) throw new Error('This browser cannot read this image');

    return {
      blob,
      thumb: await makeThumb(img, srcW, srcH),
      type,
      width: srcW,
      height: srcH,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}
