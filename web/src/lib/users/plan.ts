/**
 * Which users a Bulk User Status run would enable or disable, and which it would leave.
 *
 * Two ways in, one plan: switches flipped in the user list, or a CSV of usernames and
 * true/false. Either way the plan is built against the directory as read, nothing is
 * written, and every row that will not be changed says why.
 *
 * Rules (W10, agreed with JB):
 *
 *  - the operator's own account is never disabled. The server refuses it again;
 *  - a user already in the requested state is skipped, not rewritten;
 *  - an unknown or ambiguous username is skipped with the reason;
 *  - a username listed twice with different statuses is skipped on every line, since
 *    there is no telling which the author meant.
 */

import { resultRow, type ResultRow } from '../exec/report.ts';
import { indexUsersByLogon, type DirectoryUser } from '../pm/scim.ts';
import type { StatusCsvRow } from './csv.ts';

export const ENABLE = 'EnableUser';
export const DISABLE = 'DisableUser';
/** For a row whose status could not be read, so neither of the two above applies. */
export const SET_STATUS = 'SetUserStatus';

export function operationFor(active: boolean): string {
  return active ? ENABLE : DISABLE;
}

export function statusWord(active: boolean): string {
  return active ? 'active' : 'inactive';
}

export interface StatusChange {
  userId: number;
  logon: string;
  displayName: string;
  /** The status to set. The current one is its opposite, or this would not be a change. */
  active: boolean;
  /** CSV lines that asked for it. Empty for a change made with a switch. */
  lines: number[];
}

export interface StatusPlan {
  changes: StatusChange[];
  /** Results rows with status Skipped, ready for the results file as they are. */
  skipped: ResultRow[];
}

export function isOperator(logon: string, operator: string): boolean {
  return operator.trim() !== '' && logon.trim().toLowerCase() === operator.trim().toLowerCase();
}

function linesText(lines: readonly number[]): string {
  if (lines.length === 0) return '';
  return lines.length === 1 ? `Line ${lines[0]}. ` : `Lines ${lines.join(', ')}. `;
}

function skip(input: {
  userId?: number | null;
  name: string;
  operation: string;
  message: string;
}): ResultRow {
  return resultRow({
    objectType: 'User',
    objectId: input.userId ? String(input.userId) : '',
    name: input.name,
    operation: input.operation,
    status: 'Skipped',
    message: input.message,
  });
}

/** The shared tail of both ways in: a resolved user and the status asked for. */
function decide(
  user: DirectoryUser,
  active: boolean,
  lines: number[],
  operator: string,
  plan: StatusPlan,
): void {
  const where = linesText(lines);
  if (!active && isOperator(user.logon, operator)) {
    plan.skipped.push(
      skip({
        userId: user.userId,
        name: user.logon,
        operation: DISABLE,
        message: `${where}This is your own account, and this app never disables the account it is signed in as.`,
      }),
    );
    return;
  }
  if (user.active === active) {
    plan.skipped.push(
      skip({ userId: user.userId, name: user.logon, operation: operationFor(active), message: `${where}Already ${statusWord(active)}.` }),
    );
    return;
  }
  plan.changes.push({ userId: user.userId, logon: user.logon, displayName: user.displayName, active, lines });
}

/**
 * The plan for a CSV. Usernames are matched without regard to case, as Bulk Update
 * Ownership matches them, and a logon two accounts share that way is refused rather
 * than one of them being picked.
 */
export function planFromCsv(rows: readonly StatusCsvRow[], users: readonly DirectoryUser[], operator: string): StatusPlan {
  const plan: StatusPlan = { changes: [], skipped: [] };
  const byLogon = indexUsersByLogon(users);
  // Each skipped row's first line, so the skips can be listed in the file's order.
  const firstLine = new Map<ResultRow, number>();
  const skipAt = (line: number, row: ResultRow) => {
    firstLine.set(row, line);
    plan.skipped.push(row);
  };

  // Group the readable rows by username first, so a name listed twice is judged once.
  const wanted = new Map<string, { username: string; lines: number[]; statuses: Set<boolean> }>();

  for (const row of rows) {
    if (row.username === null) {
      skipAt(
        row.line,
        skip({ name: `(no username, line ${row.line})`, operation: row.active === null ? SET_STATUS : operationFor(row.active), message: `Line ${row.line}. The username cell is empty.` }),
      );
      continue;
    }
    if (row.active === null) {
      skipAt(
        row.line,
        skip({
          name: row.username,
          operation: SET_STATUS,
          message:
            row.rawStatus === ''
              ? `Line ${row.line}. The status cell is empty. Use true to enable or false to disable.`
              : `Line ${row.line}. The status is "${row.rawStatus}". Use true to enable or false to disable.`,
        }),
      );
      continue;
    }
    const key = row.username.toLowerCase();
    const entry = wanted.get(key) ?? { username: row.username, lines: [], statuses: new Set<boolean>() };
    entry.lines.push(row.line);
    entry.statuses.add(row.active);
    wanted.set(key, entry);
  }

  for (const [key, entry] of wanted) {
    const found = byLogon.get(key) ?? null;
    const resolved = found !== null && found !== 'ambiguous' ? found : null;

    const line = entry.lines[0] ?? 0;
    if (entry.statuses.size > 1) {
      skipAt(
        line,
        skip({
          userId: resolved?.userId ?? null,
          name: resolved?.logon ?? entry.username,
          operation: SET_STATUS,
          message: `${linesText(entry.lines)}Listed with both true and false, so neither was applied.`,
        }),
      );
      continue;
    }
    const active = [...entry.statuses][0] === true;

    if (found === null) {
      skipAt(
        line,
        skip({ name: entry.username, operation: operationFor(active), message: `${linesText(entry.lines)}No user with this username in the directory.` }),
      );
      continue;
    }
    if (found === 'ambiguous') {
      skipAt(
        line,
        skip({
          name: entry.username,
          operation: operationFor(active),
          message: `${linesText(entry.lines)}More than one account has this username, differing only in case. Change it in Process Manager.`,
        }),
      );
      continue;
    }
    const before = plan.skipped.length;
    decide(found, active, entry.lines, operator, plan);
    for (const row of plan.skipped.slice(before)) firstLine.set(row, line);
  }

  plan.skipped.sort((a, b) => (firstLine.get(a) ?? 0) - (firstLine.get(b) ?? 0));
  plan.changes.sort((a, b) => (a.lines[0] ?? 0) - (b.lines[0] ?? 0));
  return plan;
}

/**
 * The plan for switches flipped in the list: user id to the status the switch now shows.
 * A switch flipped and flipped back is not in the map, so it is not a change.
 */
export function planFromSwitches(
  staged: ReadonlyMap<number, boolean>,
  users: readonly DirectoryUser[],
  operator: string,
): StatusPlan {
  const plan: StatusPlan = { changes: [], skipped: [] };
  const byId = new Map(users.map((u) => [u.userId, u]));
  for (const [userId, active] of staged) {
    const user = byId.get(userId);
    // The list only offers users from this directory, so this is a stale switch from a
    // directory since re-read. Say so rather than drop it.
    if (!user) {
      plan.skipped.push(skip({ userId, name: `(user ${userId})`, operation: operationFor(active), message: 'No longer in the directory.' }));
      continue;
    }
    decide(user, active, [], operator, plan);
  }
  plan.changes.sort((a, b) => a.logon.localeCompare(b.logon));
  return plan;
}

export function describeChange(change: StatusChange): string {
  return change.active ? 'Inactive → Active' : 'Active → Inactive';
}

/** The plan as a preview file, in the results columns, so it reads like the results. */
export function statusPreviewRows(plan: StatusPlan): ResultRow[] {
  return [
    ...plan.changes.map((change) =>
      resultRow({
        objectType: 'User',
        objectId: String(change.userId),
        name: change.logon,
        operation: operationFor(change.active),
        status: 'Preview',
        message: `${linesText(change.lines)}Would be set ${statusWord(change.active)}. ${change.displayName}.`,
      }),
    ),
    ...plan.skipped,
  ];
}

export function countDirection(plan: StatusPlan): { enable: number; disable: number } {
  const enable = plan.changes.filter((c) => c.active).length;
  return { enable, disable: plan.changes.length - enable };
}
