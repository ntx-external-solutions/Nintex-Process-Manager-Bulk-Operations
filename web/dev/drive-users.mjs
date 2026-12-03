// Bulk User Status (W10) against the mock: read the directory with the SCIM key, confirm
// the site, then flip switches in the list and apply; then upload a CSV and apply.
// Start the app with SCIM_BASE_URL pointing at the mock.
//
// Expect, switches: Ann disabled (Success) with her role kept, Ivy enabled (Success) with
// timezone and role kept, the operator's switch disabled. CSV: Bob disabled, Rex refused by
// the directory (Failed, 400), Ann already inactive, an unknown username, a bad status and
// the operator's own account skipped. Every PUT carries the user as read.

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { connect } from './cdp.mjs';

const csv = join(mkdtempSync(join(tmpdir(), 'users-')), 'status.csv');
writeFileSync(
  csv,
  ['username,status', 'bob@example.com,false', 'rex@example.com,true', 'ann@example.com,false', 'nobody@example.com,true', 'ivy@example.com,maybe', 'op,false'].join('\r\n'),
);

const text = (b) => b.js(`document.querySelector('main').innerText`);
const b = await connect();
await b.signIn();
await b.go('/users', `!!document.querySelector('#scim')`, 'key field');
await b.js(`$set('#scim','scim-key'); true`);
await b.js(`$btn('Read the users')`);
await b.until(`document.body.innerText.includes('Check this is the right site')`, 'tenant check');
console.log('--- TENANT CHECK ---\n' + (await text(b)));
await b.js(`[...document.querySelectorAll('input[type=checkbox]')].at(-1).click(); true`);
await b.until(`!!document.querySelector('[aria-label="ann@example.com active"]')`, 'user list');
const selfDisabled = await b.js(`document.querySelector('[aria-label="op active"]').disabled`);
console.log(`operator's switch disabled: ${selfDisabled}`);
await b.js(`document.querySelector('[aria-label="ann@example.com active"]').click(); true`);
await b.js(`document.querySelector('[aria-label="ivy@example.com active"]').click(); true`);
await b.until(`document.body.innerText.includes('2 changes not yet applied')`, 'two staged');
await b.js(`$btn('Preview the changes')`);
await b.until(`document.body.innerText.includes('Check the plan')`, 'plan');
console.log('--- SWITCH PLAN ---\n' + (await text(b)));
await b.js(`$btn('Apply to 2 users')`);
await b.js(`$btn('Yes, disable 1 and enable 1')`);
await b.until(`document.body.innerText.includes('Download the results')`, 'results');
console.log('--- SWITCH RESULTS FILE ---\n' + (await b.resultsCsv()));

await b.js(`$btn('Make more changes')`);
await b.until(`!!document.querySelector('input[name=mode]')`, 'mode choice');
await b.js(`document.querySelectorAll('input[name=mode]')[1].click(); true`);
await b.until(`!!document.querySelector('input[type=file]')`, 'upload');
await b.upload('input[type=file]', csv);
await b.until(`document.body.innerText.includes('status.csv: 6 rows')`, 'file read');
await b.js(`$btn('Preview the changes')`);
await b.until(`document.body.innerText.includes('Check the plan')`, 'plan');
await b.js(`document.querySelectorAll('details').forEach((d) => (d.open = true)); true`);
console.log('--- CSV PLAN ---\n' + (await text(b)));
await b.js(`$btn('Apply to 2 users')`);
await b.js(`$btn('Yes, disable 1 and enable 1')`);
await b.until(`document.body.innerText.includes('Download the results')`, 'results');
console.log('--- CSV RESULTS ---\n' + (await text(b)));
console.log('--- CSV RESULTS FILE ---\n' + (await b.resultsCsv()));
console.log('--- writes ---\n' + (await b.sent()).filter((l) => /^PUT /.test(l)).join('\n'));
b.close();
