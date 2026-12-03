/**
 * Applying a user status plan: one `user.setActive` per user, each a read, a whole-user
 * PUT and a read back on the server (lib/pm/scim.ts, `setUserActive`).
 *
 * Every user in the plan gets a row, written, refused or not reached, and the plan's
 * skipped rows follow, so the results file accounts for every line of the input.
 *
 * No journal: a status write is idempotent, and the server reads the user before each
 * one, so running the same file again after an interruption skips whatever already
 * took ("Already inactive") and applies the rest.
 */

import { failureOf } from '../archive/outcome.ts';
import { resultRow, type ResultRow } from '../exec/report.ts';
import { forEachBatched, type Controls } from '../exec/runner.ts';
import type { SetActiveResult } from '../pm/scim.ts';
import { operationFor, statusWord, type StatusChange, type StatusPlan } from './plan.ts';

export interface UserStatusGateway {
  setActive(userId: number, active: boolean): Promise<SetActiveResult>;
}

/** Unverified covers both a failed read back and a read back showing other attributes changed. */
export const USER_STATUSES = ['Success', 'Preview', 'Skipped', 'Failed', 'Unverified'] as const;

/** Each write is three directory calls. Two users at a time keeps it gentle on SCIM. */
export const USER_STATUS_CONCURRENCY = 2;

function row(change: StatusChange, status: string, message: string, statusCode = 0): ResultRow {
  return resultRow({
    objectType: 'User',
    objectId: String(change.userId),
    name: change.logon,
    operation: operationFor(change.active),
    status,
    message,
    statusCode,
  });
}

/** One written user's row, from what the server read before and after. */
export function rowForResult(change: StatusChange, result: SetActiveResult): ResultRow {
  const done = change.active ? 'Enabled' : 'Disabled';
  const was = `Was ${statusWord(!change.active)}.`;
  switch (result.outcome) {
    case 'changed':
      if (result.drifted.length > 0) {
        return row(
          change,
          'Unverified',
          `${done}, but these also changed across the write: ${result.drifted.join(', ')}. Check this user in Process Manager and put them back.`,
        );
      }
      return row(change, 'Success', `${done}. ${was}`);
    case 'unchanged':
      return row(change, 'Skipped', `Already ${statusWord(change.active)} when the run read it, so nothing was sent.`);
    case 'self':
      return row(change, 'Skipped', 'This is your own account, and this app never disables the account it is signed in as.');
    case 'not-applied':
      return row(
        change,
        'Failed',
        `The directory accepted the update, but the user still reads as ${statusWord(result.after ?? !change.active)}.`,
      );
    case 'unverified':
      return row(
        change,
        'Unverified',
        `The update was accepted, but reading the user back failed${result.readBackError ? `: ${result.readBackError.replace(/\.?$/, '.')}` : '.'} Check this user in Process Manager.`,
      );
  }
}

export async function runUserStatus(
  gateway: UserStatusGateway,
  plan: StatusPlan,
  controls: Controls,
  options: { concurrency?: number; onProgress?: (done: number, total: number, label: string) => void } = {},
): Promise<ResultRow[]> {
  const { results, notAttempted } = await forEachBatched(
    plan.changes,
    controls,
    async (change): Promise<ResultRow> => {
      if (controls.cancelled()) return row(change, 'Skipped', `Not attempted. ${controls.stoppedReason() ?? ''}`.trim());
      try {
        return rowForResult(change, await gateway.setActive(change.userId, change.active));
      } catch (error) {
        const fatal = controls.isFatal(error);
        if (fatal !== null) {
          // The proxy refuses before calling the directory, so nothing was sent for this user.
          controls.stop(fatal);
          return row(change, 'Skipped', `Not sent. ${fatal}`);
        }
        const failure = failureOf(error);
        return row(change, 'Failed', failure.error, failure.status);
      }
    },
    {
      concurrency: options.concurrency ?? USER_STATUS_CONCURRENCY,
      label: (change) => change.logon,
      onProgress: (p) => options.onProgress?.(p.done, p.total, p.label),
    },
  );

  const reason = controls.stoppedReason() ?? 'The run stopped.';
  return [
    ...results,
    ...notAttempted.map((change) => row(change, 'Skipped', `Not attempted. ${reason}`)),
    ...plan.skipped,
  ];
}
