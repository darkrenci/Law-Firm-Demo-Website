import React from 'react';

export function VideoCardPreview({ src, title, thumbnail }: {
  src: string; title: string; thumbnail?: string;
}) {
  const isExternalEmbed = /(youtube\.com|youtu\.be|vimeo\.com)/i.test(src || '');
  // Generated thumbnails are the video's first frame. Prefer them so card grids
  // do not download every full MP4 before the visitor asks to play one.
  if (thumbnail) {
    return <img src={thumbnail} alt={title} width={640} height={360} loading="lazy" decoding="async"
      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-700 opacity-80 group-hover:opacity-95" />;
  }
  if (src && !isExternalEmbed) {
    return <video src={src} aria-label={`${title} preview`} muted playsInline preload="metadata"
      onLoadedData={(event) => { event.currentTarget.currentTime = 0.01; event.currentTarget.pause(); }}
      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-700 opacity-80 group-hover:opacity-95" />;
  }
  return <div className="w-full h-full bg-[#121218] flex items-center justify-center text-[10px] font-cinzel uppercase tracking-wider text-[#8e877e]">Video preview</div>;
}
