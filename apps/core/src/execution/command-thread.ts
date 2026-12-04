import { AsyncLocalStorage } from "node:async_hooks";
import type { SourceThreadRead } from "../source-control/source-control.js";

/**
 * The Thread one agent command's authorization read (`authorizeActiveThread`),
 * handed to that same command's source admission, so a source command's
 * credential takes the Thread's owner, Project, and whether it is active from
 * the preflight's own read: no read of its own, and nothing kept past the
 * command. Scoped to the one command through async context, so concurrent
 * commands never see each other's read. Example: `withCommandActivity` runs a
 * `gh pr create` under `runWithCommandThread`; its preflight records `{
 * thread, active: true }`; the source admission reads it with
 * `commandThread()`.
 */
interface CommandThreadSlot {
  read?: SourceThreadRead;
}

const commandThreadSlot = new AsyncLocalStorage<CommandThreadSlot>();

/** Runs one command, from its authorization on, with a slot for its read. */
export const runWithCommandThread = <A>(run: () => Promise<A>): Promise<A> =>
  commandThreadSlot.run({}, run);

/**
 * Records the Thread this command's authorization read. The first read
 * stands: a later read in the same command (another Thread's) never
 * replaces it.
 */
export const recordCommandThread = (read: SourceThreadRead) => {
  const slot = commandThreadSlot.getStore();
  if (slot !== undefined && slot.read === undefined) slot.read = read;
};

/** The Thread this command's authorization read; undefined outside one. */
export const commandThread = (): SourceThreadRead | undefined =>
  commandThreadSlot.getStore()?.read;
