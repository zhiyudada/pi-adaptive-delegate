/** The independent per-task counters for expert launches and settle continuations. */
export type EscalationKind = "escalation" | "settle_continuation";

/** An identity token for one pending reservation, returned by tryReserve. */
export interface EscalationReservation {
  readonly kind: EscalationKind;
}

/** The decision taken when a reservation returns its result. */
export type EscalationResult<T> = { readonly accepted: true; readonly result: T } | { readonly accepted: false };

/** Counts charged, in-flight and available units for one kind of work. */
export interface BudgetCounter {
  readonly limit: number;
  readonly used: number;
  readonly pending: number;
  readonly remaining: number;
}

interface CounterState {
  limit: number;
  used: number;
  pending: Map<EscalationReservation, () => boolean>;
}

function createCounter(limit: number): CounterState {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError("Budget limits must be non-negative safe integers");
  }
  return { limit, used: 0, pending: new Map() };
}

/**
 * Owns the budget for one user task. A dispatched attempt consumes its unit even
 * when the result is stale, since the work already started and refunding it
 * would allow additional dispatches beyond the task's hard cap.
 */
export class EscalationBudget {
  private readonly counters: Record<EscalationKind, CounterState>;

  /** Sets each cap independently. An unspecified cap defaults to one. */
  constructor(limits: Partial<Record<EscalationKind, number>> = {}) {
    this.counters = {
      escalation: createCounter(limits.escalation ?? 1),
      settle_continuation: createCounter(limits.settle_continuation ?? 1),
    };
  }

  /**
   * Synchronously reserves a unit. The predicate returns true when the work
   * has been cancelled, superseded or backed by stale evidence.
   */
  tryReserve(kind: EscalationKind, isInvalid: () => boolean = () => false): EscalationReservation | undefined {
    const state = this.counters[kind];
    if (isInvalid() || state.used >= state.limit) return undefined;
    const reservation = Object.freeze({ kind });
    state.used++;
    state.pending.set(reservation, isInvalid);
    return reservation;
  }

  /**
   * Consumes the pending reservation and returns its result only if still
   * valid. Released, foreign and already completed reservations are discarded.
   */
  complete<T>(reservation: EscalationReservation, result: T): EscalationResult<T> {
    const pending = this.counters[reservation.kind].pending;
    const isInvalid = pending.get(reservation);
    if (!isInvalid) return { accepted: false };
    pending.delete(reservation);
    if (isInvalid()) return { accepted: false };
    return { accepted: true, result };
  }

  /**
   * Refunds an undispatched reservation. With no token, the kind must have
   * exactly one pending reservation. Dispatched work should use complete.
   */
  release(kind: EscalationKind, reservation?: EscalationReservation): boolean {
    const state = this.counters[kind];
    const target = reservation ?? (state.pending.size === 1 ? state.pending.keys().next().value : undefined);
    if (!target || !state.pending.delete(target)) return false;
    state.used--;
    return true;
  }

  /** Returns the current counters as a detached snapshot for display or testing. */
  snapshot(): Readonly<Record<EscalationKind, BudgetCounter>> {
    const snapshot = (state: CounterState): BudgetCounter => ({
      limit: state.limit,
      used: state.used,
      pending: state.pending.size,
      remaining: state.limit - state.used,
    });
    return {
      escalation: snapshot(this.counters.escalation),
      settle_continuation: snapshot(this.counters.settle_continuation),
    };
  }
}
