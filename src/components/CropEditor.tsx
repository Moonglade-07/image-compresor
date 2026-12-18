import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  MAX_CROP_ZOOM,
  createDefaultCropState,
  getCropRect,
  getNativeOutputDimensions,
  isDefaultCropState,
  isLowResolutionCrop,
  panCropByFraction,
  panCropByFrameDelta,
  zoomCropAroundPoint,
  type CropState,
} from '../lib/crop';
import type { DecodedImage } from '../lib/decodeTypes';
import {
  EncodeCancelledError,
  EncodeSession,
  buildOutputFilename,
  detectSupportedOutputFormats,
  formatLabelForMime,
  type EncodeOutput,
} from '../lib/encode';
import {
  QUALITY_MAX,
  QUALITY_SLIDER_MIN,
  TARGET_MAX_BYTES,
} from '../lib/encodeCore';
import { formatFileSize } from '../lib/formats';
import type { EncodableFormat } from '../lib/workerTypes';
import './CropEditor.css';

interface CropEditorProps {
  file: File;
  decoded: DecodedImage;
  onChooseAnother: () => void;
}

type EncodeUiState =
  | { status: 'calculating' }
  | { status: 'ready'; result: EncodeOutput }
  | { status: 'error'; message: string };

const ENCODE_DEBOUNCE_MS = 160;
const ARIA_LIVE_THROTTLE_MS = 1000;

export function CropEditor({
  file,
  decoded,
  onChooseAnother,
}: CropEditorProps) {
  const headingId = useId();
  const cropHelpId = useId();
  const zoomSliderId = useId();
  const qualitySliderId = useId();

  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const encodeSessionRef = useRef<EncodeSession | null>(null);
  const jobSeqRef = useRef(0);
  const sourceReadyRef = useRef<Promise<void> | null>(null);
  const lastLiveAnnounceAtRef = useRef(0);
  const liveThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [crop, setCrop] = useState<CropState>(() =>
    createDefaultCropState(decoded.width, decoded.height),
  );
  const [isInteracting, setIsInteracting] = useState(false);
  const [supportedFormats, setSupportedFormats] = useState<EncodableFormat[]>([
    'image/jpeg',
  ]);
  const [format, setFormat] = useState<EncodableFormat>('image/jpeg');
  const [mode, setMode] = useState<'auto' | 'manual'>('auto');
  const [manualQuality, setManualQuality] = useState<number>(QUALITY_MAX);
  const [lastTwoMbQuality, setLastTwoMbQuality] = useState<number>(QUALITY_MAX);
  const [encodeState, setEncodeState] = useState<EncodeUiState>({
    status: 'calculating',
  });
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [retryToken, setRetryToken] = useState(0);

  const cropRect = useMemo(
    () => getCropRect(crop, decoded.width, decoded.height),
    [crop, decoded.width, decoded.height],
  );

  const nativeOutDims = useMemo(
    () => getNativeOutputDimensions(cropRect),
    [cropRect],
  );

  const isLowRes = isLowResolutionCrop(nativeOutDims);
  const isAtDefaultCrop = isDefaultCropState(crop, decoded.width, decoded.height);

  // Feature-detect supported encoders once
  useEffect(() => {
    let active = true;
    void detectSupportedOutputFormats().then((formats) => {
      if (!active) return;
      setSupportedFormats(formats);
      setFormat((prev) => (formats.includes(prev) ? prev : formats[0]));
    });
    return () => {
      active = false;
    };
  }, []);

  // Reset crop & initialize encoder source whenever decoded image changes
  useEffect(() => {
    setCrop(createDefaultCropState(decoded.width, decoded.height));
    setMode('auto');
    setManualQuality(QUALITY_MAX);
    setLastTwoMbQuality(QUALITY_MAX);

    const session = new EncodeSession();
    encodeSessionRef.current = session;
    sourceReadyRef.current = session.setSource(decoded.bitmap);

    return () => {
      session.dispose();
      if (encodeSessionRef.current === session) {
        encodeSessionRef.current = null;
      }
      sourceReadyRef.current = null;
    };
  }, [decoded]);

  // Draw live preview canvas at crisp DPR
  const drawPreview = useCallback(() => {
    const canvas = canvasRef.current;
    const frame = frameRef.current;
    if (!canvas || !frame) return;

    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (format === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
    } else {
      ctx.clearRect(0, 0, targetW, targetH);
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      decoded.bitmap,
      cropRect.x,
      cropRect.y,
      cropRect.width,
      cropRect.height,
      0,
      0,
      targetW,
      targetH,
    );
  }, [decoded.bitmap, cropRect, format]);

  useEffect(() => {
    drawPreview();
  }, [drawPreview]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => {
      drawPreview();
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [drawPreview]);

  // Non-passive wheel zoom around cursor
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = frame.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const normX = (event.clientX - rect.left) / rect.width;
      const normY = (event.clientY - rect.top) / rect.height;
      const factor = Math.exp(-event.deltaY * 0.0018);

      setCrop((prev) =>
        zoomCropAroundPoint(
          prev,
          prev.zoom * factor,
          normX,
          normY,
          decoded.width,
          decoded.height,
        ),
      );
    };

    frame.addEventListener('wheel', onWheel, { passive: false });
    return () => frame.removeEventListener('wheel', onWheel);
  }, [decoded.width, decoded.height]);

  // Debounced encoding with job-id cancellation so stale numbers never display
  useEffect(() => {
    const session = encodeSessionRef.current;
    if (!session) return;

    const jobSeq = ++jobSeqRef.current;
    session.cancelActiveJob();
    setEncodeState({ status: 'calculating' });

    const timerId = setTimeout(() => {
      void (async () => {
        try {
          if (sourceReadyRef.current) {
            await sourceReadyRef.current;
          }
          if (jobSeq !== jobSeqRef.current) {
            return;
          }

          const result = await session.encode({
            crop: cropRect,
            format,
            mode,
            quality: manualQuality,
          });

          if (jobSeq !== jobSeqRef.current) {
            return;
          }

          setLastTwoMbQuality(result.twoMbQuality);
          setEncodeState({ status: 'ready', result });
        } catch (error) {
          if (
            error instanceof EncodeCancelledError ||
            jobSeq !== jobSeqRef.current
          ) {
            return;
          }
          setEncodeState({
            status: 'error',
            message:
              error instanceof Error
                ? error.message
                : 'Could not encode this crop.',
          });
        }
      })();
    }, ENCODE_DEBOUNCE_MS);

    return () => {
      clearTimeout(timerId);
    };
  }, [cropRect, format, mode, manualQuality, retryToken]);

  // Manage object URL for Download link cleanly
  useEffect(() => {
    if (encodeState.status !== 'ready') {
      setDownloadUrl(null);
      return;
    }
    const url = URL.createObjectURL(encodeState.result.blob);
    setDownloadUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [encodeState]);

  // Throttled aria-live output size announcements
  useEffect(() => {
    if (liveThrottleTimerRef.current) {
      clearTimeout(liveThrottleTimerRef.current);
      liveThrottleTimerRef.current = null;
    }

    if (encodeState.status !== 'ready') {
      return;
    }

    const { blob, width, height } = encodeState.result;
    const message = `Output size ${formatFileSize(blob.size)}, ${width} by ${height} pixels.`;
    const now = Date.now();
    const elapsed = now - lastLiveAnnounceAtRef.current;

    if (elapsed >= ARIA_LIVE_THROTTLE_MS) {
      lastLiveAnnounceAtRef.current = now;
      setLiveAnnouncement(message);
    } else {
      liveThrottleTimerRef.current = setTimeout(() => {
        lastLiveAnnounceAtRef.current = Date.now();
        setLiveAnnouncement(message);
      }, ARIA_LIVE_THROTTLE_MS - elapsed);
    }
  }, [encodeState]);

  useEffect(() => {
    return () => {
      if (liveThrottleTimerRef.current) {
        clearTimeout(liveThrottleTimerRef.current);
      }
    };
  }, []);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    setIsInteracting(true);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    const prevPos = pointers.get(event.pointerId);
    if (!prevPos) return;

    const frame = frameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const nextPos = { x: event.clientX, y: event.clientY };

    if (pointers.size === 1) {
      const dx = nextPos.x - prevPos.x;
      const dy = nextPos.y - prevPos.y;
      pointers.set(event.pointerId, nextPos);
      setCrop((prev) =>
        panCropByFrameDelta(
          prev,
          dx,
          dy,
          rect.width,
          rect.height,
          decoded.width,
          decoded.height,
        ),
      );
      return;
    }

    if (pointers.size === 2) {
      const otherEntry = Array.from(pointers.entries()).find(
        ([id]) => id !== event.pointerId,
      );
      if (!otherEntry) return;
      const otherPos = otherEntry[1];

      const prevMidX = (prevPos.x + otherPos.x) / 2;
      const prevMidY = (prevPos.y + otherPos.y) / 2;
      const nextMidX = (nextPos.x + otherPos.x) / 2;
      const nextMidY = (nextPos.y + otherPos.y) / 2;

      const prevDist = Math.hypot(prevPos.x - otherPos.x, prevPos.y - otherPos.y);
      const nextDist = Math.hypot(nextPos.x - otherPos.x, nextPos.y - otherPos.y);

      pointers.set(event.pointerId, nextPos);

      if (prevDist > 0 && nextDist > 0) {
        const scaleRatio = nextDist / prevDist;
        const normX = (nextMidX - rect.left) / rect.width;
        const normY = (nextMidY - rect.top) / rect.height;

        setCrop((prev) => {
          const panned = panCropByFrameDelta(
            prev,
            nextMidX - prevMidX,
            nextMidY - prevMidY,
            rect.width,
            rect.height,
            decoded.width,
            decoded.height,
          );
          return zoomCropAroundPoint(
            panned,
            panned.zoom * scaleRatio,
            normX,
            normY,
            decoded.width,
            decoded.height,
          );
        });
      }
    }
  };

  const handlePointerUpOrCancel = (event: PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size === 0) {
      setIsInteracting(false);
    }
  };

  const handleFrameKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.08 : 0.015;
    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        setCrop((prev) =>
          panCropByFraction(prev, -step, 0, decoded.width, decoded.height),
        );
        break;
      case 'ArrowRight':
        event.preventDefault();
        setCrop((prev) =>
          panCropByFraction(prev, step, 0, decoded.width, decoded.height),
        );
        break;
      case 'ArrowUp':
        event.preventDefault();
        setCrop((prev) =>
          panCropByFraction(prev, 0, -step, decoded.width, decoded.height),
        );
        break;
      case 'ArrowDown':
        event.preventDefault();
        setCrop((prev) =>
          panCropByFraction(prev, 0, step, decoded.width, decoded.height),
        );
        break;
      case '+':
      case '=':
        event.preventDefault();
        setCrop((prev) =>
          zoomCropAroundPoint(
            prev,
            prev.zoom * (event.shiftKey ? 1.25 : 1.1),
            0.5,
            0.5,
            decoded.width,
            decoded.height,
          ),
        );
        break;
      case '-':
      case '_':
        event.preventDefault();
        setCrop((prev) =>
          zoomCropAroundPoint(
            prev,
            prev.zoom / (event.shiftKey ? 1.25 : 1.1),
            0.5,
            0.5,
            decoded.width,
            decoded.height,
          ),
        );
        break;
    }
  };

  const handleReset = () => {
    setCrop(createDefaultCropState(decoded.width, decoded.height));
    setMode('auto');
    setManualQuality(QUALITY_MAX);
  };

  const displayedSliderQuality =
    mode === 'auto'
      ? encodeState.status === 'ready'
        ? encodeState.result.quality
        : lastTwoMbQuality
      : manualQuality;

  const twoMbMarkerPercent = Math.min(
    100,
    Math.max(
      0,
      ((lastTwoMbQuality - QUALITY_SLIDER_MIN) /
        (QUALITY_MAX - QUALITY_SLIDER_MIN)) *
        100,
    ),
  );

  const downscaledMegapixels = (
    (decoded.width * decoded.height) /
    1_000_000
  ).toFixed(1);

  const outputFilename = buildOutputFilename(file.name, format);

  const renderSizeDelta = () => {
    if (encodeState.status !== 'ready' || file.size <= 0) {
      return null;
    }
    const ratio = (encodeState.result.blob.size - file.size) / file.size;
    const pct = Math.round(Math.abs(ratio) * 100);
    return ratio <= 0 ? `-${pct}%` : `+${pct}%`;
  };

  return (
    <main className="crop-editor" aria-labelledby={headingId}>
      <div className="crop-editor__shell">
        <header className="crop-editor__topbar">
          <button
            type="button"
            className="crop-editor__back"
            onClick={onChooseAnother}
          >
            <svg
              className="crop-editor__back-icon"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M10 3.5L5.5 8L10 12.5"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>Choose another photo</span>
          </button>

          <div className="crop-editor__file-meta">
            <h1 id={headingId} className="crop-editor__file-name">
              {file.name}
            </h1>
            <span>
              {decoded.originalSize.width} × {decoded.originalSize.height}
            </span>
          </div>
        </header>

        <div className="crop-editor__workspace">
          <section
            className="crop-editor__stage"
            aria-label="2 by 3 portrait crop editor"
          >
            <div
              ref={frameRef}
              className="crop-editor__frame"
              data-interacting={isInteracting ? 'true' : undefined}
              tabIndex={0}
              role="application"
              aria-label="2 by 3 portrait crop frame"
              aria-describedby={cropHelpId}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUpOrCancel}
              onPointerCancel={handlePointerUpOrCancel}
              onKeyDown={handleFrameKeyDown}
            >
              <canvas ref={canvasRef} className="crop-editor__canvas" />
              <div className="crop-editor__guides" aria-hidden="true">
                <span className="crop-editor__guide-v crop-editor__guide-v--1" />
                <span className="crop-editor__guide-v crop-editor__guide-v--2" />
                <span className="crop-editor__guide-h crop-editor__guide-h--1" />
                <span className="crop-editor__guide-h crop-editor__guide-h--2" />
              </div>
            </div>

            <div className="crop-editor__frame-controls">
              <label
                htmlFor={zoomSliderId}
                className="crop-editor__zoom-label"
              >
                Zoom
              </label>
              <input
                id={zoomSliderId}
                type="range"
                className="crop-editor__slider"
                min={1}
                max={MAX_CROP_ZOOM}
                step={0.05}
                value={crop.zoom}
                aria-label="Zoom"
                onChange={(e) => {
                  const nextZoom = Number(e.target.value);
                  setCrop((prev) =>
                    zoomCropAroundPoint(
                      prev,
                      nextZoom,
                      0.5,
                      0.5,
                      decoded.width,
                      decoded.height,
                    ),
                  );
                }}
              />
              <span className="crop-editor__zoom-value">
                {crop.zoom.toFixed(1)}×
              </span>
              <button
                type="button"
                className="crop-editor__reset"
                onClick={handleReset}
                disabled={isAtDefaultCrop && mode === 'auto'}
              >
                Reset
              </button>
            </div>

            <p id={cropHelpId} className="crop-editor__hint">
              Drag or use arrow keys to pan (hold Shift for larger steps).
              Scroll, pinch, or use the Zoom slider to zoom.
            </p>

            {(decoded.wasDownscaled || isLowRes) && (
              <div className="crop-editor__notices">
                {decoded.wasDownscaled && (
                  <p className="crop-editor__notice">
                    Large photo, reduced to {downscaledMegapixels} MP.
                  </p>
                )}
                {isLowRes && (
                  <p className="crop-editor__notice">
                    Low resolution — crop is {nativeOutDims.width} ×{' '}
                    {nativeOutDims.height} px and will not be upscaled.
                  </p>
                )}
              </div>
            )}
          </section>

          <aside className="crop-editor__panel" aria-label="Export settings">
            <div className="crop-editor__section">
              <span className="crop-editor__section-label">Format</span>
              <div
                className="crop-editor__format-group"
                role="radiogroup"
                aria-label="Output format"
              >
                {supportedFormats.map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    role="radio"
                    aria-checked={format === fmt}
                    className="crop-editor__format-btn"
                    onClick={() => {
                      setFormat(fmt);
                      setMode('auto');
                    }}
                  >
                    {formatLabelForMime(fmt)}
                  </button>
                ))}
              </div>
            </div>

            <div className="crop-editor__section">
              <label
                htmlFor={qualitySliderId}
                className="crop-editor__section-label"
              >
                Smaller to Sharper
              </label>

              <div className="crop-editor__quality-track">
                <div
                  className="crop-editor__marker"
                  style={{ left: `${twoMbMarkerPercent}%` }}
                  aria-hidden="true"
                >
                  <span className="crop-editor__marker-label">2 MB</span>
                  <span className="crop-editor__marker-tick" />
                </div>

                <input
                  id={qualitySliderId}
                  type="range"
                  className="crop-editor__slider"
                  min={QUALITY_SLIDER_MIN}
                  max={QUALITY_MAX}
                  step={0.01}
                  value={displayedSliderQuality}
                  aria-label="Smaller to Sharper"
                  aria-valuetext={`${Math.round(displayedSliderQuality * 100)} percent quality`}
                  onChange={(e) => {
                    const nextQ = Number(e.target.value);
                    setMode('manual');
                    setManualQuality(nextQ);
                  }}
                />
              </div>

              <div className="crop-editor__quality-ends" aria-hidden="true">
                <span>Smaller</span>
                <span>Sharper</span>
              </div>
            </div>

            <div className="crop-editor__stats">
              <div className="crop-editor__stat">
                <span className="crop-editor__stat-label">Before</span>
                <span className="crop-editor__stat-value">
                  {formatFileSize(file.size)}
                </span>
                <span className="crop-editor__stat-sub">
                  {decoded.originalSize.width} × {decoded.originalSize.height}
                </span>
              </div>

              <div className="crop-editor__stat">
                <span className="crop-editor__stat-label">After</span>
                {encodeState.status === 'calculating' ? (
                  <>
                    <span
                      className="crop-editor__stat-value"
                      data-testid="after-size"
                    >
                      Calculating…
                    </span>
                    <span className="crop-editor__stat-sub">
                      {nativeOutDims.width} × {nativeOutDims.height}
                    </span>
                  </>
                ) : encodeState.status === 'ready' ? (
                  <>
                    <span
                      className="crop-editor__stat-value"
                      data-testid="after-size"
                    >
                      {formatFileSize(encodeState.result.blob.size)}
                    </span>
                    <span className="crop-editor__stat-sub">
                      {encodeState.result.width} × {encodeState.result.height}
                      {renderSizeDelta() ? ` (${renderSizeDelta()})` : ''}
                    </span>
                  </>
                ) : (
                  <>
                    <span
                      className="crop-editor__stat-value"
                      data-testid="after-size"
                    >
                      Unavailable
                    </span>
                    <span className="crop-editor__stat-sub">Encode failed</span>
                  </>
                )}
              </div>
            </div>

            {encodeState.status === 'ready' && (
              <div className="crop-editor__status-line">
                <span>
                  {encodeState.result.fitsAtMaxQuality
                    ? 'Fits under 2 MB at max quality — nothing is lost.'
                    : encodeState.result.wasResizedToFit
                      ? `Dimensions stepped down to ${encodeState.result.width} × ${encodeState.result.height} at quality ${Math.round(encodeState.result.quality * 100)}% to fit under 2 MB.`
                      : encodeState.result.blob.size >= TARGET_MAX_BYTES
                        ? `Above 2 MB (${formatFileSize(encodeState.result.blob.size)}).`
                        : `Optimized to fit under 2 MB at ${Math.round(encodeState.result.quality * 100)}% quality.`}
                </span>
                {encodeState.result.blob.size >= TARGET_MAX_BYTES && (
                  <button
                    type="button"
                    className="crop-editor__inline-btn"
                    onClick={() => setMode('auto')}
                  >
                    Fit under 2 MB
                  </button>
                )}
              </div>
            )}

            {encodeState.status === 'error' && (
              <div className="crop-editor__status-line crop-editor__status-line--error">
                <span>{encodeState.message}</span>
                <button
                  type="button"
                  className="crop-editor__inline-btn"
                  onClick={() => setRetryToken((t) => t + 1)}
                >
                  Retry
                </button>
              </div>
            )}

            {encodeState.status === 'ready' && downloadUrl ? (
              <a
                className="crop-editor__download"
                href={downloadUrl}
                download={outputFilename}
              >
                Download {formatLabelForMime(format)} (
                {formatFileSize(encodeState.result.blob.size)})
              </a>
            ) : (
              <button
                type="button"
                className="crop-editor__download"
                disabled
              >
                {encodeState.status === 'calculating'
                  ? 'Calculating…'
                  : 'Download unavailable'}
              </button>
            )}

            <div
              className="visually-hidden"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {liveAnnouncement}
            </div>
          </aside>
        </div>
      </div>
    </main>
  );
}
