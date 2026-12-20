import type { LibheifModule } from 'libheif-js/libheif-wasm/libheif-bundle.mjs';
import type { HeicWorkerRequest } from '../lib/workerTypes';
import { handleHeicWorkerMessage } from './heicWorkerHandler';

let cachedLibheif: LibheifModule | null = null;
let pendingLibheif: Promise<LibheifModule> | null = null;

async function loadLibheif(): Promise<LibheifModule> {
  if (cachedLibheif) {
    return cachedLibheif;
  }
  if (!pendingLibheif) {
    pendingLibheif = import('libheif-js/libheif-wasm/libheif-bundle.mjs').then(
      (mod) => {
        cachedLibheif = mod.default();
        return cachedLibheif;
      },
    );
  }
  return pendingLibheif;
}

self.addEventListener('message', (event: MessageEvent<HeicWorkerRequest>) => {
  const request = event.data;
  if (request.type === 'preload-heic') {
    void loadLibheif().then(
      () => {
        self.postMessage({ type: 'heic-preloaded' });
      },
      () => {
        // Ignore preload failure; actual decode will report errors if needed
      },
    );
    return;
  }

  if (!cachedLibheif) {
    self.postMessage({
      type: 'heic-stage',
      id: request.id,
      stage: 'preparing',
    });
  }

  void handleHeicWorkerMessage(request, {
    loadLibheif: async () => {
      const lib = await loadLibheif();
      self.postMessage({
        type: 'heic-stage',
        id: request.id,
        stage: 'decoding',
      });
      return lib;
    },
    createBitmap: (source, options) => createImageBitmap(source, options),
  }).then((response) => {
    if (response.type === 'heic-decoded') {
      self.postMessage(response, [response.bitmap]);
    } else {
      self.postMessage(response);
    }
  });
});
