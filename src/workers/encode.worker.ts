import type { EncodeWorkerRequest } from '../lib/workerTypes';
import {
  createEncodeWorkerState,
  processEncodeWorkerMessage,
} from './encodeWorkerHandler';

const state = createEncodeWorkerState();

self.addEventListener('message', (event: MessageEvent<EncodeWorkerRequest>) => {
  const request = event.data;

  // Synchronous registration ensures cancel/latestJobId updates happen before
  // any running job's next awaited loop tick.
  if (request.type === 'cancel') {
    state.cancelledIds.add(request.id);
    return;
  }
  if (request.type === 'encode') {
    state.latestJobId = request.id;
  }

  void processEncodeWorkerMessage(request, state).then((response) => {
    if (response) {
      self.postMessage(response);
    }
  });
});
