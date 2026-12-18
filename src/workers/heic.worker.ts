import type { LibheifModule } from 'libheif-js/libheif-wasm/libheif-bundle.mjs';
import type { HeicWorkerRequest } from '../lib/workerTypes';
import { handleHeicWorkerMessage } from './heicWorkerHandler';

let cachedLibheif: LibheifModule | null = null;

async function loadLibheif(): Promise<LibheifModule> {
  if (cachedLibheif) {
    return cachedLibheif;
  }
  const mod = await import('libheif-js/libheif-wasm/libheif-bundle.mjs');
  cachedLibheif = mod.default();
  return cachedLibheif;
}

self.addEventListener('message', (event: MessageEvent<HeicWorkerRequest>) => {
  void handleHeicWorkerMessage(event.data, {
    loadLibheif,
    createBitmap: (source, options) => createImageBitmap(source, options),
  }).then((response) => {
    if (response.type === 'heic-decoded') {
      self.postMessage(response, [response.bitmap]);
    } else {
      self.postMessage(response);
    }
  });
});
