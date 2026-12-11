import { useCallback, useEffect, useState, type JSX, type ReactNode } from 'react';
import type { AppInfo, BookmarkNode, DownloadEntry, HistoryEntry, PasswordEntry } from '../../../shared/page-api';
import { errorPageParams } from '../../../shared/error-page';
import type { UiSettings } from '../../../shared/types';
import { Icon, type IconName } from '../icons';
import { call, formatBytes, hostOf, subscribe, tileColor } from './api';

function useData<T>(method: string, args: unknown[] = [], deps: unknown[] = []): [T | null, () => void] {
  const [value, setValue] = useState<T | null>(null);
  const reload = useCallback(() => {
    void call<T>(method, ...args).then(setValue).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [method, ...deps]);
  useEffect(() => {
    reload();
    return subscribe((event) => {
      if (event.type === 'data-changed') reload();
    });
  }, [reload]);
  return [value, reload];
}

function Page({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <main className="page">
      <header className="page-header">
        <h1>{title}</h1>
        <div className="page-actions">{actions}</div>
      </header>
      {children}
    </main>
  );
}

function Empty({ icon, text }: { icon: IconName; text: string }): JSX.Element {
  return (
    <div className="empty">
      <Icon name={icon} size={28} />
      <p>{text}</p>
    </div>
  );
}

function SiteIcon({ url }: { url: string }): JSX.Element {
  const host = hostOf(url);
  return (
    <span className="site-icon" style={{ background: tileColor(host) }}>
      {(host[0] ?? '?').toUpperCase()}
    </span>
  );
}

// --------------------------------------------------------------- history

export function HistoryPage(): JSX.Element {
  const [query, setQuery] = useState('');
  const [entries, reload] = useData<HistoryEntry[]>('history.list', [query, 300], [query]);
  const groups = new Map<string, HistoryEntry[]>();
  for (const entry of entries ?? []) {
    const day = new Date(entry.at).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
    groups.set(day, [...(groups.get(day) ?? []), entry]);
  }
  return (
    <Page
      title="History"
      actions={
        <>
          <input className="search" placeholder="Search history" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button
            className="button button-quiet"
            onClick={() => {
              if (confirm('Clear all browsing history?')) void call('history.clear').then(reload);
            }}
          >
            Clear History…
          </button>
        </>
      }
    >
      {entries && entries.length === 0 && <Empty icon="history" text={query ? 'No matches.' : 'Pages you visit will appear here.'} />}
      {[...groups.entries()].map(([day, items]) => (
        <section key={day} className="list-section">
          <h2>{day}</h2>
          <ul className="list">
            {items.map((item) => (
              <li key={`${item.url}-${item.at}`} className="list-row">
                <span className="list-time">{new Date(item.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</span>
                <SiteIcon url={item.url} />
                <a href={item.url} className="list-title">
                  {item.title || item.url}
                </a>
                <span className="list-sub">{hostOf(item.url)}</span>
                <button className="row-button" aria-label="Remove from history" onClick={() => void call('history.remove', item.url).then(reload)}>
                  <Icon name="close" size={12} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </Page>
  );
}

// ------------------------------------------------------------- bookmarks

function BookmarkTree({ nodes, reload, depth = 0 }: { nodes: BookmarkNode[]; reload: () => void; depth?: number }): JSX.Element {
  return (
    <ul className="list" style={{ marginLeft: depth ? 22 : 0 }}>
      {nodes.map((node) =>
        node.url ? (
          <li key={node.id} className="list-row">
            <SiteIcon url={node.url} />
            <a href={node.url} className="list-title">
              {node.title || node.url}
            </a>
            <span className="list-sub">{hostOf(node.url)}</span>
            <button className="row-button" aria-label="Remove bookmark" onClick={() => void call('bookmarks.remove', node.id).then(reload)}>
              <Icon name="trash" size={13} />
            </button>
          </li>
        ) : (
          <li key={node.id}>
            <div className="list-row list-folder">
              <Icon name="bookmark" size={14} />
              <span className="list-title">{node.title}</span>
              <span className="list-sub">{node.children?.length ?? 0} items</span>
            </div>
            {node.children && node.children.length > 0 && <BookmarkTree nodes={node.children} reload={reload} depth={depth + 1} />}
          </li>
        ),
      )}
    </ul>
  );
}

export function BookmarksPage(): JSX.Element {
  const [tree, reload] = useData<BookmarkNode[]>('bookmarks.tree');
  const total = (nodes: BookmarkNode[]): number => nodes.reduce((sum, n) => sum + (n.url ? 1 : total(n.children ?? [])), 0);
  return (
    <Page
      title="Bookmarks"
      actions={
        <>
          <button className="button button-quiet" onClick={() => void call('bookmarks.importHtml').then(reload)}>
            Import HTML…
          </button>
          <button className="button button-quiet" onClick={() => void call('bookmarks.exportHtml')}>
            Export HTML…
          </button>
        </>
      }
    >
      {tree && total(tree) === 0 && <Empty icon="star" text="Press Ctrl+D on any page to bookmark it." />}
      {tree && <BookmarkTree nodes={tree} reload={reload} />}
    </Page>
  );
}

// ------------------------------------------------------------- downloads

export function DownloadsPage(): JSX.Element {
  const [items, reload] = useData<DownloadEntry[]>('downloads.list');
  useEffect(() => subscribe((event) => event.type === 'downloads-changed' && reload()), [reload]);
  return (
    <Page
      title="Downloads"
      actions={
        <button className="button button-quiet" onClick={() => void call('downloads.clear').then(reload)}>
          Clear List
        </button>
      }
    >
      {items && items.length === 0 && <Empty icon="download" text="Files you download will appear here." />}
      <ul className="list">
        {(items ?? []).map((item) => {
          const progress = item.totalBytes ? Math.round((item.receivedBytes / item.totalBytes) * 100) : 0;
          return (
            <li key={item.id} className="list-row list-row-tall">
              <span className="site-icon site-icon-quiet">
                <Icon name="download" size={14} />
              </span>
              <span className="list-main">
                <strong>{item.filename}</strong>
                <small>
                  {item.state === 'progressing'
                    ? `${formatBytes(item.receivedBytes)} of ${formatBytes(item.totalBytes)} · ${progress}%`
                    : `${item.state === 'completed' ? formatBytes(item.totalBytes || item.receivedBytes) : item.state} · ${hostOf(item.url)}`}
                </small>
                {item.warning && <small className="note-warn download-warning">{item.warning}</small>}
                {item.state === 'progressing' && (
                  <span className="progress">
                    <span style={{ width: `${progress}%` }} />
                  </span>
                )}
              </span>
              {item.state === 'completed' && (
                <>
                  <button className="button button-quiet" onClick={() => void call('downloads.open', item.id)}>
                    Open
                  </button>
                  <button className="button button-quiet" onClick={() => void call('downloads.show', item.id)}>
                    Show in Folder
                  </button>
                </>
              )}
              {item.state === 'progressing' && (
                <button className="button button-quiet" onClick={() => void call('downloads.cancel', item.id)}>
                  Cancel
                </button>
              )}
              <button className="row-button" aria-label="Remove from list" onClick={() => void call('downloads.remove', item.id).then(reload)}>
                <Icon name="close" size={12} />
              </button>
            </li>
          );
        })}
      </ul>
    </Page>
  );
}

// ------------------------------------------------------------- passwords

export function PasswordsPage(): JSX.Element {
  const [items, reload] = useData<PasswordEntry[]>('passwords.list');
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [vaultStatus] = useData<string | null>('passwords.vaultStatus');
  return (
    <Page
      title="Passwords"
      actions={
        <button
          className="button button-quiet"
          onClick={() =>
            void call<{ imported: number } | null>('passwords.importCsv').then((result) => {
              if (result) setMessage(`Imported ${result.imported} passwords.`);
              reload();
            })
          }
        >
          Import CSV…
        </button>
      }
    >
      <p className="note">
        Passwords are encrypted on this device with a key protected by your Windows account. To bring passwords from another browser, export
        them to a CSV file there and import the file here.
      </p>
      {vaultStatus && (
        <p className="note note-warn" id="vault-status" role="status">
          {vaultStatus}
        </p>
      )}
      {message && <p className="note note-good">{message}</p>}
      {items && items.length === 0 && <Empty icon="key" text="Saved passwords will appear here." />}
      <ul className="list">
        {(items ?? []).map((item) => (
          <li key={item.id} className="list-row">
            <SiteIcon url={item.origin} />
            <span className="list-title">{hostOf(item.origin)}</span>
            <span className="list-sub">{item.username}</span>
            <code className="secret">{revealed[item.id] ?? '••••••••••'}</code>
            <button
              className="row-button"
              aria-label="Show password"
              onClick={() => {
                if (revealed[item.id]) setRevealed(({ [item.id]: _hidden, ...rest }) => rest);
                else void call<string>('passwords.reveal', item.id).then((value) => setRevealed((r) => ({ ...r, [item.id]: value })));
              }}
            >
              <Icon name="eye" size={13} />
            </button>
            <button className="row-button" aria-label="Delete password" onClick={() => void call('passwords.remove', item.id).then(reload)}>
              <Icon name="trash" size={13} />
            </button>
          </li>
        ))}
      </ul>
    </Page>
  );
}

// -------------------------------------------------------------- settings

interface SettingsData {
  ui: UiSettings;
  engines: { id: string; name: string }[];
  blocking: boolean;
  httpsFirst: boolean;
  suspendTabs: boolean;
  info: AppInfo;
  importSources: { id: string; browser: string; profile: string }[];
  update: { state: string; version?: string; message?: string; downloadUrl?: string };
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }): JSX.Element {
  return (
    <div className="setting">
      <div>
        <div className="setting-label">{label}</div>
        {hint && <div className="setting-hint">{hint}</div>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { id: T; label: string }[]; onChange: (v: T) => void }): JSX.Element {
  return (
    <div className="segmented">
      {options.map((o) => (
        <button key={o.id} className={o.id === value ? 'is-active' : ''} onClick={() => onChange(o.id)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

const ACCENTS = ['#0a84ff', '#7a4ff0', '#ff7a59', '#e5484d', '#d9822b', '#46a758', '#12a594', '#8e8e93'];

interface ProfileEntry {
  id: string;
  name: string;
  current: boolean;
}

function ProfilesCard(): JSX.Element {
  const [profiles, reload] = useData<ProfileEntry[]>('profiles.list');
  const [name, setName] = useState('');
  const [status, setStatus] = useState('');
  const fail = (error: Error): void => setStatus(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  const create = (): void => {
    void call<ProfileEntry>('profiles.create', name)
      .then((profile) => {
        setName('');
        setStatus(`Created ${profile.name}.`);
        reload();
      })
      .catch(fail);
  };
  return (
    <section className="card" id="profiles">
      <h2>Profiles</h2>
      <p className="note">Each profile keeps its own history, bookmarks, passwords, cookies and extensions, and opens in its own windows.</p>
      {(profiles ?? []).map((profile) => (
        <Row key={profile.id} label={profile.name} hint={profile.current ? 'This window' : undefined}>
          {!profile.current && (
            <button className="button button-quiet" onClick={() => void call('profiles.open', profile.id).catch(fail)}>
              Open
            </button>
          )}
          {!profile.current && profile.id !== 'default' && (
            <button
              className="button button-quiet"
              onClick={() => {
                if (confirm(`Remove the profile “${profile.name}” and everything stored in it? This cannot be undone.`)) void call('profiles.remove', profile.id).then(reload).catch(fail);
              }}
            >
              Remove
            </button>
          )}
        </Row>
      ))}
      <div className="inline-form">
        <input className="search" placeholder="New profile name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && name.trim() && create()} />
        <button className="button" disabled={!name.trim()} onClick={create}>
          Add Profile
        </button>
      </div>
      {status && <p className="note">{status}</p>}
    </section>
  );
}

export function SettingsPage(): JSX.Element | null {
  const [data, reload] = useData<SettingsData>('settings.get');
  const [status, setStatus] = useState('');
  if (!data) return null;
  const setUi = (patch: Partial<UiSettings>): void => void call('settings.setUi', patch).then(reload);
  const setFlag = (key: string, value: boolean): void => void call('settings.setFlag', key, value).then(reload);
  return (
    <Page title="Settings">
      <section className="card" id="default">
        <h2>General</h2>
        <Row label="Default browser" hint={data.info.isDefaultBrowser ? 'Bonnie is your default browser.' : 'Bonnie is not your default browser.'}>
          <button className="button" disabled={data.info.isDefaultBrowser} onClick={() => void call('app.makeDefault')}>
            Make Default…
          </button>
        </Row>
        <Row label="Search engine">
          <select value={data.ui.searchEngine} onChange={(e) => setUi({ searchEngine: e.target.value })}>
            {data.engines.map((engine) => (
              <option key={engine.id} value={engine.id}>
                {engine.name}
              </option>
            ))}
          </select>
        </Row>
        <Row
          label="Updates"
          hint={`Version ${data.info.version}${data.update.state !== 'idle' ? ` · ${data.update.state}` : ''}${data.update.version && data.update.state !== 'up-to-date' ? ` · ${data.update.version}` : ''}`}
        >
          {data.update.downloadUrl && (
            <button className="button" onClick={() => void call('app.openUpdateDownload')}>
              Download {data.update.version}
            </button>
          )}
          {data.update.state === 'ready' && (
            <button className="button" onClick={() => void call('app.installUpdate')}>
              Restart to Update
            </button>
          )}
          <button className="button button-quiet" onClick={() => void call<string>('app.checkForUpdates').then(setStatus)}>
            Check for Updates
          </button>
        </Row>
        {(status || data.update.message) && <p className="note">{status || data.update.message}</p>}
      </section>

      <ProfilesCard />

      <section className="card">
        <h2>Appearance</h2>
        <Row label="Theme">
          <Segmented
            value={data.ui.theme}
            options={[
              { id: 'system', label: 'System' },
              { id: 'light', label: 'Light' },
              { id: 'dark', label: 'Dark' },
            ]}
            onChange={(theme) => setUi({ theme })}
          />
        </Row>
        <Row label="Accent colour">
          <div className="swatches">
            {ACCENTS.map((color) => (
              <button
                key={color}
                className={`swatch${data.ui.accent === color ? ' is-selected' : ''}`}
                style={{ background: color }}
                aria-label={`Accent ${color}`}
                onClick={() => setUi({ accent: color })}
              />
            ))}
          </div>
        </Row>
        <Row label="Tab layout" hint="Compact puts tabs and the address field on one line.">
          <Segmented
            value={data.ui.toolbarLayout}
            options={[
              { id: 'compact', label: 'Compact' },
              { id: 'separate', label: 'Separate' },
            ]}
            onChange={(toolbarLayout) => setUi({ toolbarLayout })}
          />
        </Row>
        <Row label="Window controls">
          <Segmented
            value={data.ui.windowControls}
            options={[
              { id: 'mac', label: 'Left, round' },
              { id: 'windows', label: 'Right, Windows' },
            ]}
            onChange={(windowControls) => setUi({ windowControls })}
          />
        </Row>
      </section>

      <section className="card">
        <h2>Privacy and security</h2>
        <Row label="Block ads and trackers" hint="Uses community filter lists downloaded to this device.">
          <input type="checkbox" className="switch" checked={data.blocking} onChange={(e) => setFlag('blocking', e.target.checked)} />
        </Row>
        <Row label="HTTPS-first" hint="Try the secure version of a site first and warn before loading an insecure one.">
          <input type="checkbox" className="switch" checked={data.httpsFirst} onChange={(e) => setFlag('httpsFirst', e.target.checked)} />
        </Row>
        <Row label="Suspend inactive tabs" hint="Frees memory from tabs you have not used for 30 minutes.">
          <input type="checkbox" className="switch" checked={data.suspendTabs} onChange={(e) => setFlag('suspendTabs', e.target.checked)} />
        </Row>
        <Row label="Browsing data">
          <button
            className="button button-quiet"
            onClick={() => {
              if (confirm('Clear history, cookies and cached files for this profile?')) void call<string>('app.clearBrowsingData').then(setStatus);
            }}
          >
            Clear Browsing Data…
          </button>
        </Row>
      </section>

      <section className="card" id="import">
        <h2>Import</h2>
        <p className="note">Bookmarks and history are read from a copy of the other browser’s profile. Passwords are imported from a CSV file you export yourself.</p>
        {data.importSources.length === 0 && <p className="note">No Chrome or Edge profiles were found on this device.</p>}
        {data.importSources.map((source) => (
          <Row key={source.id} label={`${source.browser} — ${source.profile}`}>
            <button
              className="button button-quiet"
              onClick={() =>
                void call<{ bookmarks: number; history: number }>('import.run', source.id).then((r) =>
                  setStatus(`Imported ${r.bookmarks} bookmarks and ${r.history} history entries from ${source.browser}.`),
                )
              }
            >
              Import Bookmarks and History
            </button>
          </Row>
        ))}
        <Row label="Passwords (CSV)">
          <a className="button button-quiet" href="bonnie://passwords/">
            Open Passwords
          </a>
        </Row>
      </section>
    </Page>
  );
}

// ---------------------------------------------------------- about / error

export function AboutPage(): JSX.Element {
  const params = new URLSearchParams(location.search);
  // The parameters are shown as text only, and the only link ever built from them is the
  // original web address; anything else in `url` or `insecure` is dropped.
  const { error, failedUrl, insecure } = errorPageParams(params);
  const [info] = useData<AppInfo>('app.info');
  if (insecure) {
    return (
      <main className="page page-center">
        <span className="hero-icon hero-warn">
          <Icon name="warn" size={30} />
        </span>
        <h1>This connection is not secure</h1>
        <p className="lead">
          <strong>{hostOf(insecure)}</strong> does not support HTTPS. Information you send could be read or changed by others on the network.
        </p>
        <div className="start-actions">
          <button className="button" onClick={() => history.back()}>
            Go Back
          </button>
          <button className="button button-quiet" onClick={() => void call('app.allowInsecure', insecure)}>
            Continue to Site
          </button>
        </div>
      </main>
    );
  }
  if (error) {
    return (
      <main className="page page-center">
        <span className="hero-icon">
          <Icon name="globe" size={30} />
        </span>
        <h1>Bonnie can’t open the page</h1>
        <p className="lead">
          {failedUrl ? <strong>{hostOf(failedUrl)}</strong> : 'The page'} could not be loaded ({error}).
        </p>
        {failedUrl && (
          <a className="button" id="retry" href={failedUrl} rel="noreferrer">
            Try Again
          </a>
        )}
      </main>
    );
  }
  return (
    <main className="page page-center">
      <img src="./icon.svg" alt="" width={96} height={96} />
      <h1>Bonnie Browser</h1>
      <p className="lead">A desktop browser for people and for their agents.</p>
      {info && (
        <dl className="facts">
          <dt>Version</dt>
          <dd>{info.version}</dd>
          <dt>Chromium</dt>
          <dd>{info.chromium}</dd>
          <dt>Runtime</dt>
          <dd>
            Electron {info.electron} · Node {info.node}
          </dd>
          <dt>Platform</dt>
          <dd>{info.platform}</dd>
        </dl>
      )}
      <p className="note">Licensed under the Apache License 2.0.</p>
    </main>
  );
}

// ----------------------------------------------------------- diagnostics

interface Diagnostics {
  info: AppInfo;
  processes: { type: string; name: string; memoryMB: number; cpu: number }[];
  totals: { memoryMB: number; processes: number; uptimeSec: number; windows: number; tabs: number };
  platform: { running: boolean; url: string; sessions: number };
  log: string[];
}

export function DiagnosticsPage(): JSX.Element | null {
  const [data, reload] = useData<Diagnostics>('diagnostics.snapshot');
  useEffect(() => {
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }, [reload]);
  if (!data) return null;
  return (
    <Page title="Diagnostics" actions={<button className="button button-quiet" onClick={() => void call('diagnostics.openLogs')}>Open Log Folder</button>}>
      <section className="stats">
        <div className="stat"><strong>{data.totals.memoryMB} MB</strong><span>Memory</span></div>
        <div className="stat"><strong>{data.totals.processes}</strong><span>Processes</span></div>
        <div className="stat"><strong>{data.totals.tabs}</strong><span>Tabs</span></div>
        <div className="stat"><strong>{data.platform.sessions}</strong><span>Agent sessions</span></div>
        <div className="stat"><strong>{Math.round(data.totals.uptimeSec / 60)} min</strong><span>Uptime</span></div>
      </section>
      <section className="card">
        <h2>Processes</h2>
        <table className="table">
          <thead><tr><th>Type</th><th>Name</th><th>Memory</th><th>CPU</th></tr></thead>
          <tbody>
            {data.processes.map((p, i) => (
              <tr key={i}><td>{p.type}</td><td>{p.name}</td><td>{p.memoryMB} MB</td><td>{p.cpu.toFixed(1)}%</td></tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="card">
        <h2>Agent platform</h2>
        <p className="note">{data.platform.running ? `Listening on ${data.platform.url} (loopback only).` : 'Not running.'}</p>
      </section>
      <section className="card">
        <h2>Recent log</h2>
        <pre className="log">{data.log.join('\n') || 'No entries.'}</pre>
      </section>
    </Page>
  );
}

// ------------------------------------------------------------ extensions

interface ExtensionInfo {
  id: string;
  name: string;
  version: string;
  description: string;
}

export function ExtensionsPage(): JSX.Element {
  const [items, reload] = useData<ExtensionInfo[]>('extensions.list');
  const [input, setInput] = useState('');
  const [status, setStatus] = useState('');
  const install = (): void => {
    setStatus('Installing…');
    void call<string>('extensions.install', input)
      .then((name) => {
        setStatus(`Installed ${name}.`);
        setInput('');
        reload();
      })
      .catch((error: Error) => setStatus(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')));
  };
  return (
    <Page
      title="Extensions"
      actions={
        <button className="button button-quiet" onClick={() => void call('extensions.loadUnpacked').then(reload)}>
          Load Unpacked…
        </button>
      }
    >
      <section className="card">
        <h2>Install from the Chrome Web Store</h2>
        <p className="note">Paste the store page address or the extension ID. Extensions that rely on browser APIs Bonnie does not provide may not work.</p>
        <div className="inline-form">
          <input className="search" placeholder="https://chromewebstore.google.com/detail/…" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && install()} />
          <button className="button" disabled={!input.trim()} onClick={install}>
            Install
          </button>
        </div>
        {status && <p className="note">{status}</p>}
      </section>
      {items && items.length === 0 && <Empty icon="puzzle" text="No extensions installed." />}
      <ul className="list">
        {(items ?? []).map((item) => (
          <li key={item.id} className="list-row list-row-tall">
            <span className="site-icon site-icon-quiet">
              <Icon name="puzzle" size={14} />
            </span>
            <span className="list-main">
              <strong>
                {item.name} <small>{item.version}</small>
              </strong>
              <small>{item.description}</small>
            </span>
            <button className="button button-quiet" onClick={() => void call('extensions.remove', item.id).then(reload)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
    </Page>
  );
}
