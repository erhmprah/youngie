import { Platform } from 'react-native';

let Video: any = null;
let compressorLoadError: unknown;

try {
  const mod = require('react-native-compressor');
  Video = mod.Video;
} catch (error) {
  compressorLoadError = error;
}

const MAX_VIDEO_DIMENSION = 1280;
const VIDEO_BITRATE = 2_500_000;
const MINIMUM_SIZE_TO_COMPRESS_MB = 2;

export async function compressVideoForUpload(uri: string): Promise<string> {
  if (Platform.OS === 'web') {
    throw new Error('Video uploads are unavailable on web because video compression is not supported there.');
  }
  if (!Video) {
    const reason = compressorLoadError instanceof Error ? ` ${compressorLoadError.message}` : '';
    throw new Error(`Video compression is unavailable. Rebuild the app with react-native-compressor enabled.${reason}`);
  }

  return Video.compress(uri, {
    compressionMethod: 'manual',
    maxSize: MAX_VIDEO_DIMENSION,
    bitrate: VIDEO_BITRATE,
    minimumFileSizeForCompress: MINIMUM_SIZE_TO_COMPRESS_MB,
  });
}