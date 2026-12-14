import React, { useMemo } from "react";
import { parseTextWithLinks } from "../lib/links";

export const LinkifiedText = React.memo(({ text, isSender = false, className = "" }) => {
  const segments = useMemo(() => parseTextWithLinks(text), [text]);
  const linkClass = isSender
    ? "underline underline-offset-2 font-medium break-all text-primary-content hover:opacity-85"
    : "underline underline-offset-2 font-medium break-all text-primary hover:opacity-85";

  return (
    <p className={`whitespace-pre-wrap break-words ${className}`}>
      {segments.map((seg, idx) =>
        seg.type === "link" && seg.url ? (
          <a
            key={`${idx}-${seg.text}`}
            href={seg.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className={linkClass}
          >
            {seg.text}
          </a>
        ) : (
          <React.Fragment key={`${idx}-t`}>{seg.text}</React.Fragment>
        )
      )}
    </p>
  );
});
