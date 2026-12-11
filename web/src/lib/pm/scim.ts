/**
 * The user directory, read over Process Manager's SCIM API.
 *
 * Champions are assigned by numeric user id — `championId: 1084` — and nothing in the
 * tenant-facing API turns a logon into one. SCIM does, so this exists to build a single
 * logon → id map that the champion planner then resolves every row against locally.
 *
 * Three things make it unlike the rest of `lib/pm`:
 *
 *  - **different host.** SCIM lives on `api.promapp.com`, not on the tenant's own origin,
 *    and takes no tenant path segment;
 *  - **different credential.** A SCIM API key, not the session's bearer token. It is
 *    supplied per request by the operator and is never stored — not in the session
 *    cookie, not on the server, not in the browser's storage;
 *  - **different failure meaning.** A 401 here means "that key is wrong", not "your
 *    session died", so it must never be routed into the sign-out path. Hence ScimError.
 */

/** SCIM's own page size. Sent explicitly so a server-side default cannot surprise us. */
const PAGE_SIZE = 200;

/**
 * Enough for 50,000 users. A customer directory read in December 2026 held 13,867, so the
 * old cap of 100 pages (20,000) was closer than it looked. Reaching the cap is an error,
 * not a quiet stop: a directory cut short reads as "unknown user" on every row past it.
 */
const MAX_PAGES = 250;

export interface DirectoryUser {
  /** The `championId` the assign endpoints want. */
  userId: number;
  /** SCIM `userName` — what the operator types in the spreadsheet. */
  logon: string;
  /** The display name, else "Given Family", else the logon. */
  displayName: string;
  /** Inactive users can still be assigned, and almost never should be. */
  active: boolean;
}

export class ScimError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'ScimError';
    this.status = status;
  }
}

export function isScimError(error: unknown): error is ScimError {
  return error instanceof Error && error.name === 'ScimError';
}

/**
 * Where SCIM lives.
 *
 * One host for every tenant, whatever origin the tenant itself is served from — it does
 * not follow the tenant's regional suffix. SCIM_BASE_URL overrides it rather than leaving
 * a customer stuck if that ever stops being true.
 */
export const DEFAULT_SCIM_BASE_URL = 'https://api.promapp.com';

export function scimBaseUrl(override?: string | undefined): string {
  return (override ?? DEFAULT_SCIM_BASE_URL).replace(/\/+$/, '');
}

interface ScimName {
  givenName?: string | null;
  familyName?: string | null;
  formatted?: string | null;
}

interface ScimUser {
  id?: string | null;
  userName?: string | null;
  displayName?: string | null;
  name?: ScimName | null;
  active?: boolean | null;
}

interface ScimListResponse {
  Resources?: ScimUser[] | null;
  totalResults?: number | null;
  itemsPerPage?: number | null;
  startIndex?: number | null;
}

/**
 * The name written into a process's `Owner` or `Expert` field, built the way
 * `Update-ProcessOwnership.ps1` builds it: an explicit display name, then SCIM's
 * formatted name, then "given family", then the logon.
 */
function displayNameOf(user: ScimUser, logon: string): string {
  const display = user.displayName?.trim();
  if (display) return display;
  const formatted = user.name?.formatted?.trim();
  if (formatted) return formatted;
  const parts = [user.name?.givenName, user.name?.familyName]
    .map((part) => (part ?? '').trim())
    .filter((part) => part !== '');
  return parts.length > 0 ? parts.join(' ') : logon;
}

/**
 * Every user in the tenant, paginated.
 *
 * The walk ends on an empty page and on nothing else. Process Manager's SCIM sets
 * `totalResults` to the number of rows on the page, not the size of the directory, so
 * trusting it stopped every read after the first 200 users. A customer's 13,867-user
 * directory came back as 200, and a user on page 69 was "not found" (December 2026).
 * Reading to an empty page costs one extra request and does not depend on the count.
 *
 * Users with no id or no logon are dropped rather than carried as unusable rows: a
 * champion cannot be assigned without an id, and cannot be matched without a logon.
 */
export async function listDirectoryUsers(options: {
  baseUrl: string;
  apiKey: string;
  fetch: typeof fetch;
}): Promise<DirectoryUser[]> {
  const users: DirectoryUser[] = [];
  // Every id returned so far, kept or not, to catch a server that ignores startIndex and
  // hands back the same page each time.
  const seenIds = new Set<string>();
  let startIndex = 1;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${options.baseUrl}/api/scim/users`);
    url.searchParams.set('startIndex', String(startIndex));
    url.searchParams.set('count', String(PAGE_SIZE));

    let response: Response;
    try {
      response = await options.fetch(url.toString(), {
        headers: {
          Accept: 'application/scim+json, application/json',
          Authorization: `Bearer ${options.apiKey}`,
        },
      });
    } catch (cause) {
      throw new ScimError(`Could not reach the user directory: ${(cause as Error).message}`);
    }

    if (response.status === 401 || response.status === 403) {
      throw new ScimError(
        'The user directory rejected that SCIM API key. Check it in Process Manager ' +
          'under Admin, and make sure it is for this tenant.',
        response.status,
      );
    }
    if (!response.ok) {
      throw new ScimError(
        `The user directory returned ${response.status}. Champions cannot be resolved ` +
          `without it.`,
        response.status,
      );
    }

    let body: ScimListResponse;
    try {
      body = (await response.json()) as ScimListResponse;
    } catch {
      throw new ScimError('The user directory returned something that was not JSON.');
    }

    const resources = body.Resources ?? [];
    if (resources.length === 0) return users;

    const ids = resources.map((user) => (typeof user.id === 'string' ? user.id.trim() : '')).filter((id) => id !== '');
    if (ids.length > 0 && ids.every((id) => seenIds.has(id))) {
      throw new ScimError(
        `The user directory returned the same users again at position ${startIndex}, so it ` +
          `cannot be read to the end. Nothing was planned from a partial list.`,
      );
    }
    ids.forEach((id) => seenIds.add(id));

    for (const user of resources) {
      // SCIM ids are strings. `Number(null)` is 0 and `Number('')` is 0, so a missing id
      // would otherwise pass an integer check and be sent as championId 0.
      const userId = typeof user.id === 'string' && user.id.trim() !== '' ? Number(user.id) : NaN;
      const logon = (user.userName ?? '').trim();
      if (!Number.isInteger(userId) || userId <= 0 || logon === '') continue;

      users.push({
        userId,
        logon,
        displayName: displayNameOf(user, logon),
        active: user.active !== false,
      });
    }

    startIndex += resources.length;
  }

  throw new ScimError(
    `The user directory has more than ${MAX_PAGES * PAGE_SIZE} users, more than this app ` +
      `reads. Nothing was planned from a partial list.`,
  );
}

export type DirectoryLookup = DirectoryUser | 'ambiguous' | null;

/**
 * A logon → user map that refuses to guess.
 *
 * Logons are matched case-insensitively, because SCIM keeps whatever case the account
 * was registered with and nobody retypes `Ricco.Ugas@Nintex.com` correctly. Two accounts
 * whose logons differ only by case are therefore indistinguishable from a spreadsheet,
 * and both are marked ambiguous rather than one of them being picked.
 *
 * Email is deliberately *not* matched on. In the demo tenant alone one address is shared
 * by fourteen accounts and another by three, so an email identifies a person but not an
 * account — and it is the account that gets the permission.
 */
export function indexUsersByLogon(users: readonly DirectoryUser[]): Map<string, DirectoryLookup> {
  const byLogon = new Map<string, DirectoryLookup>();

  for (const user of users) {
    const key = user.logon.trim().toLowerCase();
    byLogon.set(key, byLogon.has(key) ? 'ambiguous' : user);
  }

  return byLogon;
}

// ------------------------------------------------------------ enabling and disabling

/** A SCIM user exactly as the directory returned it. Sent back as read, bar `active`. */
export type ScimResource = Record<string, unknown>;

interface ScimCall {
  baseUrl: string;
  apiKey: string;
  fetch: typeof fetch;
}

/**
 * The directory's own reason, from a SCIM error body (`detail`) or anything else it sent,
 * so a refusal reads in the tenant's words in the results file.
 */
function scimReason(text: string): string {
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    for (const key of ['detail', 'message', 'Message', 'error']) {
      const value = body[key];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return text.trim().slice(0, 300);
}

async function scimRequest(
  call: ScimCall,
  method: 'GET' | 'PUT',
  userId: number,
  body?: ScimResource,
): Promise<ScimResource> {
  const url = `${call.baseUrl}/api/scim/users/${userId}`;
  let response: Response;
  try {
    response = await call.fetch(url, {
      method,
      headers: {
        Accept: 'application/scim+json, application/json',
        Authorization: `Bearer ${call.apiKey}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (cause) {
    throw new ScimError(`Could not reach the user directory: ${(cause as Error).message}`);
  }

  const text = await response.text().catch(() => '');
  if (response.status === 401) {
    throw new ScimError('The user directory rejected that SCIM API key. Check it in Process Manager under Admin.', 401);
  }
  if (response.status === 404) {
    throw new ScimError(`The directory this key reads has no user ${userId}.`, 404);
  }
  if (!response.ok) {
    const reason = scimReason(text);
    const what = method === 'GET' ? 'read' : 'update';
    throw new ScimError(
      `The user directory refused the ${what} of user ${userId} (HTTP ${response.status})${reason ? `: ${reason}` : '.'}`,
      response.status,
    );
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as ScimResource;
  } catch {
    throw new ScimError(`The user directory's answer for user ${userId} was not a user.`);
  }
}

export function getScimUser(call: ScimCall, userId: number): Promise<ScimResource> {
  return scimRequest(call, 'GET', userId);
}

/**
 * Attributes compared before and after a status change. `meta` is the server's own
 * bookkeeping (lastModified moves on every write), and `active` is the one we changed.
 */
const IGNORED_IN_COMPARISON = new Set(['meta', 'active']);

/**
 * One value in a form that compares equal however the server orders things. Roles and
 * emails come back as lists whose order nobody promised, so a list is compared as a set
 * of its members; key order in an object never matters.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Top-level attributes, other than `active` and `meta`, that differ between two reads. */
export function changedAttributes(before: ScimResource, after: ScimResource): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => !IGNORED_IN_COMPARISON.has(key))
    .filter((key) => canonical(before[key]) !== canonical(after[key]))
    .sort();
}

function activeOf(user: ScimResource): boolean {
  // Absent means active, as in the directory read above.
  return user['active'] !== false;
}

export type SetActiveOutcome =
  /** Written, and the read back shows the new status with nothing else changed. */
  | 'changed'
  /** Already in the requested state when read, so nothing was sent. */
  | 'unchanged'
  /** The operator's own account, which this app never disables. Nothing was sent. */
  | 'self'
  /** The write was accepted, and the read back still shows the old status. */
  | 'not-applied'
  /** The write was accepted, and the read back could not be made. */
  | 'unverified';

export interface SetActiveResult {
  userId: number;
  logon: string;
  outcome: SetActiveOutcome;
  /** As read before the write. */
  before: boolean;
  /** As read after the write, or `before` when nothing was sent, or null when unread. */
  after: boolean | null;
  /** Attributes other than `active` that changed across the write. Should always be empty. */
  drifted: string[];
  /** Why the read back failed, when it did. */
  readBackError: string | null;
}

/**
 * Enable or disable one user: read, change `active`, write the whole user back, read again.
 *
 * Process Manager's SCIM PUT replaces the user. An attribute missing from the body is
 * cleared, roles included (confirmed by JB, W10), so the body is the user exactly as the
 * directory just returned it with only `active` changed. Nothing is built from the
 * browser's copy, which could be minutes old.
 *
 * The read afterwards is the check that the replace kept everything else. Any attribute
 * that differs is returned in `drifted`, so the row says which and someone can put it
 * back, rather than a wiped role list going unnoticed.
 *
 * The operator's own account is never disabled. The page will not plan it, and this
 * refuses it again here, where the session's username is known for certain.
 */
export async function setUserActive(
  call: ScimCall,
  userId: number,
  active: boolean,
  operatorLogon: string,
): Promise<SetActiveResult> {
  const before = await getScimUser(call, userId);
  const logon = typeof before['userName'] === 'string' ? before['userName'].trim() : '';
  const was = activeOf(before);
  const base = { userId, logon, before: was, drifted: [] as string[], readBackError: null };

  if (!active && operatorLogon.trim() !== '' && logon.toLowerCase() === operatorLogon.trim().toLowerCase()) {
    return { ...base, outcome: 'self', after: was };
  }
  if (was === active) return { ...base, outcome: 'unchanged', after: was };

  await scimRequest(call, 'PUT', userId, { ...before, active });

  let after: ScimResource;
  try {
    after = await getScimUser(call, userId);
  } catch (error) {
    return { ...base, outcome: 'unverified', after: null, readBackError: (error as Error).message };
  }
  const now = activeOf(after);
  return {
    ...base,
    outcome: now === active ? 'changed' : 'not-applied',
    after: now,
    drifted: changedAttributes(before, after),
  };
}
