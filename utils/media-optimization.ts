import { Image } from 'react-native';

let manipulateAsync: any = null;
let SaveFormat: any = null;

try {
  const mod = require('expo-image-manipulator');
  manipulateAsync = mod.manipulateAsync;
  SaveFormat = mod.SaveFormat;
} catch {
  // expo-image-manipulator native module not available (e.g. Expo Go without
  // a prebuilt). Compression is skipped — the upload path falls back to the
  // raw image data.
}

export async function compressImageForUpload(
  uri: string,
  maxDimension = 1600,
  quality = 0.78,
): Promise<string> {
  if (!manipulateAsync || !SaveFormat) {
    return uri;
  }

  const { width, height } = await new Promise<{ width: number; height: number }>((resolve, reject) => {
    Image.getSize(uri, (imageWidth, imageHeight) => {
      resolve({ width: imageWidth, height: imageHeight });
    }, reject);
  });

  const resize = Math.max(width, height) > maxDimension
    ? [{ resize: width >= height ? { width: maxDimension } : { height: maxDimension } }]
    : [];
  const result = await manipulateAsync(uri, resize, {
    base64: true,
    compress: quality,
    format: SaveFormat.JPEG,
  });

  if (!result.base64) {
    throw new Error('Image compression did not return image data.');
  }

  return `data:image/jpeg;base64,${result.base64}`;
}