import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmptyState } from '../EmptyState';

describe('EmptyState', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalCreateImageBitmap: typeof globalThis.createImageBitmap | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
    expect(container.textContent).toContain(
      'Your photo never leaves your device.',
    );

    const input = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input?.getAttribute('accept')).toBe('image/*,.heic,.heif');
  });

  it('accepts any file via paste/drop/picker and surfaces decode errors in aria-live', async () => {
    await act(async () => {
      root.render(<EmptyState />);
    });

    const dropzone = container.querySelector('.dropzone')!;
    const badFile = new File(['plain text'], 'notes.txt', {
      type: 'text/plain',
    });

    await act(async () => {
      const pasteEvent = new Event('paste', {
        bubbles: true,
        cancelable: true,
      }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: { files: [badFile], items: [] },
      });
      dropzone.dispatchEvent(pasteEvent);
    });

    const liveRegion = container.querySelector('[aria-live="polite"]')!;
    expect(liveRegion.textContent).toMatch(/doesn't look like an image/i);
  });

  it('shows file name and dimensions placeholder after decoding and closes bitmap on Clear', async () => {
    const closeSpy = vi.fn();
    globalThis.createImageBitmap = vi.fn(async () => {
      return {
        width: 1600,
        height: 1200,
        close: closeSpy,
      } as unknown as ImageBitmap;
    }) as unknown as typeof globalThis.createImageBitmap;

    await act(async () => {
      root.render(<EmptyState />);
    });

    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x06, 0x40, 0x00, 0x00, 0x04, 0xb0,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x02, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c,
      0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const validFile = new File([pngBytes], 'portrait.png', {
      type: 'image/png',
    });

    const dropzone = container.querySelector('.dropzone')!;
    await act(async () => {
      const dropEvent = new Event('drop', {
        bubbles: true,
        cancelable: true,
      }) as DragEvent;
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [validFile], items: [] },
      });
      dropzone.dispatchEvent(dropEvent);
    });

    const liveRegion = container.querySelector('[aria-live="polite"]')!;
    expect(liveRegion.textContent).toContain('portrait.png');
    expect(liveRegion.textContent).toContain('1600 × 1200');

    const clearBtn = liveRegion.querySelector('button')!;
    await act(async () => {
      clearBtn.click();
    });

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(liveRegion.textContent).toBe('');
  });
});
