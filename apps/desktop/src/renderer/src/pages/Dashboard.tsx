import { useCallback, useEffect, useState, type JSX, type ReactNode } from 'react';
import { getLocale, t, type MessageKey } from '../../../shared/i18n';
import type { PlatformInfo } from '../../../shared/page-api';
import { tRich } from '../i18n';
import { Icon } from '../icons';
import { call } from './api';
import { errorText as clean } from './common';

type Json = Record<string, unknown>;

const request = <T,>(method: string, path: string, body?: unknown): Promise<T> => call<T>('platform.request', method, path, body ?? null);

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
  { id: 'sessions', label: 'dashboard.section.sessions' },
  { id: 'connect', label: 'dashboard.section.connect' },
  { id: 'agent', label: 'dashboard.section.agent' },
  { id: 'access', label: 'dashboard.section.access' },
  { id: 'tasks', label: 'dashboard.section.tasks', path: '/v1/task' },
  { id: 'identities', label: 'dashboard.section.identities', path: '/v1/identities' },
  { id: 'webhooks', label: 'dashboard.section.webhooks', path: '/v1/webhooks' },
  { id: 'profiles', label: 'dashboard.section.profiles', path: '/v1/profiles' },
] as const satisfies readonly { id: string; label: MessageKey; path?: string }[];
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
            {shown ? t('dashboard.hide') : t('dashboard.show')}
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
          {copied ? t('dashboard.copied') : t('dashboard.copy')}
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
    setStatus(t('dashboard.sessions.starting'));
    void request<{ data: { id: string } }>('POST', '/v1/sessions', { browser: { driver, headless: { active: false } } })
      .then(async (result) => {
        if (url.trim()) await request('POST', `/v1/sessions/${result.data.id}/goto`, { url: /^[a-z]+:/i.test(url.trim()) ? url.trim() : `https://${url.trim()}` });
        setStatus(t('dashboard.sessions.started', { id: result.data.id.slice(0, 8) }));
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
      <td>{t(row.driver === 'electron-tab' ? 'dashboard.driver.visible' : 'dashboard.driver.isolated')}</td>
      <td>{new Date(row.created_at).toLocaleString(getLocale())}</td>
      <td>{row.duration ? `${Math.round(row.duration)} s` : '—'}</td>
      <td className="table-actions">
        {running ? (
          <>
            <button className="button button-quiet" onClick={() => watch(row.id)}>
              {t('dashboard.sessions.watch')}
            </button>
            <button className="button button-quiet" onClick={() => void request('DELETE', `/v1/sessions/${row.id}`).then(reload, (e: unknown) => setStatus(clean(e)))}>
              {t('dashboard.sessions.end')}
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
        <h2>{t('dashboard.sessions.new')}</h2>
        <p className="note">{t('dashboard.sessions.note')}</p>
        <div className="inline-form">
          <input className="search" placeholder={t('dashboard.sessions.address')} value={url} onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !busy && create()} />
          <select className="select" value={driver} onChange={(e) => setDriver(e.target.value as typeof driver)}>
            <option value="electron-tab">{t('dashboard.driver.visible')}</option>
            <option value="chromium-proc">{t('dashboard.driver.isolated')}</option>
          </select>
          <button className="button" disabled={busy} onClick={create}>
            {t('dashboard.sessions.start')}
          </button>
        </div>
        {status && <p className="note">{status}</p>}
      </section>
      <section className="card">
        <h2>{t('dashboard.sessions.running')}</h2>
        {live.length === 0 ? (
          <p className="note">{t('dashboard.sessions.none')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('dashboard.sessions.column.session')}</th>
                <th>{t('dashboard.sessions.column.status')}</th>
                <th>{t('dashboard.sessions.column.runsIn')}</th>
                <th>{t('dashboard.sessions.column.started')}</th>
                <th>{t('dashboard.sessions.column.duration')}</th>
                <th />
              </tr>
            </thead>
            <tbody>{live.map((row) => renderRow(row, true))}</tbody>
          </table>
        )}
      </section>
      {past.length > 0 && (
        <section className="card">
          <h2>{t('dashboard.sessions.recent')}</h2>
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
    { mcpServers: { 'bonnie-browser': { command: info.mcpCommand || 'bonnie', args: ['mcp', 'browser'], env: { BONNIE_API_URL: info.url, BONNIE_API_KEY: t('dashboard.connect.keyPlaceholder') } } } },
    null,
    2,
  );
  const curl = `curl -X POST ${info.url}/v1/sessions -H "bonnie-api-key: $BONNIE_API_KEY" -H "content-type: application/json" -d "{}"`;
  return (
    <>
      <section className="card">
        <h2>{t('dashboard.connect.api')}</h2>
        <p className="note">{t('dashboard.connect.note')}</p>
        <Copyable label={t('dashboard.connect.address')} value={info.url} />
        <Copyable label={t('dashboard.connect.apiKey')} value={info.apiKey} secret />
        <Copyable label={t('dashboard.connect.openapi')} value={`${info.url}/v1/openapi.json`} />
      </section>
      <section className="card">
        <h2>{t('dashboard.connect.firstRequest')}</h2>
        <pre className="log">{curl}</pre>
      </section>
      <section className="card">
        <h2>{t('dashboard.connect.mcp')}</h2>
        <p className="note">{tRich('dashboard.connect.mcpNote', { browser: <code>browser</code>, platform: <code>platform</code>, docs: <code>docs</code> })}</p>
        <pre className="log">{mcp}</pre>
      </section>
    </>
  );
}

interface ProviderRow {
  id: string;
  name: string;
  kind: string;
  model: string;
  base_url: string;
  has_key: boolean;
  is_default: boolean;
}

interface RunView {
  workflowId: string;
  sessionId?: string;
  status: string;
  result?: unknown;
  error?: unknown;
  steps?: unknown;
}

/** Lets a person hand a task to the browsing agent and manage the model providers it may use. */
function AgentSection(): JSX.Element {
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [registered, setRegistered] = useState<string[]>([]);
  const [prompt, setPrompt] = useState('');
  const [url, setUrl] = useState('');
  const [provider, setProvider] = useState('');
  const [run, setRun] = useState<RunView | null>(null);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState({ name: '', kind: 'chat-completions', base_url: '', model: '', api_key: '' });
  const [local, setLocal] = useState(false);

  const load = useCallback(() => {
    void request<{ data: { items: ProviderRow[]; registered: string[] } }>('GET', '/v1/llm-providers')
      .then((result) => {
        setProviders(result.data.items);
        setRegistered(result.data.registered ?? []);
      })
      .catch((e: unknown) => setError(clean(e)));
  }, []);
  useEffect(load, [load]);

  const running = run !== null && /^(RUNNING|PENDING|PAUSED)$/i.test(run.status);
  useEffect(() => {
    if (!run || !running) return;
    const timer = setInterval(() => {
      void request<{ data: RunView }>('GET', `/v1/tools/perform-web-task/${run.workflowId}/status`)
        .then((result) => setRun(result.data))
        .catch(() => undefined);
    }, 1500);
    return () => clearInterval(timer);
  }, [run, running]);

  const start = (): void => {
    setError('');
    const body: Json = { prompt, async: true };
    if (url.trim()) body['url'] = url.trim();
    if (provider) body['provider'] = provider;
    void request<{ data: RunView }>('POST', '/v1/tools/perform-web-task', body)
      .then((result) => setRun(result.data))
      .catch((e: unknown) => setError(clean(e)));
  };
  const addProvider = (): void => {
    setError('');
    const body: Json = { name: draft.name, kind: draft.kind, base_url: draft.base_url, model: draft.model };
    if (draft.api_key) body['api_key'] = draft.api_key;
    if (local) body['allow_private_network'] = true;
    void request('POST', '/v1/llm-providers', body)
      .then(() => {
        setDraft({ name: '', kind: draft.kind, base_url: '', model: '', api_key: '' });
        load();
      })
      .catch((e: unknown) => setError(clean(e)));
  };
  const names = [...new Set([...providers.map((p) => p.name), ...registered])];
  const field = (key: keyof typeof draft, placeholder: string, type = 'text'): JSX.Element => (
    <input className="input" type={type} placeholder={placeholder} value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
  );

  return (
    <>
      <section className="card">
        <h2>{t('dashboard.agent.ask')}</h2>
        <p className="note">{t('dashboard.agent.note')}</p>
        <textarea className="input textarea" rows={3} placeholder={t('dashboard.agent.prompt')} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        <div className="form-row">
          <input className="input" placeholder={t('dashboard.agent.address')} value={url} onChange={(e) => setUrl(e.target.value)} />
          <select className="select" value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="">{t('dashboard.agent.defaultProvider')}</option>
            {names.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
          <button className="button" disabled={!prompt.trim() || running} onClick={start}>
            {running ? t('dashboard.agent.working') : t('dashboard.agent.run')}
          </button>
        </div>
        {error && <p className="note">{error}</p>}
        {run && (
          <>
            <p className="note">
              <span className="pill">{run.status}</span> <code className="mono">{run.workflowId}</code>
            </p>
            {!running && <pre className="log">{JSON.stringify(run.error ?? run.result ?? null, null, 2)}</pre>}
          </>
        )}
      </section>
      <section className="card">
        <h2>{t('dashboard.agent.providers')}</h2>
        <p className="note">{t('dashboard.agent.providersNote')}</p>
        {providers.length > 0 && (
          <table className="table">
            <thead>
              <tr><th>{t('dashboard.agent.column.name')}</th><th>{t('dashboard.agent.column.kind')}</th><th>{t('dashboard.agent.column.model')}</th><th>{t('dashboard.agent.column.key')}</th><th /></tr>
            </thead>
            <tbody>
              {providers.map((p) => (
                <tr key={p.id}>
                  <td>{p.is_default ? t('dashboard.agent.defaultMark', { name: p.name }) : p.name}</td>
                  <td>{p.kind}</td>
                  <td>{p.model}</td>
                  <td>{p.has_key ? t('dashboard.agent.keyStored') : t('dashboard.agent.keyNone')}</td>
                  <td className="table-actions">
                    <button className="button button-quiet" onClick={() => void request('DELETE', `/v1/llm-providers/${p.id}`).then(load).catch((e: unknown) => setError(clean(e)))}>
                      {t('dashboard.agent.remove')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="form-row">
          {field('name', t('dashboard.agent.column.name'))}
          <select className="select" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
            <option value="chat-completions">chat-completions</option>
            <option value="messages">messages</option>
          </select>
          {field('model', t('dashboard.agent.column.model'))}
        </div>
        <div className="form-row">
          {field('base_url', t('dashboard.agent.baseAddress'))}
          {field('api_key', t('dashboard.connect.apiKey'), 'password')}
          <button className="button" disabled={!draft.name || !draft.base_url || !draft.model} onClick={addProvider}>
            {t('dashboard.agent.add')}
          </button>
        </div>
        <label className="check">
          <input type="checkbox" checked={local} onChange={(e) => setLocal(e.target.checked)} /> {t('dashboard.agent.local')}
        </label>
      </section>
    </>
  );
}

interface AccessRow {
  id: string;
  agent_name: string;
  description: string | null;
  scopes: string[];
  status: string;
  created_at: string;
}

/** Agents ask for a key of their own; a person approves by typing the code the agent displays. */
function AccessSection(): JSX.Element {
  const [items, setItems] = useState<AccessRow[] | null>(null);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const load = useCallback(() => {
    void request<{ data: { items: AccessRow[] } }>('GET', '/v1/agent-access')
      .then((result) => setItems(result.data.items))
      .catch((e: unknown) => setError(clean(e)));
  }, []);
  useEffect(() => {
    load();
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
  }, [load]);
  const act = (method: string, path: string, body?: unknown): void => {
    setError('');
    void request(method, path, body).then(load).catch((e: unknown) => setError(clean(e)));
  };
  return (
    <section className="card">
      <h2>{t('dashboard.access.heading')}</h2>
      <p className="note">{t('dashboard.access.note')}</p>
      {error && <p className="note">{error}</p>}
      {!items ? (
        <p className="note">{t('dashboard.loading')}</p>
      ) : items.length === 0 ? (
        <p className="note">{t('dashboard.access.none')}</p>
      ) : (
        <table className="table">
          <thead>
            <tr><th>{t('dashboard.access.column.agent')}</th><th>{t('dashboard.access.column.scopes')}</th><th>{t('dashboard.access.column.status')}</th><th>{t('dashboard.access.column.asked')}</th><th /></tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td>{item.agent_name}{item.description ? ` — ${item.description}` : ''}</td>
                <td>{item.scopes.join(', ')}</td>
                <td><span className="pill">{item.status}</span></td>
                <td>{new Date(item.created_at).toLocaleString(getLocale())}</td>
                <td className="table-actions">
                  {item.status === 'pending' ? (
                    <>
                      <input className="input input-code" placeholder={t('dashboard.access.code')} value={codes[item.id] ?? ''} onChange={(e) => setCodes({ ...codes, [item.id]: e.target.value })} />
                      <button className="button" disabled={!codes[item.id]} onClick={() => act('POST', `/v1/agent-access/${item.id}/approve`, { user_code: codes[item.id] })}>
                        {t('dashboard.access.approve')}
                      </button>
                      <button className="button button-quiet" onClick={() => act('POST', `/v1/agent-access/${item.id}/deny`)}>{t('dashboard.access.deny')}</button>
                    </>
                  ) : (
                    <button className="button button-quiet" onClick={() => act('DELETE', `/v1/agent-access/${item.id}`)}>{t('dashboard.access.revoke')}</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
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
  if (!items) return <section className="card"><p className="note">{t('dashboard.loading')}</p></section>;
  if (items.length === 0) {
    return (
      <section className="card">
        <h2>{label}</h2>
        <p className="note">{t('dashboard.resources.empty', { what: label.toLocaleLowerCase(getLocale()) })}</p>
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
        <h1>{t('dashboard.title')}</h1>
        <span className={`pill pill-${info.running ? 'on' : 'off'}`}>{info.running ? t('dashboard.running') : t('dashboard.stopped')}</span>
      </header>
      {!info.running ? (
        <section className="card">
          <p className="note">
            <Icon name="warn" size={14} /> {t('dashboard.notRunning')}
          </p>
        </section>
      ) : (
        <>
          <nav className="segmented segmented-wide">
            {SECTIONS.map((s) => (
              <button key={s.id} className={s.id === section ? 'is-active' : ''} onClick={() => setSection(s.id)}>
                {t(s.label)}
              </button>
            ))}
          </nav>
          {section === 'sessions' && <Sessions info={info} />}
          {section === 'connect' && <Connect info={info} />}
          {section === 'agent' && <AgentSection />}
          {section === 'access' && <AccessSection />}
          {'path' in current && <ResourceList key={current.id} path={current.path} label={t(current.label)} />}
        </>
      )}
    </main>
  );
}
