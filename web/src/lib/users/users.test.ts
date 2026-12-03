import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseCsv } from '../csv/parse.ts';
import { RESULT_COLUMNS, resultsToCsv } from '../exec/report.ts';
import { createControls } from '../exec/runner.ts';
import type { DirectoryUser, SetActiveResult } from '../pm/scim.ts';
import { directoryStatusCsv, parseStatusCsv, statusTemplateCsv } from './csv.ts';
import { countDirection, planFromCsv, planFromSwitches, statusPreviewRows } from './plan.ts';
import { rowForResult, runUserStatus, USER_STATUSES } from './run.ts';

const OPERATOR = 'op@example.com';

const USERS: DirectoryUser[] = [
  { userId: 1, logon: 'ann@example.com', displayName: 'Ann Active', active: true },
  { userId: 2, logon: 'ian@example.com', displayName: 'Ian Inactive', active: false },
  { userId: 3, logon: 'Op@Example.com', displayName: 'The Operator', active: true },
  { userId: 4, logon: 'Twin@example.com', displayName: 'Twin One', active: true },
  { userId: 5, logon: 'twin@example.com', displayName: 'Twin Two', active: true },
  { userId: 6, logon: 'bea@example.com', displayName: 'Bea Active', active: true },
];

function csvRows(lines: string[]) {
  const parsed = parseStatusCsv(lines.join('\r\n'));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.problem);
  return parsed.rows;
}

// ------------------------------------------------------------------ the CSV

test('the CSV takes username and status in any header case, and true or false only', () => {
  const rows = csvRows(['UserName,Status', 'ann@example.com,FALSE', 'ian@example.com, true ', 'bea@example.com,yes', 'x@example.com,']);
  assert.deepEqual(
    rows.map((r) => [r.line, r.username, r.active]),
    [
      [2, 'ann@example.com', false],
      [3, 'ian@example.com', true],
      [4, 'bea@example.com', null],
      [5, 'x@example.com', null],
    ],
  );
});

test('a CSV without both columns is refused, naming what it found', () => {
  const parsed = parseStatusCsv('email,active\r\na@example.com,true');
  assert.equal(parsed.ok, false);
  assert.match(parsed.ok ? '' : parsed.problem, /No username and status column.*email, active/);
  assert.equal(parseStatusCsv('username,status').ok, false, 'a header and no rows');
});

test('the template and the current-list download both read back through the parser', () => {
  const template = parseStatusCsv(statusTemplateCsv());
  assert.ok(template.ok);
  assert.deepEqual(template.ok && template.rows.map((r) => r.active), [true, false]);

  const current = parseStatusCsv(directoryStatusCsv(USERS));
  assert.ok(current.ok);
  assert.equal(current.ok && current.rows.length, USERS.length);
  // Uploaded unchanged, the current list changes nobody.
  assert.equal(planFromCsv(current.ok ? current.rows : [], USERS, OPERATOR).changes.length, 0);
});

// ------------------------------------------------------------------ the plan

test('a CSV plan changes only users not already in the requested state', () => {
  const plan = planFromCsv(csvRows(['username,status', 'ANN@example.com,false', 'ian@example.com,true', 'bea@example.com,true']), USERS, OPERATOR);
  assert.deepEqual(plan.changes.map((c) => [c.userId, c.active, c.lines]), [
    [1, false, [2]],
    [2, true, [3]],
  ]);
  assert.deepEqual(plan.skipped.map((r) => [r.name, r.operation, r.status, r.message]), [
    ['bea@example.com', 'EnableUser', 'Skipped', 'Line 4. Already active.'],
  ]);
  assert.deepEqual(countDirection(plan), { enable: 1, disable: 1 });
});

test('every row a CSV plan will not apply is skipped with its reason', () => {
  const plan = planFromCsv(
    csvRows([
      'username,status',
      'nobody@example.com,false',
      'twin@example.com,false',
      'op@example.com,false',
      ',true',
      'ann@example.com,maybe',
      'bea@example.com,true',
      'BEA@example.com,false',
    ]),
    USERS,
    OPERATOR,
  );
  assert.deepEqual(plan.changes, []);
  const messages = plan.skipped.map((r) => `${r.name}|${r.objectId}|${r.message}`);
  // In the file's order, whichever check caught each row.
  assert.deepEqual(messages, [
    'nobody@example.com||Line 2. No user with this username in the directory.',
    'twin@example.com||Line 3. More than one account has this username, differing only in case. Change it in Process Manager.',
    'Op@Example.com|3|Line 4. This is your own account, and this app never disables the account it is signed in as.',
    '(no username, line 5)||Line 5. The username cell is empty.',
    'ann@example.com||Line 6. The status is "maybe". Use true to enable or false to disable.',
    'bea@example.com|6|Lines 7, 8. Listed with both true and false, so neither was applied.',
  ]);
  assert.ok(plan.skipped.every((r) => r.objectType === 'User' && r.status === 'Skipped'));
});

test('a username listed twice with the same status is one change naming both lines', () => {
  const plan = planFromCsv(csvRows(['username,status', 'ann@example.com,false', 'Ann@Example.com,false']), USERS, OPERATOR);
  assert.deepEqual(plan.changes.map((c) => [c.userId, c.lines]), [[1, [2, 3]]]);
  assert.deepEqual(plan.skipped, []);
});

test('a switch plan takes each flipped switch, and still refuses the operator and stale switches', () => {
  const staged = new Map<number, boolean>([
    [6, false],
    [2, true],
    [3, false],
    [99, false],
    [1, true],
  ]);
  const plan = planFromSwitches(staged, USERS, OPERATOR);
  assert.deepEqual(plan.changes.map((c) => [c.logon, c.active, c.lines]), [
    ['bea@example.com', false, []],
    ['ian@example.com', true, []],
  ]);
  assert.deepEqual(plan.skipped.map((r) => `${r.name}: ${r.message}`), [
    'Op@Example.com: This is your own account, and this app never disables the account it is signed in as.',
    '(user 99): No longer in the directory.',
    'ann@example.com: Already active.',
  ]);
});

test('the preview file is in the results columns, a Preview row per change then the skips', () => {
  const plan = planFromCsv(csvRows(['username,status', 'ann@example.com,false', 'nobody@example.com,true']), USERS, OPERATOR);
  const table = parseCsv(resultsToCsv(statusPreviewRows(plan)));
  assert.deepEqual(table[0], [...RESULT_COLUMNS]);
  assert.deepEqual(table[1]?.slice(0, 5), ['User', '1', 'ann@example.com', 'DisableUser', 'Preview']);
  assert.deepEqual(table[2]?.slice(0, 5), ['User', '', 'nobody@example.com', 'EnableUser', 'Skipped']);
});

// ------------------------------------------------------------------ the run

function result(userId: number, outcome: SetActiveResult['outcome'], extra: Partial<SetActiveResult> = {}): SetActiveResult {
  return { userId, logon: '', outcome, before: true, after: false, drifted: [], readBackError: null, ...extra };
}

test('each outcome from the server becomes the row it should', () => {
  const change = { userId: 1, logon: 'ann@example.com', displayName: 'Ann Active', active: false, lines: [] };
  const rows = [
    rowForResult(change, result(1, 'changed')),
    rowForResult(change, result(1, 'changed', { drifted: ['roles'] })),
    rowForResult(change, result(1, 'unchanged')),
    rowForResult(change, result(1, 'self')),
    rowForResult(change, result(1, 'not-applied', { after: true })),
    rowForResult(change, result(1, 'unverified', { after: null, readBackError: 'HTTP 503' })),
  ];
  assert.deepEqual(rows.map((r) => [r.status, r.message]), [
    ['Success', 'Disabled. Was active.'],
    ['Unverified', 'Disabled, but these also changed across the write: roles. Check this user in Process Manager and put them back.'],
    ['Skipped', 'Already inactive when the run read it, so nothing was sent.'],
    ['Skipped', 'This is your own account, and this app never disables the account it is signed in as.'],
    ['Failed', 'The directory accepted the update, but the user still reads as active.'],
    ['Unverified', 'The update was accepted, but reading the user back failed: HTTP 503. Check this user in Process Manager.'],
  ]);
  assert.ok(rows.every((r) => r.objectType === 'User' && r.objectId === '1' && r.operation === 'DisableUser'));
  assert.ok(rows.every((r) => USER_STATUSES.includes(r.status as (typeof USER_STATUSES)[number])));
});

test('a run gives every planned user a row, then the skipped rows, and carries on past a refusal', async () => {
  const plan = planFromCsv(
    csvRows(['username,status', 'ann@example.com,false', 'ian@example.com,true', 'bea@example.com,false', 'nobody@example.com,true']),
    USERS,
    OPERATOR,
  );
  const sent: Array<[number, boolean]> = [];
  const rows = await runUserStatus(
    {
      setActive: async (userId, active) => {
        sent.push([userId, active]);
        if (userId === 2) throw Object.assign(new Error('The user directory refused the update of user 2 (HTTP 400): no licence.'), { status: 400 });
        return result(userId, 'changed');
      },
    },
    plan,
    createControls(),
  );
  assert.deepEqual(sent.sort(), [
    [1, false],
    [2, true],
    [6, false],
  ]);
  assert.deepEqual(rows.map((r) => [r.name, r.status, r.statusCode]), [
    ['ann@example.com', 'Success', ''],
    ['ian@example.com', 'Failed', '400'],
    ['bea@example.com', 'Success', ''],
    ['nobody@example.com', 'Skipped', ''],
  ]);
  assert.match(rows[1]?.message ?? '', /no licence/);
});

test('a dead session stops the run, and every user not reached still gets a row', async () => {
  const plan = planFromSwitches(
    new Map<number, boolean>([
      [1, false],
      [2, true],
      [6, false],
    ]),
    USERS,
    OPERATOR,
  );
  const sent: number[] = [];
  const rows = await runUserStatus(
    {
      setActive: async (userId) => {
        sent.push(userId);
        throw Object.assign(new Error('Not signed in.'), { signedOut: true });
      },
    },
    plan,
    createControls(),
    { concurrency: 1 },
  );
  assert.deepEqual(sent, [1], 'nothing is sent after the session ends');
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.status === 'Skipped'));
  assert.match(rows[0]?.message ?? '', /^Not sent\. Your session ended/);
  assert.match(rows[1]?.message ?? '', /^Not attempted\. Your session ended/);
});
