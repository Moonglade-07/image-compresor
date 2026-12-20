import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from 'react';
import {
  describeTransfer,
  isPasteHandled,
  markDropHandled,
  markPasteHandled,
} from '../lib/dropFiles';
import { prefetchHeicDecoder } from '../lib/heic';
import './PhotoDropzone.css';

interface PhotoDropzoneProps {
  onFileSelect: (file: File, notice?: string | null) => void;
  onTransferMessage?: (message: string) => void;
  describedById?: string;
  disabled?: boolean;
}

export function PhotoDropzone({
  onFileSelect,
  onTransferMessage,
  describedById,
  disabled = false,
}: PhotoDropzoneProps) {
  const dropzoneRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const onFileSelectRef = useRef(onFileSelect);
  const onTransferMessageRef = useRef(onTransferMessage);
  const [isDragging, setIsDragging] = useState(false);

  onFileSelectRef.current = onFileSelect;
  onTransferMessageRef.current = onTransferMessage;

  useEffect(() => {
    const handleWindowPaste = (event: globalThis.ClipboardEvent) => {
      if (disabled || isPasteHandled(event)) {
        return;
      }
      if (
        event.target instanceof Node &&
        dropzoneRef.current?.contains(event.target)
      ) {
        return;
      }
      const payload = describeTransfer(event.clipboardData, 'paste');
      if (payload.kind === 'file') {
        event.preventDefault();
        markPasteHandled(event);
        onFileSelectRef.current(payload.file, payload.notice);
      }
    };

    window.addEventListener('paste', handleWindowPaste);
    return () => window.removeEventListener('paste', handleWindowPaste);
  }, [disabled]);

  const openFilePicker = () => {
    if (!disabled) {
      inputRef.current?.click();
      prefetchHeicDecoder();
    }
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (files && files.length > 0) {
      const notice =
        files.length > 1
          ? 'Multiple files selected — using the first file.'
          : null;
      onFileSelect(files[0], notice);
    }
    event.target.value = '';
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (disabled) {
      return;
    }
    prefetchHeicDecoder();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (disabled) {
      return;
    }
    markDropHandled(event.nativeEvent);
    const payload = describeTransfer(event.dataTransfer, 'drop');
    if (payload.kind === 'file') {
      onFileSelect(payload.file, payload.notice);
    } else if (payload.kind === 'non-file-url') {
      onTransferMessage?.(payload.message);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (disabled || isPasteHandled(event.nativeEvent)) {
      return;
    }
    const payload = describeTransfer(event.clipboardData, 'paste');
    if (payload.kind === 'file') {
      event.preventDefault();
      markPasteHandled(event.nativeEvent);
      onFileSelect(payload.file, payload.notice);
    }
  };

  return (
    <div
      ref={dropzoneRef}
      className="dropzone"
      data-dragging={isDragging ? 'true' : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onPaste={handlePaste}
    >
      <div className="dropzone__motif-frame" aria-hidden="true" />
      <button
        type="button"
        className="dropzone__trigger"
        onClick={openFilePicker}
        disabled={disabled}
        aria-describedby={describedById}
      >
        <svg
          className="dropzone__icon"
          viewBox="0 0 40 40"
          fill="none"
          aria-hidden="true"
        >
          <rect
            x="11"
            y="6.5"
            width="18"
            height="27"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="1.25"
          />
          <circle cx="16.5" cy="14" r="1.75" fill="var(--color-accent)" />
          <path
            d="M12.5 28L17.5 22L21.5 26L24.5 22.5L27.5 28"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>

        <span className="dropzone__label">
          <span className="dropzone__cta">Choose a photo</span> or drop one here
        </span>
      </button>

      <input
        ref={inputRef}
        type="file"
        accept="image/*,.heic,.heif"
        onChange={handleInputChange}
        tabIndex={-1}
        aria-hidden="true"
        className="visually-hidden"
      />
    </div>
  );
}
