import { useState } from 'react';
import { CropEditor } from './components/CropEditor';
import { EmptyState } from './components/EmptyState';
import type { DecodedImage } from './lib/decodeTypes';

interface ActivePhoto {
  file: File;
  decoded: DecodedImage;
}

export function App() {
  const [activePhoto, setActivePhoto] = useState<ActivePhoto | null>(null);

  const handleDecoded = (file: File, decoded: DecodedImage) => {
    setActivePhoto((prev) => {
      if (prev && prev.decoded.bitmap !== decoded.bitmap) {
        prev.decoded.bitmap.close?.();
      }
      return { file, decoded };
    });
  };

  const handleChooseAnother = () => {
    setActivePhoto((prev) => {
      prev?.decoded.bitmap.close?.();
      return null;
    });
  };

  if (activePhoto) {
    return (
      <CropEditor
        file={activePhoto.file}
        decoded={activePhoto.decoded}
        onChooseAnother={handleChooseAnother}
      />
    );
  }

  return <EmptyState onDecoded={handleDecoded} />;
}

export default App;
