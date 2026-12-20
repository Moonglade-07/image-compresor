import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DecodeAbortedError,
  DecodeError,
  decodeImage,
  detectImageFormatFromBytes,
  type DecodedImage,
} from './decode';
import { isHeicChunkReady } from './heic';

export type DecodeFeedback =
  | {
      kind: 'decoding';
      fileName: string;
      stage?: 'sniffing' | 'preparing' | 'decoding';
    }
  | { kind: 'decoded'; fileName: string; decoded: DecodedImage }
  | { kind: 'error'; message: string; file: File }
  | null;

type DebugWindow = Window & {
  __lastDecodedImage?: DecodedImage;
};

/**
 * Shared image decode controller with abort-on-replace, monotonic sequence IDs,
 * and automatic ImageBitmap disposal on cancellation or unmount.
 */
export function useImageDecoder(
  onDecoded?: (file: File, decoded: DecodedImage) => void,
) {
  const requestIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeBitmapRef = useRef<ImageBitmap | null>(null);
  const onDecodedRef = useRef(onDecoded);
  onDecodedRef.current = onDecoded;

  const [feedback, setFeedback] = useState<DecodeFeedback>(null);

  const releaseActiveBitmap = useCallback(() => {
    activeBitmapRef.current?.close?.();
    activeBitmapRef.current = null;
    if (typeof window !== 'undefined') {
      delete (window as DebugWindow).__lastDecodedImage;
    }
  }, []);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      requestIdRef.current += 1;
      releaseActiveBitmap();
    };
  }, [releaseActiveBitmap]);

  const decodeFile = useCallback(
    async (file: File) => {
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const requestId = ++requestIdRef.current;
      const fileName = file.name || 'photo';
      releaseActiveBitmap();

      let initialStage: 'preparing' | 'decoding' = 'decoding';
      if (
        !isHeicChunkReady() &&
        file.size >= 12 &&
        typeof file.slice === 'function'
      ) {
        // Mark decoding synchronously so any active editor locks Download immediately without flashing "Decoding" before "Preparing".
        setFeedback({ kind: 'decoding', fileName, stage: 'sniffing' });
        try {
          const head = new Uint8Array(await file.slice(0, 256).arrayBuffer());
          if (controller.signal.aborted || requestId !== requestIdRef.current) {
            return;
          }
          if (detectImageFormatFromBytes(head) === 'heic') {
            initialStage = 'preparing';
          }
        } catch {
          // Let decodeImage surface read failures.
        }
      }

      setFeedback({ kind: 'decoding', fileName, stage: initialStage });

      try {
        const decoded = await decodeImage(file, {
          signal: controller.signal,
          onStage: (stage) => {
            if (!controller.signal.aborted && requestId === requestIdRef.current) {
              setFeedback({ kind: 'decoding', fileName, stage });
            }
          },
        });
        if (controller.signal.aborted || requestId !== requestIdRef.current) {
          decoded.bitmap.close?.();
          return;
        }
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        if (onDecodedRef.current) {
          setFeedback(null);
          onDecodedRef.current(file, decoded);
        } else {
          activeBitmapRef.current = decoded.bitmap;
          if (typeof window !== 'undefined') {
            (window as DebugWindow).__lastDecodedImage = decoded;
          }
          setFeedback({
            kind: 'decoded',
            fileName: file.name || 'photo',
            decoded,
          });
        }
      } catch (error) {
        if (
          error instanceof DecodeAbortedError ||
          controller.signal.aborted ||
          requestId !== requestIdRef.current
        ) {
          return;
        }
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        const message =
          error instanceof DecodeError
            ? error.message
            : "Couldn't open that file. Please try another photo.";
        setFeedback({ kind: 'error', message, file });
      }
    },
    [releaseActiveBitmap],
  );

  const cancelOrClear = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    requestIdRef.current += 1;
    releaseActiveBitmap();
    setFeedback(null);
  }, [releaseActiveBitmap]);

  return {
    feedback,
    decodeFile,
    cancelOrClear,
  };
}
