import { useEffect } from "react";
import { Phone, PhoneOff, Video } from "lucide-react";
import { useCallStore } from "../store/useCallStore";
import { usePrivacyStore } from "../store/usePrivacyStore";

const IncomingCallModal = () => {
  const {
    receivingCall,
    caller,
    callerName,
    callerAvatar,
    callType,
    answerCall,
    rejectCall,
    callAccepted,
  } = useCallStore();
  const myProtectScreenshots = usePrivacyStore((s) => s.protectScreenshots);
  const peerScreenshotPrivacy = usePrivacyStore((s) => s.peerScreenshotPrivacy);
  const peerProtected = caller ? peerScreenshotPrivacy[caller] ?? true : false;
  const protectScreenshots = myProtectScreenshots || Boolean(peerProtected);

  useEffect(() => {
    if (!receivingCall || callAccepted || !protectScreenshots) return undefined;
    document.body.classList.add("privacy-block-print");
    return () => {
      document.body.classList.remove("privacy-block-print");
    };
  }, [receivingCall, callAccepted, protectScreenshots]);

  if (!receivingCall || callAccepted) return null;

  const isVoice = callType === "voice";

  return (
    <div
      className={`fixed inset-0 z-[100] bg-zinc-950 text-white flex flex-col justify-between overflow-hidden select-none animate-in fade-in duration-200 ${
        protectScreenshots ? "privacy-protected-media" : ""
      }`}
      onContextMenu={(e) => protectScreenshots && e.preventDefault()}
    >
      {/* Full-screen Darkened Caller Portrait */}
      <img
        src={callerAvatar || "/avatar.png"}
        alt={callerName}
        draggable={!protectScreenshots}
        className="absolute inset-0 w-full h-full object-cover"
      />
      <div className="absolute inset-0 bg-[#0B0D12]/60 backdrop-blur-[2px]" />

      {/* Centered Frosted Liquid Glass Header */}
      <div className="relative z-10 flex flex-col items-center text-center pt-16 sm:pt-20 px-6">
        <span className="inline-flex items-center px-3.5 py-1.5 rounded-full bg-[#101319]/65 backdrop-blur-xl border border-white/15 text-xs sm:text-sm font-semibold text-white/90 tracking-wide shadow-lg">
          {isVoice ? "Incoming Audio Call" : "Incoming Video Call"}
        </span>
        <h2 className="text-3xl sm:text-4xl font-extrabold tracking-tight mt-3 drop-shadow-md">
          {callerName}
        </h2>
      </div>

      {/* Bottom Liquid Glass Console */}
      <div className="relative z-10 flex justify-center pb-10 sm:pb-14 px-5">
        <div className="w-full max-w-[340px] rounded-[34px] bg-[#101319]/75 backdrop-blur-2xl border border-white/15 px-8 py-5 flex items-center justify-between shadow-[0_12px_36px_rgba(0,0,0,0.45)]">
          <div className="flex flex-col items-center gap-2.5">
            <button
              type="button"
              onClick={rejectCall}
              className="size-16 sm:size-[68px] rounded-full bg-[#FF3B30] hover:brightness-110 active:scale-90 text-white border border-white/20 flex items-center justify-center shadow-xl transition-transform"
              aria-label="Decline call"
            >
              <PhoneOff className="size-7" />
            </button>
            <span className="text-xs sm:text-sm font-semibold text-white/90">Decline</span>
          </div>

          <div className="flex flex-col items-center gap-2.5">
            <button
              type="button"
              onClick={answerCall}
              className="size-16 sm:size-[68px] rounded-full bg-[#22C55E] hover:brightness-110 active:scale-90 text-white border border-white/20 flex items-center justify-center shadow-xl transition-transform animate-pulse"
              aria-label="Accept call"
            >
              {isVoice ? (
                <Phone className="size-7" />
              ) : (
                <Video className="size-7" />
              )}
            </button>
            <span className="text-xs sm:text-sm font-semibold text-white/90">Accept</span>
          </div>
        </div>
      </div>
    </div>
  );
};

export default IncomingCallModal;
