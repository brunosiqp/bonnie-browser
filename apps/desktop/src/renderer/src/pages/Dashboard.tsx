import { useCallback, useEffect, useState, type JSX, type ReactNode } from 'react';
import type { PlatformInfo } from '../../../shared/page-api';
import { Icon } from '../icons';
import { call } from './api';

type Json = Record<string, unknown>;

const request = <T,>(method: string, path: string, body?: unknown): Promise<T> => call<T>('platform.request', method, path, body ?? null);
const clean = (error: unknown): string => String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

interface SessionRow {
  id: string;
  status: string;
  driver: string;
  created_at: string;
  duration: number;
  tags: string[];
  profile_name: string | null;
  end_reason: string | null;
}

const SECTIONS = [
  { id: 'sessions', label: 'Sessions' },
  { id: 'connect', label: 'Connect' },
  { id: 'tasks', label: 'Tasks', path: '/v1/task' },
  { id: 'identities', label: 'Identities', path: '/v1/identities' },
  { id: 'webhooks', label: 'Webhooks', path: '/v1/webhooks' },
  { id: 'profiles', label: 'Profiles', path: '/v1/profiles' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

function Copyable({ label, value, secret = false }: { label: string; value: string; secret?: boolean }): JSX.Element {
  const [shown, setShown] = useState(!secret);
  const [copied, setCopied] = useState(false);
  return (
    <div className="setting">
      <div className="setting-label">
        <strong>{label}</strong>
        <code className="mono">{shown ? value : '•'.repeat(Math.min(32, value.length))}</code>
      </div>
      <div className="setting-control">
        {secret && (
          <button className="button button-quiet" onClick={() => setShown((s) => !s)}>
            {shown ? 'Hide' : 'Show'}
          </button>
        )}
        <button
          className="button button-quiet"
          onClick={() => {
            void navigator.clipboard.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

function Sessions({ info }: { info: PlatformInfo }): JSX.Element {
  const [rows, setRows] = useState<SessionRow[]>([]);
  const [status, setStatus] = useState('');
  const [driver, setDriver] = useState<'electron-tab' | 'chromium-proc'>('electron-tab');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    void request<{ data: { sessions: SessionRow[] } }>('GET', '/v1/sessions?limit=50&sort_by=created_at&sort_order=desc')
      .then((result) => setRows(result.data.sessions))
      .catch((error: unknown) => setStatus(clean(error)));
  }, []);
  useEffect(() => {
    reload();
    const timer = setInterval(reload, 2500);
    return () => clearInterval(timer);
  }, [reload]);

  const create = (): void => {
    setBusy(true);
    setStatus('Starting a session…');
    void request<{ data: { id: string } }>('POST', '/v1/sessions', { browser: { driver, headless: { active: false } } })
      .then(async (result) => {
        if (url.trim()) await request('POST', `/v1/sessions/${result.data.id}/goto`, { url: /^[a-z]+:/i.test(url.trim()) ? url.trim() : `https://${url.trim()}` });
        setStatus(`Session ${result.data.id.slice(0, 8)} is running.`);
        reload();
      })
      .catch((error: unknown) => setStatus(clean(error)))
      .finally(() => setBusy(false));
  };

  const watch = (id: string): void => {
    void request<{ data: Json }>('POST', `/v1/sessions/${id}/tokens`, { scopes: ['live_view'] })
      .then((result) => {
        const link = (result.data['live_view_url'] as string | undefined) ?? `${info.url}/live/${id}?token=${String(result.data['token'] ?? result.data['secret'] ?? '')}`;
        window.open(link, '_blank');
      })
      .catch((error: unknown) => setStatus(clean(error)));
  };

  const live = rows.filter((row) => !row.end_reason && row.status !== 'terminated' && row.status !== 'failed');
  const past = rows.filter((row) => !live.includes(row));
  const renderRow = (row: SessionRow, running: boolean): JSX.Element => (
    <tr key={row.id}>
      <td>
        <code className="mono">{row.id.slice(0, 8)}</code>
      </td>
      <td>
        <span className={`pill pill-${running ? 'on' : 'off'}`}>{row.status}</span>
      </td>
      <td>{row.driver === 'electron-tab' ? 'Visible window' : 'Isolated browser'}</td>
      <td>{new Date(row.created_at).toLocaleString()}</td>
      <td>{row.duration ? `${Math.round(row.duration)} s` : '—'}</td>
      <td className="table-actions">
        {running ? (
          <>
            <button className="button button-quiet" onClick={() => watch(row.id)}>
              Watch
            </button>
            <button className="button button-quiet" onClick={() => void request('DELETE', `/v1/sessions/${row.id}`).then(reload, (e: unknown) => setStatus(clean(e)))}>
              End
            </button>
          </>
        ) : (
          <small>{row.end_reason ?? ''}</small>
        )}
      </td>
    </tr>
  );

  return (
    <>
      <section className="card">
        <h2>New session</h2>
        <p className="note">Agent sessions never share cookies, history or passwords with your own browsing.</p>
        <div className="inline-form">
          <input className="search" placeholder="Address to open (optional)" value={url} onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !busy && create()} />
          <select className="select" value={driver} onChange={(e) => setDriver(e.target.value as typeof driver)}>
            <option value="electron-tab">Visible window</option>
            <option value="chromium-proc">Isolated browser</option>
          </select>
          <button className="button" disabled={busy} onClick={create}>
            Start
          </button>
        </div>
        {status && <p className="note">{status}</p>}
      </section>
      <section className="card">
        <h2>Running</h2>
        {live.length === 0 ? (
          <p className="note">No sessions are running.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Session</th>
                <th>Status</th>
                <th>Runs in</th>
                <th>Started</th>
                <th>Duration</th>
                <th />
              </tr>
            </thead>
            <tbody>{live.map((row) => renderRow(row, true))}</tbody>
          </table>
        )}
      </section>
      {past.length > 0 && (
        <section className="card">
          <h2>Recent</h2>
          <table className="table">
            <tbody>{past.slice(0, 20).map((row) => renderRow(row, false))}</tbody>
          </table>
        </section>
      )}
    </>
  );
}

function Connect({ info }: { info: PlatformInfo }): JSX.Element {
  const mcp = JSON.stringify(
    { mcpServers: { 'bonnie-browser': { command: 'bonnie', args: ['mcp', 'browser'], env: { BONNIE_API_URL: info.url, BONNIE_API_KEY: '<your key>' } } } },
    null,
    2,
  );
  const curl = `curl -X POST ${info.url}/v1/sessions -H "bonnie-api-key: $BONNIE_API_KEY" -H "content-type: application/json" -d "{}"`;
  return (
    <>
      <section className="card">
        <h2>Local API</h2>
        <p className="note">The API listens on this computer only. Anything holding the key can drive agent sessions, so treat it like a password.</p>
        <Copyable label="Address" value={info.url} />
        <Copyable label="API key" value={info.apiKey} secret />
        <Copyable label="OpenAPI document" value={`${info.url}/v1/openapi.json`} />
      </section>
      <section className="card">
        <h2>First request</h2>
        <pre className="log">{curl}</pre>
      </section>
      <section className="card">
        <h2>MCP client configuration</h2>
        <p className="note">Three servers are available: <code>browser</code>, <code>platform</code> and <code>docs</code>.</p>
        <pre className="log">{mcp}</pre>
      </section>
    </>
  );
}

/** Generic list for resources whose shape the page does not need to know in detail. */
function ResourceList({ path, label }: { path: string; label: string }): JSX.Element {
  const [items, setItems] = useState<Json[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setItems(null);
    setError('');
    void request<unknown>('GET', path)
      .then((result) => {
        const data = (result as { data?: unknown })?.data ?? result;
        const list = Array.isArray(data) ? data : (Object.values((data ?? {}) as Json).find(Array.isArray) as unknown[] | undefined);
        setItems((list ?? []) as Json[]);
      })
      .catch((e: unknown) => setError(clean(e)));
  }, [path]);
  const text = (value: unknown): ReactNode => (value === null || value === undefined ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value));
  if (error) return <section className="card"><p className="note">{error}</p></section>;
  if (!items) return <section className="card"><p className="note">Loading…</p></section>;
  if (items.length === 0) {
    return (
      <section className="card">
        <h2>{label}</h2>
        <p className="note">Nothing here yet. Create {label.toLowerCase()} through the API, the SDKs or the command line.</p>
      </section>
    );
  }
  const columns = [...new Set(items.flatMap((item) => Object.keys(item)))].filter((key) => !/secret|password|token|key$/i.test(key)).slice(0, 5);
  return (
    <section className="card">
      <h2>{label}</h2>
      <table className="table">
        <thead>
          <tr>{columns.map((column) => <th key={column}>{column.replace(/_/g, ' ')}</th>)}</tr>
        </thead>
        <tbody>
          {items.map((item, index) => (
            <tr key={index}>{columns.map((column) => <td key={column}>{text(item[column])}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function DashboardPage(): JSX.Element | null {
  const [info, setInfo] = useState<PlatformInfo | null>(null);
  const [section, setSection] = useState<SectionId>(() => (SECTIONS.find((s) => s.id === location.hash.slice(1))?.id ?? 'sessions'));
  useEffect(() => {
    const load = (): void => void call<PlatformInfo>('platform.info').then(setInfo).catch(() => undefined);
    load();
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    history.replaceState(null, '', `#${section}`);
  }, [section]);
  if (!info) return null;
  const current = SECTIONS.find((s) => s.id === section)!;
  return (
    <main className="page page-wide">
      <header className="page-header">
        <h1>Agent Platform</h1>
        <span className={`pill pill-${info.running ? 'on' : 'off'}`}>{info.running ? 'Running' : 'Stopped'}</span>
      </header>
      {!info.running ? (
        <section className="card">
          <p className="note">
            <Icon name="warn" size={14} /> The agent platform is not running. Check Diagnostics for the reason.
          </p>
        </section>
      ) : (
        <>
          <nav className="segmented segmented-wide">
            {SECTIONS.map((s) => (
              <button key={s.id} className={s.id === section ? 'is-active' : ''} onClick={() => setSection(s.id)}>
                {s.label}
              </button>
            ))}
          </nav>
          {section === 'sessions' && <Sessions info={info} />}
          {section === 'connect' && <Connect info={info} />}
          {'path' in current && <ResourceList key={current.id} path={current.path} label={current.label} />}
        </>
      )}
    </main>
  );
}
