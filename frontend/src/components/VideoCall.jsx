import {
  Mic,
  MicOff,
  PhoneOff,
  SwitchCamera,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useCallStore } from "../store/useCallStore";
import { usePrivacyStore } from "../store/usePrivacyStore";
import SignalBars from "./SignalBars";

function formatDuration(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

function VideoCall() {
  const {
    localVideoTrack,
    remoteVideoTrack,
    remoteAudioTrack,
    remoteVideoMuted,
    remoteAudioMuted,
    audioBlocked,
    isReconnecting,
    remoteOnHold,
    localConnectionQuality,
    targetUser,
    caller,
    callerName,
    callerAvatar,
    callType,
    callStatus,
    callDuration,
    isMicMuted,
    isCameraOff,
    facingMode,
    toggleMic,
    toggleCamera,
    switchCamera,
    unlockAudio,
    leaveCall,
  } = useCallStore();

  const [isSwapped, setIsSwapped] = useState(false);
  const [isSpeakerMuted, setIsSpeakerMuted] = useState(false);
  const peerScreenshotPrivacy = usePrivacyStore((s) => s.peerScreenshotPrivacy);
  const activePeerId = targetUser?._id || caller || null;
  const peerProtected = activePeerId
    ? peerScreenshotPrivacy[activePeerId] ?? targetUser?.screenshotPrivacy ?? false
    : false;
  const protectScreenshots = Boolean(peerProtected);

  useEffect(() => {
    if (!protectScreenshots) return undefined;
    document.body.classList.add("privacy-block-print");
    return () => {
      document.body.classList.remove("privacy-block-print");
    };
  }, [protectScreenshots]);

  const mainVideoRef = useRef(null);
  const pipVideoRef = useRef(null);
  const remoteAudioRef = useRef(null);

  const participantName = targetUser?.fullName || callerName || "Unknown User";
  const participantAvatar = targetUser?.profilePic || callerAvatar || "/avatar.png";
  const isVoice = callType === "voice";
  const isConnected = callStatus === "connected";
  const showRemoteVideo = Boolean(remoteVideoTrack && !remoteVideoMuted);
  const showLocalVideo = Boolean(localVideoTrack && !isCameraOff);

  const mainIsLocal = isSwapped && !isVoice;
  const mainTrack = mainIsLocal
    ? showLocalVideo
      ? localVideoTrack
      : null
    : showRemoteVideo
    ? remoteVideoTrack
    : null;
  const pipTrack = mainIsLocal
    ? showRemoteVideo
      ? remoteVideoTrack
      : null
    : showLocalVideo
    ? localVideoTrack
    : null;

  // Attach main screen video track (supports tapping PiP to swap)
  useEffect(() => {
    const el = mainVideoRef.current;
    if (!el || !mainTrack) return;
    mainTrack.attach(el);
    el.play?.().catch(() => {});
    return () => {
      mainTrack.detach(el);
    };
  }, [mainTrack, isSwapped, callType]);

  // Attach PiP video track
  useEffect(() => {
    const el = pipVideoRef.current;
    if (!el || !pipTrack) return;
    pipTrack.attach(el);
    el.play?.().catch(() => {});
    return () => {
      pipTrack.detach(el);
    };
  }, [pipTrack, isSwapped, callType]);

  // Attach remote audio track once per track (never detach/re-attach on speaker toggle!)
  useEffect(() => {
    const el = remoteAudioRef.current;
    if (!el || !remoteAudioTrack) return;
    remoteAudioTrack.attach(el);
    return () => {
      remoteAudioTrack.detach(el);
    };
  }, [remoteAudioTrack]);

  // Apply speaker mute/unmute cleanly at both HTMLAudioElement and LiveKit RemoteAudioTrack levels
  useEffect(() => {
    const el = remoteAudioRef.current;
    if (el) {
      el.muted = isSpeakerMuted;
      el.volume = isSpeakerMuted ? 0 : 1;
      if (!isSpeakerMuted) {
        el.play().catch(() => {});
      }
    }
    if (remoteAudioTrack && typeof remoteAudioTrack.setVolume === "function") {
      try {
        remoteAudioTrack.setVolume(isSpeakerMuted ? 0 : 1);
      } catch {
        // ignore
      }
    }
  }, [remoteAudioTrack, isSpeakerMuted]);

  const handleSpeakerPress = () => {
    if (audioBlocked) {
      unlockAudio();
      setIsSpeakerMuted(false);
      return;
    }
    setIsSpeakerMuted((prev) => !prev);
  };

  const statusText = remoteOnHold
    ? "On hold"
    : isReconnecting
    ? "Reconnecting..."
    : isConnected
    ? formatDuration(callDuration)
    : callStatus === "ringing"
    ? "Ringing..."
    : callStatus === "calling"
    ? "Calling..."
    : "Connecting...";

  return (
    <div
      className={`fixed inset-0 z-50 bg-zinc-950 text-white overflow-hidden select-none animate-in fade-in duration-200 ${
        protectScreenshots ? "privacy-protected-media" : ""
      }`}
      onContextMenu={(e) => protectScreenshots && e.preventDefault()}
    >
      <audio ref={remoteAudioRef} autoPlay playsInline muted={isSpeakerMuted} />

      {/* Background Layer */}
      {!isVoice && mainTrack ? (
        <video
          ref={mainVideoRef}
          autoPlay
          playsInline
          muted={true}
          disablePictureInPicture={protectScreenshots}
          controlsList="nodownload"
          className={`absolute inset-0 w-full h-full object-cover ${
            mainIsLocal && facingMode === "user" ? "-scale-x-100" : "scale-x-100"
          }`}
        />
      ) : (
        <>
          <img
            src={participantAvatar}
            alt={participantName}
            draggable={!protectScreenshots}
            className="absolute inset-0 w-full h-full object-cover"
          />
          <div className="absolute inset-0 bg-[#0B0D12]/55 backdrop-blur-[2px]" />
        </>
      )}

      {/* Top Centered Frosted Liquid Glass Status Pill + Flip Camera */}
      <div className="relative z-30 flex items-start justify-between px-5 sm:px-8 pt-8 sm:pt-10">
        <div className="w-10" />

        <div className="flex flex-col items-center text-center min-w-0">
          <span className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#101319]/65 backdrop-blur-xl border border-white/15 text-xs sm:text-sm font-semibold text-white/90 tracking-wide shadow-lg tabular-nums">
            <SignalBars quality={localConnectionQuality} />
            <span>
              {isVoice ? "Audio" : "Video"} • {statusText}
            </span>
          </span>
          <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight mt-2.5 truncate max-w-[70vw] drop-shadow-md">
            {participantName}
          </h2>
          {isConnected && remoteAudioMuted && (
            <span className="mt-2 inline-flex items-center gap-1.5 px-3 py-0.5 rounded-full bg-red-500/25 border border-red-400/35 text-red-200 text-xs font-semibold">
              <MicOff className="size-3" />
              Microphone muted
            </span>
          )}
        </div>

        <div className="w-10 flex justify-end">
          {!isVoice && showLocalVideo && (
            <button
              type="button"
              onClick={switchCamera}
              className="size-10 rounded-full bg-[#101319]/60 hover:bg-[#101319]/80 border border-white/15 text-white flex items-center justify-center backdrop-blur-xl shadow-lg active:scale-90 transition-all"
              title="Flip camera"
              aria-label="Flip camera"
            >
              <SwitchCamera className="size-5" />
            </button>
          )}
        </div>
      </div>

      {/* Browser Autoplay Fallback Banner */}
      {audioBlocked && (
        <div className="relative z-40 mt-4 flex justify-center px-4">
          <button
            type="button"
            onClick={handleSpeakerPress}
            className="flex items-center gap-2 px-4 py-2 rounded-full bg-amber-500 hover:bg-amber-600 text-zinc-950 font-semibold text-sm shadow-xl active:scale-95 transition-transform"
          >
            <VolumeX className="size-4" />
            Tap to enable call audio
          </button>
        </div>
      )}

      {/* Tappable Picture-in-Picture Self/Remote Video Tile (Touch to Swap) */}
      {!isVoice && (
        <button
          type="button"
          onClick={() => setIsSwapped((prev) => !prev)}
          className="absolute bottom-28 right-5 sm:bottom-32 sm:right-8 z-30 w-28 h-40 sm:w-36 sm:h-52 rounded-2xl overflow-hidden bg-zinc-900 border-2 border-white/25 shadow-2xl cursor-pointer active:scale-95 transition-transform"
          title="Tap to swap video view"
          aria-label="Swap video view"
        >
          {pipTrack ? (
            <video
              ref={pipVideoRef}
              autoPlay
              playsInline
              muted={true}
              disablePictureInPicture={protectScreenshots}
              controlsList="nodownload"
              className={`w-full h-full object-cover ${
                !mainIsLocal && facingMode === "user" ? "-scale-x-100" : "scale-x-100"
              }`}
            />
          ) : (
            <div className="w-full h-full relative flex items-center justify-center bg-zinc-900">
              {mainIsLocal ? (
                <img
                  src={participantAvatar}
                  alt={participantName}
                  draggable={!protectScreenshots}
                  className="w-full h-full object-cover opacity-60"
                />
              ) : (
                <div className="flex flex-col items-center gap-1 text-white/75">
                  <VideoOff className="size-5 text-red-400" />
                  <span className="text-[11px]">Camera off</span>
                </div>
              )}
            </div>
          )}
        </button>
      )}

      {/* Bottom Obsidian Liquid Glass Controls */}
      <div className="absolute bottom-7 sm:bottom-10 inset-x-0 z-30 flex justify-center px-4">
        {isVoice ? (
          /* Voice Mode: Frosted Obsidian Glass Dock */
          <div className="bg-[#101319]/75 backdrop-blur-2xl border border-white/15 rounded-[34px] px-7 py-6 shadow-[0_12px_36px_rgba(0,0,0,0.45)] flex flex-col items-center gap-6">
            <div className="flex items-center justify-center gap-7 sm:gap-9">
              <div className="flex flex-col items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleSpeakerPress}
                  className={`size-14 rounded-full border flex items-center justify-center active:scale-90 transition-all ${
                    !isSpeakerMuted && !audioBlocked
                      ? "bg-white border-white text-[#0B0D12]"
                      : "bg-white/15 border-white/15 text-white hover:bg-white/25"
                  }`}
                  aria-label="Toggle speaker"
                >
                  {isSpeakerMuted || audioBlocked ? (
                    <VolumeX className="size-6" />
                  ) : (
                    <Volume2 className="size-6" />
                  )}
                </button>
                <span className="text-xs font-semibold text-white/90">Speaker</span>
              </div>

              <div className="flex flex-col items-center gap-1.5">
                <button
                  type="button"
                  onClick={toggleCamera}
                  className="size-14 rounded-full bg-white/15 hover:bg-white/25 border border-white/15 text-white flex items-center justify-center active:scale-90 transition-all"
                  aria-label="Switch to video"
                >
                  <Video className="size-6" />
                </button>
                <span className="text-xs font-semibold text-white/90">Video</span>
              </div>

              <div className="flex flex-col items-center gap-1.5">
                <button
                  type="button"
                  onClick={toggleMic}
                  className={`size-14 rounded-full border flex items-center justify-center active:scale-90 transition-all ${
                    isMicMuted
                      ? "bg-white border-white text-[#0B0D12]"
                      : "bg-white/15 border-white/15 text-white hover:bg-white/25"
                  }`}
                  aria-label={isMicMuted ? "Unmute microphone" : "Mute microphone"}
                >
                  {isMicMuted ? (
                    <MicOff className="size-6" />
                  ) : (
                    <Mic className="size-6" />
                  )}
                </button>
                <span className="text-xs font-semibold text-white/90">
                  {isMicMuted ? "Unmute" : "Mute"}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => leaveCall(true)}
              className="size-16 rounded-full bg-[#FF3B30] hover:brightness-110 active:scale-90 border border-white/20 text-white flex items-center justify-center shadow-xl transition-transform"
              aria-label="End call"
            >
              <PhoneOff className="size-7" />
            </button>
          </div>
        ) : (
          /* Video Mode: Obsidian Liquid Glass Pill Dock */
          <div className="bg-[#101319]/75 backdrop-blur-2xl rounded-full px-3.5 py-2.5 flex items-center gap-4 sm:gap-5 shadow-[0_12px_36px_rgba(0,0,0,0.45)] border border-white/15">
            <button
              type="button"
              onClick={toggleCamera}
              className={`size-12 sm:size-14 rounded-full border flex items-center justify-center active:scale-90 transition-all ${
                isCameraOff
                  ? "bg-white border-white text-[#0B0D12]"
                  : "bg-white/15 border-white/15 text-white hover:bg-white/25"
              }`}
              title={isCameraOff ? "Turn on camera" : "Turn off camera"}
              aria-label={isCameraOff ? "Turn on camera" : "Turn off camera"}
            >
              {isCameraOff ? (
                <VideoOff className="size-5 sm:size-6" />
              ) : (
                <Video className="size-5 sm:size-6" />
              )}
            </button>

            <button
              type="button"
              onClick={handleSpeakerPress}
              className={`size-12 sm:size-14 rounded-full border flex items-center justify-center active:scale-90 transition-all ${
                !isSpeakerMuted && !audioBlocked
                  ? "bg-white border-white text-[#0B0D12]"
                  : "bg-white/15 border-white/15 text-white hover:bg-white/25"
              }`}
              title="Toggle speaker"
              aria-label="Toggle speaker"
            >
              {isSpeakerMuted || audioBlocked ? (
                <VolumeX className="size-5 sm:size-6" />
              ) : (
                <Volume2 className="size-5 sm:size-6" />
              )}
            </button>

            <button
              type="button"
              onClick={toggleMic}
              className={`size-12 sm:size-14 rounded-full border flex items-center justify-center active:scale-90 transition-all ${
                isMicMuted
                  ? "bg-white border-white text-[#0B0D12]"
                  : "bg-white/15 border-white/15 text-white hover:bg-white/25"
              }`}
              title={isMicMuted ? "Unmute microphone" : "Mute microphone"}
              aria-label={isMicMuted ? "Unmute microphone" : "Mute microphone"}
            >
              {isMicMuted ? (
                <MicOff className="size-5 sm:size-6" />
              ) : (
                <Mic className="size-5 sm:size-6" />
              )}
            </button>

            <button
              type="button"
              onClick={() => leaveCall(true)}
              className="size-12 sm:size-14 rounded-full bg-[#FF3B30] hover:brightness-110 active:scale-90 border border-white/20 text-white flex items-center justify-center transition-transform"
              title="End call"
              aria-label="End call"
            >
              <PhoneOff className="size-5 sm:size-6" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default VideoCall;
