import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecodedImage } from '../../lib/decodeTypes';
import * as encodeModule from '../../lib/encode';
import { CropEditor } from '../CropEditor';

describe('CropEditor', () => {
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
      'image/webp',
    ]);
    vi.spyOn(encodeModule.EncodeSession.prototype, 'setSource').mockResolvedValue();
    vi.spyOn(encodeModule.EncodeSession.prototype, 'cancelActiveJob').mockImplementation(
      () => undefined,
    );
    vi.spyOn(encodeModule.EncodeSession.prototype, 'dispose').mockImplementation(
      () => undefined,
    );

    URL.createObjectURL = vi.fn(() => 'blob:mock-export');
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

  it('shows downscale & low-res notices, calculating state, Smaller to Sharper slider, and nothing-lost message', async () => {
    vi.useFakeTimers();

    vi.spyOn(encodeModule.EncodeSession.prototype, 'encode').mockResolvedValue({
      blob: new Blob([new Uint8Array(450_000)], { type: 'image/jpeg' }),
      format: 'image/jpeg',
      width: 600,
      height: 900,
      quality: 1,
      twoMbQuality: 1,
      fitsAtMaxQuality: true,
      wasResizedToFit: false,
    });

    const file = new File([new Uint8Array(500_000)], 'tiny-large-flag.jpg', {
      type: 'image/jpeg',
    });
    const decoded: DecodedImage = {
      bitmap: { width: 600, height: 900, close: vi.fn() } as unknown as ImageBitmap,
      width: 600,
      height: 900,
      wasDownscaled: true,
      originalSize: { width: 6000, height: 9000 },
    };

    await act(async () => {
      root.render(
        <CropEditor
          file={file}
          decoded={decoded}
          onChooseAnother={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('Large photo, reduced to 0.5 MP.');
    expect(container.textContent).toContain('Low resolution');
    expect(container.querySelector('[data-testid="after-size"]')?.textContent).toBe(
      'Calculating…',
    );
    expect(container.textContent).toContain('2 MB');
    expect(container.textContent).toContain('Smaller');
    expect(container.textContent).toContain('Sharper');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(container.textContent).toContain(
      'Fits under 2 MB at max quality — nothing is lost.',
    );
    expect(container.querySelector('[data-testid="after-size"]')?.textContent).toBe(
      '439 KB',
    );
  });

  it('supports keyboard panning with Shift modifier and Reset back to centered cover-fit', async () => {
    vi.useFakeTimers();

    vi.spyOn(encodeModule.EncodeSession.prototype, 'encode').mockResolvedValue({
      blob: new Blob([new Uint8Array(300_000)], { type: 'image/jpeg' }),
      format: 'image/jpeg',
      width: 2000,
      height: 3000,
      quality: 1,
      twoMbQuality: 1,
      fitsAtMaxQuality: true,
      wasResizedToFit: false,
    });

    const file = new File([new Uint8Array(500_000)], 'landscape.jpg');
    const decoded: DecodedImage = {
      bitmap: { width: 4500, height: 3000, close: vi.fn() } as unknown as ImageBitmap,
      width: 4500,
      height: 3000,
      wasDownscaled: false,
      originalSize: { width: 4500, height: 3000 },
    };

    await act(async () => {
      root.render(
        <CropEditor
          file={file}
          decoded={decoded}
          onChooseAnother={vi.fn()}
        />,
      );
    });

    const resetBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Reset',
    )!;
    expect(resetBtn.disabled).toBe(true);

    const frame = container.querySelector('.crop-editor__frame')!;
    await act(async () => {
      frame.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(resetBtn.disabled).toBe(false);

    await act(async () => {
      resetBtn.click();
    });

    expect(resetBtn.disabled).toBe(true);
  });
});
