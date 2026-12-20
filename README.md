# Crop to 4×6 — Private Photo Compressor

A browser-only photo cropper and compressor that frames photos to a fixed **2:3 portrait (4×6)** aspect ratio and optimizes file size **strictly under 2,000,000 bytes (2 MB)**. Everything runs locally on your device — no images are ever uploaded.

## What it does

- Accepts JPEG, PNG, WebP, GIF (first frame), SVG, AVIF, and HEIC/HEIF photos via file picker, page-wide drag-and-drop, or clipboard paste.
- Sniffs formats from magic bytes rather than file extensions or MIME types.
- Lets you pan and zoom inside a locked 2:3 portrait crop frame via mouse/touch drag, two-finger pinch, trackpad/mouse wheel, keyboard arrows (`Shift` for larger steps), or the Zoom slider — clamped so no empty margin appears and zoom never upscales past native resolution.
- Compresses on a background worker (`OffscreenCanvas`, with main-thread fallback) under `2,000,000` bytes, displaying live before/after sizes, capping the `"Smaller to Sharper"` slider below the 2 MB limit, and serving the exact displayed `Blob` on download.

## How to run

```bash
npm install
npm run dev
```

Available scripts:

- `npm run typecheck` — Run TypeScript project checks (`tsc -b`).
- `npm test` — Run Vitest unit & component tests.
- `npm run generate:fixtures` — Generate large local E2E fixtures (40 MP JPEG, 10 MB HEIC, incompressible noise JPEG, Display P3 HEIC, transparent PNG) into `tests/fixtures/`.
- `npm run build` — Build the production bundle into `dist/`.
- `npm run preview` — Serve `dist/` locally with `vercel.json` headers applied.
- `npm run test:e2e` — Run cross-browser Playwright E2E and `@axe-core/playwright` suites (`chromium`, `firefox`, `webkit`). Target a live deployment with `PLAYWRIGHT_BASE_URL=https://... npm run test:e2e`.

## Architecture

```text
Drop / Paste / File Input (src/components/EmptyState.tsx, PhotoDropzone.tsx, App.tsx)
  │
  ├── Magic-byte + header sniff (src/lib/decode.ts, src/lib/isobmff.ts)
  │     ├── Standard raster / SVG / first-frame GIF -> createImageBitmap('from-image')
  │     └── HEIC/HEIF (ftyp brand sniff) -> native probe or lazy worker (src/lib/heic.ts -> src/workers/heic.worker.ts)
  │
  ▼
2:3 Crop Editor (src/components/CropEditor.tsx, src/lib/crop.ts)
  │   Full-resolution ImageBitmap + 2:3 cover-fit state (pan, native max zoom)
  │   Gesture-end / 250 ms debounce, stale "Updating" state, exact Blob object URL
  │
  ▼
Worker Encoder (src/lib/encode.ts -> src/workers/encode.worker.ts -> src/lib/encodeCore.ts)
      OffscreenCanvas (or HTMLCanvasElement fallback), white fill behind transparency for JPEG,
      8-step binary search (< 2,000,000 bytes) + 2k×3k dimension step-down if quality 0.4 exceeds 2 MB
```

## How a 10 MB sideways HEIC is handled

1. **Magic-byte detection**: [src/lib/decode.ts](src/lib/decode.ts) reads the first 256 bytes of the ISO-BMFF `ftyp` header and checks the major and compatible brands (`heic`, `heix`, `hevc`, `hevx`, `heim`, `heis`, `mif1`, `msf1`, `heif`), explicitly excluding `avif`/`avis`.
2. **Native-first decode**: [src/lib/heic.ts](src/lib/heic.ts) parses `ispe`/`irot`/`colr` boxes in [src/lib/isobmff.ts](src/lib/isobmff.ts) and first attempts native `createImageBitmap(file, { imageOrientation: 'from-image' })` (which succeeds directly on Safari/iOS). It verifies the returned bitmap dimensions match the expected post-rotation dimensions before trusting the native path.
3. **Lazy-loaded WASM worker**: Dragging or opening the file picker prefetches the HEIC worker without blocking the UI. Only when a HEIC needs fallback decoding does [src/workers/heic.worker.ts](src/workers/heic.worker.ts) dynamically `import('libheif-js')`, keeping the ~2 MB WASM bundle out of the main ~275 kB chunk. Decodes enforce a 60 s watchdog timeout and terminate immediately if cancelled or replaced.
4. **`irot` applied exactly once**: [src/workers/heicWorkerHandler.ts](src/workers/heicWorkerHandler.ts) selects the primary image (`is_primary()`), decodes it upright via `libheif`, and creates the `ImageBitmap` without double-applying orientation.
5. **sRGB conversion**: `convertHdrOrWideGamutRgbaToSrgb8` maps Display P3 (`colorPrimaries === 12`), BT.2020 (`9`), PQ (`transferCharacteristics === 16`), and HLG (`18`) `nclx` profiles into 8-bit sRGB pixels before constructing the working `ImageBitmap`.
6. **Crop on the full-resolution bitmap**: Pan and zoom manipulate normalized crop coordinates against the decoded working `ImageBitmap` (capped cleanly so `getMaxCropZoom` stops before upscaling past target `1200×1800` output pixels or native resolution), never sampling the CSS preview canvas.
7. **Quality binary search with dimension step-down**: [src/lib/encodeCore.ts](src/lib/encodeCore.ts) tests max quality `1.0` first; if `>= 2,000,000` bytes, it checks the `0.4` floor and runs 8 binary-search iterations for the highest quality strictly under `2,000,000` bytes (capping the `"Smaller to Sharper"` slider there). If even quality `0.4` exceeds 2 MB (e.g., dense noise), exact integer `2k × 3k` dimensions step down until it fits.

## Known limitations

- **16.7 MP decode cap**: Sources larger than `16,777,216` pixels (`SAFE_CANVAS_MAX_PIXELS`) are downscaled proportionally during decode (`resizeWidth`/`resizeHeight`) to stay within mobile browser canvas memory limits.
- **AVIF/WebP availability by browser**: Supported export formats are feature-detected at runtime via canvas `convertToBlob`/`toBlob`; AVIF and WebP availability varies by browser engine (notably WebKit/Safari may only expose JPEG), with JPEG always enabled as the default.
- **Output is JPEG without EXIF**: Exports are rendered through a 2D canvas with pixels baked upright (and transparent pixels filled with white for JPEG), which strips all EXIF metadata (including orientation tags and GPS tags) and defaults to `.jpg`.
