import { useEffect, useId, useRef, useState } from 'react';
import {
  DecodeError,
  decodeImage,
  type DecodedImage,
} from '../lib/decode';
import { PhotoDropzone } from './PhotoDropzone';
import './EmptyState.css';

type EmptyStateFeedback =
  | { kind: 'decoding'; fileName: string }
  | { kind: 'decoded'; fileName: string; decoded: DecodedImage }
  | { kind: 'error'; message: string }
  | null;

interface EmptyStateProps {
  onDecoded?: (file: File, decoded: DecodedImage) => void;
}

export function EmptyState({ onDecoded }: EmptyStateProps) {
  const headingId = useId();
  const privacyId = useId();
  const requestIdRef = useRef(0);
  const activeBitmapRef = useRef<ImageBitmap | null>(null);
  const [feedback, setFeedback] = useState<EmptyStateFeedback>(null);

  const releaseActiveBitmap = () => {
    activeBitmapRef.current?.close?.();
    activeBitmapRef.current = null;
  };

  useEffect(() => releaseActiveBitmap, []);

  const handleFileSelect = async (file: File) => {
    const requestId = ++requestIdRef.current;
    releaseActiveBitmap();
    setFeedback({ kind: 'decoding', fileName: file.name });

    try {
      const decoded = await decodeImage(file);
      if (requestId !== requestIdRef.current) {
        decoded.bitmap.close?.();
        return;
      }
      activeBitmapRef.current = decoded.bitmap;
      setFeedback({ kind: 'decoded', fileName: file.name, decoded });
      onDecoded?.(file, decoded);
    } catch (error) {
      if (requestId !== requestIdRef.current) {
        return;
      }
      const message =
        error instanceof DecodeError
          ? error.message
          : "Couldn't open that file. Please try another photo.";
      setFeedback({ kind: 'error', message });
    }
  };

  const handleClear = () => {
    requestIdRef.current += 1;
    releaseActiveBitmap();
    setFeedback(null);
  };

  const isDecoding = feedback?.kind === 'decoding';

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
            disabled={isDecoding}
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
          aria-live="polite"
          aria-atomic="true"
        >
          {feedback?.kind === 'decoding' && (
            <div className="empty-state__notice">
              <span className="empty-state__notice-text">
                Opening <strong>{feedback.fileName}</strong>…
              </span>
            </div>
          )}

          {feedback?.kind === 'error' && (
            <div
              className="empty-state__notice empty-state__notice--error"
              role="alert"
            >
              <span className="empty-state__notice-text">
                {feedback.message}
              </span>
              <button
                type="button"
                className="empty-state__notice-action"
                onClick={handleClear}
              >
                Dismiss
              </button>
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
