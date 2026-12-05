import { useCallback, useEffect, useRef, useState } from "react";
import { CornerUpLeft, Image, Send, Smile, X } from "lucide-react";
import toast from "react-hot-toast";
import { useChatStore } from "../store/useChatStore";
import { useAuthStore } from "../store/useAuthStore";
import StickerPicker from "./StickerPicker";

const MAX_IMAGE_DIMENSION = 1600;
const JPEG_QUALITY = 0.78;
const MAX_UPLOAD_BYTES = 7 * 1024 * 1024;

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not read image"));
    reader.readAsDataURL(file);
  });
}

/**
 * Compresses & resizes large photos client-side via HTML5 Canvas before upload.
 * Turns 5-10MB camera photos into ~180-300KB JPEGs in <80ms (faster upload + prevents HTTP 413).
 */
async function compressImageFile(file) {
  // Preserve GIF animation as-is if small enough
  if (file.type === "image/gif") {
    if (file.size > MAX_UPLOAD_BYTES) {
      throw new Error("GIF is too large (max 7 MB)");
    }
    return readFileAsDataUrl(file);
  }

  const rawDataUrl = await readFileAsDataUrl(file);
  if (file.size <= 350 * 1024) {
    return rawDataUrl;
  }

  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      try {
        let { naturalWidth: w, naturalHeight: h } = img;
        if (w > MAX_IMAGE_DIMENSION || h > MAX_IMAGE_DIMENSION) {
          const ratio = Math.min(MAX_IMAGE_DIMENSION / w, MAX_IMAGE_DIMENSION / h);
          w = Math.max(1, Math.round(w * ratio));
          h = Math.max(1, Math.round(h * ratio));
        }
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(rawDataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const compressed = canvas.toDataURL("image/jpeg", JPEG_QUALITY);
        resolve(compressed.length < rawDataUrl.length ? compressed : rawDataUrl);
      } catch {
        resolve(rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

function MessageInput() {
  const [text, setText] = useState("");
  const [imagePreview, setImagePreview] = useState(null);
  const [isProcessingImage, setIsProcessingImage] = useState(false);
  const [showStickerPicker, setShowStickerPicker] = useState(false);
  const fileInputRef = useRef(null);
  const textareaRef = useRef(null);
  const typingTimeoutRef = useRef(null);
  const lastTypingEmitAtRef = useRef(0);
  const isEmittingTypingRef = useRef(false);

  const sendMessage = useChatStore((s) => s.sendMessage);
  const sendSticker = useChatStore((s) => s.sendSticker);
  const selectedUser = useChatStore((s) => s.selectedUser);
  const replyingToMessage = useChatStore((s) => s.replyingToMessage);
  const setReplyingToMessage = useChatStore((s) => s.setReplyingToMessage);
  const authUser = useAuthStore((s) => s.authUser);
  const socket = useAuthStore((s) => s.socket);

  const stopTypingNow = useCallback(
    (peerIdOverride) => {
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      const targetId = peerIdOverride || selectedUser?._id;
      if (isEmittingTypingRef.current && targetId && socket) {
        socket.emit("stopTyping", { to: targetId });
      }
      isEmittingTypingRef.current = false;
      lastTypingEmitAtRef.current = 0;
    },
    [selectedUser?._id, socket]
  );

  useEffect(() => {
    setShowStickerPicker(false);
    const peerId = selectedUser?._id;
    return () => {
      stopTypingNow(peerId);
    };
  }, [selectedUser?._id, stopTypingNow]);

  // Immediately clear typing indicator when user switches tabs or leaves the page (like WhatsApp Web)
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stopTypingNow();
      }
    };
    const handlePageHide = () => stopTypingNow();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, [stopTypingNow]);

  useEffect(() => {
    if (replyingToMessage) {
      textareaRef.current?.focus();
    }
  }, [replyingToMessage]);

  const handleImageChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Please select an image file");
      return;
    }

    setIsProcessingImage(true);
    try {
      const dataUrl = await compressImageFile(file);
      if (dataUrl.length > 9_200_000) {
        toast.error("Image is too large even after compression");
        if (fileInputRef.current) fileInputRef.current.value = "";
        return;
      }
      setImagePreview(dataUrl);
    } catch (err) {
      toast.error(err?.message || "Could not process selected image");
    } finally {
      setIsProcessingImage(false);
    }
  };

  const removeImage = () => {
    setImagePreview(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const submitMessage = () => {
    const trimmedText = text.trim();
    const currentImage = imagePreview;
    const pendingReply = replyingToMessage;
    if ((!trimmedText && !currentImage) || isProcessingImage) return;

    stopTypingNow();
    setText("");
    setImagePreview(null);
    if (pendingReply) setReplyingToMessage(null);
    if (fileInputRef.current) fileInputRef.current.value = "";

    const replyTo = pendingReply
      ? {
          messageId: pendingReply._id,
          senderId: pendingReply.senderId,
          senderName:
            pendingReply.senderId === authUser?._id
              ? authUser?.fullName
              : selectedUser?.fullName,
          text: pendingReply.text,
          hasImage: Boolean(pendingReply.image),
          isSticker: Boolean(pendingReply.isSticker),
          isVoice: Boolean(pendingReply.isVoice),
          voiceDurationMs: pendingReply.voiceDurationMs,
        }
      : undefined;

    sendMessage({
      text: trimmedText || undefined,
      image: currentImage || undefined,
      replyTo,
    });
  };

  const handleSendMessage = (e) => {
    e.preventDefault();
    submitMessage();
  };

  const handleTextChange = (e) => {
    const nextVal = e.target.value;
    setText(nextVal);
    if (!selectedUser?._id || !socket) return;

    if (nextVal.trim().length === 0) {
      stopTypingNow();
      return;
    }

    // WhatsApp cadence: 0ms leading-edge emit -> 2.5s keep-alive -> 2.2s idle auto-stop
    const now = Date.now();
    if (!isEmittingTypingRef.current || now - lastTypingEmitAtRef.current >= 2500) {
      socket.emit("typing", { to: selectedUser._id, activity: "typing" });
      isEmittingTypingRef.current = true;
      lastTypingEmitAtRef.current = now;
    }

    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      typingTimeoutRef.current = null;
      if (isEmittingTypingRef.current && selectedUser?._id) {
        socket.emit("stopTyping", { to: selectedUser._id });
        isEmittingTypingRef.current = false;
        lastTypingEmitAtRef.current = 0;
      }
    }, 2200);
  };

  const handleKeyDown = (e) => {
    if (e.key === "Escape" && replyingToMessage) {
      e.preventDefault();
      setReplyingToMessage(null);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitMessage();
    }
  };

  const firstName = selectedUser?.fullName?.split(" ")[0] || "chat";
  const canSend = Boolean((text.trim() || imagePreview) && !isProcessingImage);
  const replySenderName = replyingToMessage
    ? replyingToMessage.senderId === authUser?._id
      ? "yourself"
      : firstName
    : "";
  const replyPreviewLabel = replyingToMessage
    ? replyingToMessage.isSticker
      ? "Sticker"
      : replyingToMessage.isVoice
      ? "Voice message"
      : replyingToMessage.image && !replyingToMessage.text
      ? "Photo"
      : replyingToMessage.text || "Message"
    : "";

  return (
    <div className="px-3 sm:px-4 pb-3 pt-1.5 w-full bg-base-100 max-sm:fixed max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:z-40">
      {imagePreview && (
        <div className="mb-2.5 flex items-center gap-2">
          <div className="relative">
            <img
              src={imagePreview}
              alt="Attachment preview"
              className="w-20 h-20 object-cover rounded-2xl border border-base-300 shadow-sm"
            />
            <button
              onClick={removeImage}
              className="absolute -top-1.5 -right-1.5 size-5 rounded-full bg-base-300 hover:bg-error hover:text-error-content flex items-center justify-center shadow transition-colors"
              type="button"
              aria-label="Remove image"
            >
              <X className="size-3" />
            </button>
          </div>
        </div>
      )}

      {showStickerPicker && (
        <StickerPicker
          onSelectSticker={(sticker) => {
            stopTypingNow();
            const pendingReply = replyingToMessage;
            if (pendingReply) setReplyingToMessage(null);
            const replyTo = pendingReply
              ? {
                  messageId: pendingReply._id,
                  senderId: pendingReply.senderId,
                  senderName:
                    pendingReply.senderId === authUser?._id
                      ? authUser?.fullName
                      : selectedUser?.fullName,
                  text: pendingReply.text,
                  hasImage: Boolean(pendingReply.image),
                  isSticker: Boolean(pendingReply.isSticker),
                  isVoice: Boolean(pendingReply.isVoice),
                  voiceDurationMs: pendingReply.voiceDurationMs,
                }
              : undefined;
            sendSticker(sticker, replyTo);
          }}
        />
      )}

      {/* Two-row Floating Rounded Composer Card aligned with Mobile */}
      <form
        onSubmit={handleSendMessage}
        className="rounded-[24px] bg-base-200/95 border border-base-300/80 shadow-sm px-3.5 pt-2.5 pb-2 flex flex-col gap-1.5"
      >
        {replyingToMessage && (
          <div className="flex items-center gap-2.5 pb-2 mb-0.5 border-b border-base-300/70">
            <div className="w-0.5 self-stretch rounded-full bg-primary shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-1 text-[11px] font-semibold text-primary">
                <CornerUpLeft className="size-3" />
                <span className="truncate">Replying to {replySenderName}</span>
              </div>
              <p className="text-xs text-base-content/60 truncate">{replyPreviewLabel}</p>
            </div>
            {replyingToMessage.image && (
              <img
                src={replyingToMessage.image}
                alt=""
                className="size-8 rounded-lg object-cover shrink-0"
              />
            )}
            <button
              type="button"
              onClick={() => setReplyingToMessage(null)}
              className="size-6 rounded-full hover:bg-base-300/80 flex items-center justify-center text-base-content/60"
              aria-label="Cancel reply"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}

        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          onChange={handleTextChange}
          onKeyDown={handleKeyDown}
          onFocus={() => setShowStickerPicker(false)}
          onBlur={() => stopTypingNow()}
          placeholder={`Message ${firstName}...`}
          className="w-full bg-transparent text-sm sm:text-[15px] leading-relaxed resize-none focus:outline-none max-h-28 placeholder:text-base-content/45"
        />

        <div className="flex items-center justify-between pt-0.5">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setShowStickerPicker((prev) => {
                  const next = !prev;
                  if (next) stopTypingNow();
                  return next;
                });
              }}
              className={`size-9 rounded-full flex items-center justify-center transition-colors ${
                showStickerPicker
                  ? "bg-primary/15 text-primary"
                  : "text-base-content/60 hover:bg-base-300/70 hover:text-base-content"
              }`}
              title="Stickers"
              aria-label="Stickers"
            >
              <Smile className="size-[19px]" />
            </button>

            <input
              type="file"
              accept="image/*"
              className="hidden"
              ref={fileInputRef}
              onChange={handleImageChange}
            />
            <button
              type="button"
              disabled={isProcessingImage}
              onClick={() => fileInputRef.current?.click()}
              className={`size-9 rounded-full flex items-center justify-center transition-colors ${
                imagePreview
                  ? "bg-primary/15 text-primary"
                  : "text-base-content/60 hover:bg-base-300/70 hover:text-base-content"
              }`}
              title="Send photo"
              aria-label="Send photo"
            >
              <Image className="size-[19px]" />
            </button>
          </div>

          <button
            type="submit"
            disabled={!canSend}
            className={`size-9 rounded-full flex items-center justify-center transition-all ${
              canSend
                ? "bg-primary text-primary-content shadow-sm hover:brightness-110 active:scale-95"
                : "bg-base-300/80 text-base-content/35 cursor-not-allowed"
            }`}
            title="Send message"
            aria-label="Send message"
          >
            <Send className="size-[17px]" />
          </button>
        </div>
      </form>
    </div>
  );
}

export default MessageInput;
