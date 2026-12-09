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
import { createPortal } from "react-dom";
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
  panel: "⚖️",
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
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const workerIdRef = useRef<string>("");
  /*
   * Measured, not CSS-anchored.
   *
   * The panel was absolutely positioned inside the rail at left:0, so a
   * 380px drawer hanging off a 240px rail ran straight off the left edge of
   * the screen — and off a COLLAPSED rail it was worse. The rail's width is
   * a layout detail this component should not have to know, so it reads the
   * button's actual position instead and places itself beside it in viewport
   * space, clamped so it can never leave the window.
   */
  const [pos, setPos] = useState<{ left: number; bottom: number }>({ left: 76, bottom: 16 });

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

  function place() {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const W = Math.min(380, window.innerWidth - 32);
    setPos({
      left: Math.max(12, Math.min(r.right + 12, window.innerWidth - W - 12)),
      bottom: Math.max(12, window.innerHeight - r.bottom),
    });
  }

  /* Re-measure while it is open: collapsing the rail or resizing the window
     both move the button out from under a panel pinned to stale numbers. */
  useEffect(() => {
    if (!open) return;
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, collapsed]);

  async function toggle() {
    const next = !open;
    if (next) place();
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

  /*
   * Signed out, the bell used to disappear completely — and a missing bell is
   * indistinguishable from a bell with nothing in it. Someone looking at a
   * dispute they are a party to, not signed in on that browser, concluded
   * Patron had never notified them; it had, into an inbox the page was not
   * showing. Say so instead of rendering nothing.
   */
  if (!workerId) {
    return (
      <a className="inbox-signedout" href="/work" title="Sign in to see your notifications">
        <span className="nav-link-icon" aria-hidden="true">
          🔔
        </span>
        <span className="nav-link-label">Sign in for alerts</span>
        {collapsed && <span className="nav-tip">Sign in to see your notifications</span>}
      </a>
    );
  }

  return (
    <div className="inbox">
      <button ref={btnRef} className="inbox-btn" onClick={() => void toggle()} title="Notifications">
        <span className="nav-link-icon" aria-hidden="true">
          🔔
        </span>
        <span className="nav-link-label">Notifications</span>
        {unread > 0 && <span className="inbox-badge">{unread > 9 ? "9+" : unread}</span>}
        {collapsed && <span className="nav-tip">Notifications{unread > 0 ? ` (${unread})` : ""}</span>}
      </button>

      {/*
        Rendered into document.body, not here.

        position:fixed is only fixed to the VIEWPORT when no ancestor creates
        a containing block — a transform, filter or will-change anywhere up
        the rail does it, and then the panel is positioned against the rail
        and cropped by its overflow. It measured 380px wide and painted 272,
        with the page visible through the missing third. A portal puts it
        beyond anything that can clip it.
      */}
      {open && createPortal(
        <div className="inbox-panel" ref={panelRef} style={{ left: pos.left, bottom: pos.bottom }}>
          <div className="inbox-head">
            <span>Notifications</span>
            <button className="inbox-x" onClick={() => setOpen(false)} aria-label="Close">
              ×
            </button>
          </div>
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
        </div>,
        document.body,
      )}

      <style>{`
        .inbox { position: relative; }
        .inbox-btn {
          display: flex; align-items: center; gap: 10px; width: 100%;
          background: transparent; border: 0; cursor: pointer;
          color: var(--fg); font: inherit; padding: 9px 10px; border-radius: 10px;
        }
        .inbox-btn:hover { background: rgba(255,255,255,.05); }
        /*
          Signed out, this sat next to the Telegram button as a bare
          underlined link — the only unstyled thing in the rail, and it read
          as a mistake rather than an invitation. It is the same KIND of
          control as the button beside it, so it gets the same shape: quieter,
          because it is a prompt rather than a destination.
        */
        .inbox-signedout {
          display: flex; align-items: center; gap: 11px;
          padding: 11px 13px; border-radius: 10px;
          font-size: 13.5px; font-weight: 600;
          color: var(--muted); text-decoration: none;
          background: transparent;
          border: 1px dashed color-mix(in srgb, var(--gold) 26%, transparent);
          transition: color .18s ease, background .18s ease, border-color .18s ease, transform .18s ease;
        }
        .inbox-signedout:hover {
          color: var(--gold);
          background: var(--gold-dim);
          border-color: color-mix(in srgb, var(--gold) 50%, transparent);
          border-style: solid;
          transform: translateY(-1px);
        }
        .inbox-signedout .nav-link-icon { width: 20px; filter: grayscale(1); opacity: .75; transition: filter .18s ease, opacity .18s ease; }
        .inbox-signedout:hover .nav-link-icon { filter: none; opacity: 1; }
        .inbox-badge {
          margin-left: auto; min-width: 20px; text-align: center;
          background: var(--accent, #e3b23c); color: #11151f;
          border-radius: 999px; font-size: 11px; font-weight: 700; padding: 2px 6px;
        }
        .inbox-panel {
          position: fixed;
          width: min(380px, calc(100vw - 24px)); max-height: min(62vh, 560px);
          overflow-y: auto; z-index: 400;
          background: color-mix(in srgb, var(--panel, #10141d) 94%, black);
          border: 1px solid var(--line);
          border-radius: 14px; box-shadow: 0 24px 70px rgba(0,0,0,.6); padding: 6px;
          /* Long titles were running straight out of the panel because flex
             children do not shrink below their content width on their own. */
          overflow-x: hidden; box-sizing: border-box;
          animation: inbox-in .16s ease-out;
        }
        @keyframes inbox-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
        .inbox-head {
          position: sticky; top: 0; z-index: 1;
          display: flex; align-items: center; justify-content: space-between;
          font-size: 11px; letter-spacing: .08em; text-transform: uppercase;
          color: var(--muted); padding: 10px 12px 8px;
          background: inherit; border-bottom: 1px solid var(--line); margin-bottom: 4px;
        }
        .inbox-x {
          background: transparent; border: 0; color: var(--muted);
          font-size: 18px; line-height: 1; cursor: pointer; padding: 0 2px;
        }
        .inbox-x:hover { color: var(--fg); }
        .inbox-empty { color: var(--muted); font-size: 13px; line-height: 1.55; margin: 0; padding: 4px 12px 14px; }
        .inbox-item {
          display: block; padding: 11px 12px; border-radius: 9px; min-width: 0;
          color: var(--fg); text-decoration: none; border-left: 2px solid transparent;
        }
        .inbox-item:hover { background: rgba(255,255,255,.05); }
        .inbox-item.unread { border-left-color: var(--accent, #e3b23c); }
        .inbox-item-head { display: flex; gap: 8px; align-items: baseline; font-size: 13.5px; min-width: 0; }
        .inbox-item-head strong { min-width: 0; overflow-wrap: anywhere; }
        .inbox-item p { margin: 5px 0 0; color: var(--muted); font-size: 12.5px; line-height: 1.5; white-space: pre-line; overflow-wrap: anywhere; }
        .inbox-item time { display: block; margin-top: 6px; color: var(--muted); font-size: 11px; opacity: .8; }
      `}</style>
    </div>
  );
}
