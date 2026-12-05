import { useEffect, useState } from "react";
import { useChatStore } from "../store/useChatStore";
import SidebarSkeleton from "../components/Skeletons/SidebarSkeleton";
import { Users } from "lucide-react";
import { useAuthStore } from "../store/useAuthStore";
import { useFriendsStore } from "../store/useFriendsStore";

function Sidebar() {
  const getUsers = useChatStore((s) => s.getUsers);
  const selectedUser = useChatStore((s) => s.selectedUser);
  const setSelectedUser = useChatStore((s) => s.setSelectedUser);
  const unreadCounts = useChatStore((s) => s.unreadCounts);
  const typingUsers = useChatStore((s) => s.typingUsers);
  const typingActivityByUser = useChatStore((s) => s.typingActivityByUser);
  const onlineUsers = useAuthStore((s) => s.onlineUsers);
  const blockedPeerIds = useAuthStore((s) => s.blockedPeerIds);
  const isSocketConnected = useAuthStore((s) => s.isSocketConnected);
  const friends = useFriendsStore((s) => s.friends);
  const getFriends = useFriendsStore((s) => s.getFriends);
  const isFriendsLoading = useFriendsStore((s) => s.isFriendsLoading);
  const [showOnlineOnly, setShowOnlineOnly] = useState(false);

  useEffect(() => {
    getFriends();
    getUsers();
  }, [getFriends, getUsers]); 

  const blockedSet = new Set(blockedPeerIds || []);
  const visibleFriends = friends.filter((user) => !blockedSet.has(user._id?.toString()));
  const filterdUsers = showOnlineOnly
    ? visibleFriends.filter((user) => isSocketConnected && onlineUsers.includes(user._id))
    : visibleFriends;
 

  if(isFriendsLoading) return <SidebarSkeleton />

  return (
    <aside className="h-full w-20 lg:w-72 border-r border-base-300 flex flex-col transition-all duration-200 ">
      <div className="border-b border-base-300 w-full p-5">
        <div className="flex items-center gap-2">
          <Users className="size-6" />
          <span className="font-medium hidden lg:block">Contacts</span>
        </div>
        <div className="mt-3 hidden lg:flex items-center gap-2">
          <label className="cursor-pointer flex items-center gap-2">
            <input
              type="checkbox"
              checked={showOnlineOnly}
              onChange={(e) => setShowOnlineOnly(e.target.checked)}
              className="checkbox checkbox-sm"
            />
            <span className="text-sm select-none">Show online only</span>
          </label>
          {/* <span className="text-xs text-zinc-500">({onlineUsers.length - 1} online)</span> */}
        </div>
      </div>

      <div className="overflow-y-auto w-full py-3">
        {filterdUsers.map((user) => {
          const isOnline = isSocketConnected && onlineUsers.includes(user._id);
          const isPeerTyping = Boolean(isSocketConnected && typingUsers?.[user._id]);
          const peerActivity = typingActivityByUser?.[user._id];

          return (
          <button
            key={user._id}
            onClick={() => setSelectedUser(user)}
            className={`relative
              w-full p-3 flex items-center gap-3
              hover:bg-base-300 transition-colors
              ${selectedUser?._id === user._id ? "bg-base-300 ring-1 ring-base-300" : ""}
            `}
          >
            <div className="relative mx-auto lg:mx-0">
              <img
                src={user.profilePic || "/avatar.png"}
                alt={user.name}
                className="size-12 object-cover rounded-full"
              />
               {isOnline && (
                <span
                  className="absolute bottom-0 right-0 size-3 bg-green-500 
                  rounded-full ring-2 ring-zinc-900"
                />
              )}
              
              {unreadCounts[user._id] > 0 &&(
              <div className="lg:hidden flex absolute -top-2 left-8 rounded-full bg-primary/80 size-6 items-center justify-center p-2 px-3">
                  <span className=" text-[0.9rem] text-white">
                    {unreadCounts[user._id] > 9 ? "9+" : unreadCounts[user._id]}
                  </span>
              </div>
              )}
              
            </div>

            {/* User info - only visible on larger screens */}
            <div className="hidden lg:block text-left min-w-0 pr-8">
              <div className="font-medium truncate">{user.fullName}</div>
              {isPeerTyping ? (
                <div className="text-sm text-emerald-500 font-medium italic truncate">
                  {peerActivity === "recording" ? "recording audio..." : "typing..."}
                </div>
              ) : (
                <div className="text-sm text-zinc-400">
                  {isOnline ? "Online" : "Offline"}
                </div>
              )}
            </div>

            {unreadCounts[user._id] > 0 &&(
              <div className="hidden lg:flex absolute right-5 rounded-full bg-primary/80 size-6 items-center justify-center p-2 px-3">
                  <span className=" text-[0.9rem] text-white">
                    {unreadCounts[user._id] > 9 ? "9+" : unreadCounts[user._id]}
                  </span>
              </div>
            )}

          </button>
          );
        })}

        {showOnlineOnly && filterdUsers.length === 0 && (
          <div className="text-center text-zinc-500 py-4">No online Friends</div>
        )}

        {visibleFriends.length === 0 && !showOnlineOnly && (
          <div className="text-center text-zinc-500 py-4">You don't have any friends</div>
        )}
      </div>
    </aside>
  )
}

export default Sidebar;