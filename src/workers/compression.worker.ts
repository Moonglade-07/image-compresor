import type { WorkerRequest, WorkerResponse } from '../lib/workerTypes';

/**
 * Dedicated Web Worker entrypoint reserved for client-side image compression.
 * All image decoding and encoding stays strictly on-device.
 */
self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;

  if (request.type === 'compress') {
    const response: WorkerResponse = {
      type: 'error',
      id: request.id,
      message: 'Compression pipeline is not wired in the empty-state phase.',
    };
    self.postMessage(response);
  }
});
