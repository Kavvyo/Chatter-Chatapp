import { useState } from "react";
import { Link } from "react-router-dom";
import { THEMES } from "../constants";
import { useThemeStore } from "../store/useThemeStore";
import { usePrivacyStore } from "../store/usePrivacyStore";
import { BellOff, Clock, EyeOff, Mail, Send, ShieldCheck, UserX, X } from "lucide-react";

const PREVIEW_MESSAGES = [
  { id: 1, content: "Hey! How's it going?", isSent: false },
  { id: 2, content: "I'm doing great! Just working on some new features.", isSent: true },
];

const WEB_ICON_PRESETS = [
  { id: "default", label: "Chatter", title: "Chatter", iconUrl: "" },
  {
    id: "notes",
    label: "Notes",
    title: "Notes",
    iconUrl:
      "data:image/svg+xml," +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#F59E0B"/><path d="M18 18h28v28H18z" fill="none" stroke="#fff" stroke-width="4"/><path d="M24 27h16M24 35h12" stroke="#fff" stroke-width="4" stroke-linecap="round"/></svg>'
      ),
  },
  {
    id: "calculator",
    label: "Calculator",
    title: "Calculator",
    iconUrl:
      "data:image/svg+xml," +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2563EB"/><rect x="18" y="14" width="28" height="10" rx="2" fill="#fff"/><circle cx="23" cy="34" r="3" fill="#fff"/><circle cx="32" cy="34" r="3" fill="#fff"/><circle cx="41" cy="34" r="3" fill="#fff"/><circle cx="23" cy="44" r="3" fill="#fff"/><circle cx="32" cy="44" r="3" fill="#fff"/><circle cx="41" cy="44" r="3" fill="#fff"/></svg>'
      ),
  },
  {
    id: "study",
    label: "Study",
    title: "Study",
    iconUrl:
      "data:image/svg+xml," +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#7C3AED"/><path d="M16 20l16-6 16 6-16 6z" fill="#fff"/><path d="M22 25v14c0 3 4 6 10 6s10-3 10-6V25" fill="none" stroke="#fff" stroke-width="4"/></svg>'
      ),
  },
];

function PrivacyToggleRow({ icon, title, badgeText, checked, description, onChange }) {
  return (
    <label className="flex items-center justify-between gap-4 p-4 rounded-2xl bg-base-200/80 border border-base-300 cursor-pointer">
      <div className="flex items-start gap-3.5 min-w-0">
        <div className="size-10 rounded-xl bg-primary/15 text-primary flex items-center justify-center shrink-0 mt-0.5">
          {icon}
        </div>
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-sm sm:text-base">{title}</span>
            <span
              className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${
                checked ? "bg-primary/15 text-primary" : "bg-base-300 text-base-content/60"
              }`}
            >
              {badgeText}
            </span>
          </div>
          <p className="text-xs sm:text-sm text-base-content/65 leading-relaxed">{description}</p>
        </div>
      </div>

      <input
        type="checkbox"
        className="toggle toggle-primary shrink-0"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}

const SettingsPage = () => {
  const { theme, resolvedTheme, setTheme } = useThemeStore();
  const {
    protectScreenshots,
    setProtectScreenshots,
    hideActiveStatus,
    setHideActiveStatus,
    hideLastSeen,
    setHideLastSeen,
    isPublic,
    setIsPublic,
    hideEmail,
    setHideEmail,
    muteAllNotifications,
    setMuteAllNotifications,
    appTitle,
    appIconUrl,
    setWebBranding,
  } = usePrivacyStore();
  const [titleInput, setTitleInput] = useState(appTitle || "Chatter");
  const [iconInput, setIconInput] = useState(appIconUrl || "");

  return (
    <div className="min-h-screen container mx-auto px-4 pt-20 pb-10 max-w-5xl">
      <div className="space-y-8">
        {/* Privacy Section */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex flex-col gap-1">
              <h2 className="text-lg font-semibold">Privacy & Visibility</h2>
              <p className="text-sm text-base-content/70">
                Control screenshot protection, online visibility, and public search
              </p>
            </div>
            <Link
              to="/"
              className="flex justify-center items-center rounded-full size-8 lg:size-10 border-2 border-base-300 hover:border-error transition-colors"
              aria-label="Close settings"
            >
              <X className="size-4" />
            </Link>
          </div>

          <div className="space-y-2.5">
            <PrivacyToggleRow
              icon={<BellOff className="size-5" />}
              title="Turn Off All Notifications"
              badgeText={muteAllNotifications ? "Muted" : "Active"}
              checked={muteAllNotifications}
              description="Silence all message and incoming call push notifications & ring alerts across devices."
              onChange={setMuteAllNotifications}
            />
            <PrivacyToggleRow
              icon={<ShieldCheck className="size-5" />}
              title="Screenshot Protection"
              badgeText={protectScreenshots ? "Protected" : "Off"}
              checked={protectScreenshots}
              description="Prevent people you chat or call with from taking screenshots or saving media in your chats and calls."
              onChange={setProtectScreenshots}
            />
            <PrivacyToggleRow
              icon={<EyeOff className="size-5" />}
              title="Hide Active Status"
              badgeText={hideActiveStatus ? "Hidden" : "Visible"}
              checked={hideActiveStatus}
              description="Stop showing others when you are online (you still see theirs)."
              onChange={setHideActiveStatus}
            />
            <PrivacyToggleRow
              icon={<Clock className="size-5" />}
              title="Hide Last Seen"
              badgeText={hideLastSeen ? "Hidden" : "Visible"}
              checked={hideLastSeen}
              description="Hide your last active timestamp from others."
              onChange={setHideLastSeen}
            />
            <PrivacyToggleRow
              icon={<Mail className="size-5" />}
              title="Hide Email"
              badgeText={hideEmail ? "Hidden" : "Visible"}
              checked={hideEmail}
              description="Hide your email address from other people."
              onChange={setHideEmail}
            />
            <PrivacyToggleRow
              icon={<UserX className="size-5" />}
              title="Hide from Find Friends"
              badgeText={!isPublic ? "Hidden" : "Public"}
              checked={!isPublic}
              description="Hide your profile when others search or browse Find Friends (friends unaffected)."
              onChange={(hide) => setIsPublic(!hide)}
            />
          </div>
        </div>

        {/* Browser Tab Title & Icon */}
        <div className="space-y-3">
          <div className="flex flex-col gap-1">
            <h2 className="text-lg font-semibold">Browser Tab Name & Icon</h2>
            <p className="text-sm text-base-content/70">
              Customize how Chatter appears in your browser tab title & favicon
            </p>
          </div>

          <div className="p-4 rounded-2xl bg-base-200/80 border border-base-300 space-y-4">
            <div className="flex flex-wrap gap-2">
              {WEB_ICON_PRESETS.map((preset) => {
                const isSelected = appTitle === preset.title && appIconUrl === preset.iconUrl;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      setTitleInput(preset.title);
                      setIconInput(preset.iconUrl);
                      setWebBranding({ appTitle: preset.title, appIconUrl: preset.iconUrl });
                    }}
                    className={`btn btn-sm ${isSelected ? "btn-primary" : "btn-outline"}`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-base-content/70">Tab Name</label>
                <input
                  type="text"
                  className="input input-bordered input-sm w-full"
                  placeholder="Chatter"
                  value={titleInput}
                  onChange={(e) => setTitleInput(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-base-content/70">
                  Custom Icon URL (optional)
                </label>
                <input
                  type="url"
                  className="input input-bordered input-sm w-full"
                  placeholder="Leave blank for default icon"
                  value={iconInput}
                  onChange={(e) => setIconInput(e.target.value)}
                />
              </div>
            </div>

            <button
              type="button"
              onClick={() => setWebBranding({ appTitle: titleInput, appIconUrl: iconInput })}
              className="btn btn-primary btn-sm"
            >
              Apply Tab Branding
            </button>
          </div>
        </div>

        {/* Theme Section */}
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold">Theme</h2>
          <p className="text-sm text-base-content/70">Choose a theme for your chat interface</p>
        </div>

        <div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 gap-2">
          {THEMES.map((t) => (
            <button
              key={t}
              className={`
                group flex flex-col items-center gap-1.5 p-2 rounded-xl transition-all liquid-press
                ${theme === t ? "bg-base-200 ring-2 ring-primary" : "hover:bg-base-200/60"}
              `}
              onClick={() => setTheme(t)}
            >
              <div
                className="relative h-8 w-full rounded-lg overflow-hidden border border-base-content/10"
                data-theme={t === "auto" ? resolvedTheme || "dark" : t}
              >
                <div className="absolute inset-0 grid grid-cols-4 gap-px p-1">
                  <div className="rounded bg-primary"></div>
                  <div className="rounded bg-secondary"></div>
                  <div className="rounded bg-accent"></div>
                  <div className="rounded bg-neutral"></div>
                </div>
              </div>
              <span className="text-[11px] font-medium truncate w-full text-center">
                {t === "auto" ? "Auto" : t === "light" ? "Alabaster" : t === "dark" ? "Obsidian" : t.charAt(0).toUpperCase() + t.slice(1)}
              </span>
            </button>
          ))}
        </div>

        {/* Preview Section */}
        <h3 className="text-lg font-semibold mb-3">Preview</h3>
        <div className="rounded-xl border border-base-300 overflow-hidden bg-base-100 shadow-lg">
          <div className="p-4 bg-base-200">
            <div className="max-w-lg mx-auto">
              {/* Mock Chat UI */}
              <div className="bg-base-100 rounded-xl shadow-sm overflow-hidden">
                {/* Chat Header */}
                <div className="px-4 py-3 border-b border-base-300 bg-base-100">
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-full bg-primary flex items-center justify-center text-primary-content font-medium">
                      J
                    </div>
                    <div>
                      <h3 className="font-medium text-sm">John Doe</h3>
                      <p className="text-xs text-base-content/70">Online</p>
                    </div>
                  </div>
                </div>

                {/* Chat Messages */}
                <div className="p-4 space-y-4 min-h-[200px] max-h-[200px] overflow-y-auto bg-base-100">
                  {PREVIEW_MESSAGES.map((message) => (
                    <div
                      key={message.id}
                      className={`flex ${message.isSent ? "justify-end" : "justify-start"}`}
                    >
                      <div
                        className={`
                          max-w-[80%] rounded-xl p-3 shadow-sm
                          ${message.isSent ? "bg-primary text-primary-content" : "bg-base-200"}
                        `}
                      >
                        <p className="text-sm">{message.content}</p>
                        <p
                          className={`
                            text-[10px] mt-1.5
                            ${message.isSent ? "text-primary-content/70" : "text-base-content/70"}
                          `}
                        >
                          12:00 PM
                        </p>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Chat Input */}
                <div className="p-4 border-t border-base-300 bg-base-100">
                  <div className="flex gap-2">
                    <input
                      type="text"
                      className="input input-bordered flex-1 text-sm h-10"
                      placeholder="Type a message..."
                      value="This is a preview"
                      readOnly
                    />
                    <button className="btn btn-primary h-10 min-h-0">
                      <Send size={18} />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
export default SettingsPage;