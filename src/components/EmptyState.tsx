import { useEffect, useId, useRef, useState } from 'react';
import {
  DecodeAbortedError,
  DecodeError,
  decodeImage,
  type DecodedImage,
} from '../lib/decode';
import { PhotoDropzone } from './PhotoDropzone';
import './EmptyState.css';

type EmptyStateFeedback =
  | { kind: 'decoding'; fileName: string }
  | { kind: 'decoded'; fileName: string; decoded: DecodedImage }
  | { kind: 'error'; message: string; file: File }
  | null;

interface EmptyStateProps {
  onDecoded?: (file: File, decoded: DecodedImage) => void;
}

type DebugWindow = Window & {
  __lastDecodedImage?: DecodedImage;
};

export function EmptyState({ onDecoded }: EmptyStateProps) {
  const headingId = useId();
  const privacyId = useId();
  const requestIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeBitmapRef = useRef<ImageBitmap | null>(null);
  const [feedback, setFeedback] = useState<EmptyStateFeedback>(null);

  const releaseActiveBitmap = () => {
    activeBitmapRef.current?.close?.();
    activeBitmapRef.current = null;
    if (typeof window !== 'undefined') {
      delete (window as DebugWindow).__lastDecodedImage;
    }
  };

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      releaseActiveBitmap();
    };
  }, []);

  const handleFileSelect = async (file: File) => {
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const requestId = ++requestIdRef.current;
    releaseActiveBitmap();
    setFeedback({ kind: 'decoding', fileName: file.name });

    try {
      const decoded = await decodeImage(file, { signal: controller.signal });
      if (controller.signal.aborted || requestId !== requestIdRef.current) {
        decoded.bitmap.close?.();
        return;
      }
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (onDecoded) {
        setFeedback(null);
        onDecoded(file, decoded);
      } else {
        activeBitmapRef.current = decoded.bitmap;
        if (typeof window !== 'undefined') {
          (window as DebugWindow).__lastDecodedImage = decoded;
        }
        setFeedback({ kind: 'decoded', fileName: file.name, decoded });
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
  };

  const handleClear = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    requestIdRef.current += 1;
    releaseActiveBitmap();
    setFeedback(null);
  };

  return (
    <main className="empty-state" aria-labelledby={headingId}>
      <div className="empty-state__container">
        <header className="empty-state__header">
          <h1 id={headingId} className="empty-state__headline">
            Crop to 4×6. Keep it under 2 MB.
          </h1>
          <p className="empty-state__description">
            Drop in any photo, adjust the framing, and download it ready to use.
          </p>
        </header>

        <div className="empty-state__dropzone">
          <PhotoDropzone
            describedById={privacyId}
            onFileSelect={handleFileSelect}
          />
        </div>

        <p id={privacyId} className="empty-state__privacy">
          <svg
            className="empty-state__privacy-icon"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <rect
              x="3.25"
              y="7.25"
              width="9.5"
              height="6.5"
              rx="1.25"
              stroke="currentColor"
              strokeWidth="1.25"
            />
            <path
              d="M5.25 7.25V5.25C5.25 3.73122 6.48122 2.5 8 2.5C9.51878 2.5 10.75 3.73122 10.75 5.25V7.25"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
          </svg>
          <span>Your photo never leaves your device.</span>
        </p>

        <div
          className="empty-state__feedback"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {feedback?.kind === 'decoding' && (
            <div className="empty-state__notice empty-state__notice--decoding">
              <div className="empty-state__decoding-row">
                <span className="empty-state__notice-text">
                  Decoding <strong>{feedback.fileName}</strong>…
                </span>
                <button
                  type="button"
                  className="empty-state__notice-action"
                  onClick={handleClear}
                >
                  Cancel
                </button>
              </div>
              <div
                className="empty-state__progress"
                role="progressbar"
                aria-label={`Decoding ${feedback.fileName}`}
                aria-valuetext="Decoding photo"
              >
                <div className="empty-state__progress-bar" />
              </div>
            </div>
          )}

          {feedback?.kind === 'error' && (
            <div className="empty-state__notice empty-state__notice--error">
              <span className="empty-state__notice-text">
                {feedback.message}
              </span>
              <div className="empty-state__notice-actions">
                <button
                  type="button"
                  className="empty-state__notice-action"
                  onClick={() => void handleFileSelect(feedback.file)}
                >
                  Retry
                </button>
                <button
                  type="button"
                  className="empty-state__notice-action empty-state__notice-action--muted"
                  onClick={handleClear}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {feedback?.kind === 'decoded' && (
            <div className="empty-state__notice">
              <span className="empty-state__notice-text">
                <strong>{feedback.fileName}</strong> — {feedback.decoded.width}{' '}
                × {feedback.decoded.height}
                {feedback.decoded.wasDownscaled &&
                  ` (scaled from ${feedback.decoded.originalSize.width} × ${feedback.decoded.originalSize.height})`}
              </span>
              <button
                type="button"
                className="empty-state__notice-action"
                onClick={handleClear}
              >
                Clear
              </button>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
