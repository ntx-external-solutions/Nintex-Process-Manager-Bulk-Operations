// A stand-in Process Manager for offline end-to-end checks. Not a tenant, and nothing
// here is tenant data: every name and id is made up.
//
// It answers the calls the app makes, in the shapes the spikes recorded, with just enough
// behaviour to exercise each outcome: an archive that lands outright, one that goes
// pending, one the tenant refuses, one that reports failure but took effect, a group held
// by a live document, one held only by an archived document (F1), a draft that goes live
// on a move, the breadcrumb, an ownership save and publish with a SCIM directory, and the
// dependency check and batch read a Bulk Delete plan is built from (Elsewhere links to
// Old thing, which an archived process also takes as an Input), and the writes a real
// delete makes: RestoreProcess (500 for an active process or a group that is gone, as
// measured), DeleteProcess, CreateGroup, RenameGroup and a group's process listing.
// For Bulk Delete's ways in (W6): an archived process inside Retired, so checking that
// group takes it in beside Old thing, and Pinned, whose delete the tenant refuses with the body R14
// captured. Archiving publishes a new major version and a restore opens a minor one on
// top, as R13 and R14 measured.
// For the document pages (W8): a Library group (with Manuals under it) and a Shared group,
// holding a document attached to an active process, one attached to an archived process,
// one used by a training unit, one referenced only in a process's open draft, a pending
// one, an archived one, one that picks up an attachment between the plan and the run, one
// the bulk archive refuses inside a 200, and one in Shared that is also associated with
// Manuals. The list filter by group is recursive and takes in associated documents, as the
// spike measured; the bulk archive does not check attachments, as the tenant does not.
// For Delete documents (W8b): Old forms and Spent at the top level. Old forms holds a free
// document, one that picks up an attachment between the archive and the delete, one the
// tenant keeps (ProcessAttachment inside a 200, though its properties list nothing), an
// archived one whose delete is refused, and an archived document only associated with it,
// which keeps the group from being deleted. Spent holds one archived document and nothing
// else. The bulk delete refuses an active document (NotArchived) and an attached one
// (ProcessAttachment) but not one only a draft points at, as measured.
// For Restore documents (W8c): an archived document whose primary group is gone (its
// breadcrumb is empty, as a deleted group's is), one the bulk restore refuses inside a
// 200, and one a Delete run archived and left archived. The restore answers NotArchived
// for an active document.
// For Move documents (W9): POST .../{id}/properties takes the captured multipart form and
// replaces the record, blanks included, as the tenant does, tags too: a form without the tag
// fields clears them and still answers 204 (W9b). Draft-only form's read leaves out its
// reference, Retired guide has two tags and a system tag, and Refused by tenant's save answers 400.
// For Repair document references (W8d): Outright (published) points at a deleted image
// and at an archived document, which is not dead; Needs approval's open draft points at a
// deleted image; Elsewhere points at a deleted image and at a form that is missing at the
// scan and reappears before the repair; Archived input, archived, points at a deleted
// image and is reported only.
// For link order (F8): the rules measured on 4 Nov. A delete is refused while any process
// still links to the target in its current or published revision, and the dependency check
// answers on the linked-to side only, twice for a published holder and once for a
// never-published one. The Link order group holds a chain (Chain head links to Chain middle
// links to Chain tail), a cycle (Loop one and Loop two), a link no read shows (Hidden holder
// to Hidden target), and Group tied, which the check ties to a group it holds no link to.
// For ownership, start the app with SCIM_BASE_URL=http://localhost:<port>.
//
//   node dev/mock-pm.mjs [port]      (default 4999; sign in to http://localhost:4999/tenant)
//
// GET /tenant/_log returns every request it has seen, for asserting what was sent.
// GET /tenant/_expire kills the token the way R12 measured a dead one: 302 to the sign-in
// page from GET /Api/v1/Processes/{id} and ArchiveProcess, 401 from everything else.
// ?mode=redirects expires only the two 302 endpoints, so a run can reach them.
// ?on=<path part> waits, and expires everything at the first request whose path has it,
// so a run dies mid-way. GET /tenant/_revive brings the session back.

import http from 'node:http';

const port = Number(process.argv[2] ?? 4999);
const id = (n) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;

const ROOT = id(900), FIN = id(901), SUB = id(902), OTHER = id(903), RET = id(904), FORMS = id(905), POLICIES = id(906);
const LIB = id(907), MAN = id(908), SHARED = id(909), OLDF = id(910), SPENT = id(911), LINKS = id(950);
const groups = {
  [FIN]: { parent: '', title: 'Finance' },
  [SUB]: { parent: FIN, title: 'Payables' },
  [RET]: { parent: FIN, title: 'Retired' },
  [FORMS]: { parent: FIN, title: 'Forms' },
  [POLICIES]: { parent: FIN, title: 'Policies' },
  [OTHER]: { parent: '', title: 'Other' },
  [LIB]: { parent: '', title: 'Library' },
  [MAN]: { parent: LIB, title: 'Manuals' },
  [SHARED]: { parent: '', title: 'Shared' },
  [OLDF]: { parent: '', title: 'Old forms' },
  [SPENT]: { parent: '', title: 'Spent' },
  [LINKS]: { parent: '', title: 'Link order' },
};
// Documents by numeric id. ListType=All does not return archived ones (spike S1).
// attached: process ids its properties list; trainings: training unit names.
const doc = (n, name, primary, more = {}) => ({ uniqueId: id(n), name, primary, associated: [], archived: false, pending: false, location: 'Cloud', attached: [], trainings: [], reads: 0, ...more });
const docs = Object.fromEntries([
  doc(100, 'Expense form.docx', FORMS),
  doc(101, 'Old policy.pdf', POLICIES, { archived: true }),
  doc(201, 'Payables checklist.xlsx', MAN, { attached: [id(3)] }),
  doc(202, 'Retired guide.pdf', MAN, { attached: [id(8)], tags: [{ key: 'internal', value: 58 }, { key: 'legacy', value: 59 }], systemTags: [{ key: 'Payroll', value: 71 }] }),
  doc(203, 'Training handout.pdf', LIB, { trainings: ['Induction'] }),
  doc(204, 'Draft-only form.docx', LIB, { omitReference: true }),
  doc(205, 'Free notes.txt', MAN),
  // A new upload on top of an approved version: `isPending` misses it, as measured (S4).
  doc(206, 'Pending memo.docx', LIB, { uploadWaiting: true }),
  // Free when the plan reads it, attached to Outright by the time its batch re-reads it.
  doc(207, 'Late attachment.pdf', LIB, { attachOnRead: 2, attachTo: id(1) }),
  doc(208, 'Refused by tenant.pdf', LIB, { refuseArchive: 'Locked', refuseSave: true }),
  doc(209, 'Shared template.docx', SHARED, { associated: [MAN] }),
  doc(210, 'Supplier link', SHARED, { location: 'External', url: 'https://example.test/supplier' }),
  doc(211, 'Archived manual.pdf', MAN, { archived: true }),
  doc(212, 'Obsolete form.docx', OLDF),
  // Free at the plan and at the archive's re-check; attached to Elsewhere by the delete's.
  doc(213, 'Late holder.pdf', OLDF, { attachOnRead: 3, attachTo: id(5) }),
  doc(214, 'Tenant keeps.pdf', OLDF, { refuseDelete: 'ProcessAttachment' }),
  doc(215, 'Locked archive.pdf', OLDF, { archived: true, refuseDelete: 'Locked' }),
  doc(216, 'Borrowed archive.pdf', SHARED, { archived: true, associated: [OLDF] }),
  doc(217, 'Spent sheet.xlsx', SPENT, { archived: true }),
  doc(218, 'Orphan archive.pdf', id(912), { archived: true }),
  doc(219, 'Restore refused.pdf', MAN, { archived: true, refuseRestore: 'Locked' }),
  doc(220, 'Run archived.pdf', SHARED, { archived: true }),
  // Not in either list for the first two list reads (a scan's), there from the third on.
  doc(232, 'Reappeared form.docx', SHARED, { appearsOnListRead: 3 }),
].map((d) => [Number(d.uniqueId.slice(-3)), d]));
const docNumber = (d) => Number(d.uniqueId.slice(-3));
const implicitOf = (d) => [...new Set([d.primary, ...d.attached.map((u) => procs[u]?.group).filter(Boolean)])];
const within = (g, top) => {
  for (let at = g, hops = 0; at && hops < 64; at = groups[at]?.parent, hops++) if (at === top) return true;
  return false;
};

// mode: how ArchiveProcess behaves. version/state: the model's revision (1 in progress,
// 2 awaiting approval, 3 published), for the move plan's draft check and for how an
// ownership change is written.
const owner = { id: 7, name: 'Old Owner' };
const expert = { id: 8, name: 'Old Expert' };
const procs = {
  [id(1)]: { name: 'Outright', group: FIN, archived: false, mode: 'outright', rev: 100, version: '2.0', state: 3, owner, expert },
  [id(2)]: { name: 'Needs approval', group: FIN, archived: false, mode: 'pending', rev: 200, version: '1.1', state: 1, owner, expert },
  [id(3)]: { name: 'Disabled owner', group: SUB, archived: false, mode: 'refuse', rev: 300, version: '0.3', state: 1, owner, expert },
  [id(4)]: { name: 'Fails but works', group: SUB, archived: false, mode: 'fail-but-works', rev: 400, version: '0.2', state: 1, owner, expert },
  [id(5)]: { name: 'Elsewhere', group: OTHER, archived: false, mode: 'outright', rev: 500, version: '1.0', state: 3, owner, expert },
  [id(6)]: { name: 'Old thing', group: RET, archived: false, mode: 'outright', rev: 600, version: '1.0', state: 3, owner, expert },
};
// Elsewhere holds a ProcessLink to Old thing; Archived input holds an Input from it, which
// no dependency answer names because its holder is archived (the API's blind spot).
procs[id(7)] = { name: 'Archived input', group: OTHER, archived: true, mode: 'outright', rev: 700, version: '1.0', state: 3, owner, expert };
// Archived from Retired: checking Retired in the tree takes it in (delete by group).
procs[id(8)] = { name: 'Old retired step', group: RET, archived: true, mode: 'outright', rev: 800, version: '3.0', state: null, owner, expert };
// The tenant refuses to delete it, as it did R14's still-linked target.
procs[id(9)] = { name: 'Pinned', group: OTHER, archived: false, mode: 'outright', rev: 900, version: '1.0', state: 3, owner, expert, refuseDelete: true };
const inLinkOrder = (n, name) => {
  procs[id(n)] = { name, group: LINKS, archived: false, mode: 'outright', rev: n * 100, version: '1.0', state: 3, owner, expert };
};
[[20, 'Chain head'], [21, 'Chain middle'], [22, 'Chain tail'], [23, 'Loop one'], [24, 'Loop two'], [25, 'Hidden holder'], [26, 'Hidden target'], [27, 'Group tied']].forEach(([n, name]) => inLinkOrder(n, name));
const docItem = (n, name) => ({ Id: n * 10 + 1, DocumentId: n, DocumentUniqueId: id(n), Text: name });
const formIn = (n, name, images = []) => ({ Activity: [{ Id: n * 10, Text: 'Do the step', ChildProcessProcedures: { Form: [docItem(n, name)], Image: images } }] });
// Documents 230, 231, 233 and 234 were deleted: no list has them (W8d).
const linkTo = (u, name) => ({ ProcessProcedures: { ProcessLink: [{ Id: Number(u.slice(-3)) * 10 + 1, LinkedProcessUniqueId: u, LinkedProcessName: name }] } });
const links = {
  [id(20)]: linkTo(id(21), 'Chain middle'),
  [id(21)]: linkTo(id(22), 'Chain tail'),
  [id(23)]: linkTo(id(24), 'Loop two'),
  [id(24)]: linkTo(id(23), 'Loop one'),
  [id(5)]: {
    ProcessProcedures: {
      ProcessLink: [{ Id: 501, LinkedProcessUniqueId: id(6), LinkedProcessName: 'Old thing' }],
      ...formIn(232, 'Reappeared form', [docItem(233, 'Deleted photo')]),
    },
  },
  // Needs approval's open draft points at a document no properties answer lists (W8 spike).
  [id(2)]: { ProcessProcedures: formIn(204, 'Draft-only form', [docItem(231, 'Deleted chart')]) },
  [id(1)]: { ProcessProcedures: formIn(101, 'Old policy', [docItem(230, 'Deleted diagram')]) },
  // Disabled owner's model and the document's properties both name the attachment.
  [id(3)]: { ProcessProcedures: formIn(201, 'Payables checklist') },
  [id(7)]: { Inputs: { Input: [{ Id: 701, FromProcessUniqueId: id(6), Name: 'From old thing' }] }, ProcessProcedures: { Image: [docItem(234, 'Deleted logo')] } },
};
const groupClaims = {
  [id(27)]: [{ Type: 'Linked Process Group', Dependencies: [{ Name: 'Reference Library (Group)', UniqueId: id(951) }] }],
};
// What a process links to in its last published revision. Removing a link counts only once
// published (R13, measured again on 4 Nov); a never-published process has only its current one.
const published = Object.fromEntries(Object.keys(links).filter((u) => !procs[u].version.startsWith('0.')).map((u) => [u, structuredClone(links[u])]));
// Links the tenant enforces and no read shows: the customer run's same-name copies, and the like.
const hiddenLinks = { [id(26)]: [id(25)] };
const linksIn = (revision, u) => (revision?.ProcessProcedures?.ProcessLink ?? []).some((l) => l.LinkedProcessUniqueId === u);
const linkHolders = (u) => Object.keys(procs).filter((h) => h !== u && (linksIn(links[h], u) || linksIn(published[h], u) || hiddenLinks[u]?.includes(h)));
const dependenciesOf = (u) => {
  const rows = linkHolders(u)
    .filter((h) => !hiddenLinks[u]?.includes(h))
    .flatMap((h) => (published[h] ? [{ Name: procs[h].name, UniqueId: h }, { Name: procs[h].name, UniqueId: h }] : [{ Name: procs[h].name, UniqueId: h }]));
  const answer = [...(groupClaims[u] ?? []), ...(rows.length > 0 ? [{ Type: 'Linked Process', Dependencies: rows }] : [])];
  return answer.length > 0 ? answer : null;
};
const modelOf = (u) => {
  const x = procs[u];
  return {
    UniqueId: u, Id: Number(u.slice(-3)), Name: x.name, Version: x.version, StateId: x.archived ? 2 : 1, GroupId: Number(x.group.slice(-3)), GroupUniqueId: x.group,
    ProcessRevisionEditId: x.rev, ProcessRevisionStateId: x.state, OwnerId: x.owner.id, Owner: x.owner.name, ExpertId: x.expert.id, Expert: x.expert.name,
    Objective: 'kept as is', ProcessGroupItems: { ProcessGroup: { UniqueId: x.group, Name: groups[x.group]?.title ?? '' } },
    ProcessProcedures: null, Inputs: null, Outputs: null, ...(links[u] ?? {}),
  };
};

const scimUsers = [
  { id: '101', userName: 'ann@example.com', displayName: 'Ann Owner', active: true, roles: [{ display: 'Process Owner' }] },
  { id: '102', userName: 'bob@example.com', name: { givenName: 'Bob', familyName: 'Expert' }, active: true },
  // For Bulk User Status (W10): the operator's own account, an inactive user, and one whose
  // PUT the directory refuses, as a tenant out of licences might.
  { id: '103', userName: 'op', displayName: 'The Operator', active: true },
  { id: '104', userName: 'ivy@example.com', displayName: 'Ivy Inactive', active: false, timezone: 'UTC', roles: [{ display: 'Account Manager' }] },
  { id: '105', userName: 'rex@example.com', displayName: 'Rex Refused', active: false },
];

const item = (uniqueId, title, itemType, n) => ({
  id: n, uniqueId, title, itemType, itemOrder: 0, hasChild: itemType === 'group',
  totalSubgroups: null, totalStakeholderUsers: null, totalPermissionRoles: null, totalPermissionUsers: null, variationSetId: null,
});
const levels = (parent) => [
  // A group's numeric id is the one the process listing reports for it (GroupId), so a
  // group found in the tree is the group RestoreProcess is sent to.
  ...Object.entries(groups).filter(([, g]) => g.parent === parent).map(([u, g]) => item(u, g.title, 'group', Number(u.slice(-3)))),
  ...Object.entries(procs).filter(([, p]) => p.group === parent && !p.archived).map(([u, p], i) => item(u, p.name, 'process', i + 1)),
];
const chain = (g) => {
  const out = [];
  for (let at = g; at && groups[at]; at = groups[at].parent) out.unshift({ id: at, name: groups[at].title });
  return groups[g] ? [{ id: ROOT, name: 'Example Organisation' }, ...out] : [];
};

const log = [];
let listReads = 0;
let expired = null;
let expireOn = null;
const REDIRECTING = [/^\/Api\/v1\/Processes\/[^/]+$/, /^\/Process\/Edit\/ArchiveProcess$/];
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let body = '';
  for await (const c of req) body += c;
  const p = url.pathname.replace(/^\/tenant/, '');
  log.push(`${req.method} ${p}${url.search} ${body}`);

  if (p === '/_log') return send(res, 200, log);
  if (p === '/_expire') {
    expireOn = url.searchParams.get('on');
    if (!expireOn) expired = url.searchParams.get('mode') ?? 'all';
    return send(res, 200, { expired, expireOn });
  }
  if (p === '/_revive') {
    expired = null;
    expireOn = null;
    return send(res, 200, { expired });
  }
  if (expireOn && p.includes(expireOn)) {
    expired = 'all';
    expireOn = null;
  }
  if (p === '/oauth2/token') return send(res, 200, { access_token: 'tok', expires_in: 3600 });
  if (p === '/api/scim/users') {
    if (req.headers.authorization !== 'Bearer scim-key') return send(res, 401, { detail: 'bad key' });
    // Paged as Process Manager pages it: startIndex is 1-based, count is capped at 200,
    // and totalResults is the number of rows on this page, not the directory's size.
    const start = Math.max(1, Number(url.searchParams.get('startIndex') ?? 1));
    const count = Math.min(200, Math.max(0, Number(url.searchParams.get('count') ?? 200)));
    const rows = scimUsers.slice(start - 1, start - 1 + count);
    return send(res, 200, { Resources: rows, totalResults: rows.length, itemsPerPage: count, startIndex: start });
  }
  // One user, read or replaced. A PUT replaces the whole user, as Process Manager's does,
  // so a body that left out roles would lose them here too.
  const scimOne = p.match(/^\/api\/scim\/users\/(\d+)$/);
  if (scimOne) {
    if (req.headers.authorization !== 'Bearer scim-key') return send(res, 401, { detail: 'bad key' });
    const at = scimUsers.findIndex((u) => u.id === scimOne[1]);
    if (at < 0) return send(res, 404, { detail: 'User not found' });
    if (req.method === 'PUT') {
      if (scimOne[1] === '105') return send(res, 400, { detail: 'No licences are available.' });
      scimUsers[at] = { ...JSON.parse(body), id: scimOne[1] };
    }
    return send(res, 200, { ...scimUsers[at], meta: { resourceType: 'User' } });
  }
  if (expired && REDIRECTING.some((r) => r.test(p))) {
    res.writeHead(302, { location: '/tenant/Account/Login' });
    return res.end();
  }
  if (expired === 'all' && !p.startsWith('/api/scim/users')) return send(res, 401, { message: 'no' });
  if (req.headers.authorization !== 'Bearer tok') return send(res, 401, { message: 'no' });

  if (p === '/Process/View/GetChildProcessGroupTreeItems') {
    return send(res, 200, { treeItems: levels(url.searchParams.get('uniqueId') ?? ''), parentUniqueId: null });
  }
  if (p === '/Bff/Process/api/v1/processes') {
    const archived = url.searchParams.get('ListType') === '7';
    const items = Object.entries(procs)
      .filter(([, x]) => x.archived === archived)
      .map(([u, x]) => ({
        processId: 1, id: Number(u.slice(-3)), processName: x.name, processUniqueId: u, processState: '', groupId: Number(x.group.slice(-3)),
        groupUniqueId: x.group, groupName: 'G', processOwner: '', processExpert: '', groupExists: !x.groupGone,
      }));
    return send(res, 200, { items, totalItemCount: items.length });
  }
  if (p === '/Process/Edit/ArchiveProcess') {
    const { processUniqueId } = JSON.parse(body);
    const x = procs[processUniqueId];
    if (x.mode === 'refuse') return send(res, 400, { message: 'The process owner is a disabled user' });
    if (x.mode === 'pending') { x.rev++; x.pendingArchive = true; return send(res, 200, {}); }
    x.archived = true;
    x.rev++;
    // R14: archiving publishes a new major version, draft included.
    x.version = `${Number(x.version.split('.')[0]) + 1}.0`;
    x.state = null;
    published[processUniqueId] = structuredClone(links[processUniqueId]);
    if (x.mode === 'fail-but-works') return send(res, 500, { message: 'Timeout' });
    return send(res, 200, {});
  }
  if (p === '/Process/Edit/ValidateProcessAction') {
    const x = procs[url.searchParams.get('processUniqueId')];
    if (x.state === 3) {
      return send(res, 200, { isValid: true, isCancelled: false, isPrompt: true, title: 'Publish New Version?', message: 'for this change to take effect a new version will be created and published' });
    }
    if (x.version.startsWith('0.')) return send(res, 200, { isValid: true, isCancelled: false, isPrompt: false, title: null, message: null });
    return send(res, 200, { isValid: true, isCancelled: false, isPrompt: true, title: 'Publish New Version?', message: `'${x.name}' which has outstanding changes, for this change to take effect all other outstanding changes will also be published` });
  }
  if (p === '/Process/View/GetTotalSpecifiedGroupRoleAndUserViewers') {
    return send(res, 200, { success: true, data: url.searchParams.getAll('groupIds').map((g) => ({ groupId: Number(g), totalUsers: Number(g) % 50, totalRoles: 2 })) });
  }
  if (p === '/Process/Edit/ReorderTreeNodes') {
    const [n] = JSON.parse(body);
    if (groups[n.ChildUniqueId]) groups[n.ChildUniqueId].parent = n.ParentUniqueId;
    else procs[n.ChildUniqueId].group = n.ParentUniqueId;
    return send(res, 200, { success: true, errors: [] });
  }
  if (p === '/bff/document/api/v1/documents') {
    listReads++;
    const archived = url.searchParams.get('ListType') === 'Archived';
    const g = url.searchParams.get('ProcessGroupId');
    const all = Object.values(docs)
      .filter((d) => d.archived === archived && !(d.appearsOnListRead > listReads))
      // Recursive, and associated groups count (spike).
      .filter((d) => !g || [d.primary, ...d.associated].some((at) => within(at, g)));
    const size = Number(url.searchParams.get('PageSize') ?? 20);
    const page = Number(url.searchParams.get('Page') ?? 1);
    const items = all.slice((page - 1) * size, page * size).map((d) => ({
      documentId: docNumber(d), documentUniqueId: d.uniqueId, documentName: d.name, primaryGroupUniqueId: d.primary,
      primaryGroupName: groups[d.primary]?.title ?? '', isArchived: d.archived, isPending: d.pending, hasUpdatesPending: d.pending || d.uploadWaiting === true,
      documentLocationType: d.location, isLinkedFile: d.location !== 'Cloud',
    }));
    return send(res, 200, { items, totalItemCount: all.length });
  }
  let pm = p.match(/^\/bff\/document\/api\/v1\/documents\/(\d+)\/properties$/);
  if (pm) {
    const d = docs[Number(pm[1])];
    if (!d) return send(res, 404, { message: 'not found' });
    if (req.method === 'POST') {
      if (d.refuseSave) return send(res, 400, { message: 'Could not save' });
      const field = (name) => new RegExp(`name="${name}"\\r\\n\\r\\n(.*?)\\r\\n`).exec(body)?.[1] ?? '';
      const primary = Object.keys(groups).find((g) => Number(g.slice(-3)) === Number(field('PrimaryProcessGroupId')));
      if (!primary) return send(res, 400, { message: 'No such group' });
      d.primary = primary;
      d.associated = JSON.parse(field('GroupList')).selected.map((n) => Object.keys(groups).find((g) => Number(g.slice(-3)) === n));
      d.name = field('DocumentName');
      d.referenceNo = field('ReferenceNo');
      d.reviewOverride = field('DoOverrideDocumentReviewFreq') === 'true';
      d.reviewMonths = field('DocumentReviewFreqMonths');
      // One field per tag. What the form leaves out is gone, which is the tenant's behaviour.
      const sentIds = (name, held = []) =>
        [...body.matchAll(new RegExp(`name="${name}"\\r\\n\\r\\n(.*?)\\r\\n`, 'g'))].map((m) => {
          const value = Number(m[1]);
          return { key: held.find((t) => t.value === value)?.key ?? `tag ${value}`, value };
        });
      d.tags = sentIds('AssociatedTags', d.tags);
      d.systemTags = sentIds('AssociatedSystemTags', d.systemTags);
      return send(res, 204);
    }
    d.reads++;
    if (d.attachOnRead && d.reads >= d.attachOnRead && !d.attached.includes(d.attachTo)) d.attached.push(d.attachTo);
    return send(res, 200, {
      primaryProcessGroupId: Number(d.primary.slice(-3)),
      // As captured (W9): the primary and its attached processes' groups come back too, and only `associated` is real.
      associatedGroups: [...implicitOf(d), ...d.associated].map((g) => ({ key: groups[g]?.title ?? '', value: Number(g.slice(-3)) })),
      implicitlyAssociatedGroups: implicitOf(d).map((g) => Number(g.slice(-3))),
      associatedTags: d.tags ?? [], associatedSystemTags: d.systemTags ?? [], isAutomatedForm: false,
      attachedProcesses: d.attached.map((u) => ({ processName: procs[u]?.name ?? '', processUniqueId: u })),
      attachedTrainings: d.trainings.map((name) => ({ name })),
      isArchived: d.archived, documentLocationType: d.location, documentPath: d.url ?? null,
      // The read has no pending field; the caption is all it gives (S4).
      action: d.pending || d.uploadWaiting ? { actionType: 'None', caption: 'Upload Pending Approval' } : { actionType: 'Replace', caption: 'Replace with new version' },
      documentName: d.name, documentType: 'Form',
      documentReview: { doOverrideDocumentReviewFreq: d.reviewOverride ?? true, documentReviewFreqMonths: d.reviewMonths ?? 12 },
      ...(d.omitReference ? {} : { referenceNumber: d.referenceNo ?? `REF-${docNumber(d)}` }),
    });
  }
  if (p === '/bff/document/api/v1/documents/bulk/archive') {
    // 200 whatever happens; each failure is an entry (spike). Attachments are not checked.
    const errors = [];
    for (const n of JSON.parse(body).documentIds) {
      const d = docs[n];
      if (!d) errors.push({ documentId: n, errorCode: 'NotFound' });
      else if (d.refuseArchive) errors.push({ documentId: n, errorCode: d.refuseArchive });
      else d.archived = true;
    }
    return send(res, 200, { errors });
  }
  if (p === '/bff/document/api/v1/documents/bulk/restore') {
    const errors = [];
    for (const n of JSON.parse(body).documentIds) {
      const d = docs[n];
      if (!d) errors.push({ documentId: n, errorCode: 'NotFound' });
      else if (!d.archived) errors.push({ documentId: n, errorCode: 'NotArchived' });
      else if (d.refuseRestore) errors.push({ documentId: n, errorCode: d.refuseRestore });
      else d.archived = false;
    }
    return send(res, 200, { errors });
  }
  if (p === '/bff/document/api/v1/documents/bulk' && req.method === 'DELETE') {
    // The tenant guards listed attachments, active or archived holder, but not a draft's (spike).
    const errors = [];
    for (const n of JSON.parse(body).documentIds) {
      const d = docs[n];
      if (!d) errors.push({ documentId: n, errorCode: 'NotFound' });
      else if (!d.archived) errors.push({ documentId: n, errorCode: 'NotArchived' });
      else if (d.refuseDelete) errors.push({ documentId: n, errorCode: d.refuseDelete });
      else if (d.attached.length > 0) errors.push({ documentId: n, errorCode: 'ProcessAttachment' });
      else delete docs[n];
    }
    return send(res, 200, { errors });
  }
  let dm = p.match(/^\/Api\/v1\/Processes\/([^/]+)\/CheckProcessDependencies$/);
  if (dm) {
    // The tenant answers a process with no dependencies with 200 and an empty body.
    const answer = dependenciesOf(dm[1]);
    if (!answer) { res.writeHead(200); return res.end(); }
    return send(res, 200, answer);
  }
  if (p === '/mobile/api/v1/processes') {
    // The tenant's limit, measured after W5 phase 3.
    if (url.searchParams.getAll('processUniqueIds').length > 20) return send(res, 400, { message: 'The processUniqueIds parameter maximum size is 20.' });
    const data = url.searchParams.getAll('processUniqueIds').filter((u) => procs[u]).map((u) => ({ ProcessModel: modelOf(u) }));
    return send(res, 200, { data });
  }
  if (p === '/bff/navigation/api/v1/breadcrumb') {
    const items = chain(url.searchParams.get('id')).map((g, i) => ({
      id: g.id, parentId: null, name: g.name, position: i + 1, type: 'ProcessGroup', url: `http://localhost:${port}/tenant/Process/Group/${g.id}`, version: null,
    }));
    return send(res, 200, { isChildren: false, breadcrumbItems: items });
  }
  if (p === '/Process/Edit/DeleteGroup') {
    const { processGroupUniqueId: g } = JSON.parse(body);
    // Any document whose primary or associated group it is, archived or not (spike).
    const held = Object.values(docs).filter((d) => d.primary === g || d.associated.includes(g));
    if (held.length > 0) {
      return send(res, 409, { errorCode: 'AssociatedContents', caption: 'Unable to Delete Group', additionalInfos: { documents: held.map((d) => d.name) } });
    }
    if (levels(g).length > 0) return send(res, 409, { errorCode: 'AssociatedContents', caption: 'Unable to Delete Group', additionalInfos: {} });
    delete groups[g];
    for (const x of Object.values(procs)) if (x.group === g) x.groupGone = true;
    return send(res, 200, { isValid: true });
  }

  if (p === '/Process/Edit/RestoreProcess') {
    const { processUniqueId, processGroupId } = JSON.parse(body);
    const x = procs[processUniqueId];
    const g = Object.keys(groups).find((u) => String(Number(u.slice(-3))) === String(processGroupId));
    if (!x || !g || !x.archived) return send(res, 500, { message: 'Internal Server Error' });
    x.archived = false;
    x.group = g;
    x.groupGone = false;
    // R13: a restore opens an in-progress revision on top.
    const [major, minor] = x.version.split('.').map(Number);
    x.version = `${major}.${minor + 1}`;
    x.state = 1;
    return send(res, 200, {});
  }
  if (p === '/Process/Edit/DeleteProcess') {
    const { processUniqueId } = JSON.parse(body);
    if (!procs[processUniqueId]) return send(res, 404, { message: 'not found' });
    const holding = linkHolders(processUniqueId).map((h) => procs[h].name);
    if (procs[processUniqueId].refuseDelete || holding.length > 0) {
      // The body R14 captured. Pinned's holder is a made-up name.
      return send(res, 500, {
        additionalInfos: { 'linked Process': holding.length > 0 ? holding : ['Somewhere else'] },
        caption: 'Process Cannot Be Deleted',
        errorMessage: 'Process cannot be deleted as it has links to the following items',
        field: '',
      });
    }
    delete procs[processUniqueId];
    delete links[processUniqueId];
    delete published[processUniqueId];
    return send(res, 200, { isValid: true });
  }
  if (p === '/Process/Edit/CreateGroup') {
    const created = id(910 + Object.keys(groups).length);
    // The tenant takes no name here; the group gets its default one.
    groups[created] = { parent: JSON.parse(body).parentProcessGroupUniqueId ?? '', title: 'New Group' };
    return send(res, 200, { groupid: created });
  }
  if (p === '/Process/Edit/RenameGroup') {
    const { processGroupUniqueId: g, newName } = JSON.parse(body);
    if (!groups[g]) return send(res, 404, { message: 'Group not found' });
    groups[g].title = newName;
    return send(res, 200, { isValid: true });
  }
  if (p === '/bff/navigation/api/v1/breadcrumb/children') {
    const g = url.searchParams.get('id');
    const items = Object.entries(procs)
      .filter(([, x]) => x.group === g && !x.archived)
      .map(([u, x], i) => ({ id: u, parentId: g, name: x.name, position: i + 1, type: 'Process', url: '', version: x.version }));
    return send(res, 200, { isChildren: true, breadcrumbItems: items });
  }

  let m = p.match(/^\/Api\/v1\/Processes\/([^/]+)\/Publish$/);
  if (m) {
    const x = procs[m[1]];
    const b = JSON.parse(body);
    if (typeof b.ProcessRevisionEditId !== 'string' || Number(b.ProcessRevisionEditId) !== x.rev) {
      return send(res, 400, { message: 'stale revision ' + b.ProcessRevisionEditId });
    }
    if (x.pendingArchive) x.archived = true;
    else {
      x.state = 3;
      x.version = `${Number(x.version.split('.')[0]) + 1}.0`;
    }
    published[m[1]] = structuredClone(links[m[1]]);
    x.pendingArchive = false;
    return send(res, 200, { actionUrl: '/x' });
  }
  m = p.match(/^\/bff\/Process\/api\/v1\/processes\/([^/]+)\/revisions\/latest$/);
  if (m) return send(res, 200, { latestProcessRevisionEditId: procs[m[1]].rev });
  m = p.match(/^\/Api\/v1\/Processes\/([^/]+)$/);
  if (m && req.method === 'PUT') {
    const x = procs[m[1]];
    const b = JSON.parse(body);
    if (typeof b.ProcessJson !== 'string') return send(res, 500, { message: 'ProcessJson must be a string' });
    if (b.SuppressChangeNotification !== true) return send(res, 400, { message: 'mock: notifications must be suppressed' });
    const model = JSON.parse(b.ProcessJson);
    if (model.ProcessRevisionEditId !== x.rev) return send(res, 409, { message: 'stale' });
    // A reference removal saves the whole model; keep what it changed.
    links[m[1]] = { ProcessProcedures: model.ProcessProcedures ?? null, Inputs: model.Inputs ?? null, Outputs: model.Outputs ?? null };
    x.owner = { id: model.OwnerId, name: model.Owner };
    x.expert = { id: model.ExpertId, name: model.Expert };
    const [major, minor] = x.version.split('.').map(Number);
    x.version = `${major}.${minor + 1}`;
    x.state = b.DoSubmitForApproval ? 2 : 1;
    x.rev++;
    res.writeHead(204);
    return res.end();
  }
  if (m) {
    const x = procs[m[1]];
    if (!x) return send(res, 404, { message: 'not found' });
    // Measured (S1, S2, W4 live): an archived process answers 200 with only this.
    if (x.archived) return send(res, 200, { success: true, isArchived: true });
    return send(res, 200, {
      processJson: { ...modelOf(m[1]), isArchived: false },
      processActions: { CanSave: true, CanPublishAfterEdit: true, CanSubmitForApprovalAfterEdit: true },
    });
  }
  send(res, 404, { message: 'unknown ' + p });
}).listen(port, () => console.log(`mock Process Manager on ${port}`));
