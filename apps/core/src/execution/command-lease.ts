import { AsyncLocalStorage } from "node:async_hooks";
import type { ThreadChangesMutationLease } from "../thread-changes/repository-d1.js";

/**
 * A Changes mutation lease that a command's authorization took in its own
 * D1 batch, handed to that same command's Changes coordination so it takes
 * no lease of its own. Scoped to the one command through async context, so
 * concurrent commands never take each other's lease.
 */
interface CommandLeaseSlot {
  readonly lease: ThreadChangesMutationLease;
  taken: boolean;
}

const commandLease = new AsyncLocalStorage<CommandLeaseSlot>();

/**
 * Runs one command with the lease its authorization took. A lease the
 * command never took (it was refused before Changes coordination) is
 * released, so it holds no capture back.
 */
export const runWithCommandLease = async <A>(
  lease: ThreadChangesMutationLease,
  run: () => Promise<A>,
): Promise<A> => {
  const slot: CommandLeaseSlot = { lease, taken: false };
  try {
    return await commandLease.run(slot, run);
  } finally {
    if (!slot.taken) await lease.release().catch(() => undefined);
  }
};

/** The lease this command's authorization took, once; otherwise none. */
export const takeCommandLease = (): ThreadChangesMutationLease | undefined => {
  const slot = commandLease.getStore();
  if (slot === undefined || slot.taken) return undefined;
  slot.taken = true;
  return slot.lease;
};

/**
 * Commands that share one Changes mutation lease and one settle: the start,
 * wait, and stop of one shell tool call. The first coordinated command takes
 * the lease (in its authorization's batch); the others are still authorized
 * one by one, but take no lease of their own, and their writes count under
 * the first's. The lease is released, and Changes refreshed, once, when the
 * scope has ended and every command that joined it has finished, so a
 * background command started by the first is covered until the wait
 * returns, and one still finishing after an abort is covered until it ends.
 *
 * A command joins only while the scope is open or still holds its lease;
 * one issued after the settle takes its own lease, as any other command
 * does. Each joined command is bounded by its own timeout, so the lease is
 * released once they end. While held it is renewed like any lease, and it
 * expires MUTATION_LEASE_MS after its last renewal if its Durable Object
 * goes away.
 */
interface SharedLeaseScope {
  ended: boolean;
  /** Commands that joined this scope and are still running. */
  running: number;
  /** Releases the kept lease and refreshes Changes, once. */
  settle?: () => Promise<void>;
}

const sharedLease = new AsyncLocalStorage<SharedLeaseScope>();

const settleScope = (scope: SharedLeaseScope) => {
  const settle = scope.settle;
  scope.settle = undefined;
  // The coordinator logs its own settle failures.
  return settle?.().catch(() => undefined);
};

/** Runs `run` with every coordinated command in it sharing one lease. */
export const withOneCommandLease = async <A>(
  run: () => Promise<A>,
): Promise<A> => {
  const scope: SharedLeaseScope = { ended: false, running: 0 };
  try {
    return await sharedLease.run(scope, run);
  } finally {
    scope.ended = true;
    // A command still running (one an abort left behind) settles it later.
    if (scope.running === 0) await settleScope(scope);
  }
};

/** The scope a command issued now joins, if any. */
const joinable = () => {
  const scope = sharedLease.getStore();
  return scope === undefined || (scope.ended && scope.settle === undefined)
    ? undefined
    : scope;
};

const join = async <A>(scope: SharedLeaseScope, run: () => Promise<A>) => {
  scope.running += 1;
  try {
    return await run();
  } finally {
    scope.running -= 1;
    if (scope.ended && scope.running === 0) void settleScope(scope);
  }
};

/**
 * Runs one command, from its authorization to its end, as part of its
 * scope, so the scope's lease is not settled while it runs.
 */
export const joinCommandScope = <A>(run: () => Promise<A>): Promise<A> => {
  const scope = joinable();
  return scope === undefined ? run() : join(scope, run);
};

/** Whether this command's scope already holds a lease it shares. */
export const commandLeaseShared = (): boolean =>
  joinable()?.settle !== undefined;

/**
 * Runs one coordinated command. Outside a scope it is coordinated alone. In
 * a scope that holds a lease, the operation runs under it. Otherwise it is
 * coordinated with `keep`, through which the coordinator hands the scope its
 * lease's settle instead of settling after this command.
 */
export const runSharedMutation = <A>(
  operation: () => Promise<A>,
  coordinate: (
    keep: ((settle: () => Promise<void>) => boolean) | undefined,
  ) => Promise<A>,
): Promise<A> => {
  const scope = joinable();
  if (scope === undefined) return coordinate(undefined);
  return join(scope, () =>
    scope.settle !== undefined
      ? operation()
      : coordinate((settle) => {
          if (scope.settle !== undefined) return false;
          scope.settle = settle;
          return true;
        }),
  );
};
