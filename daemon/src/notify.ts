/**
 * One notifier, reachable from anywhere that something happens to a person.
 *
 * notifyAddress lived inside index.ts, which meant only code already running
 * inside the HTTP handler could reach it. Delivery — the single most important
 * moment in a job, and the one the client is waiting on — happens down in
 * workers/service.ts, so it could not notify anybody, and the public record
 * jumped from "hired" to "revision requested" with nothing in between. Reading
 * that log, it looked like Patron had reviewed work nobody ever submitted.
 *
 * The SSE sink is injected rather than imported, because the server owns the
 * client set and importing it back would close an import cycle.
 */
import { randomUUID } from "node:crypto";
import * as store from "./store.js";
import * as telegram from "./workers/telegram.js";

type Sink = (ev: { type: string; message: string; forAddress: string; escrowId?: string; timestamp: number }) => void;

let sink: Sink | null = null;

/** Called once by the server at boot. Until then notifications still persist,
    they just arrive on the next poll instead of instantly. */
export function setBroadcastSink(fn: Sink): void {
  sink = fn;
}

export function notifyAddress(input: {
  address: string | null | undefined;
  kind: string;
  title: string;
  body: string;
  href?: string;
  escrowId?: string;
}): void {
  const addr = input.address?.trim();
  if (!addr) return;
  try {
    store.insertNotification({
      id: randomUUID(),
      address: addr,
      kind: input.kind,
      title: input.title,
      body: input.body,
      href: input.href ?? null,
      escrowId: input.escrowId ?? null,
    });
  } catch (err) {
    console.error("[notify] could not record:", err instanceof Error ? err.message : err);
  }

  /* The stream is public, so this carries no body — only the address it is
     for, which the page already knows about itself. The client refetches. */
  sink?.({
    type: "notification",
    message: input.title,
    forAddress: addr.toLowerCase(),
    escrowId: input.escrowId,
    timestamp: Date.now(),
  });

  /* Telegram is a bonus channel, not the channel. */
  void telegram.notifyWorkerByAddress(addr, `${input.title}\n\n${input.body}`);
}

/**
 * Notify whoever was hired for an escrow.
 *
 * The hire is read from the decision log, which is the one place recording who
 * was accepted for which job.
 */
export function notifyForEscrow(
  escrowId: string,
  n: { kind: string; title: string; body: string; href?: string },
): void {
  const hire = store
    .listDecisions(300)
    .find((d: { task_id?: string; type?: string; target?: string | null }) =>
      d.task_id === escrowId && d.type === "applicant_accepted" && d.target);
  if (hire?.target) notifyAddress({ ...n, address: hire.target, escrowId });
}

/** The client who commissioned an escrow, if the task is known. Chain-scoped,
    because escrow ids restart per chain and notifying the wrong chain's client
    would hand someone else's job to a stranger. */
export function clientAddressFor(escrowId: string): string | null {
  return store.getTaskByEscrow(escrowId)?.clientAddress ?? null;
}
