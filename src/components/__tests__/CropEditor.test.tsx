import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecodedImage } from '../../lib/decodeTypes';
import * as encodeModule from '../../lib/encode';
import type { EncodeOutput, EncodeParams } from '../../lib/encodeCore';
import { CropEditor, ENCODE_PAUSE_MS } from '../CropEditor';

function makePointerEvent(
  type: string,
  opts: { pointerId?: number; clientX?: number; clientY?: number } = {},
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    pointerId: opts.pointerId ?? 1,
    clientX: opts.clientX ?? 0,
    clientY: opts.clientY ?? 0,
  });
  return event;
}

describe('CropEditor', () => {
  let container: HTMLDivElement;
  let root: Root;
  let urlSeq: number;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    urlSeq = 0;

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

    URL.createObjectURL = vi.fn(() => `blob:mock-export-${++urlSeq}`);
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

  it('focuses heading on load, announces dimensions, shows notices, and renders nothing-lost message', async () => {
    vi.useFakeTimers();

    vi.spyOn(encodeModule.EncodeSession.prototype, 'encode').mockResolvedValue({
      blob: new Blob([new Uint8Array(450_000)], { type: 'image/jpeg' }),
      format: 'image/jpeg',
      width: 600,
      height: 900,
      quality: 1,
      twoMbQuality: 1,
      maxAllowedQuality: 1,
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
          onStartOver={vi.fn()}
        />,
      );
    });

    const heading = container.querySelector('h1');
    expect(heading?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(heading);

    const liveStatus = container.querySelector('.visually-hidden[aria-live="polite"]');
    expect(liveStatus?.textContent).toBe('Photo loaded, 6000 by 9000.');

    expect(container.textContent).toContain('Large photo, reduced to 0.5 MP.');
    expect(container.textContent).toContain('Low resolution');
    expect(container.querySelector('[data-testid="after-size"]')?.textContent).toBe(
      'Calculating…',
    );
    expect(container.querySelector('a.crop-editor__download')).toBeNull();
    expect(
      (container.querySelector('button.crop-editor__download') as HTMLButtonElement)
        ?.disabled,
    ).toBe(true);
    expect(container.querySelector('[data-testid="quality-readout"]')?.textContent).toBe(
      'Quality 100%',
    );
    expect(container.textContent).not.toContain('Highest quality that stays under 2 MB.');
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
    const downloadLink = container.querySelector(
      'a.crop-editor__download',
    ) as HTMLAnchorElement | null;
    expect(downloadLink).not.toBeNull();
    expect(downloadLink?.getAttribute('download')).toBe('tiny-large-flag-4x6.jpg');
    expect(downloadLink?.getAttribute('href')).toBe('blob:mock-export-1');
  });

  it('caps quality slider at twoMbQuality, passes fitDimensions in manual mode, and revokes old object URLs', async () => {
    vi.useFakeTimers();

    const encodeSpy = vi
      .spyOn(encodeModule.EncodeSession.prototype, 'encode')
      .mockImplementation(async (params: EncodeParams): Promise<EncodeOutput> => {
        if (params.mode === 'auto') {
          return {
            blob: new Blob([new Uint8Array(1_850_000)], { type: 'image/jpeg' }),
            format: params.format,
            width: 2400,
            height: 3600,
            quality: 0.68,
            twoMbQuality: 0.68,
            maxAllowedQuality: 0.68,
            fitsAtMaxQuality: false,
            wasResizedToFit: true,
          };
        }
        return {
          blob: new Blob([new Uint8Array(920_000)], { type: 'image/jpeg' }),
          format: params.format,
          width: params.fitDimensions?.width ?? 2400,
          height: params.fitDimensions?.height ?? 3600,
          quality: params.quality,
          twoMbQuality: 0.68,
          maxAllowedQuality: 0.68,
          fitsAtMaxQuality: false,
          wasResizedToFit: true,
        };
      });

    const file = new File([new Uint8Array(4_000_000)], 'noisy.jpg');
    const decoded: DecodedImage = {
      bitmap: { width: 3000, height: 4500, close: vi.fn() } as unknown as ImageBitmap,
      width: 3000,
      height: 4500,
      wasDownscaled: false,
      originalSize: { width: 3000, height: 4500 },
    };

    await act(async () => {
      root.render(
        <CropEditor file={file} decoded={decoded} onStartOver={vi.fn()} />,
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    const qualitySlider = container.querySelector(
      'input[aria-label="Smaller to Sharper"]',
    ) as HTMLInputElement;
    expect(qualitySlider.max).toBe('0.68');
    expect(qualitySlider.value).toBe('0.68');
    expect(container.querySelector('[data-testid="quality-readout"]')?.textContent).toBe(
      'Quality 68%',
    );
    expect(container.textContent).toContain('Highest quality that stays under 2 MB.');
    expect(container.textContent).not.toContain('2 MB cap');
    expect(container.textContent).not.toContain('Sharper (68% max)');

    // Move slider down to 0.50: immediately stale, disabled download, dimmed previous size + "Updating"
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(qualitySlider, '0.5');
      qualitySlider.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="quality-readout"]')?.textContent).toBe(
      'Quality 50%',
    );

    expect(container.querySelector('a.crop-editor__download')).toBeNull();
    expect(
      (container.querySelector('button.crop-editor__download') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      container
        .querySelector('[data-testid="after-size"]')
        ?.classList.contains('crop-editor__stat-value--dimmed'),
    ).toBe(true);
    expect(container.querySelector('[data-testid="after-status"]')?.textContent).toBe(
      'Updating',
    );
    expect(encodeSpy).toHaveBeenCalledTimes(1);

    // Before 250ms debounce finishes, still hasn't fired
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ENCODE_PAUSE_MS - 20);
    });
    expect(encodeSpy).toHaveBeenCalledTimes(1);

    // After 250ms debounce completes, encodes with fitted dimensions & cap
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
    });
    expect(encodeSpy).toHaveBeenCalledTimes(2);
    expect(encodeSpy.mock.calls[1][0]).toMatchObject({
      mode: 'manual',
      quality: 0.5,
      fitDimensions: { width: 2400, height: 3600 },
      maxAllowedQuality: 0.68,
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-export-1');
    const updatedLink = container.querySelector(
      'a.crop-editor__download',
    ) as HTMLAnchorElement | null;
    expect(updatedLink?.getAttribute('href')).toBe('blob:mock-export-2');
  });

  it('defers encoding during pointer drag with dimmed previous size and re-encodes immediately on pointerup', async () => {
    vi.useFakeTimers();

    const encodeSpy = vi
      .spyOn(encodeModule.EncodeSession.prototype, 'encode')
      .mockResolvedValue({
        blob: new Blob([new Uint8Array(600_000)], { type: 'image/jpeg' }),
        format: 'image/jpeg',
        width: 2000,
        height: 3000,
        quality: 1,
        twoMbQuality: 1,
        maxAllowedQuality: 1,
        fitsAtMaxQuality: true,
        wasResizedToFit: false,
      });

    const file = new File([new Uint8Array(700_000)], 'landscape.jpg');
    const decoded: DecodedImage = {
      bitmap: { width: 4500, height: 3000, close: vi.fn() } as unknown as ImageBitmap,
      width: 4500,
      height: 3000,
      wasDownscaled: false,
      originalSize: { width: 4500, height: 3000 },
    };

    await act(async () => {
      root.render(
        <CropEditor file={file} decoded={decoded} onStartOver={vi.fn()} />,
      );
    });

    const frame = container.querySelector('.crop-editor__frame') as HTMLDivElement;
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 360,
      bottom: 540,
      width: 360,
      height: 540,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(encodeSpy).toHaveBeenCalledTimes(1);

    // Pointer down + drag moves: zero encode calls while interacting, Download disabled
    await act(async () => {
      frame.dispatchEvent(
        makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 }),
      );
      frame.dispatchEvent(
        makePointerEvent('pointermove', { pointerId: 1, clientX: 140, clientY: 100 }),
      );
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(encodeSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('a.crop-editor__download')).toBeNull();
    expect(container.querySelector('[data-testid="after-status"]')?.textContent).toBe(
      'Updating',
    );

    // Pointer up triggers prompt encode without waiting 250ms debounce
    await act(async () => {
      frame.dispatchEvent(
        makePointerEvent('pointerup', { pointerId: 1, clientX: 140, clientY: 100 }),
      );
    });
    expect(encodeSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('a.crop-editor__download')).not.toBeNull();
  });

  it('supports keyboard panning with preventDefault, Reset, Start over, Replace photo without capture, and error Retry', async () => {
    vi.useFakeTimers();

    const encodeSpy = vi
      .spyOn(encodeModule.EncodeSession.prototype, 'encode')
      .mockRejectedValueOnce(new Error('Canvas OOM'))
      .mockResolvedValue({
        blob: new Blob([new Uint8Array(300_000)], { type: 'image/jpeg' }),
        format: 'image/jpeg',
        width: 2000,
        height: 3000,
        quality: 1,
        twoMbQuality: 1,
        maxAllowedQuality: 1,
        fitsAtMaxQuality: true,
        wasResizedToFit: false,
      });

    const onStartOver = vi.fn();
    const onReplaceFile = vi.fn();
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
          onStartOver={onStartOver}
          onReplaceFile={onReplaceFile}
        />,
      );
    });

    // Ensure no file input uses capture attribute
    const fileInput = container.querySelector('input[type="file"]');
    expect(fileInput?.hasAttribute('capture')).toBe(false);

    // Initial encode fails -> Retry button recovers
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(container.textContent).toContain('Canvas OOM');
    const retryBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Retry',
    )!;
    await act(async () => {
      retryBtn.click();
    });
    expect(encodeSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('a.crop-editor__download')).not.toBeNull();

    const resetBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Reset',
    )!;
    expect(resetBtn.disabled).toBe(true);

    const frame = container.querySelector('.crop-editor__frame')!;
    const keyEvent = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      frame.dispatchEvent(keyEvent);
    });

    expect(keyEvent.defaultPrevented).toBe(true);
    expect(resetBtn.disabled).toBe(false);

    await act(async () => {
      resetBtn.click();
    });
    expect(resetBtn.disabled).toBe(true);

    const startOverBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Start over'),
    )!;
    await act(async () => {
      startOverBtn.click();
    });
    expect(onStartOver).toHaveBeenCalledTimes(1);
  });

  it('disables Zoom slider and shows notice when source resolution does not allow zooming without upscaling', async () => {
    vi.useFakeTimers();

    vi.spyOn(encodeModule.EncodeSession.prototype, 'encode').mockResolvedValue({
      blob: new Blob([new Uint8Array(12_000)], { type: 'image/jpeg' }),
      format: 'image/jpeg',
      width: 100,
      height: 150,
      quality: 1,
      twoMbQuality: 1,
      maxAllowedQuality: 1,
      fitsAtMaxQuality: true,
      wasResizedToFit: false,
    });

    const file = new File([new Uint8Array(10_000)], 'small.jpg');
    const decoded: DecodedImage = {
      bitmap: { width: 100, height: 150, close: vi.fn() } as unknown as ImageBitmap,
      width: 100,
      height: 150,
      wasDownscaled: false,
      originalSize: { width: 100, height: 150 },
    };

    await act(async () => {
      root.render(
        <CropEditor file={file} decoded={decoded} onStartOver={vi.fn()} />,
      );
    });

    const zoomSlider = container.querySelector(
      'input[aria-label="Zoom"]',
    ) as HTMLInputElement;
    expect(zoomSlider.disabled).toBe(true);
    expect(container.textContent).toContain(
      'Zoom disabled — photo is already at native resolution.',
    );
  });

  it('clears "Updating…" and restores Download immediately when Reset returns to an already-encoded crop mid-encode', async () => {
    vi.useFakeTimers();

    let encodeCall = 0;
    let resolveSecondEncode!: (out: EncodeOutput) => void;
    vi.spyOn(encodeModule.EncodeSession.prototype, 'encode').mockImplementation(
      () => {
        encodeCall += 1;
        if (encodeCall === 1) {
          return Promise.resolve({
            blob: new Blob([new Uint8Array(120_000)], { type: 'image/jpeg' }),
            format: 'image/jpeg',
            width: 800,
            height: 1200,
            quality: 1,
            twoMbQuality: 1,
            maxAllowedQuality: 1,
            fitsAtMaxQuality: true,
            wasResizedToFit: false,
          });
        }
        return new Promise<EncodeOutput>((resolve) => {
          resolveSecondEncode = resolve;
        });
      },
    );

    const file = new File([new Uint8Array(100_000)], 'landscape.jpg', {
      type: 'image/jpeg',
    });
    const decoded: DecodedImage = {
      bitmap: { width: 1800, height: 1200, close: vi.fn() } as unknown as ImageBitmap,
      width: 1800,
      height: 1200,
      wasDownscaled: false,
      originalSize: { width: 1800, height: 1200 },
    };

    await act(async () => {
      root.render(
        <CropEditor file={file} decoded={decoded} onStartOver={vi.fn()} />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(container.querySelector('a.crop-editor__download')).not.toBeNull();

    // Pan slightly, wait past debounce so the second encode starts ("Updating…")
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ENCODE_PAUSE_MS + 10);
    });
    expect(container.querySelector('a.crop-editor__download')).toBeNull();
    expect(container.textContent).toContain('Updating…');

    // Click Reset while second encode is still pending -> returns to exact already-encoded crop
    const resetBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Reset',
    )!;
    await act(async () => {
      resetBtn.click();
    });

    expect(container.querySelector('a.crop-editor__download')).not.toBeNull();
    expect(container.textContent).not.toContain('Updating…');
    // Settle pending promise cleanly
    resolveSecondEncode({
      blob: new Blob([new Uint8Array(120_000)], { type: 'image/jpeg' }),
      format: 'image/jpeg',
      width: 800,
      height: 1200,
      quality: 1,
      twoMbQuality: 1,
      maxAllowedQuality: 1,
      fitsAtMaxQuality: true,
      wasResizedToFit: false,
    });
  });
});
