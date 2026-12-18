import { useCallback, useEffect, useRef, useState } from 'react';
import { CropEditor } from './components/CropEditor';
import { EmptyState } from './components/EmptyState';
import { ErrorBoundary } from './components/ErrorBoundary';
import type { DecodedImage } from './lib/decodeTypes';
import {
  describeTransfer,
  isDropHandled,
  isPasteHandled,
  isSupportedDragData,
  markDropHandled,
  markPasteHandled,
} from './lib/dropFiles';
import { prefetchHeicDecoder } from './lib/heic';
import { useImageDecoder } from './lib/useImageDecoder';
import './App.css';

interface ActivePhoto {
  file: File;
  decoded: DecodedImage;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  if (target instanceof HTMLTextAreaElement) {
    return true;
  }
  if (target instanceof HTMLInputElement) {
    const nonTextTypes = new Set([
      'range',
      'checkbox',
      'radio',
      'button',
      'submit',
      'reset',
      'file',
      'color',
    ]);
    return !nonTextTypes.has(target.type);
  }
  return false;
}

function AppShell() {
  const [activePhoto, setActivePhoto] = useState<ActivePhoto | null>(null);
  const [transferNotice, setTransferNotice] = useState<string | null>(null);
  const [isWindowDragging, setIsWindowDragging] = useState(false);

  const windowDragDepthRef = useRef(0);
  const activePhotoRef = useRef<ActivePhoto | null>(null);
  activePhotoRef.current = activePhoto;

  const handleDecoded = useCallback((file: File, decoded: DecodedImage) => {
    setActivePhoto((prev) => {
      if (prev && prev.decoded.bitmap !== decoded.bitmap) {
        prev.decoded.bitmap.close?.();
      }
      return { file, decoded };
    });
  }, []);

  const { feedback, decodeFile, cancelOrClear } = useImageDecoder(handleDecoded);

  const handleSelectFile = useCallback(
    (file: File, notice?: string | null) => {
      setTransferNotice(notice ?? null);
      void decodeFile(file);
    },
    [decodeFile],
  );

  const handleStartOver = useCallback(() => {
    cancelOrClear();
    setTransferNotice(null);
    setActivePhoto((prev) => {
      prev?.decoded.bitmap.close?.();
      return null;
    });
  }, [cancelOrClear]);

  const handleCancelDecode = useCallback(() => {
    cancelOrClear();
  }, [cancelOrClear]);

  // Dispose any active bitmap on full App unmount
  useEffect(() => {
    return () => {
      activePhotoRef.current?.decoded.bitmap.close?.();
      activePhotoRef.current = null;
    };
  }, []);

  // Page-wide drag-and-drop & paste across both EmptyState and CropEditor
  useEffect(() => {
    const resetDragState = () => {
      windowDragDepthRef.current = 0;
      setIsWindowDragging(false);
    };

    const handleDragEnter = (event: DragEvent) => {
      if (!isSupportedDragData(event.dataTransfer)) {
        return;
      }
      event.preventDefault();
      prefetchHeicDecoder();
      windowDragDepthRef.current += 1;
      setIsWindowDragging(true);
    };

    const handleDragOver = (event: DragEvent) => {
      if (!isSupportedDragData(event.dataTransfer)) {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    };

    const handleDragLeave = (event: DragEvent) => {
      if (windowDragDepthRef.current === 0 && event.relatedTarget !== null) {
        return;
      }
      windowDragDepthRef.current = Math.max(0, windowDragDepthRef.current - 1);
      if (windowDragDepthRef.current === 0 || event.relatedTarget === null) {
        resetDragState();
      }
    };

    const handleDrop = (event: DragEvent) => {
      resetDragState();
      if (isDropHandled(event)) {
        return;
      }
      const payload = describeTransfer(event.dataTransfer, 'drop');
      if (payload.kind === 'empty') {
        return;
      }
      event.preventDefault();
      markDropHandled(event);
      if (payload.kind === 'file') {
        handleSelectFile(payload.file, payload.notice);
      } else {
        setTransferNotice(payload.message);
      }
    };

    const handlePaste = (event: ClipboardEvent) => {
      if (isPasteHandled(event) || isEditableTarget(event.target)) {
        return;
      }
      const payload = describeTransfer(event.clipboardData, 'paste');
      if (payload.kind === 'file') {
        event.preventDefault();
        markPasteHandled(event);
        handleSelectFile(payload.file, payload.notice);
      }
    };

    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('drop', handleDrop);
    window.addEventListener('dragend', resetDragState);
    window.addEventListener('blur', resetDragState);
    window.addEventListener('paste', handlePaste);

    return () => {
      window.removeEventListener('dragenter', handleDragEnter);
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('drop', handleDrop);
      window.removeEventListener('dragend', resetDragState);
      window.removeEventListener('blur', resetDragState);
      window.removeEventListener('paste', handlePaste);
    };
  }, [handleSelectFile]);

  return (
    <>
      {activePhoto ? (
        <CropEditor
          file={activePhoto.file}
          decoded={activePhoto.decoded}
          onStartOver={handleStartOver}
          onReplaceFile={handleSelectFile}
          replaceFeedback={feedback}
          onCancelReplace={handleCancelDecode}
          transferNotice={transferNotice}
          onDismissTransferNotice={() => setTransferNotice(null)}
        />
      ) : (
        <EmptyState
          feedback={feedback}
          onSelectFile={handleSelectFile}
          onCancelDecode={handleCancelDecode}
          transferNotice={transferNotice}
          onTransferMessage={setTransferNotice}
        />
      )}

      {isWindowDragging && (
        <div className="app-drop-overlay" aria-hidden="true">
          <div className="app-drop-overlay__frame">
            <p className="app-drop-overlay__title">
              {activePhoto ? 'Drop photo to replace' : 'Drop photo to open'}
            </p>
            <p className="app-drop-overlay__hint">
              Your photo stays on your device.
            </p>
          </div>
        </div>
      )}
    </>
  );
}

export function App() {
  const [boundaryKey, setBoundaryKey] = useState(0);

  return (
    <ErrorBoundary onReset={() => setBoundaryKey((k) => k + 1)}>
      <AppShell key={boundaryKey} />
    </ErrorBoundary>
  );
}

export default App;
