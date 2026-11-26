"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import Link from "next/link";

interface NotificationItem {
  id: string;
  title: string;
  message: string;
  type: "INFO" | "WARNING" | "CRITICAL";
  read: boolean;
  createdAt: string;
}

export function NotificationPopover() {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [loading, setLoading] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const unreadCount = items.filter((n) => !n.read).length;

  const loadNotifications = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetch("/api/notifications", { credentials: "include" });
      if (res.ok) {
        const data = await res.json();
        setItems(Array.isArray(data) ? data : []);
      }
    } catch {
      // Graceful fallback
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadNotifications();
  }, [loadNotifications]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    if (open) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [open]);

  async function handleMarkAllRead() {
    try {
      await fetch("/api/notifications/read-all", { method: "POST", credentials: "include" });
      setItems((prev) => prev.map((n) => ({ ...n, read: true })));
    } catch {
      // Graceful error handling
    }
  }

  async function handleMarkRead(id: string) {
    try {
      await fetch(`/api/notifications/${id}/read`, { method: "PATCH", credentials: "include" });
      setItems((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)));
    } catch {
      // Graceful error handling
    }
  }

  return (
    <div className="relative" ref={containerRef}>
      <button
        onClick={() => {
          setOpen(!open);
          if (!open) loadNotifications();
        }}
        aria-label="Notifications"
        title="Notifications"
        className="relative flex items-center justify-center w-9 h-9 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>

        {unreadCount > 0 && (
          <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--red)] animate-pulse" />
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-80 sm:w-96 rounded-2xl bg-[var(--surface)] border border-[var(--border)] shadow-2xl z-50 overflow-hidden text-left animate-in fade-in zoom-in-95 duration-100">
          <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between bg-[var(--surface-2)]/50">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold font-display text-[var(--text-primary)]">Notifications</span>
              {unreadCount > 0 && (
                <span className="text-[10px] font-bold px-1.5 py-0.2 rounded-full bg-[var(--red)] text-white">
                  {unreadCount}
                </span>
              )}
            </div>

            {unreadCount > 0 && (
              <button
                onClick={handleMarkAllRead}
                className="text-[11px] font-semibold text-[var(--red-text)] hover:underline"
              >
                Mark all read
              </button>
            )}
          </div>

          <div className="max-h-80 overflow-y-auto divide-y divide-[var(--border)]">
            {loading && items.length === 0 ? (
              <div className="py-8 text-center text-xs text-[var(--text-muted)]">Loading notifications...</div>
            ) : items.length === 0 ? (
              <div className="py-8 text-center text-xs text-[var(--text-muted)]">No notifications yet</div>
            ) : (
              items.slice(0, 10).map((n) => {
                const isCrit = n.type === "CRITICAL";
                const isWarn = n.type === "WARNING";

                return (
                  <div
                    key={n.id}
                    onClick={() => handleMarkRead(n.id)}
                    className={`p-3.5 transition-colors cursor-pointer flex gap-3 ${
                      !n.read ? "bg-[var(--surface-2)]/40 hover:bg-[var(--surface-2)]" : "hover:bg-[var(--surface-2)]/20"
                    }`}
                  >
                    <div
                      className={`w-2 h-2 rounded-full mt-1.5 shrink-0 ${
                        isCrit ? "bg-rose-500" : isWarn ? "bg-amber-500" : "bg-sky-500"
                      }`}
                    />
                    <div className="flex-1 min-w-0">
                      <p className={`text-xs ${!n.read ? "font-bold text-[var(--text-primary)]" : "text-[var(--text-secondary)]"} truncate`}>
                        {n.title}
                      </p>
                      <p className="text-[11px] text-[var(--text-muted)] mt-0.5 line-clamp-2 leading-relaxed">
                        {n.message}
                      </p>
                      <span className="text-[10px] text-[var(--text-muted)] mt-1 block">
                        {new Date(n.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="p-2 border-t border-[var(--border)] bg-[var(--surface-2)]/30 text-center">
            <Link
              href="/dashboard/audit-logs"
              onClick={() => setOpen(false)}
              className="text-[11px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              View System Audit Logs →
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
