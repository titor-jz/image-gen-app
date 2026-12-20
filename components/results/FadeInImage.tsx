'use client';

import { useState, type CSSProperties, type SyntheticEvent } from 'react';
import { ImageOff } from 'lucide-react';

export type FadeInImageProps = {
  src: string;
  alt: string;
  className?: string;
  style?: CSSProperties;
  onRatio?: (ratio: number) => void;
  onNatural?: (w: number, h: number) => void;
  draggable?: boolean;
};

type FadeState = { src: string; failed: boolean; loaded: boolean };

export function FadeInImage({
  src,
  alt,
  className,
  style,
  onRatio,
  onNatural,
  draggable = false,
}: FadeInImageProps) {
  // State is bound to the src it was produced for; a changed src derives a fresh unloaded view without an effect reset.
  const [state, setState] = useState<FadeState>({ src, failed: false, loaded: false });
  const current = state.src === src ? state : { src, failed: false, loaded: false };

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const img = event.currentTarget;
    if (img.getAttribute('src') !== src) return;
    setState({ src, failed: false, loaded: true });
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      onNatural?.(img.naturalWidth, img.naturalHeight);
      onRatio?.(img.naturalWidth / img.naturalHeight);
    }
  };

  const handleError = (event: SyntheticEvent<HTMLImageElement>) => {
    if (event.currentTarget.getAttribute('src') !== src) return;
    setState({ src, failed: true, loaded: false });
  };

  if (current.failed) {
    return (
      <div
        role='img'
        aria-label={`${alt}（图片加载失败）`}
        title={alt}
        className={`${className ?? ''} flex items-center justify-center text-muted-foreground`}
        style={style}
      >
        <ImageOff aria-hidden='true' className='h-6 w-6' />
      </div>
    );
  }

  return (
    <img
      key={src}
      src={src}
      alt={alt}
      loading='lazy'
      decoding='async'
      draggable={draggable}
      onLoad={handleLoad}
      onError={handleError}
      className={`${className ?? ''} ${current.loaded ? 'opacity-100' : 'opacity-0'} transition-opacity duration-300`}
      style={style}
    />
  );
}
