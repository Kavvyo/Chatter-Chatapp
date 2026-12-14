import React, { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { fetchLinkPreview, getCachedLinkPreview } from "../lib/links";

export const LinkPreviewCard = React.memo(({ url, isSender = false }) => {
  const [preview, setPreview] = useState(() => getCachedLinkPreview(url) ?? null);

  useEffect(() => {
    let active = true;
    const cached = getCachedLinkPreview(url);
    if (cached !== undefined) {
      setPreview(cached);
      return;
    }
    fetchLinkPreview(url).then((res) => {
      if (active) setPreview(res);
    });
    return () => {
      active = false;
    };
  }, [url]);

  if (!preview || (!preview.title && !preview.description && !preview.image)) {
    return null;
  }

  return (
    <a
      href={preview.url || url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className={`mt-2 block overflow-hidden rounded-xl border transition-opacity hover:opacity-90 ${
        isSender
          ? "border-primary-content/20 bg-black/15 text-primary-content"
          : "border-base-content/10 bg-base-200/70 text-base-content"
      }`}
    >
      {preview.image && (
        <img
          src={preview.image}
          alt={preview.title || preview.domain}
          className="h-32 w-full object-cover"
          loading="lazy"
        />
      )}
      <div className="px-2.5 py-2 space-y-0.5">
        <div className="flex items-center justify-between gap-2 text-[11px] font-semibold opacity-75">
          <span className="truncate">{preview.siteName || preview.domain}</span>
          <ExternalLink className="size-3 shrink-0" />
        </div>
        {preview.title && (
          <p className="text-[13px] font-bold leading-snug line-clamp-2">{preview.title}</p>
        )}
        {preview.description && (
          <p className="text-xs leading-snug opacity-80 line-clamp-2">{preview.description}</p>
        )}
      </div>
    </a>
  );
});
