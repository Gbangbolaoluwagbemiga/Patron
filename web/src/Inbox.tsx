/**
 * The notification inbox — the channel that works without Telegram.
 *
 * Patron could only notify people who had joined through Telegram: the send
 * path ended in `if (worker.channel === "telegram")` and dropped everything
 * else on the floor. A web contractor was never told they had been hired,
 * that their work was accepted, that a revision was wanted, that they had
 * been paid, or that their delivery had gone to a dispute panel — and the
 * dispute is the one with a closing window, so silence there costs them
 * their chance to answer rather than merely their patience.
 *
 * This needs nothing from the recipient: no app, no permission prompt, no
 * linked account. It is deliberately the dumbest thing that is always true.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { DAEMON_URL } from "./api";

interface Note {
  id: string;
  kind: string;
  title: string;
  body: string;
  href: string | null;
  escrowId: string | null;
  read: boolean;
  at: string;
}

const ICON: Record<string, string> = {
  dispute: "⚖️",
  reviewed: "📝",
  paid: "💰",
  hired: "🎉",
};

export default function Inbox({ collapsed }: { collapsed: boolean }) {
  const [workerId, setWorkerId] = useState<string>("");
  const [notes, setNotes] = useState<Note[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const workerIdRef = useRef<string>("");

  /* Read the id on every poll, not once: signing in as another worker does
     not remount this component, and an inbox showing the previous person's
     notifications would be worse than showing none. */
  const load = useCallback(async () => {
    let id = "";
    try {
      id = window.localStorage.getItem("patron.worker.id") ?? "";
    } catch {
      /* private mode */
    }
    setWorkerId(id);
    workerIdRef.current = id;
    if (!id) {
      setNotes([]);
      setUnread(0);
      return;
    }
    try {
      const r = await fetch(`${DAEMON_URL}/api/notifications?workerId=${encodeURIComponent(id)}`);
      const b = await r.json();
      setNotes(Array.isArray(b.notifications) ? b.notifications : []);
      setUnread(Number(b.unread ?? 0));
    } catch {
      /* The inbox is an extra. Failing to read it must not break the rail. */
    }
  }, []);

  useEffect(() => {
    void load();

    /*
     * Live, over the stream the app already keeps open.
     *
     * Polling every 20s meant "you were drawn onto a panel" could sit unseen
     * for most of a minute, and the dispute record closes on the first
     * ruling — so the one notification that is actually racing a deadline
     * was the one delivered slowest. The daemon pushes only the address a
     * notification is for; the body is fetched over the authenticated
     * endpoint, so nothing private rides the public stream.
     */
    const es = new EventSource(`${DAEMON_URL}/events`);
    es.onmessage = (e) => {
      try {
        const ev = JSON.parse(e.data);
        if (ev?.type !== "notification") return;
        const mine = (window.localStorage.getItem("patron.worker.id") ?? "") === workerIdRef.current;
        if (!mine && workerIdRef.current) return;
        void load();
      } catch {
        /* a malformed frame is not worth breaking the rail over */
      }
    };

    /* A slow heartbeat still runs: EventSource can be dropped by a proxy
       without firing onerror, and a bell that silently stops is worse than
       one that is occasionally late. */
    const t = window.setInterval(() => void load(), 60_000);
    return () => {
      es.close();
      window.clearInterval(t);
    };
  }, [load]);

  /* Click-away. A panel you cannot dismiss without finding the same button
     again is a panel people leave open and then complain about. */
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next && unread > 0 && workerId) {
      /* Optimistic: the badge clearing instantly is the point of opening it.
         If the POST fails the next poll puts the count back, honestly. */
      setUnread(0);
      try {
        await fetch(`${DAEMON_URL}/api/notifications/read`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workerId }),
        });
      } catch {
        void load();
      }
    }
  }

  if (!workerId) return null;

  return (
    <div className="inbox" ref={panelRef}>
      <button className="inbox-btn" onClick={() => void toggle()} title="Notifications">
        <span className="nav-link-icon" aria-hidden="true">
          🔔
        </span>
        <span className="nav-link-label">Notifications</span>
        {unread > 0 && <span className="inbox-badge">{unread > 9 ? "9+" : unread}</span>}
        {collapsed && <span className="nav-tip">Notifications{unread > 0 ? ` (${unread})` : ""}</span>}
      </button>

      {open && (
        <div className="inbox-panel">
          <div className="inbox-head">Notifications</div>
          {notes.length === 0 ? (
            <p className="inbox-empty">
              Nothing yet. You'll be told here when you're hired, when your work is reviewed or paid, and if a
              delivery goes to a dispute panel.
            </p>
          ) : (
            notes.map((n) => (
              <a
                key={n.id}
                className={`inbox-item${n.read ? "" : " unread"}`}
                href={n.href ?? "#"}
                onClick={() => setOpen(false)}
              >
                <div className="inbox-item-head">
                  <span aria-hidden="true">{ICON[n.kind] ?? "•"}</span>
                  <strong>{n.title}</strong>
                </div>
                <p>{n.body.length > 260 ? n.body.slice(0, 260) + "…" : n.body}</p>
                <time>{new Date(n.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</time>
              </a>
            ))
          )}
        </div>
      )}

      <style>{`
        .inbox { position: relative; }
        .inbox-btn {
          display: flex; align-items: center; gap: 10px; width: 100%;
          background: transparent; border: 0; cursor: pointer;
          color: var(--fg); font: inherit; padding: 9px 10px; border-radius: 10px;
        }
        .inbox-btn:hover { background: rgba(255,255,255,.05); }
        .inbox-badge {
          margin-left: auto; min-width: 20px; text-align: center;
          background: var(--accent, #e3b23c); color: #11151f;
          border-radius: 999px; font-size: 11px; font-weight: 700; padding: 2px 6px;
        }
        .inbox-panel {
          position: absolute; bottom: calc(100% + 8px); left: 0;
          width: min(380px, 78vw); max-height: 56vh; overflow-y: auto; z-index: 60;
          background: var(--panel, #10141d); border: 1px solid var(--line);
          border-radius: 12px; box-shadow: 0 18px 50px rgba(0,0,0,.55); padding: 6px;
        }
        .inbox-head {
          font-size: 11px; letter-spacing: .08em; text-transform: uppercase;
          color: var(--muted); padding: 10px 12px 8px;
        }
        .inbox-empty { color: var(--muted); font-size: 13px; line-height: 1.55; margin: 0; padding: 4px 12px 14px; }
        .inbox-item {
          display: block; padding: 11px 12px; border-radius: 9px;
          color: var(--fg); text-decoration: none; border-left: 2px solid transparent;
        }
        .inbox-item:hover { background: rgba(255,255,255,.05); }
        .inbox-item.unread { border-left-color: var(--accent, #e3b23c); }
        .inbox-item-head { display: flex; gap: 8px; align-items: baseline; font-size: 13.5px; }
        .inbox-item p { margin: 5px 0 0; color: var(--muted); font-size: 12.5px; line-height: 1.5; white-space: pre-line; }
        .inbox-item time { display: block; margin-top: 6px; color: var(--muted); font-size: 11px; opacity: .8; }
      `}</style>
    </div>
  );
}
