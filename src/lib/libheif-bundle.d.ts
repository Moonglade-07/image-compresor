declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  export interface LibheifImageData {
    data: Uint8ClampedArray;
    width: number;
    height: number;
  }

  export interface LibheifImageHandle {
    get_width(): number;
    get_height(): number;
    is_primary(): boolean;
    has_alpha_channel(): boolean;
    free(): void;
    display(
      imageData: LibheifImageData,
      callback: (displayData: LibheifImageData | null) => void,
    ): void;
  }

  export interface LibheifDecoderInstance {
    decoder: unknown;
    decode(data: Uint8Array): LibheifImageHandle[];
  }

  export interface LibheifModule {
    HeifDecoder: new () => LibheifDecoderInstance;
    heif_context_free?(context: unknown): void;
  }

  export default function createLibheif(options?: Record<string, unknown>): LibheifModule;
}
