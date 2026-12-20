import { useId, useState } from 'react';
import type { DecodedImage } from '../lib/decodeTypes';
import { useImageDecoder, type DecodeFeedback } from '../lib/useImageDecoder';
import { PhotoDropzone } from './PhotoDropzone';
import './EmptyState.css';

interface EmptyStateProps {
  onDecoded?: (file: File, decoded: DecodedImage) => void;
  feedback?: DecodeFeedback;
  onSelectFile?: (file: File, notice?: string | null) => void;
  onCancelDecode?: () => void;
  transferNotice?: string | null;
  onTransferMessage?: (message: string | null) => void;
}

export function EmptyState({
  onDecoded,
  feedback: controlledFeedback,
  onSelectFile: controlledSelectFile,
  onCancelDecode: controlledCancelDecode,
  transferNotice: controlledNotice,
  onTransferMessage: controlledTransferMessage,
}: EmptyStateProps) {
  const headingId = useId();
  const privacyId = useId();

  const internalDecoder = useImageDecoder(onDecoded);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [isLoadingSample, setIsLoadingSample] = useState(false);

  const isControlled = controlledSelectFile !== undefined;
  const feedback = isControlled
    ? (controlledFeedback ?? null)
    : internalDecoder.feedback;
  const transferNotice = isControlled ? (controlledNotice ?? null) : localNotice;

  const handleFileSelect = (file: File, notice?: string | null) => {
    if (isControlled) {
      controlledSelectFile(file, notice);
    } else {
      setLocalNotice(notice ?? null);
      void internalDecoder.decodeFile(file);
    }
  };

  const handleTransferMessage = (message: string | null) => {
    if (isControlled) {
      controlledTransferMessage?.(message);
    } else {
      setLocalNotice(message);
    }
  };

  const handleClear = () => {
    if (isControlled) {
      controlledCancelDecode?.();
      controlledTransferMessage?.(null);
    } else {
      internalDecoder.cancelOrClear();
      setLocalNotice(null);
    }
  };

  const handleTrySample = async () => {
    if (isLoadingSample || feedback?.kind === 'decoding') {
      return;
    }
    setIsLoadingSample(true);
    try {
      const response = await fetch('/sample.jpg');
      if (!response.ok) {
        throw new Error(`Failed to load sample photo (${response.status})`);
      }
      const blob = await response.blob();
      const sampleFile = new File([blob], 'sample.jpg', {
        type: 'image/jpeg',
      });
      handleFileSelect(sampleFile);
    } catch {
      handleTransferMessage(
        "Couldn't load the sample photo. Please choose a file from your device instead.",
      );
    } finally {
      setIsLoadingSample(false);
    }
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
            onTransferMessage={(msg) => handleTransferMessage(msg)}
          />
        </div>

        <p className="empty-state__formats">
          JPEG, PNG, WebP, HEIC and more.
        </p>

        <div className="empty-state__sample">
          <button
            type="button"
            className="empty-state__sample-link"
            onClick={() => void handleTrySample()}
            disabled={isLoadingSample || feedback?.kind === 'decoding'}
          >
            Try with a sample photo
          </button>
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
          {transferNotice && (
            <div className="empty-state__notice">
              <span className="empty-state__notice-text">{transferNotice}</span>
              <button
                type="button"
                className="empty-state__notice-action empty-state__notice-action--muted"
                onClick={() => handleTransferMessage(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          {feedback?.kind === 'decoding' && feedback.stage !== 'sniffing' && (
            <div className="empty-state__notice empty-state__notice--decoding">
              <div className="empty-state__decoding-row">
                <span className="empty-state__notice-text">
                  {feedback.stage === 'preparing' ? (
                    'Preparing HEIC support…'
                  ) : (
                    <>
                      Decoding <strong>{feedback.fileName}</strong>…
                    </>
                  )}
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
                aria-label={
                  feedback.stage === 'preparing'
                    ? 'Preparing HEIC support'
                    : `Decoding ${feedback.fileName}`
                }
                aria-valuetext={
                  feedback.stage === 'preparing'
                    ? 'Preparing HEIC support'
                    : 'Decoding photo'
                }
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
                  onClick={() => handleFileSelect(feedback.file)}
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
