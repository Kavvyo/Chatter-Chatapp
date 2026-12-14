import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Ban,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  CheckCheck,
  Clock,
  CornerUpLeft,
  Mic,
  Pause,
  PhoneIncoming,
  PhoneOutgoing,
  Play,
  RotateCcw,
  Trash2,
  Video,
  WifiOff,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { extractFirstUrl } from "../lib/links";
import { LinkifiedText } from "./LinkifiedText";
import { LinkPreviewCard } from "./LinkPreviewCard";
import toast from "react-hot-toast";
import { useChatStore } from "../store/useChatStore";
import { useAuthStore } from "../store/useAuthStore";
import { useCallStore } from "../store/useCallStore";
import { useStickerStore } from "../store/useStickerStore";
import { usePrivacyStore } from "../store/usePrivacyStore";
import ChatHeader from "./ChatHeader";
import MessageInput from "./MessageInput";
import MessageSkeleton from "./Skeletons/MessageSkeleton";
import ScrollToTheBottom from "./ScrollToTheBottom";
import { formatMessageTime } from "../lib/utils";

function StickerTransferRing({ mode }) {
  return (
    <div className="relative size-11 rounded-full bg-black/70 backdrop-blur-sm flex items-center justify-center shadow-lg">
      <svg className="absolute inset-0 size-11 animate-spin" viewBox="0 0 44 44">
        <circle
          cx="22"
          cy="22"
          r="18"
          fill="none"
          stroke="rgba(255,255,255,0.2)"
          strokeWidth="2.5"
        />
        <circle
          cx="22"
          cy="22"
          r="18"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray="42 75"
          className="text-primary"
        />
      </svg>
      {mode === "upload" ? (
        <ArrowUp className="size-4 text-white stroke-[2.5]" />
      ) : (
        <ArrowDown className="size-4 text-white stroke-[2.5]" />
      )}
    </div>
  );
}

const EMOJI_CLUSTER_RE =
  /(?:[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?))*)/gu;

function getEmojiOnlyCount(raw) {
  if (!raw) return 0;
  const compact = raw.replace(/\s+/g, "");
  if (!compact || compact.length > 48) return 0;
  try {
    const leftover = compact.replace(EMOJI_CLUSTER_RE, "");
    if (leftover.length > 0) return 0;
    const matches = compact.match(EMOJI_CLUSTER_RE);
    return matches ? matches.length : 0;
  } catch {
    return 0;
  }
}

// Shared active HTMLAudioElement controller so playing one voice note pauses any previous one
let activeWebVoiceAudio = null;
let activeWebVoicePauseCb = null;

function formatVoiceTime(ms) {
  const safe = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

function buildVoiceBars(raw, target = 28) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return Array.from({ length: target }, (_, i) =>
      Math.round(24 + Math.abs(Math.sin(i * 0.65)) * 42)
    );
  }
  const out = [];
  for (let i = 0; i < target; i++) {
    const idx = Math.min(raw.length - 1, Math.floor((i / target) * raw.length));
    out.push(Math.max(14, Math.min(100, Math.round(Number(raw[idx]) || 24))));
  }
  return out;
}

const WebVoiceBubble = React.memo(function WebVoiceBubble({
  message,
  isSender,
  formattedTime,
  replyTo,
  replySenderLabel,
  replyPreviewText,
  onReply,
  onDelete,
}) {
  const audioRef = useRef(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [durationMs, setDurationMs] = useState(message.voiceDurationMs || 0);
  const [speed, setSpeed] = useState(1);

  const bars = useMemo(() => buildVoiceBars(message.voiceWaveform, 28), [message.voiceWaveform]);
  const totalMs = durationMs || message.voiceDurationMs || 0;
  const progress = totalMs > 0 ? Math.max(0, Math.min(1, currentMs / totalMs)) : 0;

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        if (activeWebVoiceAudio === audioRef.current) {
          activeWebVoiceAudio = null;
          activeWebVoicePauseCb = null;
        }
      }
    };
  }, []);

  const ensureAudio = () => {
    if (!message.voiceUri) return null;
    if (!audioRef.current) {
      const audio = new window.Audio(message.voiceUri);
      audio.preload = "metadata";
      audio.playbackRate = speed;
      audio.onloadedmetadata = () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          setDurationMs(Math.round(audio.duration * 1000));
        }
      };
      audio.ontimeupdate = () => {
        setCurrentMs(Math.round((audio.currentTime || 0) * 1000));
      };
      audio.onended = () => {
        setIsPlaying(false);
        setCurrentMs(0);
        if (activeWebVoiceAudio === audio) {
          activeWebVoiceAudio = null;
          activeWebVoicePauseCb = null;
        }
      };
      audio.onpause = () => {
        setIsPlaying(false);
      };
      audioRef.current = audio;
    }
    return audioRef.current;
  };

  const togglePlay = () => {
    const audio = ensureAudio();
    if (!audio) {
      toast.error("Voice audio is unavailable in this browser");
      return;
    }
    if (isPlaying) {
      audio.pause();
      return;
    }
    if (activeWebVoiceAudio && activeWebVoiceAudio !== audio) {
      activeWebVoiceAudio.pause();
      activeWebVoicePauseCb?.();
    }
    activeWebVoiceAudio = audio;
    activeWebVoicePauseCb = () => setIsPlaying(false);
    audio.playbackRate = speed;
    audio
      .play()
      .then(() => setIsPlaying(true))
      .catch(() => {
        toast.error("Could not play voice message");
      });
  };

  const handleSeek = (e) => {
    const audio = ensureAudio();
    if (!audio || totalMs <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const sec = (ratio * totalMs) / 1000;
    audio.currentTime = sec;
    setCurrentMs(Math.round(sec * 1000));
  };

  const cycleSpeed = () => {
    const next = speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1;
    setSpeed(next);
    if (audioRef.current) {
      audioRef.current.playbackRate = next;
    }
  };

  return (
    <div className={`flex items-center gap-1.5 max-w-[82%] ${isSender ? "flex-row-reverse" : "flex-row"}`}>
      <div
        className={`chat-bubble flex flex-col shadow-sm min-w-[232px] max-w-[280px] px-3 py-2.5 ${
          isSender
            ? "bg-primary text-primary-content rounded-[20px] rounded-br-md"
            : "bg-base-200 text-base-content rounded-[20px] rounded-bl-md"
        }`}
      >
        {replyTo && (
          <div
            className={`flex items-stretch rounded-lg overflow-hidden mb-2 text-xs ${
              isSender ? "bg-black/15" : "bg-base-300/70"
            }`}
          >
            <div className={`w-0.5 shrink-0 ${isSender ? "bg-primary-content" : "bg-primary"}`} />
            <div className="px-2 py-1 min-w-0">
              <div
                className={`font-semibold text-[11px] truncate ${
                  isSender ? "text-primary-content" : "text-primary"
                }`}
              >
                {replySenderLabel}
              </div>
              <div
                className={`truncate ${
                  isSender ? "text-primary-content/80" : "text-base-content/70"
                }`}
              >
                {replyPreviewText}
              </div>
            </div>
          </div>
        )}

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={togglePlay}
            className={`size-9 rounded-full shrink-0 flex items-center justify-center transition-transform active:scale-95 ${
              isSender
                ? "bg-white/20 text-primary-content hover:bg-white/30"
                : "bg-primary/15 text-primary hover:bg-primary/25"
            }`}
            aria-label={isPlaying ? "Pause voice message" : "Play voice message"}
          >
            {isPlaying ? (
              <Pause className="size-4 fill-current" />
            ) : (
              <Play className="size-4 fill-current ml-0.5" />
            )}
          </button>

          <div className="flex-1 min-w-0 flex flex-col gap-1.5">
            <div
              role="slider"
              tabIndex={0}
              aria-label="Seek voice message"
              aria-valuemin={0}
              aria-valuemax={totalMs}
              aria-valuenow={currentMs}
              onClick={handleSeek}
              className="h-7 flex items-center justify-between gap-[2px] cursor-pointer select-none"
            >
              {bars.map((amp, idx) => {
                const barProg = (idx + 0.5) / bars.length;
                const active = barProg <= progress && (isPlaying || currentMs > 0);
                return (
                  <span
                    key={idx}
                    style={{ height: `${Math.max(18, amp)}%` }}
                    className={`w-[3px] rounded-full transition-colors ${
                      active
                        ? isSender
                          ? "bg-primary-content"
                          : "bg-primary"
                        : isSender
                        ? "bg-primary-content/40"
                        : "bg-base-content/30"
                    }`}
                  />
                );
              })}
            </div>

            <div className="flex items-center justify-between gap-2 text-[10px]">
              <div className="flex items-center gap-1.5">
                <span className={isSender ? "text-primary-content/80" : "text-base-content/60"}>
                  {formatVoiceTime(isPlaying || currentMs > 0 ? currentMs : totalMs)}
                </span>
                {(isPlaying || currentMs > 0) && (
                  <button
                    type="button"
                    onClick={cycleSpeed}
                    className={`px-1.5 py-0.5 rounded-full text-[9px] font-bold ${
                      isSender
                        ? "bg-white/20 text-primary-content"
                        : "bg-primary/15 text-primary"
                    }`}
                  >
                    {speed}x
                  </button>
                )}
              </div>

              <div
                className={`flex items-center gap-1 ${
                  isSender ? "text-primary-content/75" : "text-base-content/55"
                }`}
              >
                <span>{formattedTime}</span>
                {isSender &&
                  (message.read ? (
                    <CheckCheck className="size-3.5 text-info" />
                  ) : message.delivered ? (
                    <CheckCheck className="size-3.5 opacity-80" />
                  ) : (
                    <Check className="size-3.5 opacity-60" />
                  ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-0.5 shrink-0">
        {isSender && (
          <button
            type="button"
            onClick={() => onDelete?.(message)}
            className="opacity-0 group-hover:opacity-100 focus:opacity-100 size-7 rounded-full hover:bg-error/15 text-base-content/55 hover:text-error flex items-center justify-center transition-opacity shrink-0"
            title="Delete voice message"
            aria-label="Delete voice message"
          >
            <Trash2 className="size-3.5" />
          </button>
        )}
        <button
          type="button"
          onClick={() => onReply(message)}
          className="opacity-0 group-hover:opacity-100 focus:opacity-100 size-7 rounded-full hover:bg-base-200 text-base-content/55 hover:text-base-content flex items-center justify-center transition-opacity shrink-0"
          title="Reply"
          aria-label="Reply to voice message"
        >
          <CornerUpLeft className="size-3.5" />
        </button>
      </div>
    </div>
  );
});

function formatCallLogDuration(durationSec) {
  const total = Math.max(1, Math.round(Number(durationSec) || 0));
  if (total < 60) {
    return `${total} ${total === 1 ? "sec" : "secs"}`;
  }
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return mins > 0
      ? `${hrs} ${hrs === 1 ? "hr" : "hrs"} ${mins} ${mins === 1 ? "min" : "mins"}`
      : `${hrs} ${hrs === 1 ? "hr" : "hrs"}`;
  }
  return secs > 0
    ? `${mins} ${mins === 1 ? "min" : "mins"} ${secs} ${secs === 1 ? "sec" : "secs"}`
    : `${mins} ${mins === 1 ? "min" : "mins"}`;
}

const ChatMessageRow = React.memo(function ChatMessageRow({
  message,
  isSender,
  myId,
  senderAvatar,
  peerName,
  isFreshLive,
  isSaved,
  protectScreenshots,
  onPreviewSticker,
  onPreviewImage,
  onSaveSticker,
  onReply,
  onRetry,
  onDelete,
  onImageLoad,
  onCallBack,
}) {
  const formattedTime = useMemo(
    () => formatMessageTime(message.createdAt),
    [message.createdAt]
  );

  const animClass = isFreshLive
    ? message.isSticker
      ? "sticker-pop-in"
      : "msg-pop-in"
    : "";

  const isUploadingSticker = message.isSticker && message.stickerStatus === "uploading";
  const isDownloadingSticker = message.isSticker && message.stickerStatus === "downloading";
  const isQueuedSticker = message.isSticker && message.stickerStatus === "queued";

  const isTemp = Boolean(message._id?.toString().startsWith("temp_"));
  const isPending = isTemp || message.status === "queued" || message.status === "sending";
  const isFailed = message.status === "failed";

  const replyTo = message.replyTo?.messageId ? message.replyTo : null;
  const replySenderLabel = replyTo
    ? replyTo.senderId === myId
      ? "You"
      : replyTo.senderName || peerName || "User"
    : "";
  const replyPreviewText = replyTo
    ? replyTo.isVoice
      ? "Voice message"
      : replyTo.isSticker
      ? "Sticker"
      : replyTo.hasImage && !replyTo.text
      ? "Photo"
      : replyTo.text || "Message"
    : "";

  return (
    <div className={`group chat ${isSender ? "chat-end" : "chat-start"} ${animClass}`}>
      <div className="chat-image avatar">
        <div className="size-9 rounded-full ring-1 ring-base-300/80 bg-base-200">
          <img src={senderAvatar || "/avatar.png"} alt="profile pic" />
        </div>
      </div>

      {message.isDeleted ? (
        <div
          className={`chat-bubble flex items-center gap-2 py-2 px-3.5 shadow-sm border ${
            isSender
              ? "bg-primary/70 text-primary-content/85 border-primary-content/15 rounded-[20px] rounded-br-md"
              : "bg-base-200/80 text-base-content/60 border-base-content/10 rounded-[20px] rounded-bl-md"
          }`}
        >
          <Ban className="size-3.5 shrink-0 opacity-75" />
          <span className="text-sm italic">This message was deleted</span>
          <span className="text-[10px] opacity-65 ml-1 shrink-0">{formattedTime}</span>
        </div>
      ) : message.isSticker ? (
        <div
          className={`flex items-center gap-1.5 max-w-[80%] ${
            isSender ? "flex-row-reverse" : "flex-row"
          }`}
        >
          <div className={`flex flex-col ${isSender ? "items-end" : "items-start"}`}>
          {replyTo && (
            <div className="flex items-stretch rounded-lg overflow-hidden mb-1 text-xs bg-base-200/90 border border-base-300/70 max-w-[190px]">
              <div className="w-0.5 shrink-0 bg-primary" />
              <div className="px-2 py-1 min-w-0">
                <div className="font-semibold text-[11px] text-primary truncate">
                  {replySenderLabel}
                </div>
                <div className="truncate text-base-content/70">{replyPreviewText}</div>
              </div>
            </div>
          )}

          {message.stickerUri ? (
            <div
              className="group/stk relative cursor-pointer"
              onClick={() => onPreviewSticker(message)}
            >
              <img
                src={message.stickerUri}
                alt="Sticker"
                draggable={!protectScreenshots}
                onLoad={onImageLoad}
                className={`w-36 h-36 sm:w-40 sm:h-40 object-contain select-none bg-transparent transition-opacity ${
                  isUploadingSticker || isDownloadingSticker ? "opacity-75" : ""
                }`}
              />

              {(isUploadingSticker || isDownloadingSticker) && (
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                  <StickerTransferRing
                    mode={isUploadingSticker ? "upload" : "download"}
                  />
                </div>
              )}

              {!isUploadingSticker && !isDownloadingSticker && (
                <button
                  type="button"
                  onClick={(e) => onSaveSticker(message, e)}
                  disabled={isSaved}
                  className={`absolute top-1.5 right-1.5 px-2 py-1 rounded-full text-[11px] font-medium inline-flex items-center gap-1 shadow transition-opacity ${
                    isSaved
                      ? "bg-base-300/90 text-base-content/80 opacity-0 group-hover/stk:opacity-100"
                      : "bg-black/75 text-white hover:bg-primary opacity-0 group-hover/stk:opacity-100"
                  }`}
                  title={isSaved ? "Saved in Chatter" : "Save sticker to Chatter"}
                >
                  {isSaved ? (
                    <>
                      <BookmarkCheck className="size-3" />
                      <span>Saved</span>
                    </>
                  ) : (
                    <>
                      <BookmarkPlus className="size-3" />
                      <span>Save</span>
                    </>
                  )}
                </button>
              )}
            </div>
          ) : (
            <div className="w-36 h-36 sm:w-40 sm:h-40 rounded-2xl bg-base-200/80 animate-pulse flex flex-col items-center justify-center gap-2 text-xs text-base-content/65">
              <StickerTransferRing mode="download" />
              <span>Downloading...</span>
            </div>
          )}

          <div className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-base-200/85 text-[10px] text-base-content/60">
            <span>{formattedTime}</span>
            {isSender &&
              (message.stickerStatus === "failed" ? (
                <AlertCircle className="size-3 text-error" />
              ) : isQueuedSticker ? (
                <Clock className="size-3" />
              ) : isUploadingSticker ? (
                <ArrowUp className="size-3 text-primary animate-pulse" />
              ) : message.read ? (
                <CheckCheck className="size-3 text-info" />
              ) : message.delivered ? (
                <CheckCheck className="size-3 opacity-75" />
              ) : (
                <Check className="size-3 opacity-55" />
              ))}
          </div>

          {isSender && message.stickerStatus === "failed" && (
            <div className="mt-1 inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-error/15 text-error text-[11px] font-medium">
              <button
                type="button"
                onClick={() => onRetry(message)}
                className="inline-flex items-center gap-1 hover:underline"
              >
                <RotateCcw className="size-3" />
                <span>Not sent · Retry</span>
              </button>
              <button
                type="button"
                onClick={() => onDelete(message)}
                className="opacity-75 hover:opacity-100"
                title="Discard sticker"
              >
                <Trash2 className="size-3" />
              </button>
            </div>
          )}
          </div>

          {!isTemp && (
            <div className="flex items-center gap-0.5 shrink-0">
              {isSender && (
                <button
                  type="button"
                  onClick={() => onDelete(message)}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 size-7 rounded-full hover:bg-error/15 text-base-content/55 hover:text-error flex items-center justify-center transition-opacity shrink-0"
                  title="Delete sticker"
                  aria-label="Delete sticker"
                >
                  <Trash2 className="size-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => onReply(message)}
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 size-7 rounded-full hover:bg-base-200 text-base-content/55 hover:text-base-content flex items-center justify-center transition-opacity shrink-0"
                title="Reply"
                aria-label="Reply to sticker"
              >
                <CornerUpLeft className="size-3.5" />
              </button>
            </div>
          )}
        </div>
      ) : message.isVoice ? (
        <WebVoiceBubble
          message={message}
          isSender={isSender}
          formattedTime={formattedTime}
          replyTo={replyTo}
          replySenderLabel={replySenderLabel}
          replyPreviewText={replyPreviewText}
          onReply={onReply}
          onDelete={onDelete}
        />
      ) : message.callLog?.callType && message.callLog?.status ? (
        (() => {
          const cl = message.callLog;
          const isVideoCall = cl.callType === "video";
          const isMissedOrFailed =
            cl.status === "missed" ||
            cl.status === "declined" ||
            cl.status === "no_answer" ||
            cl.status === "busy";
          const isIncomingMissed =
            !isSender && (cl.status === "missed" || cl.status === "no_answer");
          const titleText = isIncomingMissed
            ? isVideoCall
              ? "Missed video call"
              : "Missed call"
            : isVideoCall
            ? "Video call"
            : "Voice call";
          const subtitleText =
            cl.status === "completed"
              ? formatCallLogDuration(cl.durationSec)
              : cl.status === "declined"
              ? "Declined"
              : isSender
              ? "No answer"
              : "Tap to call back";

          return (
            <button
              type="button"
              onClick={() => onCallBack?.(isVideoCall ? "video" : "voice")}
              className={`chat-bubble text-left min-w-[232px] max-w-[78%] p-1.5 shadow-sm transition-opacity hover:opacity-95 active:scale-[0.99] cursor-pointer ${
                isSender
                  ? "bg-primary text-primary-content rounded-[18px] rounded-br-md"
                  : "bg-base-200 text-base-content rounded-[18px] rounded-bl-md"
              }`}
              title="Click to call back"
            >
              <div
                className={`flex items-center gap-3 rounded-[13px] px-2.5 py-2 ${
                  isSender ? "bg-black/15" : "bg-base-content/5"
                }`}
              >
                <div
                  className={`size-10 rounded-full flex items-center justify-center shrink-0 ${
                    isSender ? "bg-white/15" : "bg-base-content/10"
                  }`}
                >
                  {isVideoCall ? (
                    <Video
                      className={`size-[18px] ${
                        isMissedOrFailed ? "text-error" : "text-current"
                      }`}
                    />
                  ) : isSender ? (
                    <PhoneOutgoing
                      className={`size-[18px] ${
                        isMissedOrFailed ? "text-error" : "text-current"
                      }`}
                    />
                  ) : (
                    <PhoneIncoming
                      className={`size-[18px] ${
                        isMissedOrFailed ? "text-error" : "text-current"
                      }`}
                    />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold leading-tight truncate">
                    {titleText}
                  </div>
                  <div className="flex items-baseline justify-between gap-3 mt-0.5">
                    <span className="text-xs opacity-75 truncate">{subtitleText}</span>
                    <span className="text-[11px] opacity-65 shrink-0">{formattedTime}</span>
                  </div>
                </div>
              </div>
            </button>
          );
        })()
      ) : message.image ? (
        <div
          className={`flex items-center gap-1.5 max-w-[82%] ${
            isSender ? "flex-row-reverse" : "flex-row"
          }`}
        >
          <div className={`flex flex-col ${isSender ? "items-end" : "items-start"} gap-1`}>
            {replyTo && (
              <div className="flex items-stretch rounded-xl overflow-hidden text-xs bg-base-200/90 border border-base-300/70 max-w-[270px] sm:max-w-[300px]">
                <div className="w-0.5 shrink-0 bg-primary" />
                <div className="px-2.5 py-1 min-w-0">
                  <div className="font-semibold text-[11px] text-primary truncate">
                    {replySenderLabel}
                  </div>
                  <div className="truncate text-base-content/70">{replyPreviewText}</div>
                </div>
              </div>
            )}

            <div className="rounded-[18px] overflow-hidden border border-base-content/10 shadow-sm max-w-[270px] sm:max-w-[300px] bg-base-200/40">
              <div
                className="relative group/img cursor-zoom-in"
                onClick={() => onPreviewImage?.(message)}
              >
                <img
                  src={message.image}
                  alt="Attachment"
                  draggable={!protectScreenshots}
                  onLoad={onImageLoad}
                  className={`block w-full max-h-[340px] object-cover transition-all duration-200 group-hover/img:brightness-95 ${
                    isSender && (isPending || isFailed) ? "opacity-75" : ""
                  }`}
                />

                {isSender && isPending && !isFailed && (
                  <div className="absolute top-2.5 right-2.5 size-8 rounded-full bg-black/65 backdrop-blur-sm text-white flex items-center justify-center border border-white/15">
                    {message.status === "sending" ? (
                      <span className="loading loading-spinner loading-xs" />
                    ) : (
                      <Clock className="size-3.5" />
                    )}
                  </div>
                )}

                {!message.text?.trim() && (
                  <div className="absolute right-2 bottom-2 flex items-center gap-1 px-2 py-0.5 rounded-full bg-black/55 backdrop-blur-md border border-white/15 text-[10.5px] font-medium text-white shadow-sm">
                    {message.isEdited && <span className="italic opacity-80">edited</span>}
                    <span>{formattedTime}</span>
                    {isSender &&
                      (isFailed ? (
                        <AlertCircle className="size-3 text-warning" />
                      ) : isPending ? (
                        <Clock className="size-2.5 opacity-85" />
                      ) : message.read ? (
                        <CheckCheck className="size-3.5 text-sky-400" />
                      ) : message.delivered ? (
                        <CheckCheck className="size-3.5 opacity-85" />
                      ) : (
                        <Check className="size-3.5 opacity-75" />
                      ))}
                  </div>
                )}
              </div>

              {message.text?.trim() && (
                <div className="bg-base-200/95 backdrop-blur-sm border-t border-base-content/10 px-3 py-2 text-base-content">
                  <LinkifiedText text={message.text} isSender={false} className="text-sm leading-relaxed" />
                  <div className="flex items-center justify-end gap-1 mt-1 text-[10px] text-base-content/60">
                    {message.isEdited && <span className="italic opacity-80">edited</span>}
                    <span>{formattedTime}</span>
                    {isSender &&
                      (isFailed ? (
                        <AlertCircle className="size-3.5 text-warning" />
                      ) : isPending ? (
                        <Clock className="size-3" />
                      ) : message.read ? (
                        <CheckCheck className="size-3.5 text-info" />
                      ) : message.delivered ? (
                        <CheckCheck className="size-3.5 opacity-80" />
                      ) : (
                        <Check className="size-3.5 opacity-60" />
                      ))}
                  </div>
                </div>
              )}
            </div>

            {isSender && isFailed && (
              <div className="mt-0.5 px-2.5 py-1 rounded-full bg-error/15 text-error flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => onRetry(message)}
                  className="inline-flex items-center gap-1 font-semibold hover:underline"
                >
                  <RotateCcw className="size-3" />
                  <span>Not sent · Retry</span>
                </button>
                <button
                  type="button"
                  onClick={() => onDelete(message)}
                  className="opacity-75 hover:opacity-100"
                  title="Discard message"
                >
                  <Trash2 className="size-3" />
                </button>
              </div>
            )}
          </div>

          {!isTemp && (
            <div className="flex items-center gap-0.5 shrink-0">
              {isSender && (
                <button
                  type="button"
                  onClick={() => onDelete(message)}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 size-7 rounded-full hover:bg-error/15 text-base-content/55 hover:text-error flex items-center justify-center transition-opacity shrink-0"
                  title="Delete message"
                  aria-label="Delete image"
                >
                  <Trash2 className="size-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => onReply(message)}
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 size-7 rounded-full hover:bg-base-200 text-base-content/55 hover:text-base-content flex items-center justify-center transition-opacity shrink-0"
                title="Reply"
                aria-label="Reply to image"
              >
                <CornerUpLeft className="size-3.5" />
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className={`flex items-center gap-1.5 max-w-[80%] ${isSender ? "flex-row-reverse" : "flex-row"}`}>
          <div
            className={`chat-bubble flex flex-col shadow-sm ${
              isSender
                ? "bg-primary text-primary-content rounded-[20px] rounded-br-md"
                : "bg-base-200 text-base-content rounded-[20px] rounded-bl-md"
            }`}
          >
            {replyTo && (
              <div
                className={`flex items-stretch rounded-lg overflow-hidden mb-1.5 text-xs ${
                  isSender ? "bg-black/15" : "bg-base-300/70"
                }`}
              >
                <div
                  className={`w-0.5 shrink-0 ${
                    isSender ? "bg-primary-content" : "bg-primary"
                  }`}
                />
                <div className="px-2 py-1 min-w-0">
                  <div
                    className={`font-semibold text-[11px] truncate ${
                      isSender ? "text-primary-content" : "text-primary"
                    }`}
                  >
                    {replySenderLabel}
                  </div>
                  <div
                    className={`truncate ${
                      isSender ? "text-primary-content/80" : "text-base-content/70"
                    }`}
                  >
                    {replyPreviewText}
                  </div>
                </div>
              </div>
            )}

            {message.image && (
              <div className="relative mb-1.5">
                <img
                  src={message.image}
                  alt="Attachment"
                  draggable={!protectScreenshots}
                  onLoad={onImageLoad}
                  className={`sm:max-w-[240px] max-h-[260px] object-cover rounded-xl transition-opacity ${
                    isSender && (isPending || isFailed) ? "opacity-75" : ""
                  }`}
                />
                {isSender && isPending && !isFailed && (
                  <div className="absolute top-2 right-2 size-7 rounded-full bg-black/65 text-white flex items-center justify-center">
                    {message.status === "sending" ? (
                      <span className="loading loading-spinner loading-xs" />
                    ) : (
                      <Clock className="size-3.5" />
                    )}
                  </div>
                )}
              </div>
            )}

            {message.text && (() => {
              const emojiCount = !message.image ? getEmojiOnlyCount(message.text) : 0;
              const firstUrl = !message.isDeleted ? extractFirstUrl(message.text) : null;
              const sizeClass =
                emojiCount === 1
                  ? "text-[42px] leading-[50px]"
                  : emojiCount >= 2 && emojiCount <= 3
                  ? "text-[34px] leading-[42px]"
                  : emojiCount >= 4 && emojiCount <= 6
                  ? "text-[26px] leading-[34px]"
                  : "leading-relaxed";
              return (
                <>
                  <LinkifiedText text={message.text} isSender={isSender} className={sizeClass} />
                  {firstUrl && <LinkPreviewCard url={firstUrl} isSender={isSender} />}
                </>
              );
            })()}

            <div
              className={`flex items-center gap-1 mt-1 text-[10px] ${
                isSender
                  ? "justify-end text-primary-content/75"
                  : "justify-start text-base-content/55"
              }`}
            >
              {message.isEdited && <span className="italic opacity-80">edited</span>}
              <span>{formattedTime}</span>
              {isSender &&
                (isFailed ? (
                  <AlertCircle className="size-3.5 text-warning" />
                ) : isPending ? (
                  <Clock className="size-3" />
                ) : message.read ? (
                  <CheckCheck className="size-3.5 text-info" />
                ) : message.delivered ? (
                  <CheckCheck className="size-3.5 opacity-80" />
                ) : (
                  <Check className="size-3.5 opacity-60" />
                ))}
            </div>

            {isSender && isFailed && (
              <div className="mt-1.5 pt-1.5 border-t border-primary-content/20 flex items-center justify-between gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => onRetry(message)}
                  className="inline-flex items-center gap-1 font-semibold text-warning hover:underline"
                >
                  <RotateCcw className="size-3" />
                  <span>Not sent · Retry</span>
                </button>
                <button
                  type="button"
                  onClick={() => onDelete(message)}
                  className="opacity-75 hover:opacity-100"
                  title="Discard message"
                >
                  <Trash2 className="size-3" />
                </button>
              </div>
            )}
          </div>

          {!isTemp && (
            <div className="flex items-center gap-0.5 shrink-0">
              {isSender && (
                <button
                  type="button"
                  onClick={() => onDelete(message)}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 size-7 rounded-full hover:bg-error/15 text-base-content/55 hover:text-error flex items-center justify-center transition-opacity shrink-0"
                  title="Delete message"
                  aria-label="Delete message"
                >
                  <Trash2 className="size-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => onReply(message)}
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 size-7 rounded-full hover:bg-base-200 text-base-content/55 hover:text-base-content flex items-center justify-center transition-opacity shrink-0"
                title="Reply"
                aria-label="Reply to message"
              >
                <CornerUpLeft className="size-3.5" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

function ChatContainer() {
  const messages = useChatStore((s) => s.messages);
  const getMessages = useChatStore((s) => s.getMessages);
  const isMessagesLoading = useChatStore((s) => s.isMessagesLoading);
  const selectedUser = useChatStore((s) => s.selectedUser);
  const setReplyingToMessage = useChatStore((s) => s.setReplyingToMessage);
  const retryMessage = useChatStore((s) => s.retryMessage);
  const retrySticker = useChatStore((s) => s.retrySticker);
  const deleteLocalOrServerMessage = useChatStore((s) => s.deleteLocalOrServerMessage);
  const isTyping = useChatStore((s) =>
    Boolean(s.selectedUser?._id && s.typingUsers?.[s.selectedUser._id])
  );
  const typingActivity = useChatStore((s) =>
    s.selectedUser?._id ? s.typingActivityByUser?.[s.selectedUser._id] || null : null
  );
  const authUser = useAuthStore((s) => s.authUser);
  const isSocketConnected = useAuthStore((s) => s.isSocketConnected);
  const packs = useStickerStore((s) => s.packs);
  const saveStickerToCollection = useStickerStore((s) => s.saveStickerToCollection);
  const peerPrivacyOverride = usePrivacyStore((s) =>
    selectedUser?._id ? s.peerScreenshotPrivacy[selectedUser._id] : undefined
  );
  const protectScreenshots = Boolean(
    peerPrivacyOverride !== undefined ? peerPrivacyOverride : selectedUser?.screenshotPrivacy
  );

  const [previewSticker, setPreviewSticker] = useState(null);
  const [previewImage, setPreviewImage] = useState(null);
  const [imageZoomed, setImageZoomed] = useState(false);
  const [savingSticker, setSavingSticker] = useState(false);

  useEffect(() => {
    if (!previewImage && !previewSticker) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        setPreviewImage(null);
        setImageZoomed(false);
        setPreviewSticker(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewImage, previewSticker]);

  const savedHashes = useMemo(() => {
    const hashes = new Set();
    for (const pack of packs) {
      for (const s of pack.stickers || []) {
        if (s.stickerHash) hashes.add(s.stickerHash);
      }
    }
    return hashes;
  }, [packs]);

  const scrollContainerRef = useRef(null);
  const isNearBottomRef = useRef(true);
  const lastPeerIdRef = useRef(null);
  const mountTimeRef = useRef(Date.now());

  const scrollToBottom = useCallback((behavior = "auto") => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  useEffect(() => {
    if (!protectScreenshots) {
      document.body.classList.remove("privacy-block-print");
      return;
    }
    document.body.classList.add("privacy-block-print");
    return () => document.body.classList.remove("privacy-block-print");
  }, [protectScreenshots]);

  useEffect(() => {
    if (!selectedUser?._id) return;
    lastPeerIdRef.current = selectedUser._id;
    isNearBottomRef.current = true;
    mountTimeRef.current = Date.now();
    useChatStore.getState().purgeExpiredLocalMessages();
    getMessages(selectedUser._id);
  }, [selectedUser?._id, getMessages]);

  useEffect(() => {
    let earliestMs = Infinity;
    for (const msg of messages) {
      if (!msg.expiresAt) continue;
      const ms = new Date(msg.expiresAt).getTime();
      if (!Number.isNaN(ms) && ms < earliestMs) {
        earliestMs = ms;
      }
    }
    if (!Number.isFinite(earliestMs)) return undefined;
    const delayMs = Math.max(250, Math.min(earliestMs - Date.now() + 300, 60 * 60 * 1000));
    const timer = setTimeout(() => {
      useChatStore.getState().purgeExpiredLocalMessages();
    }, delayMs);
    return () => clearTimeout(timer);
  }, [messages]);

  // Smart scroll: snap on chat switch, smooth-scroll on new messages ONLY if user is near bottom or just sent
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
  const lastMessageKey = lastMessage ? lastMessage.localId || lastMessage._id : null;
  const prevSwitchedPeerRef = useRef(null);

  useEffect(() => {
    if (isMessagesLoading) return;
    const switchedPeer = prevSwitchedPeerRef.current !== selectedUser?._id;
    const sentByMe = Boolean(
      lastMessage &&
        lastMessage.senderId === authUser?._id &&
        lastMessage.clientCreatedAt &&
        lastMessage.clientCreatedAt >= mountTimeRef.current
    );

    if (switchedPeer) {
      prevSwitchedPeerRef.current = selectedUser?._id;
      requestAnimationFrame(() => scrollToBottom("auto"));
      return;
    }

    if (sentByMe || isNearBottomRef.current) {
      requestAnimationFrame(() => scrollToBottom("smooth"));
    }
  }, [
    selectedUser?._id,
    isMessagesLoading,
    messages.length,
    lastMessageKey,
    isTyping,
    authUser?._id,
    lastMessage,
    scrollToBottom,
  ]);

  const handleScrollContainer = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  }, []);

  const handleCallBack = useCallback(
    (callType) => {
      if (!selectedUser) return;
      useCallStore.getState().callUser(selectedUser, callType);
    },
    [selectedUser]
  );

  const handleImageLoad = useCallback(() => {
    if (isNearBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [scrollToBottom]);

  const handleSaveSticker = useCallback(
    async (stickerMsg, e) => {
      if (e) e.stopPropagation();
      if (!stickerMsg?.stickerHash || savingSticker) return;
      setSavingSticker(true);
      const res = await saveStickerToCollection({
        stickerHash: stickerMsg.stickerHash,
        stickerUri: stickerMsg.stickerUri,
        isAnimated: stickerMsg.isAnimated,
      });
      setSavingSticker(false);
      if (res.ok) {
        toast.success(res.message);
      } else {
        toast.error(res.message);
      }
    },
    [savingSticker, saveStickerToCollection]
  );

  const handleReply = useCallback(
    (msg) => {
      setReplyingToMessage(msg);
    },
    [setReplyingToMessage]
  );

  const handleRetry = useCallback(
    (msg) => {
      if (!selectedUser?._id) return;
      if (msg.isSticker) {
        retrySticker(msg._id, selectedUser._id);
        return;
      }
      retryMessage(msg.localId || msg._id, selectedUser._id);
    },
    [retryMessage, retrySticker, selectedUser?._id]
  );

  const handleDelete = useCallback(
    (msg) => {
      if (!selectedUser?._id || !msg) return;
      if (authUser?._id && msg.senderId?.toString() !== authUser._id.toString()) {
        toast.error("You can only delete your own messages");
        return;
      }
      const isLocalDraft = msg._id?.toString().startsWith("temp_");
      if (!isLocalDraft && !window.confirm("Delete this message for everyone?")) {
        return;
      }
      const targetId = !isLocalDraft && msg._id ? msg._id : msg.localId || msg._id;
      deleteLocalOrServerMessage(targetId, selectedUser._id);
    },
    [authUser?._id, deleteLocalOrServerMessage, selectedUser?._id]
  );

  if (!selectedUser) return null;

  const firstName = selectedUser?.fullName?.split(" ")[0] || "them";
  const previewIsSaved = Boolean(
    previewSticker?.stickerHash && savedHashes.has(previewSticker.stickerHash)
  );

  // Stable component tree: ChatHeader -> content/skeleton -> MessageInput (never unmounts composer!)
  return (
    <div className="flex-1 flex flex-col overflow-hidden relative max-sm:pt-12 max-sm:-mt-2">
      <ChatHeader />

      {!isSocketConnected && (
        <div className="px-4 py-1.5 bg-warning/15 border-b border-warning/25 text-warning text-xs font-medium flex items-center justify-center gap-2 shrink-0">
          <WifiOff className="size-3.5" />
          <span>Connecting... Messages will send automatically when back online.</span>
        </div>
      )}

      {isMessagesLoading ? (
        <MessageSkeleton />
      ) : (
        <div
          ref={scrollContainerRef}
          onScroll={handleScrollContainer}
          onContextMenu={(e) => {
            if (protectScreenshots) e.preventDefault();
          }}
          className={`flex-1 overflow-y-auto px-3.5 sm:px-5 py-4 space-y-2.5 chat-scroll-container relative max-sm:pb-28 ${
            protectScreenshots ? "privacy-protected-media" : ""
          }`}
        >
          {messages.length === 0 && !isTyping ? (
            <div className="h-full min-h-[260px] flex flex-col items-center justify-center text-center px-6 select-none">
              <div className="size-20 rounded-full overflow-hidden ring-2 ring-base-300 shadow-md bg-base-200 mb-3.5">
                <img
                  src={selectedUser.profilePic || "/avatar.png"}
                  alt={selectedUser.fullName}
                  className="w-full h-full object-cover"
                />
              </div>
              <h3 className="text-lg font-semibold tracking-tight">
                {selectedUser.fullName}
              </h3>
              <p className="text-sm text-base-content/55 mt-1">
                Say hello to {firstName}
              </p>
            </div>
          ) : (
            messages.map((message) => {
              const isSender = message.senderId === authUser?._id;
              const isFreshLive = Boolean(
                message.clientCreatedAt && message.clientCreatedAt >= mountTimeRef.current
              );
              const isSaved = Boolean(
                message.stickerHash && savedHashes.has(message.stickerHash)
              );

              return (
                <ChatMessageRow
                  key={message.localId || message._id}
                  message={message}
                  isSender={isSender}
                  myId={authUser?._id}
                  senderAvatar={
                    isSender
                      ? authUser?.profilePic || "/avatar.png"
                      : selectedUser.profilePic || "/avatar.png"
                  }
                  peerName={selectedUser.fullName}
                  isFreshLive={isFreshLive}
                  isSaved={isSaved}
                  protectScreenshots={protectScreenshots}
                  onPreviewSticker={setPreviewSticker}
                  onPreviewImage={(msg) => {
                    setImageZoomed(false);
                    setPreviewImage(msg);
                  }}
                  onSaveSticker={handleSaveSticker}
                  onReply={handleReply}
                  onRetry={handleRetry}
                  onDelete={handleDelete}
                  onImageLoad={handleImageLoad}
                  onCallBack={handleCallBack}
                />
              );
            })
          )}

          {isTyping && (
            <div className="chat chat-start msg-pop-in">
              <div className="chat-image avatar">
                <div className="size-9 rounded-full ring-1 ring-base-300/80 bg-base-200">
                  <img
                    src={selectedUser.profilePic || "/avatar.png"}
                    alt="profile pic"
                  />
                </div>
              </div>
              <div className="chat-bubble bg-base-200 rounded-[20px] rounded-bl-md flex items-center gap-1.5 py-2.5 px-4 min-h-0">
                {typingActivity === "recording" ? (
                  <>
                    <Mic className="size-3.5 text-emerald-500 animate-pulse shrink-0" />
                    <span className="text-xs font-medium text-base-content/75">
                      Recording audio...
                    </span>
                  </>
                ) : (
                  <>
                    <span className="size-2 rounded-full bg-base-content/55 animate-bounce [animation-delay:0ms]" />
                    <span className="size-2 rounded-full bg-base-content/55 animate-bounce [animation-delay:150ms]" />
                    <span className="size-2 rounded-full bg-base-content/55 animate-bounce [animation-delay:300ms]" />
                  </>
                )}
              </div>
            </div>
          )}

          <ScrollToTheBottom scrollContainerRef={scrollContainerRef} />
        </div>
      )}

      <MessageInput />

      {/* Sticker Preview & Save-to-Chatter Lightbox Modal */}
      {previewSticker && (
        <div
          onContextMenu={(e) => {
            if (protectScreenshots) e.preventDefault();
          }}
          className={`fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex flex-col items-center justify-center p-6 animate-in fade-in duration-150 ${
            protectScreenshots ? "privacy-protected-media" : ""
          }`}
          onClick={() => setPreviewSticker(null)}
        >
          <button
            type="button"
            onClick={() => setPreviewSticker(null)}
            className="absolute top-5 right-5 size-10 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition-colors"
            aria-label="Close sticker preview"
          >
            <X className="size-5" />
          </button>

          {previewSticker.stickerUri && (
            <img
              src={previewSticker.stickerUri}
              alt="Sticker preview"
              draggable={!protectScreenshots}
              className="w-52 h-52 sm:w-60 sm:h-60 object-contain select-none"
              onClick={(e) => e.stopPropagation()}
            />
          )}

          <button
            type="button"
            disabled={previewIsSaved || savingSticker}
            onClick={(e) => handleSaveSticker(previewSticker, e)}
            className={`mt-6 px-5 py-2.5 rounded-full font-semibold text-sm inline-flex items-center gap-2 shadow-xl transition-all ${
              previewIsSaved
                ? "bg-white/15 text-white/90 cursor-default"
                : "bg-primary text-primary-content hover:brightness-110 active:scale-95"
            }`}
          >
            {previewIsSaved ? (
              <>
                <BookmarkCheck className="size-4" />
                <span>Saved in Chatter</span>
              </>
            ) : (
              <>
                <BookmarkPlus className="size-4" />
                <span>{savingSticker ? "Saving..." : "Save to Chatter"}</span>
              </>
            )}
          </button>
        </div>
      )}

      {/* Full-Screen Photo Lightbox Modal */}
      {previewImage && (
        <div
          onContextMenu={(e) => {
            if (protectScreenshots) e.preventDefault();
          }}
          className={`fixed inset-0 z-50 bg-black flex flex-col animate-in fade-in duration-150 ${
            protectScreenshots ? "privacy-protected-media" : ""
          }`}
          onClick={() => {
            setPreviewImage(null);
            setImageZoomed(false);
          }}
        >
          <div
            className="flex items-center justify-between gap-4 px-5 py-3.5 bg-black/45 border-b border-white/10 shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="min-w-0">
              <div className="text-sm font-semibold text-white truncate">
                {previewImage.senderId === authUser?._id
                  ? "You"
                  : selectedUser?.fullName || "Photo"}
              </div>
              <div className="text-xs text-white/65">
                {formatMessageTime(previewImage.createdAt)}
                {previewImage.isEdited ? " · edited" : ""}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setImageZoomed((z) => !z)}
                className="size-9 rounded-full bg-white/12 hover:bg-white/22 text-white flex items-center justify-center transition-colors border border-white/15"
                aria-label={imageZoomed ? "Zoom out" : "Zoom in"}
                title={imageZoomed ? "Zoom out" : "Zoom in"}
              >
                {imageZoomed ? (
                  <ZoomOut className="size-4" />
                ) : (
                  <ZoomIn className="size-4" />
                )}
              </button>

              {!previewImage._id?.toString().startsWith("temp_") && (
                <button
                  type="button"
                  onClick={() => {
                    handleReply(previewImage);
                    setPreviewImage(null);
                    setImageZoomed(false);
                  }}
                  className="size-9 rounded-full bg-white/12 hover:bg-white/22 text-white flex items-center justify-center transition-colors border border-white/15"
                  aria-label="Reply to photo"
                  title="Reply"
                >
                  <CornerUpLeft className="size-4" />
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setPreviewImage(null);
                  setImageZoomed(false);
                }}
                className="size-9 rounded-full bg-white/12 hover:bg-white/22 text-white flex items-center justify-center transition-colors border border-white/15"
                aria-label="Close photo viewer"
                title="Close (Esc)"
              >
                <X className="size-4.5" />
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-0 flex items-center justify-center p-4 sm:p-8 overflow-auto">
            <img
              src={previewImage.image}
              alt="Full size attachment"
              draggable={!protectScreenshots}
              onClick={(e) => {
                e.stopPropagation();
                setImageZoomed((z) => !z);
              }}
              className={`max-w-full rounded-lg shadow-2xl select-none transition-transform duration-200 ${
                imageZoomed
                  ? "max-h-none scale-150 cursor-zoom-out"
                  : "max-h-[78vh] object-contain cursor-zoom-in"
              }`}
            />
          </div>

          {previewImage.text?.trim() && (
            <div
              className="px-5 py-3.5 bg-black/50 border-t border-white/10 shrink-0"
              onClick={(e) => e.stopPropagation()}
            >
              <p className="max-w-2xl mx-auto text-center text-sm text-white/95 whitespace-pre-wrap break-words leading-relaxed">
                {previewImage.text}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default ChatContainer;
