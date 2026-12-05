import { ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";

function ScrollToTheBottom({ scrollContainerRef }) {
  const [showButton, setShowButton] = useState(false);

  useEffect(() => {
    const container =
      scrollContainerRef?.current || document.querySelector(".chat-scroll-container");
    if (!container) return undefined;

    let rafId = null;
    const handleScroll = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const atBottom =
          container.scrollHeight - container.scrollTop - container.clientHeight < 120;
        setShowButton((prev) => (prev === !atBottom ? prev : !atBottom));
      });
    };

    container.addEventListener("scroll", handleScroll, { passive: true });
    handleScroll();

    return () => {
      container.removeEventListener("scroll", handleScroll);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [scrollContainerRef]);

  const scrollToBottom = () => {
    const container =
      scrollContainerRef?.current || document.querySelector(".chat-scroll-container");
    if (container) {
      container.scrollTo({
        top: container.scrollHeight,
        behavior: "smooth",
      });
    }
  };

  if (!showButton) return null;

  return (
    <button
      type="button"
      onClick={scrollToBottom}
      aria-label="Scroll to latest messages"
      className="sticky bottom-3 ml-auto mr-1 z-30 size-9 rounded-full bg-base-100/95 border border-base-300 text-base-content shadow-md hover:bg-base-200 flex items-center justify-center transition-all"
    >
      <ChevronDown className="size-4" />
    </button>
  );
}

export default ScrollToTheBottom;
