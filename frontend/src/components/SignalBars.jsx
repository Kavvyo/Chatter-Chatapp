const BAR_HEIGHTS = [5, 8, 11, 14];

function getQualityMeta(quality) {
  switch (quality) {
    case "excellent":
      return { activeBars: 4, colorClass: "bg-emerald-400", label: "Excellent connection" };
    case "good":
      return { activeBars: 3, colorClass: "bg-green-400", label: "Good connection" };
    case "poor":
      return { activeBars: 2, colorClass: "bg-amber-400", label: "Poor connection" };
    case "lost":
      return { activeBars: 1, colorClass: "bg-red-400", label: "Reconnecting..." };
    default:
      return { activeBars: 0, colorClass: "bg-white/40", label: "Checking connection" };
  }
}

function SignalBars({ quality = "unknown" }) {
  const { activeBars, colorClass, label } = getQualityMeta(quality);

  return (
    <span
      className="inline-flex items-end gap-[2px] px-1.5 py-1 rounded-md bg-black/30"
      title={label}
      aria-label={label}
    >
      {BAR_HEIGHTS.map((height, idx) => {
        const active = idx + 1 <= activeBars;
        return (
          <span
            key={height}
            style={{ height: `${height}px` }}
            className={`w-[3px] rounded-[1.5px] transition-colors ${
              active ? colorClass : "bg-white/25"
            }`}
          />
        );
      })}
    </span>
  );
}

export default SignalBars;
