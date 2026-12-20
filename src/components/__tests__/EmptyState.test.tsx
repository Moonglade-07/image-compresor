import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as decodeModule from '../../lib/decode';
import { CorruptImageError, DecodeAbortedError } from '../../lib/decodeTypes';
import { EmptyState } from '../EmptyState';

function makeValidPngFile(name = 'portrait.png'): File {
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x06, 0x40, 0x00, 0x00, 0x04, 0xb0,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x02, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c,
    0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  return new File([pngBytes], name, { type: 'image/png' });
}

describe('EmptyState', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalCreateImageBitmap: typeof globalThis.createImageBitmap | undefined;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    originalCreateImageBitmap = globalThis.createImageBitmap;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    if (originalCreateImageBitmap) {
      globalThis.createImageBitmap = originalCreateImageBitmap;
    }
    vi.restoreAllMocks();
  });

  it('renders Prompt 1 copy, privacy line, and dropzone input accept attribute', async () => {
    await act(async () => {
      root.render(<EmptyState />);
    });

    expect(container.querySelector('h1')?.textContent).toBe(
      'Crop to 4×6. Keep it under 2 MB.',
    );
    expect(
      container.querySelector('.empty-state__description')?.textContent,
    ).toBe(
      'Drop in any photo, adjust the framing, and download it ready to use.',
    );
    expect(container.textContent).toContain('Choose a photo or drop one here');
    expect(container.textContent).toContain('JPEG, PNG, WebP, HEIC and more.');
    expect(container.textContent).toContain(
      'Your photo never leaves your device.',
    );
    expect(container.querySelector('.dropzone__motif-frame')).not.toBeNull();

    const input = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement | null;
    expect(input?.getAttribute('accept')).toBe('image/*,.heic,.heif');
    expect(input?.hasAttribute('capture')).toBe(false);
  });

  it('shows decoding filename + indeterminate progressbar in aria-live and supports Cancel', async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(decodeModule, 'decodeImage').mockImplementation((_file, opts) => {
      capturedSignal = opts?.signal;
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          reject(new DecodeAbortedError());
        });
      });
    });

    await act(async () => {
      root.render(<EmptyState />);
    });

    const dropzone = container.querySelector('.dropzone')!;
    const file = new File(['dummy'], 'sideways-10mb.heic');

    await act(async () => {
      const dropEvent = new Event('drop', {
        bubbles: true,
        cancelable: true,
      }) as DragEvent;
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [file], items: [] },
      });
      dropzone.dispatchEvent(dropEvent);
    });

    const liveRegion = container.querySelector('[aria-live="polite"]')!;
    expect(liveRegion.textContent).toContain('sideways-10mb.heic');
    expect(liveRegion.querySelector('[role="progressbar"]')).not.toBeNull();

    const cancelBtn = Array.from(liveRegion.querySelectorAll('button')).find(
      (b) => b.textContent === 'Cancel',
    )!;
    await act(async () => {
      cancelBtn.click();
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(liveRegion.textContent).toBe('');
  });

  it('aborts in-flight decode when replacing the file mid-decode', async () => {
    const signals: AbortSignal[] = [];
    const closeSpy = vi.fn();

    vi.spyOn(decodeModule, 'decodeImage')
      .mockImplementationOnce((_file, opts) => {
        if (opts?.signal) signals.push(opts.signal);
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () =>
            reject(new DecodeAbortedError()),
          );
        });
      })
      .mockImplementationOnce(async (_file, opts) => {
        if (opts?.signal) signals.push(opts.signal);
        return {
          bitmap: {
            width: 800,
            height: 600,
            close: closeSpy,
          } as unknown as ImageBitmap,
          width: 800,
          height: 600,
          wasDownscaled: false,
          originalSize: { width: 800, height: 600 },
        };
      });

    await act(async () => {
      root.render(<EmptyState />);
    });

    const dropzone = container.querySelector('.dropzone')!;
    const first = new File(['a'], 'first.heic');
    const second = makeValidPngFile('second.png');

    await act(async () => {
      const e1 = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(e1, 'dataTransfer', {
        value: { files: [first], items: [] },
      });
      dropzone.dispatchEvent(e1);
    });

    await act(async () => {
      const e2 = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(e2, 'dataTransfer', {
        value: { files: [second], items: [] },
      });
      dropzone.dispatchEvent(e2);
    });

    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    const liveRegion = container.querySelector('[aria-live="polite"]')!;
    expect(liveRegion.textContent).toContain('second.png');
    expect(liveRegion.textContent).toContain('800 × 600');
  });

  it('shows friendly error with Retry button and recovers when Retry succeeds', async () => {
    const closeSpy = vi.fn();
    vi.spyOn(decodeModule, 'decodeImage')
      .mockRejectedValueOnce(
        new CorruptImageError('Temporary worker error. Try again.'),
      )
      .mockResolvedValueOnce({
        bitmap: {
          width: 1200,
          height: 900,
          close: closeSpy,
        } as unknown as ImageBitmap,
        width: 1200,
        height: 900,
        wasDownscaled: false,
        originalSize: { width: 1200, height: 900 },
      });

    await act(async () => {
      root.render(<EmptyState />);
    });

    const dropzone = container.querySelector('.dropzone')!;
    const file = makeValidPngFile('retry.png');

    await act(async () => {
      const pasteEvent = new Event('paste', {
        bubbles: true,
        cancelable: true,
      }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: { files: [file], items: [] },
      });
      dropzone.dispatchEvent(pasteEvent);
    });

    const liveRegion = container.querySelector('[aria-live="polite"]')!;
    expect(liveRegion.textContent).toContain('Temporary worker error');

    const retryBtn = Array.from(liveRegion.querySelectorAll('button')).find(
      (b) => b.textContent === 'Retry',
    )!;
    await act(async () => {
      retryBtn.click();
    });

    expect(liveRegion.textContent).toContain('retry.png');
    expect(liveRegion.textContent).toContain('1200 × 900');

    const clearBtn = Array.from(liveRegion.querySelectorAll('button')).find(
      (b) => b.textContent === 'Clear',
    )!;
    await act(async () => {
      clearBtn.click();
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(liveRegion.textContent).toBe('');
  });

  it('uses the first file with a clear notice on multi-file drop and guides users on web URL drops', async () => {
    const decodeSpy = vi
      .spyOn(decodeModule, 'decodeImage')
      .mockResolvedValue({
        bitmap: {
          width: 900,
          height: 600,
          close: vi.fn(),
        } as unknown as ImageBitmap,
        width: 900,
        height: 600,
        wasDownscaled: false,
        originalSize: { width: 900, height: 600 },
      });

    await act(async () => {
      root.render(<EmptyState />);
    });

    const dropzone = container.querySelector('.dropzone')!;
    const first = makeValidPngFile('first.png');
    const second = makeValidPngFile('second.png');

    await act(async () => {
      const multiDrop = new Event('drop', {
        bubbles: true,
        cancelable: true,
      }) as DragEvent;
      Object.defineProperty(multiDrop, 'dataTransfer', {
        value: { files: [first, second], items: [] },
      });
      dropzone.dispatchEvent(multiDrop);
    });

    expect(decodeSpy).toHaveBeenCalledTimes(1);
    expect(decodeSpy.mock.calls[0][0]).toBe(first);
    expect(container.textContent).toContain(
      'Multiple files dropped — using the first file.',
    );

    // Dropping a browser-tab image URL without a File shows a save-first message
    await act(async () => {
      const urlDrop = new Event('drop', {
        bubbles: true,
        cancelable: true,
      }) as DragEvent;
      Object.defineProperty(urlDrop, 'dataTransfer', {
        value: {
          files: [],
          items: [],
          types: ['text/uri-list'],
          getData: (t: string) =>
            t === 'text/uri-list' ? 'https://example.com/photo.jpg' : '',
        },
      });
      dropzone.dispatchEvent(urlDrop);
    });

    expect(decodeSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Save the image to your device first');
  });

  it('announces "Preparing HEIC support" and switches to "Decoding <file>" when stages update', async () => {
    let emitStage: ((stage: 'preparing' | 'decoding') => void) | undefined;
    let resolveDecode!: (value: decodeModule.DecodedImage) => void;

    vi.spyOn(decodeModule, 'decodeImage').mockImplementation((_file, opts) => {
      emitStage = opts?.onStage;
      emitStage?.('preparing');
      return new Promise((resolve) => {
        resolveDecode = resolve;
      });
    });

    await act(async () => {
      root.render(<EmptyState />);
    });

    const dropzone = container.querySelector('.dropzone')!;
    const heicFile = new File(['dummy'], 'sideways-10mb.heic');

    await act(async () => {
      const dropEvent = new Event('drop', {
        bubbles: true,
        cancelable: true,
      }) as DragEvent;
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [heicFile], items: [] },
      });
      dropzone.dispatchEvent(dropEvent);
    });

    const liveRegion = container.querySelector('[aria-live="polite"]')!;
    expect(liveRegion.textContent).toContain('Preparing HEIC support…');
    expect(
      liveRegion.querySelector('[role="progressbar"]')?.getAttribute('aria-label'),
    ).toBe('Preparing HEIC support');

    await act(async () => {
      emitStage?.('decoding');
    });

    expect(liveRegion.textContent).toContain('Decoding sideways-10mb.heic…');
    expect(
      liveRegion.querySelector('[role="progressbar"]')?.getAttribute('aria-label'),
    ).toBe('Decoding sideways-10mb.heic');

    await act(async () => {
      resolveDecode({
        bitmap: { width: 300, height: 400, close: vi.fn() } as unknown as ImageBitmap,
        width: 300,
        height: 400,
        wasDownscaled: false,
        originalSize: { width: 300, height: 400 },
      });
    });

    expect(liveRegion.textContent).toContain('300 × 400');
  });

  it('loads /sample.jpg only on clicking "Try with a sample photo" and decodes it', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        }),
      );

    const decodeSpy = vi
      .spyOn(decodeModule, 'decodeImage')
      .mockResolvedValue({
        bitmap: { width: 1800, height: 1200, close: vi.fn() } as unknown as ImageBitmap,
        width: 1800,
        height: 1200,
        wasDownscaled: false,
        originalSize: { width: 1800, height: 1200 },
      });

    await act(async () => {
      root.render(<EmptyState />);
    });

    expect(fetchSpy).not.toHaveBeenCalled();

    const sampleBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Try with a sample photo',
    ) as HTMLButtonElement | undefined;
    expect(sampleBtn).toBeDefined();
    expect(sampleBtn?.type).toBe('button');

    await act(async () => {
      sampleBtn!.click();
    });

    expect(fetchSpy).toHaveBeenCalledWith('/sample.jpg');
    expect(decodeSpy).toHaveBeenCalledTimes(1);
    const passedFile = decodeSpy.mock.calls[0][0];
    expect(passedFile).toBeInstanceOf(File);
    expect((passedFile as File).name).toBe('sample.jpg');
    expect(passedFile.type).toBe('image/jpeg');
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain(
      '1800 × 1200',
    );
  });
});
