import { useEffect, useState } from "react";
import { useChatStore } from "../store/useChatStore";
import { useAuthStore } from "../store/useAuthStore";
import { useFriendsStore } from "../store/useFriendsStore";
import Sidebar from "../components/Sidebar";
import MobileSidebar from "../components/MobileSidebar";
import NoChatSelected from "../components/NoChatSelected";
import ChatContainer from "../components/ChatContainer";

function useIsMobileViewport() {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 639px)").matches : false
  );

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const mq = window.matchMedia("(max-width: 639px)");
    const onChange = (e) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    if (mq.addEventListener) {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  return isMobile;
}

function HomePage() {
  const selectedUser = useChatStore((s) => s.selectedUser);
  const subscribeToMessages = useChatStore((s) => s.subscribeToMessages);
  const unSubscribeFromMessages = useChatStore((s) => s.unSubscribeFromMessages);
  const fetchUnreadCounts = useChatStore((s) => s.fetchUnreadCounts);
  const subscribeToFriendReqests = useFriendsStore((s) => s.subscribeToFriendReqests);
  const unSubscribeFromFriendReqests = useFriendsStore((s) => s.unSubscribeFromFriendReqests);
  const getPendingRequests = useFriendsStore((s) => s.getPendingRequests);
  const socket = useAuthStore((s) => s.socket);
  const isMobile = useIsMobileViewport();

  // Re-bind listeners whenever socket instance initializes or changes (fixes silent missed attachment)
  useEffect(() => {
    if (!socket) return undefined;
    subscribeToMessages();
    subscribeToFriendReqests();

    return () => {
      unSubscribeFromMessages();
      unSubscribeFromFriendReqests();
    };
  }, [
    socket,
    subscribeToMessages,
    subscribeToFriendReqests,
    unSubscribeFromMessages,
    unSubscribeFromFriendReqests,
  ]);

  useEffect(() => {
    getPendingRequests();
    fetchUnreadCounts();
  }, [getPendingRequests, fetchUnreadCounts]);

  return (
    <div className="h-screen bg-base-200">
      <div className="flex items-center justify-center pt-20 px-4 max-sm:px-2">
        <div className="bg-base-100 rounded-lg shadow-xl w-full max-w-7xl h-[calc(100vh-6rem)]">
          {!isMobile ? (
            <div className="flex h-full rounded-lg overflow-hidden">
              <Sidebar />
              {!selectedUser ? <NoChatSelected /> : <ChatContainer />}
            </div>
          ) : (
            <div className="flex relative h-full">
              <MobileSidebar />
              {selectedUser && (
                <div className="bg-base-200 absolute inset-0 min-h-full min-w-full flex justify-center items-center">
                  <ChatContainer />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default HomePage;
