'use client';

/**
 * Bulk User Status (W10): enable or disable users through Process Manager's SCIM API.
 *
 * Read the directory with the operator's SCIM key, confirm it is the right tenant, then
 * either flip switches in the list or upload a CSV of usernames and true/false. Both
 * build the same plan, which is previewed in full before anything is written.
 *
 * The key decides which tenant is changed, not the sign-in, and nothing tells us which
 * tenant a key belongs to (JB, W10). So the directory is shown and the operator confirms
 * it before any change can be planned, with a warning when their own account is not in it.
 */

import { Button, Input, Switch } from '@exp-textura/react';
import { useCallback, useMemo, useRef, useState } from 'react';

import { resultsToCsv, type ResultRow } from '@/lib/exec/report.ts';
import { createControls, errorMessage } from '@/lib/exec/runner.ts';
import type { DirectoryUser } from '@/lib/pm/scim.ts';
import { datedFilename, downloadCsv } from '@/lib/ui/download.ts';
import { browserUserStatusGateway, PmRequestError, type SessionInfo } from '@/lib/ui/gateway.ts';
import { directoryStatusCsv, parseStatusCsv, statusTemplateCsv, type StatusCsvRow } from '@/lib/users/csv.ts';
import {
  countDirection,
  describeChange,
  isOperator,
  planFromCsv,
  planFromSwitches,
  statusPreviewRows,
  type StatusPlan,
} from '@/lib/users/plan.ts';
import { runUserStatus, USER_STATUSES } from '@/lib/users/run.ts';
import { ResultsSummary } from '../components/ResultsSummary.tsx';
import { SessionGate } from '../components/SessionGate.tsx';
import { Notice, Progress, valueOf } from '../_ui/kit.tsx';

type Mode = 'list' | 'csv';
type Filter = 'all' | 'active' | 'inactive';

type Stage =
  | { kind: 'input' }
  | { kind: 'loading'; progress: string }
  | { kind: 'plan'; plan: StatusPlan }
  | { kind: 'running'; progress: string }
  | { kind: 'done'; rows: ResultRow[]; warning: string | null };

/** Enough to scan; a bigger directory is searched, not scrolled. */
const LIST_LIMIT = 200;

/** How many users the tenant check shows. */
const SAMPLE_SIZE = 5;

export default function UsersPage() {
  return (
    <SessionGate
      title="Bulk User Status"
      description="Enable or disable Process Manager users, with switches in the user list or from a CSV."
    >
      {(session, onSignedOut) => <UserStatusFlow session={session} onSignedOut={onSignedOut} />}
    </SessionGate>
  );
}

function UserStatusFlow({ session, onSignedOut }: { session: SessionInfo; onSignedOut: () => void }) {
  const handleError = useCallback(
    (error: unknown) => {
      if (error instanceof PmRequestError && error.signedOut) onSignedOut();
    },
    [onSignedOut],
  );

  const [stage, setStage] = useState<Stage>({ kind: 'input' });
  const [error, setError] = useState<string | null>(null);

  // What the operator types. Cleared once the directory loads.
  const [keyInput, setKeyInput] = useState('');
  // The key the directory was read with, kept for the writes. In this page's memory only:
  // never in storage, never in the session, gone when the page is left.
  const key = useRef<string | null>(null);
  const [users, setUsers] = useState<DirectoryUser[] | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  const [mode, setMode] = useState<Mode>('list');
  const [staged, setStaged] = useState<Map<number, boolean>>(new Map());
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [csv, setCsv] = useState<{ filename: string; rows: StatusCsvRow[] } | null>(null);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const abort = useRef<AbortController | null>(null);

  async function loadDirectory(withKey: string) {
    setError(null);
    setStage({ kind: 'loading', progress: 'Reading the user directory…' });
    try {
      const read = await browserUserStatusGateway(withKey).directory();
      key.current = withKey;
      setUsers(read);
      setKeyInput('');
      setStaged(new Map());
      setStage({ kind: 'input' });
    } catch (cause) {
      handleError(cause);
      setError(errorMessage(cause));
      setStage({ kind: 'input' });
    }
  }

  function forgetKey() {
    key.current = null;
    setUsers(null);
    setConfirmed(false);
    setStaged(new Map());
    setCsv(null);
    setError(null);
  }

  async function readFile(file: File | undefined) {
    setFileProblem(null);
    setCsv(null);
    if (!file) return;
    const parsed = parseStatusCsv(await file.text());
    if (!parsed.ok) {
      setFileProblem(parsed.problem);
      return;
    }
    setCsv({ filename: file.name, rows: parsed.rows });
  }

  function preview() {
    if (users === null) return;
    setError(null);
    setConfirming(false);
    const plan =
      mode === 'list' ? planFromSwitches(staged, users, session.username) : planFromCsv(csv?.rows ?? [], users, session.username);
    setStage({ kind: 'plan', plan });
  }

  async function apply(plan: StatusPlan) {
    if (key.current === null) return;
    setError(null);
    setConfirming(false);
    setStage({ kind: 'running', progress: 'Starting…' });
    try {
      abort.current = new AbortController();
      const controls = createControls({ signal: abort.current.signal });
      const rows = await runUserStatus(browserUserStatusGateway(key.current), plan, controls, {
        onProgress: (done, total, label) => setStage({ kind: 'running', progress: `Updated ${done} of ${total}. Last: ${label}` }),
      });
      setStage({ kind: 'done', rows, warning: controls.stoppedReason() });
    } catch (cause) {
      handleError(cause);
      setError(errorMessage(cause));
      setStage({ kind: 'plan', plan });
    } finally {
      abort.current = null;
    }
  }

  /** After a run the list is out of date, so it is read again before more changes. */
  async function again() {
    setCsv(null);
    if (key.current !== null) await loadDirectory(key.current);
    else setStage({ kind: 'input' });
  }

  const operatorListed = users?.some((u) => isOperator(u.logon, session.username)) ?? false;
  const ready = users !== null && confirmed;
  const canPreview = ready && (mode === 'list' ? staged.size > 0 : csv !== null);

  return (
    <>
      {error !== null && (
        <Notice tone="critical" title="Problem">
          {error}
        </Notice>
      )}

      {stage.kind === 'loading' && <Progress>{stage.progress}</Progress>}

      {stage.kind === 'input' && (
        <>
          <div className="panel">
            <h2>1. Read the user directory</h2>
            {users === null ? (
              <>
                <label htmlFor="scim">SCIM API key</label>
                <Input id="scim" type="password" autoComplete="off" value={keyInput} onChange={(e) => setKeyInput(valueOf(e))} />
                <p className="small">
                  Find it in Process Manager under Admin. It is kept in this page&rsquo;s memory to make the changes, and
                  not stored anywhere. Leaving the page forgets it.
                </p>
                <div className="row">
                  <Button disabled={keyInput.trim() === ''} onClick={() => void loadDirectory(keyInput.trim())}>
                    Read the users
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p>
                  {users.length} user{users.length === 1 ? '' : 's'}: {users.filter((u) => u.active).length} active,{' '}
                  {users.filter((u) => !u.active).length} inactive.
                </p>
                <div className="row">
                  <Button buttonType="secondary" onClick={() => key.current !== null && void loadDirectory(key.current)}>
                    Read again
                  </Button>
                  <Button buttonType="secondary" onClick={forgetKey}>
                    Use a different key
                  </Button>
                </div>
              </>
            )}
          </div>

          {users !== null && (
            <TenantCheck
              users={users}
              siteUrl={session.siteUrl || session.tenant}
              operator={session.username}
              operatorListed={operatorListed}
              confirmed={confirmed}
              setConfirmed={setConfirmed}
            />
          )}

          {ready && (
            <div className="panel">
              <h2>3. Choose the changes</h2>
              <div className="choices">
                <label className="checkbox">
                  <input type="radio" name="mode" checked={mode === 'list'} onChange={() => setMode('list')} />
                  <span>
                    Switch users on or off in the list
                    <span className="detail">Each switch you change is a change in the plan. Nothing is saved until you apply it.</span>
                  </span>
                </label>
                <label className="checkbox">
                  <input type="radio" name="mode" checked={mode === 'csv'} onChange={() => setMode('csv')} />
                  <span>
                    Upload a CSV
                    <span className="detail">
                      Two columns: <code>username</code>, and <code>status</code> as <code>true</code> to enable or{' '}
                      <code>false</code> to disable.
                    </span>
                  </span>
                </label>
              </div>
            </div>
          )}

          {ready && mode === 'list' && (
            <UserList
              users={users}
              operator={session.username}
              staged={staged}
              setStaged={setStaged}
              search={search}
              setSearch={setSearch}
              filter={filter}
              setFilter={setFilter}
            />
          )}

          {ready && mode === 'csv' && (
            <div className="panel">
              <h2>Upload the CSV</h2>
              <div className="row">
                <Button buttonType="secondary" onClick={() => downloadCsv('user-status-template.csv', statusTemplateCsv())}>
                  Download the template
                </Button>
                <Button
                  buttonType="secondary"
                  onClick={() => downloadCsv(datedFilename('user-status-current'), directoryStatusCsv(users))}
                >
                  Download every user with their status now
                </Button>
              </div>
              <p className="small">
                The second file is ready to edit: change the status of the users you want to change and upload it. Rows
                left as they are are skipped.
              </p>
              <input type="file" accept=".csv,text/csv" onChange={(e) => void readFile(e.target.files?.[0])} />
              {fileProblem !== null && <p className="error-text">{fileProblem}</p>}
              {csv !== null && (
                <p className="small">
                  {csv.filename}: {csv.rows.length} row{csv.rows.length === 1 ? '' : 's'}.
                </p>
              )}
            </div>
          )}

          {ready && (
            <div className="row">
              <Button disabled={!canPreview} onClick={preview}>
                Preview the changes
              </Button>
            </div>
          )}
        </>
      )}

      {stage.kind === 'plan' && (
        <PlanView
          plan={stage.plan}
          confirming={confirming}
          setConfirming={setConfirming}
          onBack={() => setStage({ kind: 'input' })}
          onApply={() => void apply(stage.plan)}
        />
      )}

      {stage.kind === 'running' && (
        <div className="panel">
          <h2>Updating</h2>
          <Progress>{stage.progress}</Progress>
          <Button buttonType="secondary" onClick={() => abort.current?.abort()}>
            Stop after the current batch
          </Button>
        </div>
      )}

      {stage.kind === 'done' && (
        <ResultsSummary
          rows={stage.rows}
          vocabulary={USER_STATUSES}
          warning={stage.warning}
          siteUrl={session.siteUrl}
          filenameStem="user-status-results"
          actions={
            <Button buttonType="secondary" onClick={() => void again()}>
              Make more changes
            </Button>
          }
        />
      )}
    </>
  );
}

function TenantCheck(props: {
  users: readonly DirectoryUser[];
  siteUrl: string;
  operator: string;
  operatorListed: boolean;
  confirmed: boolean;
  setConfirmed: (value: boolean) => void;
}) {
  const sample = useMemo(
    () => [...props.users].sort((a, b) => a.logon.localeCompare(b.logon)).slice(0, SAMPLE_SIZE),
    [props.users],
  );
  return (
    <div className={`panel${props.operatorListed ? '' : ' warning'}`}>
      <h2>2. Check this is the right site</h2>
      <p>
        The SCIM key decides which site&rsquo;s users are changed, not your sign-in. Check these are users of{' '}
        <code>{props.siteUrl}</code>.
      </p>
      {props.operatorListed ? (
        <p>Your own account, {props.operator}, is in this directory.</p>
      ) : (
        <p>
          <strong>Your own account, {props.operator}, is not in this directory.</strong> The key may be for another site.
          Check it before going on.
        </p>
      )}
      <ul className="checklist">
        {sample.map((user) => (
          <li key={user.userId}>
            {user.displayName} ({user.logon})
          </li>
        ))}
      </ul>
      <label className="checkbox">
        <input type="checkbox" checked={props.confirmed} onChange={(e) => props.setConfirmed(e.target.checked)} />
        <span>These are users of {props.siteUrl}</span>
      </label>
    </div>
  );
}

function UserList(props: {
  users: readonly DirectoryUser[];
  operator: string;
  staged: Map<number, boolean>;
  setStaged: (next: Map<number, boolean>) => void;
  search: string;
  setSearch: (value: string) => void;
  filter: Filter;
  setFilter: (value: Filter) => void;
}) {
  const { staged } = props;
  const matching = useMemo(() => {
    const needle = props.search.trim().toLowerCase();
    return [...props.users]
      .filter((u) => (props.filter === 'all' ? true : props.filter === 'active' ? u.active : !u.active))
      .filter((u) => needle === '' || u.logon.toLowerCase().includes(needle) || u.displayName.toLowerCase().includes(needle))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [props.users, props.search, props.filter]);
  const shown = matching.slice(0, LIST_LIMIT);

  function flip(user: DirectoryUser, on: boolean) {
    const next = new Map(staged);
    // Flipped back to where it started is no change at all.
    if (on === user.active) next.delete(user.userId);
    else next.set(user.userId, on);
    props.setStaged(next);
  }

  return (
    <div className="panel">
      <h2>Users</h2>
      <div className="row">
        <Input
          id="user-search"
          aria-label="Search users"
          placeholder="Search by name or username"
          value={props.search}
          onChange={(e) => props.setSearch(valueOf(e))}
        />
        <select aria-label="Show" value={props.filter} onChange={(e) => props.setFilter(e.target.value as Filter)}>
          <option value="all">All users</option>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
        </select>
      </div>
      <p className="small">
        {matching.length > LIST_LIMIT
          ? `Showing ${LIST_LIMIT} of ${matching.length}. Search to narrow the list.`
          : `${matching.length} user${matching.length === 1 ? '' : 's'}.`}{' '}
        {staged.size > 0 && (
          <>
            <strong>
              {staged.size} change{staged.size === 1 ? '' : 's'} not yet applied.
            </strong>{' '}
            <button type="button" className="link" onClick={() => props.setStaged(new Map())}>
              Undo them all
            </button>
          </>
        )}
      </p>
      <table className="plan">
        <thead>
          <tr>
            <th>Name</th>
            <th>Username</th>
            <th>Active</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((user) => {
            const on = staged.get(user.userId) ?? user.active;
            const self = isOperator(user.logon, props.operator);
            const changed = staged.has(user.userId);
            return (
              <tr key={user.userId} className={changed ? 'changed' : undefined}>
                <td>
                  {user.displayName}
                  {changed && <div className="small">Will be set {on ? 'active' : 'inactive'}</div>}
                </td>
                <td>{user.logon}</td>
                <td className="nowrap">
                  <Switch
                    aria-label={`${user.logon} active`}
                    checked={on}
                    // Your own account can be switched on but never off.
                    disabled={self && on}
                    onCheckedChange={(value) => flip(user, value)}
                  />
                  {self && <span className="small"> You</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PlanView(props: {
  plan: StatusPlan;
  confirming: boolean;
  setConfirming: (value: boolean) => void;
  onBack: () => void;
  onApply: () => void;
}) {
  const { plan } = props;
  const { enable, disable } = countDirection(plan);
  const count = plan.changes.length;
  const label = `${count} user${count === 1 ? '' : 's'}`;
  const both = [disable > 0 ? `disable ${disable}` : null, enable > 0 ? `enable ${enable}` : null].filter(Boolean).join(' and ');

  return (
    <>
      <div className="panel">
        <h2>4. Check the plan. Nothing has been saved.</h2>
        <p>{count === 0 ? 'Nothing would change.' : `${label} would change: ${both}.`}</p>
        <p className="small">
          Each user is read again just before the change, and everything except the status is sent back exactly as read,
          so roles and other details stay as they are. Each user is read once more afterwards to confirm it.
        </p>
        <div className="row">
          <Button
            buttonType="secondary"
            onClick={() => downloadCsv(datedFilename('user-status-preview'), resultsToCsv(statusPreviewRows(plan)))}
          >
            Download the preview
          </Button>
          <Button buttonType="secondary" onClick={props.onBack}>
            Change the choices
          </Button>
        </div>
      </div>

      {count > 0 && (
        <div className="panel">
          <h2>Would change</h2>
          <table className="plan">
            <thead>
              <tr>
                <th>User</th>
                <th>Change</th>
              </tr>
            </thead>
            <tbody>
              {plan.changes.map((change) => (
                <tr key={change.userId}>
                  <td>
                    {change.displayName}
                    <div className="small">
                      {change.logon}
                      {change.lines.length > 0 && `, line${change.lines.length === 1 ? '' : 's'} ${change.lines.join(', ')}`}
                    </div>
                  </td>
                  <td>{describeChange(change)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {plan.skipped.length > 0 && (
        <details className="panel">
          <summary>Not changing ({plan.skipped.length})</summary>
          <ul className="checklist">
            {plan.skipped.map((row, i) => (
              <li key={`${row.name}|${i}`}>
                {row.name}: {row.message}
              </li>
            ))}
          </ul>
        </details>
      )}

      {count > 0 && (
        <div className="panel">
          <h2>5. Apply</h2>
          {props.confirming ? (
            <div className="row">
              <Button onClick={props.onApply}>Yes, {both}</Button>
              <Button buttonType="secondary" onClick={() => props.setConfirming(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <div className="row">
              <Button onClick={() => props.setConfirming(true)}>Apply to {label}</Button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
