import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  changedAttributes,
  indexUsersByLogon,
  isScimError,
  listDirectoryUsers,
  scimBaseUrl,
  setUserActive,
  type ScimResource,
} from './scim.ts';

test('SCIM is one host for every tenant, whatever origin the tenant is served from', () => {
  assert.equal(scimBaseUrl(), 'https://api.promapp.com');
  assert.equal(scimBaseUrl('https://scim.test/'), 'https://scim.test');
});

function page(users: Array<{ id: string; userName: string }>, totalResults: number) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      Resources: users.map((u) => ({
        id: u.id,
        userName: u.userName,
        name: { givenName: 'Given', familyName: 'Family' },
        active: true,
      })),
      totalResults,
    }),
  } as unknown as Response;
}

function fakeFetch(handler: (startIndex: number) => Response, requested: number[] = []): typeof fetch {
  return (async (url: string) => {
    const startIndex = Number(new URL(url).searchParams.get('startIndex'));
    requested.push(startIndex);
    return handler(startIndex);
  }) as unknown as typeof fetch;
}

test('every page is read, and the walk ends on the empty page after the last', async () => {
  const requested: number[] = [];
  const pages = [
    page([{ id: '1', userName: 'a' }, { id: '2', userName: 'b' }], 3),
    page([{ id: '3', userName: 'c' }], 3),
  ];

  const users = await listDirectoryUsers({
    baseUrl: 'https://api.promapp.com',
    apiKey: 'key',
    fetch: fakeFetch(() => pages.shift() ?? page([], 3), requested),
  });

  assert.deepEqual(users.map((u) => u.userId), [1, 2, 3]);
  assert.deepEqual(requested, [1, 3, 4]);
});

test('a totalResults that only counts the page does not stop the walk after page one', async () => {
  // Process Manager's SCIM does this: 13,867 users came back as totalResults 200 on every
  // full page, and the old walk stopped there, so a user on page 69 was "not found".
  const directory = Array.from({ length: 450 }, (_, i) => ({ id: String(i + 1), userName: `user${i + 1}` }));
  const requested: number[] = [];

  const users = await listDirectoryUsers({
    baseUrl: 'https://api.promapp.com',
    apiKey: 'key',
    fetch: fakeFetch((startIndex) => {
      const rows = directory.slice(startIndex - 1, startIndex - 1 + 200);
      return page(rows, rows.length);
    }, requested),
  });

  assert.equal(users.length, 450);
  assert.equal(users.at(-1)?.logon, 'user450');
  assert.deepEqual(requested, [1, 201, 401, 451]);
});

test('an empty page ends the walk even when the count disagrees', async () => {
  let calls = 0;
  const users = await listDirectoryUsers({
    baseUrl: 'https://api.promapp.com',
    apiKey: 'key',
    fetch: fakeFetch(() => {
      calls += 1;
      return page([], 900);
    }),
  });

  assert.deepEqual(users, []);
  assert.equal(calls, 1);
});

test('a server that ignores startIndex is an error, not a directory of one page', async () => {
  // Without the check this would read the same page to the cap and then fail, or worse,
  // plan against one page as if it were everyone.
  let calls = 0;
  await assert.rejects(
    listDirectoryUsers({
      baseUrl: 'https://api.promapp.com',
      apiKey: 'key',
      fetch: fakeFetch(() => {
        calls += 1;
        return page([{ id: '1', userName: 'a' }, { id: '2', userName: 'b' }], 2);
      }),
    }),
    (error: unknown) => isScimError(error) && /same users again/.test((error as Error).message),
  );
  assert.equal(calls, 2);
});

test('a directory past the page cap is an error, not a list cut short', async () => {
  await assert.rejects(
    listDirectoryUsers({
      baseUrl: 'https://api.promapp.com',
      apiKey: 'key',
      fetch: fakeFetch((startIndex) => page([{ id: String(startIndex), userName: `u${startIndex}` }], 1)),
    }),
    (error: unknown) => isScimError(error) && /more than \d+ users/.test((error as Error).message),
  );
});

test('a rejected key is a ScimError, not something that reads as a dead session', async () => {
  // The distinction matters: the proxy signs the operator out on a Process Manager 401.
  await assert.rejects(
    listDirectoryUsers({
      baseUrl: 'https://api.promapp.com',
      apiKey: 'wrong',
      fetch: (async () =>
        ({ ok: false, status: 401, json: async () => ({}) }) as unknown as Response) as typeof fetch,
    }),
    (error: unknown) => isScimError(error) && /SCIM API key/.test((error as Error).message),
  );
});

test('users with no id or no logon are dropped rather than carried as unusable', async () => {
  let calls = 0;
  const users = await listDirectoryUsers({
    baseUrl: 'https://api.promapp.com',
    apiKey: 'key',
    fetch: (async () =>
      calls++ > 0
        ? page([], 0)
        : ({
        ok: true,
        status: 200,
        json: async () => ({
          Resources: [
            { id: null, userName: 'no-id' },
            { id: '7', userName: '  ' },
            { id: '8', userName: 'fine', name: { givenName: 'A', familyName: 'B' } },
            // The script's order: an explicit display name wins over the parts.
            { id: '9', userName: 'shown', displayName: 'Shown Name', name: { givenName: 'C', familyName: 'D' } },
          ],
          totalResults: 4,
        }),
      }) as unknown as Response) as typeof fetch,
  });

  assert.deepEqual(users.map((u) => u.logon), ['fine', 'shown']);
  assert.equal(users[0]?.displayName, 'A B');
  assert.equal(users[1]?.displayName, 'Shown Name');
});

test('logons match case-insensitively, and a collision refuses to guess', () => {
  const index = indexUsersByLogon([
    { userId: 1, logon: 'Ricco.Ugas@Nintex.com', displayName: 'Ricco', active: true },
    { userId: 2, logon: 'shared', displayName: 'One', active: true },
    { userId: 3, logon: 'SHARED', displayName: 'Two', active: true },
  ]);

  assert.equal((index.get('ricco.ugas@nintex.com') as { userId: number }).userId, 1);
  assert.equal(index.get('shared'), 'ambiguous');
  assert.equal(index.get('missing'), undefined);
});

// ------------------------------------------------------------ enabling and disabling (W10)

/** A user as a SCIM GET returns it, with the fields a PUT would clear if left out. */
function scimUser(overrides: ScimResource = {}): ScimResource {
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    id: '1054',
    userName: 'first.user@example.com',
    name: { givenName: 'First', familyName: 'User' },
    active: true,
    timezone: 'America/Los_Angeles',
    emails: [{ value: 'first.user@example.com' }],
    roles: [{ display: 'Security Audit' }, { display: 'Account Manager' }],
    meta: { lastModified: '2026-12-01T00:00:00Z' },
    ...overrides,
  };
}

/**
 * A directory holding one user. A PUT replaces the user with the body, as Process
 * Manager does, so a body missing roles really does lose them here.
 */
function directory(start: ScimResource, options: { onPut?: (body: ScimResource) => ScimResource; putStatus?: number; failSecondGet?: boolean } = {}) {
  let stored = start;
  let gets = 0;
  const calls: Array<{ method: string; url: string; body: ScimResource | null; auth: string | null }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as ScimResource) : null;
    calls.push({ method, url, body, auth: new Headers(init?.headers).get('authorization') });
    if (method === 'PUT') {
      if (options.putStatus && options.putStatus >= 400) {
        return new Response(JSON.stringify({ detail: 'Role "Account Manager" is not assignable.' }), { status: options.putStatus });
      }
      stored = options.onPut ? options.onPut(body ?? {}) : { ...(body ?? {}), meta: { lastModified: 'later' } };
      return new Response(JSON.stringify(stored), { status: 200 });
    }
    gets += 1;
    if (options.failSecondGet && gets === 2) return new Response('busy', { status: 503 });
    return new Response(JSON.stringify(stored), { status: 200 });
  }) as unknown as typeof fetch;
  return { call: { baseUrl: 'https://api.promapp.com', apiKey: 'key', fetch: fetchImpl }, calls, stored: () => stored };
}

test('disabling a user sends the whole user back as read, with only active changed', async () => {
  const d = directory(scimUser());
  const result = await setUserActive(d.call, 1054, false, 'operator@example.com');

  assert.equal(result.outcome, 'changed');
  assert.equal(result.before, true);
  assert.equal(result.after, false);
  assert.deepEqual(result.drifted, []);
  assert.deepEqual(d.calls.map((c) => `${c.method} ${c.url}`), [
    'GET https://api.promapp.com/api/scim/users/1054',
    'PUT https://api.promapp.com/api/scim/users/1054',
    'GET https://api.promapp.com/api/scim/users/1054',
  ]);
  assert.ok(d.calls.every((c) => c.auth === 'Bearer key'));
  // A SCIM PUT clears anything left out, so the body is the read, roles and all.
  assert.deepEqual(d.calls[1]?.body, { ...scimUser(), active: false });
});

test('enabling an inactive user works the same way', async () => {
  const d = directory(scimUser({ active: false }));
  const result = await setUserActive(d.call, 1054, true, 'operator@example.com');
  assert.equal(result.outcome, 'changed');
  assert.equal(d.stored()['active'], true);
  assert.deepEqual(d.stored()['roles'], scimUser()['roles']);
});

test('a user already in the requested state is not written', async () => {
  const d = directory(scimUser({ active: false }));
  const result = await setUserActive(d.call, 1054, false, 'operator@example.com');
  assert.equal(result.outcome, 'unchanged');
  assert.deepEqual(d.calls.map((c) => c.method), ['GET']);
});

test('the operator\'s own account is never disabled, matched without regard to case', async () => {
  const d = directory(scimUser({ userName: 'Operator@Example.com' }));
  const result = await setUserActive(d.call, 1054, false, 'operator@example.com');
  assert.equal(result.outcome, 'self');
  assert.deepEqual(d.calls.map((c) => c.method), ['GET']);

  // Enabling yourself is not refused: there is nothing to lose by it.
  const inactive = directory(scimUser({ userName: 'operator@example.com', active: false }));
  assert.equal((await setUserActive(inactive.call, 1054, true, 'operator@example.com')).outcome, 'changed');
});

test('an attribute the write lost is named, so a wiped role list does not go unnoticed', async () => {
  const d = directory(scimUser(), { onPut: (body) => ({ ...body, roles: [] }) });
  const result = await setUserActive(d.call, 1054, false, 'operator@example.com');
  assert.equal(result.outcome, 'changed');
  assert.deepEqual(result.drifted, ['roles']);
});

test('roles read back in another order, or meta moving on, is not a change', () => {
  const before = scimUser();
  const after = scimUser({ roles: [{ display: 'Account Manager' }, { display: 'Security Audit' }], meta: { lastModified: 'later' }, active: false });
  assert.deepEqual(changedAttributes(before, after), []);
  assert.deepEqual(changedAttributes(before, { ...after, timezone: 'UTC', emails: undefined }), ['emails', 'timezone']);
});

test('a write the directory accepted but did not apply is reported, not counted as done', async () => {
  const d = directory(scimUser(), { onPut: (body) => ({ ...body, active: true }) });
  const result = await setUserActive(d.call, 1054, false, 'operator@example.com');
  assert.equal(result.outcome, 'not-applied');
  assert.equal(result.after, true);
});

test('a failed read back leaves the row unverified, with the reason', async () => {
  const d = directory(scimUser(), { failSecondGet: true });
  const result = await setUserActive(d.call, 1054, false, 'operator@example.com');
  assert.equal(result.outcome, 'unverified');
  assert.equal(result.after, null);
  assert.match(result.readBackError ?? '', /503/);
});

test('a refused write carries the directory\'s reason and status, and is not a dead session', async () => {
  const d = directory(scimUser(), { putStatus: 400 });
  await assert.rejects(setUserActive(d.call, 1054, false, 'operator@example.com'), (error: Error & { status?: number }) => {
    assert.ok(isScimError(error));
    assert.equal(error.status, 400);
    assert.match(error.message, /not assignable/);
    return true;
  });
});

test('an unknown user id and a wrong key say which', async () => {
  const notFound = { baseUrl: 'https://api.promapp.com', apiKey: 'key', fetch: (async () => new Response('', { status: 404 })) as unknown as typeof fetch };
  await assert.rejects(setUserActive(notFound, 99, false, 'op'), /no user 99/);
  const badKey = { ...notFound, fetch: (async () => new Response('', { status: 401 })) as unknown as typeof fetch };
  await assert.rejects(setUserActive(badKey, 99, false, 'op'), /rejected that SCIM API key/);
});
