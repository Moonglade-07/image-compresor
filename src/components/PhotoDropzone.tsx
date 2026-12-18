import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from 'react';
import { prefetchHeicDecoder } from '../lib/heic';
import './PhotoDropzone.css';

interface PhotoDropzoneProps {
  onFileSelect: (file: File) => void;
  describedById?: string;
  disabled?: boolean;
}

function getFileFromDataTransfer(dataTransfer: DataTransfer | null): File | null {
  if (!dataTransfer) {
    return null;
  }
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return dataTransfer.files[0];
  }
  if (dataTransfer.items) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          return file;
        }
      }
    }
  }
  return null;
}

export function PhotoDropzone({
  onFileSelect,
  describedById,
  disabled = false,
}: PhotoDropzoneProps) {
  const dropzoneRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const onFileSelectRef = useRef(onFileSelect);
  const [isDragging, setIsDragging] = useState(false);

  onFileSelectRef.current = onFileSelect;

  useEffect(() => {
    const handleWindowPaste = (event: globalThis.ClipboardEvent) => {
      if (disabled) {
        return;
      }
      if (
        event.target instanceof Node &&
        dropzoneRef.current?.contains(event.target)
      ) {
        return;
      }
      const file = getFileFromDataTransfer(event.clipboardData);
      if (file) {
        event.preventDefault();
        onFileSelectRef.current(file);
      }
    };

    window.addEventListener('paste', handleWindowPaste);
    return () => window.removeEventListener('paste', handleWindowPaste);
  }, [disabled]);

  const openFilePicker = () => {
    if (!disabled) {
      prefetchHeicDecoder();
      inputRef.current?.click();
    }
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      onFileSelect(file);
    }
    event.target.value = '';
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (disabled) {
      return;
    }
    prefetchHeicDecoder();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (disabled) {
      return;
    }
    const file = getFileFromDataTransfer(event.dataTransfer);
    if (file) {
      onFileSelect(file);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (disabled) {
      return;
    }
    const file = getFileFromDataTransfer(event.clipboardData);
    if (file) {
      event.preventDefault();
      onFileSelect(file);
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
            x="5.5"
            y="8.5"
            width="29"
            height="23"
            rx="2.5"
            stroke="currentColor"
            strokeWidth="1.25"
          />
          <circle cx="13.5" cy="16" r="2" fill="var(--color-accent)" />
          <path
            d="M7.5 27.5L15.5 20L21.5 25.5L26 21.5L32.5 27.5"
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
