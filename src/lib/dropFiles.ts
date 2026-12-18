export type TransferPayload =
  | { kind: 'file'; file: File; notice: string | null }
  | { kind: 'non-file-url'; message: string }
  | { kind: 'empty' };

const handledDropEvents = new WeakSet<Event>();
const handledPasteEvents = new WeakSet<Event>();

export function markDropHandled(event: Event): void {
  handledDropEvents.add(event);
}

export function isDropHandled(event: Event): boolean {
  return handledDropEvents.has(event);
}

export function markPasteHandled(event: Event): void {
  handledPasteEvents.add(event);
}

export function isPasteHandled(event: Event): boolean {
  return handledPasteEvents.has(event);
}

function getTypes(dataTransfer: DataTransfer | null): string[] {
  if (!dataTransfer?.types) {
    return [];
  }
  return Array.from(dataTransfer.types).map((t) => t.toLowerCase());
}

/**
 * Returns true when a drag event carries file items or a web URI list,
 * avoiding interference with ordinary text selection drags inside the page.
 */
export function isSupportedDragData(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) {
    return false;
  }
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return true;
  }
  const types = getTypes(dataTransfer);
  return types.includes('files') || types.includes('text/uri-list');
}

export function extractIncomingFiles(dataTransfer: DataTransfer | null): File[] {
  if (!dataTransfer) {
    return [];
  }
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return Array.from(dataTransfer.files);
  }
  if (dataTransfer.items) {
    const collected: File[] = [];
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          collected.push(file);
        }
      }
    }
    return collected;
  }
  return [];
}

function looksLikeUrlOrImageTransfer(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) {
    return false;
  }
  const types = getTypes(dataTransfer);
  if (types.includes('text/uri-list')) {
    return true;
  }
  try {
    const uriList = dataTransfer.getData('text/uri-list');
    if (uriList && uriList.trim().length > 0) {
      return true;
    }
    const html = dataTransfer.getData('text/html');
    if (html && /<img\b/i.test(html)) {
      return true;
    }
    const text = dataTransfer.getData('text/plain');
    if (text && /^https?:\/\//i.test(text.trim())) {
      return true;
    }
  } catch {
    // Ignore restricted getData access in synthetic events
  }
  return false;
}

/**
 * Extracts either the first incoming file (with a multi-file notice if needed)
 * or a friendly explanation when a browser-tab image/URL is dropped without a file.
 */
export function describeTransfer(
  dataTransfer: DataTransfer | null,
  source: 'drop' | 'paste',
): TransferPayload {
  const files = extractIncomingFiles(dataTransfer);
  if (files.length > 1) {
    return {
      kind: 'file',
      file: files[0],
      notice:
        source === 'drop'
          ? 'Multiple files dropped — using the first file.'
          : 'Multiple images pasted — using the first file.',
    };
  }
  if (files.length === 1) {
    return { kind: 'file', file: files[0], notice: null };
  }

  if (source === 'drop') {
    if (looksLikeUrlOrImageTransfer(dataTransfer)) {
      return {
        kind: 'non-file-url',
        message:
          'That looks like a web image or link, not a file on your device. Save the image to your device first, then drop or choose it here.',
      };
    }
    if (isSupportedDragData(dataTransfer)) {
      return {
        kind: 'non-file-url',
        message:
          "Couldn't read an image file from that drop. Save or choose a photo file from your device.",
      };
    }
  }

  return { kind: 'empty' };
}
