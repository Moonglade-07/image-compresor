import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import * as decodeModule from '../../lib/decode';
import { DecodeAbortedError, type DecodedImage } from '../../lib/decodeTypes';
import * as encodeModule from '../../lib/encode';
import * as CropEditorModule from '../CropEditor';

describe('App integration & polish', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    vi.spyOn(encodeModule, 'detectSupportedOutputFormats').mockResolvedValue([
      'image/jpeg',
    ]);
    vi.spyOn(encodeModule.EncodeSession.prototype, 'setSource').mockResolvedValue();
    vi.spyOn(
      encodeModule.EncodeSession.prototype,
      'cancelActiveJob',
    ).mockImplementation(() => undefined);
    vi.spyOn(encodeModule.EncodeSession.prototype, 'dispose').mockImplementation(
      () => undefined,
    );
    vi.spyOn(encodeModule.EncodeSession.prototype, 'encode').mockResolvedValue({
      blob: new Blob([new Uint8Array(250_000)], { type: 'image/jpeg' }),
      format: 'image/jpeg',
      width: 600,
      height: 900,
      quality: 1,
      twoMbQuality: 1,
      maxAllowedQuality: 1,
      fitsAtMaxQuality: true,
      wasResizedToFit: false,
    });

    URL.createObjectURL = vi.fn(() => 'blob:app-test');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('handles page-wide drag overlay, window drop/paste replacement, bitmap disposal, and Start over abort', async () => {
    vi.useFakeTimers();

    const firstClose = vi.fn();
    const secondClose = vi.fn();
    let thirdSignal: AbortSignal | undefined;

    const firstDecoded: DecodedImage = {
      bitmap: { width: 600, height: 900, close: firstClose } as unknown as ImageBitmap,
      width: 600,
      height: 900,
      wasDownscaled: false,
      originalSize: { width: 600, height: 900 },
    };
    const secondDecoded: DecodedImage = {
      bitmap: { width: 800, height: 1200, close: secondClose } as unknown as ImageBitmap,
      width: 800,
      height: 1200,
      wasDownscaled: false,
      originalSize: { width: 800, height: 1200 },
    };

    const decodeSpy = vi
      .spyOn(decodeModule, 'decodeImage')
      .mockResolvedValueOnce(firstDecoded)
      .mockResolvedValueOnce(secondDecoded)
      .mockImplementationOnce((_file, opts) => {
        thirdSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new DecodeAbortedError());
          });
        });
      });

    await act(async () => {
      root.render(<App />);
    });

    // Plain text drag should NOT activate the full-page drop overlay
    await act(async () => {
      const textDrag = new Event('dragenter', { bubbles: true, cancelable: true });
      Object.defineProperty(textDrag, 'dataTransfer', {
        value: { files: [], types: ['text/plain'] },
      });
      window.dispatchEvent(textDrag);
    });
    expect(container.querySelector('.app-drop-overlay')).toBeNull();

    // Dragging files shows full-page drop overlay; dropping on window opens CropEditor
    await act(async () => {
      const fileDrag = new Event('dragenter', { bubbles: true, cancelable: true });
      Object.defineProperty(fileDrag, 'dataTransfer', {
        value: { files: [], types: ['Files'] },
      });
      window.dispatchEvent(fileDrag);
    });
    expect(container.querySelector('.app-drop-overlay')?.textContent).toContain(
      'Drop photo to open',
    );

    const file1 = new File(['a'], 'first.jpg', { type: 'image/jpeg' });
    await act(async () => {
      const dropEv = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(dropEv, 'dataTransfer', {
        value: { files: [file1], items: [], types: ['Files'] },
      });
      window.dispatchEvent(dropEv);
    });

    expect(container.querySelector('.app-drop-overlay')).toBeNull();
    expect(container.querySelector('h1')?.textContent).toBe('first.jpg');

    // Window paste in CropEditor replaces photo & closes previous ImageBitmap
    const file2 = new File(['b'], 'pasted.png', { type: 'image/png' });
    await act(async () => {
      const pasteEv = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEv, 'clipboardData', {
        value: { files: [file2], items: [] },
      });
      window.dispatchEvent(pasteEv);
    });

    expect(firstClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector('h1')?.textContent).toBe('pasted.png');

    // Dropping a web URL in CropEditor shows save-first guidance
    await act(async () => {
      const urlDrop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(urlDrop, 'dataTransfer', {
        value: {
          files: [],
          items: [],
          types: ['text/uri-list'],
          getData: (t: string) =>
            t === 'text/uri-list' ? 'https://example.com/pic.jpg' : '',
        },
      });
      window.dispatchEvent(urlDrop);
    });
    expect(container.textContent).toContain('Save the image to your device first');

    // Start replacing via window drop (slow HEIC), then click Start over mid-decode
    const file3 = new File(['c'], 'slow.heic', { type: 'image/heic' });
    await act(async () => {
      const replaceDrop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(replaceDrop, 'dataTransfer', {
        value: { files: [file3], items: [], types: ['Files'] },
      });
      window.dispatchEvent(replaceDrop);
    });

    expect(decodeSpy).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('Decoding slow.heic');

    const startOverBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Start over'),
    )!;
    await act(async () => {
      startOverBtn.click();
    });

    expect(thirdSignal?.aborted).toBe(true);
    expect(secondClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector('h1')?.textContent).toBe(
      'Crop to 4×6. Keep it under 2 MB.',
    );
  });

  it('catches unexpected render errors in ErrorBoundary and recovers on Start over', async () => {
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    vi.spyOn(decodeModule, 'decodeImage').mockResolvedValue({
      bitmap: { width: 600, height: 900, close: vi.fn() } as unknown as ImageBitmap,
      width: 600,
      height: 900,
      wasDownscaled: false,
      originalSize: { width: 600, height: 900 },
    });

    const cropSpy = vi.spyOn(CropEditorModule, 'CropEditor').mockImplementation(() => {
      throw new Error('Unexpected UI crash');
    });

    await act(async () => {
      root.render(<App />);
    });

    await act(async () => {
      const dropEv = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(dropEv, 'dataTransfer', {
        value: {
          files: [new File(['a'], 'crash.jpg', { type: 'image/jpeg' })],
          items: [],
          types: ['Files'],
        },
      });
      window.dispatchEvent(dropEv);
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Something went wrong',
    );

    cropSpy.mockRestore();
    const startOverBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Start over',
    )!;
    await act(async () => {
      startOverBtn.click();
    });

    expect(container.querySelector('h1')?.textContent).toBe(
      'Crop to 4×6. Keep it under 2 MB.',
    );
    consoleErr.mockRestore();
  });
});
