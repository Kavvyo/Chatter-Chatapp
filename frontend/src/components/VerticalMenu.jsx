import { Clock, Trash2, UserMinus, X } from "lucide-react";
import { useChatStore } from "../store/useChatStore";
import { useFriendsStore } from "../store/useFriendsStore";

const DISAPPEAR_OPTIONS = [
  { label: "Off", ms: 0 },
  { label: "1h", ms: 3600000 },
  { label: "5h", ms: 18000000 },
  { label: "24h", ms: 86400000 },
];

function VerticalMenu({ onCloseMenu, onOpenDialog }) {
  const {
    selectedUser,
    setSelectedUser,
    deleteAllMessages,
    disappearAfterMsByUser,
    setDisappearingTimer,
  } = useChatStore();
  const { unfriendUser } = useFriendsStore();

  if (!selectedUser) return null;

  const currentDisappearMs = disappearAfterMsByUser?.[selectedUser._id] || 0;

  const handleUnfriend = () => {
    const targetId = selectedUser._id;
    onOpenDialog?.({
      btnTxt: "Unfriend",
      title: "Unfriend this contact?",
      description:
        "If you unfriend, you will need to send a new friend request and existing messages will be removed.",
      mainfunc: () => unfriendUser(targetId),
    });
  };

  const handleDeleteCon = () => {
    const targetId = selectedUser._id;
    onOpenDialog?.({
      btnTxt: "Delete Conversation",
      title: "Delete conversation?",
      description:
        "All messages and stickers in this chat will be permanently cleared for both users.",
      mainfunc: () => deleteAllMessages(targetId),
    });
  };

  const handleCloseChat = () => {
    onCloseMenu?.();
    setSelectedUser(null);
  };

  return (
    <ul className="menu p-1.5 bg-base-200 rounded-2xl w-60 text-sm font-medium border border-base-300 shadow-xl">
      <li className="px-2 py-1.5">
        <div className="flex flex-col gap-1.5 items-stretch cursor-default hover:bg-transparent active:bg-transparent">
          <div className="flex items-center gap-2 text-xs text-base-content/75 font-semibold">
            <Clock className="size-3.5 text-primary" />
            <span>Disappearing messages</span>
          </div>
          <div className="grid grid-cols-4 gap-1">
            {DISAPPEAR_OPTIONS.map((opt) => {
              const active = currentDisappearMs === opt.ms;
              return (
                <button
                  key={opt.label}
                  type="button"
                  onClick={async () => {
                    await setDisappearingTimer(selectedUser._id, opt.ms);
                    onCloseMenu?.();
                  }}
                  className={`px-1.5 py-1 rounded-lg text-[11px] font-semibold transition-colors ${
                    active
                      ? "bg-primary text-primary-content"
                      : "bg-base-300/70 hover:bg-base-300 text-base-content/80"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </li>
      <div className="divider my-0.5 h-px opacity-30" />
      <li>
        <button
          type="button"
          onClick={handleDeleteCon}
          className="flex items-center gap-2.5 text-error hover:bg-error/10 rounded-xl"
        >
          <Trash2 className="size-4" />
          <span>Delete conversation</span>
        </button>
      </li>
      <li>
        <button
          type="button"
          onClick={handleUnfriend}
          className="flex items-center gap-2.5 rounded-xl"
        >
          <UserMinus className="size-4" />
          <span>Unfriend</span>
        </button>
      </li>
      <li className="max-sm:hidden">
        <button
          type="button"
          onClick={handleCloseChat}
          className="flex items-center gap-2.5 rounded-xl"
        >
          <X className="size-4" />
          <span>Close Chat</span>
        </button>
      </li>
    </ul>
  );
}

export default VerticalMenu;
