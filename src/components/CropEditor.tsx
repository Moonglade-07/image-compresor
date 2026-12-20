import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  clampCropState,
  createDefaultCropState,
  getCropRect,
  getMaxCropZoom,
  getNativeOutputDimensions,
  isDefaultCropState,
  isLowResolutionCrop,
  panCropByFraction,
  panCropByFrameDelta,
  zoomCropAroundPoint,
  type CropRect,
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
import type { DecodeFeedback } from '../lib/useImageDecoder';
import type { EncodableFormat } from '../lib/workerTypes';
import './CropEditor.css';

interface CropEditorProps {
  file: File;
  decoded: DecodedImage;
  onStartOver: () => void;
  onReplaceFile?: (file: File, notice?: string | null) => void;
  replaceFeedback?: DecodeFeedback;
  onCancelReplace?: () => void;
  transferNotice?: string | null;
  onDismissTransferNotice?: () => void;
}

interface FitCacheEntry {
  cropKey: string;
  format: EncodableFormat;
  width: number;
  height: number;
  twoMbQuality: number;
  wasResizedToFit: boolean;
}

export const ENCODE_PAUSE_MS = 250;
const INITIAL_ENCODE_DELAY_MS = 16;
const ARIA_LIVE_THROTTLE_MS = 1000;

function buildCropKey(rect: CropRect): string {
  return `${rect.x.toFixed(3)},${rect.y.toFixed(3)},${rect.width.toFixed(3)},${rect.height.toFixed(3)}`;
}

function buildParamsKey(
  cropKey: string,
  format: EncodableFormat,
  mode: 'auto' | 'manual',
  quality: number,
): string {
  return `${cropKey}|${format}|${mode}|${mode === 'auto' ? 'auto' : quality.toFixed(2)}`;
}

export function CropEditor({
  file,
  decoded,
  onStartOver,
  onReplaceFile,
  replaceFeedback = null,
  onCancelReplace,
  transferNotice = null,
  onDismissTransferNotice,
}: CropEditorProps) {
  const headingId = useId();
  const cropHelpId = useId();
  const zoomSliderId = useId();
  const qualitySliderId = useId();
  const qualityNoteId = useId();

  const headingRef = useRef<HTMLHeadingElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const encodeSessionRef = useRef<EncodeSession | null>(null);
  const sourceReadyRef = useRef<Promise<void> | null>(null);
  const sourceFailedRef = useRef(false);
  const jobSeqRef = useRef(0);
  const fitCacheRef = useRef<FitCacheEntry | null>(null);
  const hasReadyResultRef = useRef(false);
  const wasInteractingRef = useRef(false);
  const forceImmediateRef = useRef(false);
  const prevInputsKeyRef = useRef<string | null>(null);
  const replacedFromDecodedRef = useRef<DecodedImage | null>(null);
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
  const [lastReadyResult, setLastReadyResult] = useState<EncodeOutput | null>(
    null,
  );
  const [encodedDecoded, setEncodedDecoded] = useState<DecodedImage | null>(null);
  const [encodedKey, setEncodedKey] = useState<string | null>(null);
  const [isEncoding, setIsEncoding] = useState(false);
  const [encodeError, setEncodeError] = useState<string | null>(null);
  const [downloadUrlEntry, setDownloadUrlEntry] = useState<{
    blob: Blob;
    url: string;
  } | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [retryToken, setRetryToken] = useState(0);

  const maxZoom = useMemo(
    () => getMaxCropZoom(decoded.width, decoded.height),
    [decoded.width, decoded.height],
  );
  const isZoomDisabled = maxZoom <= 1;

  const cropRect = useMemo(
    () => getCropRect(crop, decoded.width, decoded.height, maxZoom),
    [crop, decoded.width, decoded.height, maxZoom],
  );

  const nativeOutDims = useMemo(
    () => getNativeOutputDimensions(cropRect),
    [cropRect],
  );

  const cropKey = useMemo(() => buildCropKey(cropRect), [cropRect]);
  const capQuality = Math.max(QUALITY_SLIDER_MIN, lastTwoMbQuality);
  const effectiveManualQuality = Math.min(
    capQuality,
    Math.max(QUALITY_SLIDER_MIN, manualQuality),
  );
  const currentParamsKey = useMemo(
    () => buildParamsKey(cropKey, format, mode, effectiveManualQuality),
    [cropKey, format, mode, effectiveManualQuality],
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

  // Clamp zoom if frame size grows and reduces native max zoom
  useEffect(() => {
    setCrop((prev) =>
      prev.zoom > maxZoom
        ? clampCropState(prev, decoded.width, decoded.height, maxZoom)
        : prev,
    );
  }, [maxZoom, decoded.width, decoded.height]);

  // Reset crop, fit cache, encoder session, and focus <h1> whenever a new photo loads
  useEffect(() => {
    jobSeqRef.current += 1;
    fitCacheRef.current = null;
    hasReadyResultRef.current = false;
    prevInputsKeyRef.current = null;
    wasInteractingRef.current = false;
    forceImmediateRef.current = false;
    replacedFromDecodedRef.current = null;
    pointersRef.current.clear();

    setIsInteracting(false);
    setCrop(createDefaultCropState(decoded.width, decoded.height));
    setMode('auto');
    setManualQuality(QUALITY_MAX);
    setLastTwoMbQuality(QUALITY_MAX);
    setLastReadyResult(null);
    setEncodedDecoded(null);
    setEncodedKey(null);
    setIsEncoding(false);
    setEncodeError(null);

    const session = new EncodeSession();
    encodeSessionRef.current = session;
    sourceFailedRef.current = false;
    sourceReadyRef.current = session.setSource(decoded.bitmap).catch((err) => {
      sourceFailedRef.current = true;
      throw err;
    });

    headingRef.current?.focus({ preventScroll: true });
    lastLiveAnnounceAtRef.current = Date.now();
    setLiveAnnouncement(
      `Photo loaded, ${decoded.originalSize.width} by ${decoded.originalSize.height}.`,
    );

    return () => {
      jobSeqRef.current += 1;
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
    if (!frame) return;

    const updateFrameMetrics = () => {
      drawPreview();
    };

    updateFrameMetrics();

    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(updateFrameMetrics);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [drawPreview]);

  // Non-passive wheel zoom around cursor
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (maxZoom <= 1) return;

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
          maxZoom,
        ),
      );
    };

    frame.addEventListener('wheel', onWheel, { passive: false });
    return () => frame.removeEventListener('wheel', onWheel);
  }, [decoded.width, decoded.height, maxZoom]);

  // Clear stale error automatically whenever crop/format/mode/quality inputs change
  useEffect(() => {
    if (prevInputsKeyRef.current === null) {
      prevInputsKeyRef.current = currentParamsKey;
      return;
    }
    if (prevInputsKeyRef.current !== currentParamsKey) {
      prevInputsKeyRef.current = currentParamsKey;
      setEncodeError(null);
    }
  }, [currentParamsKey]);

  // Pause active encode while a replacement file is decoding, and resume only if cancelled/failed on the same photo
  const isReplacing = replaceFeedback?.kind === 'decoding';
  const prevReplacingRef = useRef(false);
  useEffect(() => {
    if (isReplacing) {
      prevReplacingRef.current = true;
      replacedFromDecodedRef.current = decoded;
      jobSeqRef.current += 1;
      encodeSessionRef.current?.cancelActiveJob();
      setIsEncoding(false);
    } else if (prevReplacingRef.current) {
      prevReplacingRef.current = false;
      const samePhoto = replacedFromDecodedRef.current === decoded;
      replacedFromDecodedRef.current = null;
      if (samePhoto && encodedKey !== currentParamsKey) {
        forceImmediateRef.current = true;
        setRetryToken((t) => t + 1);
      }
    }
  }, [isReplacing, decoded, encodedKey, currentParamsKey]);

  // Gesture-end / 250ms-pause encoding scheduler
  useEffect(() => {
    const session = encodeSessionRef.current;
    if (!session || isReplacing) {
      return;
    }

    if (isInteracting) {
      wasInteractingRef.current = true;
      jobSeqRef.current += 1;
      session.cancelActiveJob();
      setIsEncoding(false);
      return;
    }

    if (encodeError !== null) {
      return;
    }

    if (encodedKey === currentParamsKey && !forceImmediateRef.current) {
      wasInteractingRef.current = false;
      jobSeqRef.current += 1;
      session.cancelActiveJob();
      setIsEncoding(false);
      return;
    }

    const fromGestureEnd = wasInteractingRef.current;
    const isForcedImmediate = forceImmediateRef.current;
    wasInteractingRef.current = false;
    forceImmediateRef.current = false;

    const delayMs =
      fromGestureEnd || isForcedImmediate
        ? 0
        : !hasReadyResultRef.current
          ? INITIAL_ENCODE_DELAY_MS
          : ENCODE_PAUSE_MS;

    const jobSeq = ++jobSeqRef.current;
    session.cancelActiveJob();

    const runJob = () => {
      setIsEncoding(true);
      void (async () => {
        try {
          if (sourceFailedRef.current) {
            sourceFailedRef.current = false;
            sourceReadyRef.current = session.setSource(decoded.bitmap).catch((err) => {
              sourceFailedRef.current = true;
              throw err;
            });
          }
          if (sourceReadyRef.current) {
            await sourceReadyRef.current;
          }
          if (jobSeq !== jobSeqRef.current) {
            return;
          }

          const cachedFit = fitCacheRef.current;
          const hasMatchingFit =
            cachedFit !== null &&
            cachedFit.cropKey === cropKey &&
            cachedFit.format === format;

          const result = await session.encode({
            crop: cropRect,
            format,
            mode,
            quality: effectiveManualQuality,
            fitDimensions:
              mode === 'manual' && hasMatchingFit
                ? { width: cachedFit.width, height: cachedFit.height }
                : undefined,
            maxAllowedQuality:
              mode === 'manual' && hasMatchingFit
                ? cachedFit.twoMbQuality
                : undefined,
          });

          if (jobSeq !== jobSeqRef.current) {
            return;
          }

          fitCacheRef.current = {
            cropKey,
            format,
            width: result.width,
            height: result.height,
            twoMbQuality: result.twoMbQuality,
            wasResizedToFit: result.wasResizedToFit,
          };

          const resolvedKey = buildParamsKey(
            cropKey,
            format,
            mode,
            result.quality,
          );
          if (
            mode === 'manual' &&
            Math.abs(effectiveManualQuality - result.quality) > 1e-6
          ) {
            setManualQuality(result.quality);
          }
          prevInputsKeyRef.current = resolvedKey;
          hasReadyResultRef.current = true;
          setLastTwoMbQuality(result.twoMbQuality);
          setLastReadyResult(result);
          setEncodedDecoded(decoded);
          setEncodedKey(resolvedKey);
          setEncodeError(null);
          setIsEncoding(false);
        } catch (error) {
          if (
            error instanceof EncodeCancelledError ||
            jobSeq !== jobSeqRef.current
          ) {
            return;
          }
          setIsEncoding(false);
          setEncodeError(
            error instanceof Error
              ? error.message
              : 'Could not encode this crop.',
          );
        }
      })();
    };

    if (delayMs === 0) {
      runJob();
      return () => {
        jobSeqRef.current += 1;
      };
    }

    const timerId = setTimeout(runJob, delayMs);
    return () => {
      clearTimeout(timerId);
      jobSeqRef.current += 1;
    };
  }, [
    decoded,
    cropRect,
    cropKey,
    format,
    mode,
    effectiveManualQuality,
    currentParamsKey,
    encodedKey,
    isInteracting,
    isReplacing,
    encodeError,
    retryToken,
  ]);

  // Manage exact Blob object URL lifecycle cleanly (paired to the exact Blob so stale URLs never render)
  const readyBlob = lastReadyResult?.blob ?? null;
  useEffect(() => {
    if (!readyBlob) {
      setDownloadUrlEntry(null);
      return;
    }
    const url = URL.createObjectURL(readyBlob);
    setDownloadUrlEntry({ blob: readyBlob, url });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [readyBlob]);

  const downloadUrl =
    downloadUrlEntry &&
    lastReadyResult &&
    downloadUrlEntry.blob === lastReadyResult.blob
      ? downloadUrlEntry.url
      : null;

  const isCurrentReady =
    !isReplacing &&
    !isInteracting &&
    !isEncoding &&
    encodeError === null &&
    lastReadyResult !== null &&
    downloadUrl !== null &&
    encodedDecoded === decoded &&
    encodedKey === currentParamsKey;

  // Throttled aria-live output size announcements
  useEffect(() => {
    if (liveThrottleTimerRef.current) {
      clearTimeout(liveThrottleTimerRef.current);
      liveThrottleTimerRef.current = null;
    }

    if (!isCurrentReady || !lastReadyResult) {
      return;
    }

    const { blob, width, height } = lastReadyResult;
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
  }, [isCurrentReady, lastReadyResult]);

  useEffect(() => {
    return () => {
      if (liveThrottleTimerRef.current) {
        clearTimeout(liveThrottleTimerRef.current);
      }
    };
  }, []);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointer ids
    }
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
          maxZoom,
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
            maxZoom,
          );
          return zoomCropAroundPoint(
            panned,
            panned.zoom * scaleRatio,
            normX,
            normY,
            decoded.width,
            decoded.height,
            maxZoom,
          );
        });
      }
    }
  };

  const finishPointer = (
    event: PointerEvent<HTMLDivElement>,
    releaseCapture: boolean,
  ) => {
    if (releaseCapture) {
      try {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore synthetic event errors
      }
    }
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
          panCropByFraction(prev, -step, 0, decoded.width, decoded.height, maxZoom),
        );
        break;
      case 'ArrowRight':
        event.preventDefault();
        setCrop((prev) =>
          panCropByFraction(prev, step, 0, decoded.width, decoded.height, maxZoom),
        );
        break;
      case 'ArrowUp':
        event.preventDefault();
        setCrop((prev) =>
          panCropByFraction(prev, 0, -step, decoded.width, decoded.height, maxZoom),
        );
        break;
      case 'ArrowDown':
        event.preventDefault();
        setCrop((prev) =>
          panCropByFraction(prev, 0, step, decoded.width, decoded.height, maxZoom),
        );
        break;
      case '+':
      case '=':
        event.preventDefault();
        if (maxZoom > 1) {
          setCrop((prev) =>
            zoomCropAroundPoint(
              prev,
              prev.zoom * (event.shiftKey ? 1.25 : 1.1),
              0.5,
              0.5,
              decoded.width,
              decoded.height,
              maxZoom,
            ),
          );
        }
        break;
      case '-':
      case '_':
        event.preventDefault();
        if (maxZoom > 1) {
          setCrop((prev) =>
            zoomCropAroundPoint(
              prev,
              prev.zoom / (event.shiftKey ? 1.25 : 1.1),
              0.5,
              0.5,
              decoded.width,
              decoded.height,
              maxZoom,
            ),
          );
        }
        break;
    }
  };

  const handleReset = () => {
    setCrop(createDefaultCropState(decoded.width, decoded.height));
    setMode('auto');
    setManualQuality(QUALITY_MAX);
  };

  const handleRetryEncode = () => {
    forceImmediateRef.current = true;
    setEncodeError(null);
    setRetryToken((t) => t + 1);
  };

  const handleReplaceInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (files && files.length > 0 && onReplaceFile) {
      const notice =
        files.length > 1
          ? 'Multiple files selected — using the first file.'
          : null;
      onReplaceFile(files[0], notice);
    }
    event.target.value = '';
  };

  const displayedSliderQuality =
    mode === 'auto'
      ? lastReadyResult
        ? Math.min(capQuality, lastReadyResult.quality)
        : capQuality
      : effectiveManualQuality;

  const isQualityCappedBelowMax = capQuality < QUALITY_MAX - 1e-6;
  const effectiveZoomMax = isZoomDisabled ? 1 : maxZoom;
  const displayedZoom = Math.min(crop.zoom, effectiveZoomMax);
  const zoomProgressPct =
    effectiveZoomMax > 1
      ? Math.min(
          100,
          Math.max(0, ((displayedZoom - 1) / (effectiveZoomMax - 1)) * 100),
        )
      : 0;
  const qualitySpan = capQuality - QUALITY_SLIDER_MIN;
  const qualityProgressPct =
    qualitySpan > 0
      ? Math.min(
          100,
          Math.max(
            0,
            ((displayedSliderQuality - QUALITY_SLIDER_MIN) / qualitySpan) * 100,
          ),
        )
      : 0;

  const downscaledMegapixels = (
    (decoded.width * decoded.height) /
    1_000_000
  ).toFixed(1);

  const outputFilename = buildOutputFilename(
    file.name,
    lastReadyResult?.format ?? format,
  );

  const renderSizeDelta = (result: EncodeOutput) => {
    if (file.size <= 0) {
      return null;
    }
    const ratio = (result.blob.size - file.size) / file.size;
    const pct = Math.round(Math.abs(ratio) * 100);
    return ratio <= 0 ? `-${pct}%` : `+${pct}%`;
  };

  const renderStatusText = (result: EncodeOutput): string | null => {
    if (result.blob.size >= TARGET_MAX_BYTES) {
      return `Above 2 MB (${formatFileSize(result.blob.size)}).`;
    }
    if (result.wasResizedToFit) {
      return `Dimensions stepped down to ${result.width} × ${result.height} to stay under 2 MB.`;
    }
    if (result.fitsAtMaxQuality) {
      return 'Fits under 2 MB at max quality — nothing is lost.';
    }
    return null;
  };

  const statusText =
    encodeError === null && lastReadyResult && encodedDecoded === decoded
      ? renderStatusText(lastReadyResult)
      : null;

  return (
    <main className="crop-editor" aria-labelledby={headingId}>
      <div className="crop-editor__shell">
        <header className="crop-editor__topbar">
          <div className="crop-editor__topbar-actions">
            <button
              type="button"
              className="crop-editor__topbar-btn crop-editor__back"
              onClick={onStartOver}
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
              <span>Start over</span>
            </button>

            {onReplaceFile && (
              <>
                <button
                  type="button"
                  className="crop-editor__topbar-btn crop-editor__replace"
                  onClick={() => replaceInputRef.current?.click()}
                >
                  Replace photo
                </button>
                <input
                  ref={replaceInputRef}
                  type="file"
                  accept="image/*,.heic,.heif"
                  onChange={handleReplaceInputChange}
                  tabIndex={-1}
                  aria-hidden="true"
                  className="visually-hidden"
                />
              </>
            )}
          </div>

          <div className="crop-editor__file-meta">
            <h1
              id={headingId}
              ref={headingRef}
              tabIndex={-1}
              className="crop-editor__file-name"
            >
              {file.name}
            </h1>
            <span>
              {decoded.originalSize.width} × {decoded.originalSize.height}
            </span>
          </div>
        </header>

        {(transferNotice ||
          replaceFeedback?.kind === 'decoding' ||
          replaceFeedback?.kind === 'error') && (
          <div
            className="crop-editor__banner-stack"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {transferNotice && (
              <div className="crop-editor__banner">
                <span className="crop-editor__banner-text">
                  {transferNotice}
                </span>
                {onDismissTransferNotice && (
                  <button
                    type="button"
                    className="crop-editor__inline-btn crop-editor__inline-btn--muted"
                    onClick={onDismissTransferNotice}
                  >
                    Dismiss
                  </button>
                )}
              </div>
            )}

            {replaceFeedback?.kind === 'decoding' &&
              replaceFeedback.stage !== 'sniffing' && (
              <div className="crop-editor__banner crop-editor__banner--decoding">
                <div className="crop-editor__banner-row">
                  <span className="crop-editor__banner-text">
                    {replaceFeedback.stage === 'preparing' ? (
                      'Preparing HEIC support…'
                    ) : (
                      <>
                        Decoding <strong>{replaceFeedback.fileName}</strong>…
                      </>
                    )}
                  </span>
                  {onCancelReplace && (
                    <button
                      type="button"
                      className="crop-editor__inline-btn"
                      onClick={onCancelReplace}
                    >
                      Cancel
                    </button>
                  )}
                </div>
                <div
                  className="crop-editor__progress"
                  role="progressbar"
                  aria-label={
                    replaceFeedback.stage === 'preparing'
                      ? 'Preparing HEIC support'
                      : `Decoding ${replaceFeedback.fileName}`
                  }
                  aria-valuetext={
                    replaceFeedback.stage === 'preparing'
                      ? 'Preparing HEIC support'
                      : 'Decoding replacement photo'
                  }
                >
                  <div className="crop-editor__progress-bar" />
                </div>
              </div>
            )}

            {replaceFeedback?.kind === 'error' && (
              <div className="crop-editor__banner crop-editor__banner--error">
                <span className="crop-editor__banner-text">
                  {replaceFeedback.message}
                </span>
                <div className="crop-editor__banner-actions">
                  {onReplaceFile && (
                    <button
                      type="button"
                      className="crop-editor__inline-btn"
                      onClick={() => onReplaceFile(replaceFeedback.file)}
                    >
                      Retry
                    </button>
                  )}
                  {onCancelReplace && (
                    <button
                      type="button"
                      className="crop-editor__inline-btn crop-editor__inline-btn--muted"
                      onClick={onCancelReplace}
                    >
                      Dismiss
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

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
              onPointerUp={(e) => finishPointer(e, true)}
              onPointerCancel={(e) => finishPointer(e, true)}
              onLostPointerCapture={(e) => finishPointer(e, false)}
              onKeyDown={handleFrameKeyDown}
            >
              <canvas ref={canvasRef} className="crop-editor__canvas" />
              <div className="crop-editor__guides" aria-hidden="true">
                <span className="crop-editor__guide-v crop-editor__guide-v--1" />
                <span className="crop-editor__guide-v crop-editor__guide-v--2" />
                <span className="crop-editor__guide-h crop-editor__guide-h--1" />
                <span className="crop-editor__guide-h crop-editor__guide-h--2" />
              </div>
              <div className="crop-editor__corners" aria-hidden="true">
                <span className="crop-editor__corner crop-editor__corner--tl" />
                <span className="crop-editor__corner crop-editor__corner--tr" />
                <span className="crop-editor__corner crop-editor__corner--bl" />
                <span className="crop-editor__corner crop-editor__corner--br" />
              </div>
            </div>

            <div className="crop-editor__frame-controls">
              <label
                htmlFor={zoomSliderId}
                className="crop-editor__zoom-label"
              >
                Zoom
              </label>
              <div
                className={`crop-editor__slider-wrap crop-editor__slider-wrap--zoom${isZoomDisabled ? ' crop-editor__slider-wrap--disabled' : ''}`}
              >
                <div className="crop-editor__slider-track" aria-hidden="true">
                  <div
                    className="crop-editor__slider-fill"
                    style={{ width: `${zoomProgressPct}%` }}
                  />
                </div>
                <input
                  id={zoomSliderId}
                  type="range"
                  className="crop-editor__slider"
                  min={1}
                  max={effectiveZoomMax}
                  step={maxZoom < 1.2 ? 0.01 : 0.05}
                  value={displayedZoom}
                  disabled={isZoomDisabled}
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
                        maxZoom,
                      ),
                    );
                  }}
                />
              </div>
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

            {(decoded.wasDownscaled || isLowRes || isZoomDisabled) && (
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
                {isZoomDisabled && (
                  <p className="crop-editor__notice">
                    Zoom disabled — photo is already at native resolution.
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
              <div className="crop-editor__quality-header">
                <label
                  htmlFor={qualitySliderId}
                  className="crop-editor__section-label"
                >
                  Smaller to Sharper
                </label>
                <span
                  className="crop-editor__quality-readout"
                  data-testid="quality-readout"
                >
                  Quality {Math.round(displayedSliderQuality * 100)}%
                </span>
              </div>

              <div
                className={`crop-editor__slider-wrap${capQuality <= QUALITY_SLIDER_MIN ? ' crop-editor__slider-wrap--disabled' : ''}`}
              >
                <div className="crop-editor__slider-track" aria-hidden="true">
                  <div
                    className="crop-editor__slider-fill"
                    style={{ width: `${qualityProgressPct}%` }}
                  />
                </div>
                <input
                  id={qualitySliderId}
                  type="range"
                  className="crop-editor__slider"
                  min={QUALITY_SLIDER_MIN}
                  max={capQuality}
                  step={0.01}
                  value={displayedSliderQuality}
                  disabled={capQuality <= QUALITY_SLIDER_MIN}
                  aria-label="Smaller to Sharper"
                  aria-describedby={
                    isQualityCappedBelowMax ? qualityNoteId : undefined
                  }
                  aria-valuetext={`${Math.round(displayedSliderQuality * 100)} percent quality`}
                  onChange={(e) => {
                    const nextQ = Math.min(
                      capQuality,
                      Math.max(QUALITY_SLIDER_MIN, Number(e.target.value)),
                    );
                    setMode('manual');
                    setManualQuality(nextQ);
                  }}
                />
              </div>

              <div className="crop-editor__quality-ends" aria-hidden="true">
                <span>Smaller</span>
                <span>Sharper</span>
              </div>

              {isQualityCappedBelowMax && (
                <p id={qualityNoteId} className="crop-editor__quality-cap-note">
                  Highest quality that stays under 2 MB.
                </p>
              )}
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
                {encodeError !== null ? (
                  <>
                    <span
                      className="crop-editor__stat-value"
                      data-testid="after-size"
                    >
                      Unavailable
                    </span>
                    <span className="crop-editor__stat-sub">Encode failed</span>
                  </>
                ) : isCurrentReady && lastReadyResult ? (
                  <>
                    <span
                      className="crop-editor__stat-value"
                      data-testid="after-size"
                    >
                      {formatFileSize(lastReadyResult.blob.size)}
                    </span>
                    <span className="crop-editor__stat-sub">
                      {lastReadyResult.width} × {lastReadyResult.height}
                      {renderSizeDelta(lastReadyResult)
                        ? ` (${renderSizeDelta(lastReadyResult)})`
                        : ''}
                    </span>
                  </>
                ) : lastReadyResult && encodedDecoded === decoded ? (
                  <>
                    <span
                      className="crop-editor__stat-value crop-editor__stat-value--dimmed"
                      data-testid="after-size"
                    >
                      {formatFileSize(lastReadyResult.blob.size)}
                    </span>
                    <span
                      className="crop-editor__stat-sub crop-editor__stat-updating"
                      data-testid="after-status"
                    >
                      Updating
                    </span>
                  </>
                ) : (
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
                )}
              </div>
            </div>

            {statusText !== null && lastReadyResult && (
              <div className="crop-editor__status-line">
                <span>{statusText}</span>
                {lastReadyResult.blob.size >= TARGET_MAX_BYTES && (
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

            {encodeError !== null && (
              <div
                className="crop-editor__status-line crop-editor__status-line--error"
                role="alert"
              >
                <span>{encodeError}</span>
                <button
                  type="button"
                  className="crop-editor__inline-btn"
                  onClick={handleRetryEncode}
                >
                  Retry
                </button>
              </div>
            )}

            {isCurrentReady && downloadUrl && lastReadyResult ? (
              <a
                className="crop-editor__download"
                href={downloadUrl}
                download={outputFilename}
                tabIndex={0}
              >
                Download {formatLabelForMime(lastReadyResult.format)} (
                {formatFileSize(lastReadyResult.blob.size)})
              </a>
            ) : (
              <button
                type="button"
                className="crop-editor__download"
                disabled
              >
                {encodeError !== null
                  ? 'Download unavailable'
                  : lastReadyResult && encodedDecoded === decoded
                    ? 'Updating…'
                    : 'Calculating…'}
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
