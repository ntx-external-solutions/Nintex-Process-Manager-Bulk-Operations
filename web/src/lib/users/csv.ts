/**
 * The user status CSV: two columns, `username` and `status`, where status is `true`
 * (enable) or `false` (disable). Agreed with JB for W10.
 *
 * Header names are matched without regard to case or spaces, so `UserName` and `User name`
 * both work. Status takes `true` or `false` only, in any case: a wider vocabulary
 * (yes, active, 1) is one more way for a sheet to say something its author did not mean.
 * A row with anything else is skipped and named in the plan, not guessed at.
 */

import { isBlankRow, parseCsv, toCsv } from '../csv/parse.ts';
import type { DirectoryUser } from '../pm/scim.ts';

export const STATUS_CSV_HEADER = ['username', 'status'] as const;

export interface StatusCsvRow {
  /** The file's own line number, header included, for the operator to find it. */
  line: number;
  username: string | null;
  /** true to enable, false to disable, null when the cell is not true or false. */
  active: boolean | null;
  /** The status cell as written, for the message when it is not true or false. */
  rawStatus: string;
}

export type StatusCsv = { ok: true; rows: StatusCsvRow[] } | { ok: false; problem: string };

function column(header: readonly string[], name: string): number {
  return header.findIndex((h) => h.replace(/\s+/g, '').toLowerCase() === name);
}

export function parseStatus(value: string): boolean | null {
  const cleaned = value.trim().toLowerCase();
  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;
  return null;
}

export function parseStatusCsv(text: string): StatusCsv {
  const table = parseCsv(text);
  const header = table[0];
  if (!header || table.length < 2) return { ok: false, problem: 'The file is empty, or has a header and no rows.' };

  const userAt = column(header, 'username');
  const statusAt = column(header, 'status');
  if (userAt < 0 || statusAt < 0) {
    const missing = [userAt < 0 ? 'username' : null, statusAt < 0 ? 'status' : null].filter(Boolean).join(' and ');
    return {
      ok: false,
      problem: `No ${missing} column was found. The file's columns are: ${header.map((h) => h.trim()).join(', ')}. Expected username and status. Download the template to start from.`,
    };
  }

  const rows: StatusCsvRow[] = [];
  for (const [i, cells] of table.entries()) {
    if (i === 0 || isBlankRow(cells)) continue;
    const username = (cells[userAt] ?? '').trim();
    const rawStatus = (cells[statusAt] ?? '').trim();
    rows.push({ line: i + 1, username: username === '' ? null : username, active: parseStatus(rawStatus), rawStatus });
  }
  if (rows.length === 0) return { ok: false, problem: 'The file has a header and no rows.' };
  return { ok: true, rows };
}

/** The blank template: the header and two example rows showing both values. */
export function statusTemplateCsv(): string {
  return toCsv([[...STATUS_CSV_HEADER], ['first.user@example.com', 'true'], ['second.user@example.com', 'false']]);
}

/**
 * Every user in the directory with their status now, as an uploadable file. Editing
 * the status column of this and uploading it is the quickest way to change many users;
 * rows left as they are come back as "already" and are skipped.
 */
export function directoryStatusCsv(users: readonly DirectoryUser[]): string {
  const sorted = [...users].sort((a, b) => a.logon.localeCompare(b.logon));
  return toCsv([[...STATUS_CSV_HEADER], ...sorted.map((u) => [u.logon, u.active ? 'true' : 'false'])]);
}
