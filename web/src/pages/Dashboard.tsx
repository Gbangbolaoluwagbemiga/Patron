import { Link } from "react-router-dom";
import { useDaemon } from "../daemon-context";
import { PipelineFlow, PostQuest, StatsBar, TaskCard, Treasury } from "../components";
import { IconBolt, IconMap } from "../Icon";
import AgentIdentity from "../AgentIdentity";

export default function Dashboard() {
  const { tasks, decisions, payments, lastEvent, refresh, wallet, refreshWallet } = useDaemon();
  // Same rule as the commissions board: a "failed" row never opened an escrow,
  // so it isn't a commission and shouldn't be the first thing on the dashboard.
  const recent = tasks.filter((t) => t.status !== "failed").slice(0, 3);

  return (
    <div className="page">
      <div className="hero">
        {/* Three beats, one per line, deliberately.
            The old line — "Machines paying machines paying humans." — was valid
            English and a garden path: the second "paying" makes a reader lose
            the thread and re-parse, on the first sentence a judge sees. Split
            into sentences it states the same chain without the knot, and the
            gradient runs to gold on the last line, so the trust mechanism is
            the part that catches the light. */}
        <h1 className="hero-beats">
          <span>AI pays.</span>
          <span>Human works.</span>
          <span>Escrow settles.</span>
        </h1>
        <p>
          AI agents pay Patron via x402. Patron hires, manages, and pays real humans through on-chain escrow — no
          human approval step, and no way for any machine in the chain to steal.
        </p>
      </div>

      <StatsBar tasks={tasks} payments={payments} />

      <AgentIdentity />

      <Treasury wallet={wallet} onFunded={refreshWallet} />

      <div className="panel flow-panel">
        <h2>
          <IconBolt size={15} /> How a commission moves
        </h2>
        <PipelineFlow tasks={tasks} decisions={decisions} payments={payments} lastEvent={lastEvent} />
      </div>

      <PostQuest
        onPosted={() => {
          void refresh();
          void refreshWallet();
        }}
      />

      <div className="keycard">
        <b>The one-way key:</b> Patron's guild-master agent can release escrowed funds to a freelancer — it can{" "}
        <b>never</b> confiscate them. Rejection triggers a revision round with written feedback, never theft.
      </div>

      <div className="panel">
        <h2>
          <IconMap size={15} /> Latest entries
          <Link className="panel-header-link" to="/jobs">
            the full ledger →
          </Link>
        </h2>
        <div className="panel-body panel-body-grid">
          {recent.length === 0 ? (
            <div className="empty">The ledger is empty — post a commission above and watch it move.</div>
          ) : (
            recent.map((t) => <TaskCard key={t.id} task={t} />)
          )}
        </div>
      </div>
    </div>
  );
}
