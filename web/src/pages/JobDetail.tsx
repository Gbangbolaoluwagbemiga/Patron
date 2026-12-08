import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useDaemon } from "../daemon-context";
import { DecisionCard, JudgingCountdown, MilestoneList, PaymentCard, timeAgo } from "../components";
import { daysOverdue, displayStatus, judgingAt, parseBrief } from "../types";
import { DAEMON_URL } from "../api";
import { IconBrain, IconCheck, IconCoin, IconScroll, IconSplit } from "../Icon";

/** One milestone as the chain actually has it — including what was delivered. */
interface DeliveredMilestone {
  index: number;
  planned: string;
  amount: number | null;
  status: string;
  statusCode: number;
  submittedAt: number | null;
  approvedAt: number | null;
  delivered: string | null;
  links: string[];
}

export default function JobDetail() {
  const { escrowId } = useParams();
  const { tasks, decisions, payments } = useDaemon();

  // The work itself, for the person who paid for it. Polled rather than pushed:
  // it changes a handful of times in a job's life, and the SSE stream carries
  // events rather than the contents of a delivery.
  const [work, setWork] = useState<DeliveredMilestone[]>([]);
  useEffect(() => {
    if (!escrowId) return;
    const load = () =>
      fetch(`${DAEMON_URL}/api/jobs/work?escrowId=${escrowId}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d?.milestones && setWork(d.milestones))
        .catch(() => {});
    void load();
    const t = window.setInterval(load, 15_000);
    return () => window.clearInterval(t);
  }, [escrowId]);

  /*
   * The dispute, if there is one.
   *
   * A judge reading a commission needs the whole story in one place: what
   * was asked for, what was delivered, why it was rejected, what each side
   * then said about it, who was drawn to decide and how they ruled. Without
   * this the page stopped at "rejected" and the most interesting half of the
   * record lived on another route entirely.
   */
  const [dispute, setDispute] = useState<any | null>(null);
  useEffect(() => {
    if (!escrowId) return;
    const load = () =>
      fetch(`${DAEMON_URL}/api/disputes`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => setDispute((d?.disputes ?? []).find((x: any) => x.escrowId === escrowId) ?? null))
        .catch(() => {});
    void load();
    const t = window.setInterval(load, 15_000);
    return () => window.clearInterval(t);
  }, [escrowId]);

  const delivered = work.filter((m) => m.delivered);

  const task = tasks.find((t) => t.escrowId === escrowId);

  if (!task) {
    return (
      <div className="page">
        <Link className="tx-link" to="/jobs">
          ← back to Open Commissions
        </Link>
        <div className="empty" style={{ marginTop: 20 }}>
          Job #{escrowId} not found (yet — if you just posted it, give the daemon a moment and refresh).
        </div>
      </div>
    );
  }

  const brief = parseBrief(task);
  const jobDecisions = decisions.filter((d) => d.task_id === escrowId);
  const jobPayments = payments.filter((p) => p.escrow_id === escrowId);

  return (
    <div className="page">
      <Link className="tx-link" to="/jobs">
        ← back to Open Commissions
      </Link>

      <div className="page-header" style={{ marginTop: 12 }}>
        <h1>{brief?.title ?? task.instruction}</h1>
      </div>

      <div className="card-row" style={{ marginBottom: 20 }}>
        <span className={`badge ${task.clientType}`}>{task.clientType === "agent" ? "AI Agent client" : "Human client"}</span>
        {(() => {
          const d = displayStatus(task);
          return (
            <span className={`badge status-${d.tone}`} title={d.overdue ? `${daysOverdue(task)} day(s) past the ${parseBrief(task)?.durationDays}-day window this brief asked for` : undefined}>
              {d.label}
            </span>
          );
        })()}
        <span>escrow #{task.escrowId}</span>
        <span>{timeAgo(task.createdAt)}</span>
      </div>

      {/* Only while it is still taking applicants — once someone is hired the
          question stops being "when is it judged" and starts being "where is
          my work", which the panels below answer. */}
      {brief && task.status === "posted" && (
        <JudgingCountdown
          closesAt={judgingAt(task, brief)}
          applicants={jobDecisions.filter((d) => d.type === "application_scored").length}
        />
      )}

      {!brief ? (
        <div className="empty">Brief still generating…</div>
      ) : (
        <div className="grid-2">
          <div className="panel">
            <h2>
              <IconScroll size={15} /> Acceptance Brief
            </h2>
            <div className="panel-body">
              <div className="brief-field">
                <div className="brief-label">Instruction</div>
                <div>{task.instruction}</div>
              </div>
              <div className="brief-field">
                <div className="brief-label">Budget / Duration</div>
                <div>
                  ${brief.budget} USDC · {brief.durationDays} day(s) · up to {brief.revisionRounds} revision round(s)
                </div>
              </div>
              <div className="brief-field">
                <div className="brief-label">Deliverable Format</div>
                <div>{brief.deliverableFormat}</div>
              </div>
              <div className="brief-field">
                <div className="brief-label">Acceptance Criteria</div>
                <ul className="criteria-list">
                  {brief.criteria.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              </div>
              <div className="brief-field">
                <div className="brief-label">Criteria hash (on-chain, in projectDescription)</div>
                <code className="treasury-address">{brief.briefHash}</code>
              </div>
            </div>
          </div>

          <div className="panel">
            <h2>
              <IconSplit size={15} /> Milestones — how the budget is split
            </h2>
            <div className="panel-body">
              <MilestoneList task={task} payments={jobPayments} />
            </div>
          </div>
        </div>
      )}

      {/* The delivered work.
          This is what the client actually bought, and until now there was
          nowhere to collect it: the submission went on-chain, was read by the
          reviewer, and was never shown to anyone. Approved and paid, with the
          logo nowhere in sight. */}
      <div className="panel" style={{ marginTop: 20 }}>
        <h2>
          <IconCheck size={15} /> The delivered work
          {delivered.length > 0 && (
            <span className="panel-header-link" style={{ color: "var(--faint)" }}>
              {delivered.length} of {work.length} delivered
            </span>
          )}
        </h2>
        <div className="panel-body">
          {delivered.length === 0 ? (
            <div className="empty">
              Nothing delivered yet. When the freelancer sends their work it appears here — the file, the link, and
              whether the guild master accepted it.
            </div>
          ) : (
            delivered.map((m) => (
              <div className="milestone" key={m.index} style={{ marginBottom: 12 }}>
                <div className="milestone-index">{m.index + 1}</div>
                <div className="milestone-body">
                  <div className="milestone-desc">{m.planned || `Milestone ${m.index + 1}`}</div>

                  <div className="brief-field" style={{ marginTop: 8 }}>
                    <div className="brief-label">What was delivered</div>
                    <div style={{ whiteSpace: "pre-wrap" }}>{m.delivered}</div>
                  </div>

                  {m.links.length > 0 && (
                    <div className="brief-field">
                      <div className="brief-label">{m.links.length === 1 ? "The file" : "The files"}</div>
                      {m.links.map((l) => (
                        <div key={l}>
                          <a className="tx-link" href={l} target="_blank" rel="noreferrer">
                            {l.length > 64 ? `${l.slice(0, 64)}…` : l} ↗
                          </a>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="milestone-meta">
                    {m.amount != null && <span className="amount">${m.amount}</span>}
                    <span className={`milestone-state milestone-state-${m.statusCode === 2 ? "paid" : "pending"}`}>{m.status}</span>
                    {m.submittedAt && <span>sent {timeAgo(m.submittedAt)}</span>}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {dispute && (
        <div className="panel" style={{ marginTop: 20 }}>
          <h2>⚖️ This entry went to a dispute panel</h2>
          <div className="panel-body">
            <p style={{ margin: "0 0 10px", lineHeight: 1.6 }}>
              <b>Raised by the {dispute.raisedBy}:</b> “{dispute.reason}”
            </p>
            <p style={{ margin: "0 0 14px", fontFamily: "ui-monospace, monospace", fontSize: 12.5, color: "var(--muted)", wordBreak: "break-all" }}>
              Panel drawn from finalized Concordium block {dispute.seedBlockHash} at height {dispute.seedBlockHeight}.
              Patron did not choose it — recompute the shuffle and check.
            </p>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>
              {dispute.panel.map((p: any) => {
                const v = dispute.votes.find((x: any) => x.arbiter === p.handle);
                return (
                  <span key={p.id} className="pill">
                    {p.handle} · {v ? v.verdict : "yet to rule"}
                  </span>
                );
              })}
            </div>

            <h3 style={{ fontSize: 14, margin: "0 0 8px" }}>What each side said</h3>
            {dispute.statements.length === 0 ? (
              <div className="empty">Nothing on the record yet.</div>
            ) : (
              dispute.statements.map((st: any) => (
                <div key={st.id} style={{ borderLeft: "2px solid var(--line)", padding: "2px 0 2px 14px", margin: "0 0 14px" }}>
                  <div style={{ fontSize: 13 }}>
                    <b>{st.handle ?? st.account.slice(0, 10) + "…"}</b>{" "}
                    <span style={{ color: "var(--muted)" }}>the {st.role}</span>{" "}
                    <span style={{ color: "var(--muted)", fontFamily: "ui-monospace, monospace", fontSize: 11.5 }}>
                      {st.account.slice(0, 14)}…
                    </span>
                  </div>
                  <p style={{ margin: "5px 0 0", fontSize: 14, lineHeight: 1.6 }}>{st.body}</p>
                  {st.evidence?.length > 0 && (
                    <ul style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 13 }}>
                      {st.evidence.map((u: string) => (
                        <li key={u}>
                          <a href={u} target="_blank" rel="noreferrer noopener">{u}</a>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))
            )}

            <h3 style={{ fontSize: 14, margin: "16px 0 8px" }}>How they ruled</h3>
            {dispute.votes.length === 0 ? (
              <div className="empty">No rulings signed yet.</div>
            ) : (
              dispute.votes.map((v: any, i: number) => (
                <div key={i} style={{ borderLeft: "2px solid var(--accent, #e3b23c)", padding: "2px 0 2px 14px", margin: "0 0 14px" }}>
                  <div style={{ fontSize: 13 }}>
                    <b>{v.arbiter}</b> <span style={{ color: "var(--muted)" }}>voted {v.verdict}</span>
                  </div>
                  <p style={{ margin: "5px 0 0", fontSize: 14, lineHeight: 1.6 }}>{v.reasoning}</p>
                </div>
              ))
            )}
            {dispute.outcome && (
              <p style={{ marginTop: 14 }}>
                {/* The same correction as on /disputes, which this page was
                    missed out of: Patron did NOT execute this. Settling an
                    escrow calls resolveDispute on SecureFlow, which only an
                    arbiter authorised on that contract may call, and Patron
                    deliberately is not one — it is the party holding the
                    money. Two pages telling different stories about the same
                    ruling is worse than either story. */}
                <b>Outcome: {String(dispute.outcome).toUpperCase()}</b> — the panel's, not Patron's. Patron had no
                vote, and cannot move the escrow itself: that call belongs to an arbiter authorised on the contract.
              </p>
            )}
          </div>
        </div>
      )}

      <div className="grid-2" style={{ marginTop: 20 }}>
        <div className="panel">
          <h2>
            <IconBrain size={15} /> The guild master's hand, on this entry
          </h2>
          <div className="panel-body">
            {jobDecisions.length === 0 ? (
              <div className="empty">No decisions yet.</div>
            ) : (
              jobDecisions.map((d) => <DecisionCard key={d.id} decision={d} />)
            )}
          </div>
        </div>
        <div className="panel">
          <h2>
            <IconCoin size={15} /> Monies against this entry
          </h2>
          <div className="panel-body">
            {jobPayments.length === 0 ? (
              <div className="empty">No payments yet.</div>
            ) : (
              jobPayments.map((p) => <PaymentCard key={p.id} payment={p} />)
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
