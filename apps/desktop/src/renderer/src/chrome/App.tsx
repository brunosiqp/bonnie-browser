import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { DEFAULT_LOCALE, isLocale, setLocale, t, type MessageKey } from '../../../shared/i18n';
import type { BonnieUiApi, SidebarItem, SidebarPanel, Suggestion, TabState, UiCommand, WindowState } from '../../../shared/types';
import { Icon, type IconName } from '../icons';

declare global {
  interface Window {
    bonnie: BonnieUiApi;
  }
}

// Known before the first text is drawn; later changes arrive with the window state.
setLocale(isLocale(window.bonnie.locale) ? window.bonnie.locale : DEFAULT_LOCALE);

const cmd = <T = unknown,>(command: UiCommand): Promise<T> => window.bonnie.cmd<T>(command);

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'file:' ? decodeURIComponent(u.pathname.split('/').pop() ?? url) : u.host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function IconButton(props: {
  icon: IconName;
  title: string;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  active?: boolean;
  filled?: boolean;
}): JSX.Element {
  return (
    <button
      className={`icon-button${props.active ? ' is-active' : ''}`}
      title={props.title}
      aria-label={props.title}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <Icon name={props.icon} filled={props.filled} />
    </button>
  );
}

function Favicon({ tab }: { tab: TabState }): JSX.Element {
  const [failed, setFailed] = useState<string | null>(null);
  if (tab.loading) return <span className="spinner" aria-label={t('chrome.loading')} />;
  if (tab.favicon && failed !== tab.favicon) {
    return <img className="favicon" src={tab.favicon} alt="" onError={() => setFailed(tab.favicon)} />;
  }
  return (
    <span className="favicon favicon-fallback">
      <Icon name={tab.security === 'internal' ? 'star' : 'globe'} size={13} />
    </span>
  );
}

function WindowControls({ state }: { state: WindowState }): JSX.Element {
  const act = (action: 'minimize' | 'maximize' | 'close') => () => void cmd({ type: 'window', action });
  if (state.settings.windowControls === 'mac') {
    return (
      <div className={`traffic${state.focused ? '' : ' is-blurred'}`}>
        <button className="traffic-dot traffic-close" title={t('chrome.window.close')} aria-label={t('chrome.window.closeLabel')} onClick={act('close')} />
        <button className="traffic-dot traffic-min" title={t('chrome.window.minimize')} aria-label={t('chrome.window.minimizeLabel')} onClick={act('minimize')} />
        <button className="traffic-dot traffic-max" title={t('chrome.window.zoom')} aria-label={t('chrome.window.maximizeLabel')} onClick={act('maximize')} />
      </div>
    );
  }
  return (
    <div className="caption-buttons">
      <button title={t('chrome.window.minimize')} aria-label={t('chrome.window.minimizeLabel')} onClick={act('minimize')}>
        <Icon name="minimize" size={14} />
      </button>
      <button title={t('chrome.window.maximize')} aria-label={t('chrome.window.maximizeLabel')} onClick={act('maximize')}>
        <Icon name="maximize" size={12} />
      </button>
      <button className="caption-close" title={t('chrome.window.close')} aria-label={t('chrome.window.closeLabel')} onClick={act('close')}>
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

interface AddressProps {
  tab: TabState;
  focusSignal: number;
  onOverlay: (on: boolean) => void;
}

function AddressField({ tab, focusSignal, onOverlay }: AddressProps): JSX.Element {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [items, setItems] = useState<Suggestion[]>([]);
  const [selected, setSelected] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestId = useRef(0);

  const begin = useCallback(() => {
    setText(tab.displayUrl);
    setEditing(true);
    setItems([]);
    setSelected(-1);
    requestAnimationFrame(() => inputRef.current?.select());
  }, [tab.displayUrl]);

  const end = useCallback(() => {
    setEditing(false);
    setItems([]);
    onOverlay(false);
  }, [onOverlay]);

  useEffect(() => {
    if (focusSignal > 0) begin();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSignal]);

  useEffect(() => {
    end();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id]);

  const update = (value: string): void => {
    setText(value);
    setSelected(-1);
    const id = ++requestId.current;
    if (!value.trim()) {
      setItems([]);
      onOverlay(false);
      return;
    }
    void cmd<Suggestion[]>({ type: 'suggest', text: value }).then((result) => {
      if (id !== requestId.current) return;
      setItems(result);
      onOverlay(result.length > 0);
    });
  };

  const go = (suggestion?: Suggestion): void => {
    if (suggestion?.kind === 'tab' && suggestion.tabId) void cmd({ type: 'tab-activate', id: suggestion.tabId });
    else void cmd({ type: 'navigate', input: suggestion ? suggestion.url : text });
    end();
  };

  const onKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') go(items[selected]);
    else if (event.key === 'Escape') {
      end();
      void cmd({ type: 'find-stop' });
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (items.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setSelected((current) => {
        const next = current + delta;
        if (next < -1) return items.length - 1;
        return next >= items.length ? -1 : next;
      });
    }
  };

  const securityIcon: IconName = tab.security === 'secure' ? 'lock' : tab.security === 'insecure' ? 'warn' : 'search';
  return (
    <div className={`address${editing ? ' is-editing' : ''}`}>
      {editing ? (
        <>
          <span className="address-icon">
            <Icon name="search" size={13} />
          </span>
          <input
            ref={inputRef}
            className="address-input"
            value={text}
            spellCheck={false}
            placeholder={t('chrome.address.placeholder')}
            aria-label={t('chrome.address.label')}
            onChange={(e) => update(e.target.value)}
            onKeyDown={onKey}
            onBlur={() => setTimeout(end, 120)}
          />
        </>
      ) : (
        <button className="address-display" onClick={begin} aria-label={t('chrome.address.label')}>
          {tab.displayUrl ? (
            <>
              <span className={`address-icon security-${tab.security}`}>
                <Icon name={securityIcon} size={12} />
              </span>
              <span className="address-host">{hostOf(tab.displayUrl)}</span>
            </>
          ) : (
            <>
              <span className="address-icon">
                <Icon name="search" size={13} />
              </span>
              <span className="address-placeholder">{t('chrome.address.placeholder')}</span>
            </>
          )}
        </button>
      )}
      {!editing && tab.displayUrl && (
        <button
          className="address-action"
          title={tab.loading ? t('chrome.address.stop') : t('chrome.address.reload')}
          aria-label={tab.loading ? t('chrome.address.stopLabel') : t('chrome.address.reloadLabel')}
          onClick={() => void cmd({ type: tab.loading ? 'stop' : 'reload' })}
        >
          <Icon name={tab.loading ? 'stop' : 'reload'} size={13} />
        </button>
      )}
      {editing && items.length > 0 && (
        <div className="suggestions" role="listbox">
          {items.map((item, index) => (
            <button
              key={`${item.kind}-${item.url}-${index}`}
              role="option"
              aria-selected={index === selected}
              className={`suggestion${index === selected ? ' is-selected' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                go(item);
              }}
            >
              <span className="suggestion-icon">
                <Icon
                  name={item.kind === 'search' ? 'search' : item.kind === 'bookmark' ? 'star' : item.kind === 'history' ? 'history' : item.kind === 'tab' ? 'tabs' : 'globe'}
                  size={14}
                />
              </span>
              <span className="suggestion-title">{item.title}</span>
              <span className="suggestion-url">{item.kind === 'search' ? t('chrome.suggestion.search') : item.kind === 'tab' ? t('chrome.suggestion.switchToTab') : hostOf(item.url)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function TabPill({ tab, active }: { tab: TabState; active: boolean; compact?: boolean }): JSX.Element {
  return (
    <div
      className={`tab${active ? ' is-active' : ''}${tab.pinned ? ' is-pinned' : ''}${tab.suspended ? ' is-suspended' : ''}`}
      role="tab"
      aria-selected={active}
      title={tab.title}
      onMouseDown={(e) => {
        if (e.button === 0) void cmd({ type: 'tab-activate', id: tab.id });
        if (e.button === 1) void cmd({ type: 'tab-close', id: tab.id });
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        void cmd({ type: 'tab-context-menu', id: tab.id });
      }}
    >
      {!tab.pinned && (
        <button
          className="tab-close"
          title={t('chrome.tab.close')}
          aria-label={t('chrome.tab.closeNamed', { title: tab.title })}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => void cmd({ type: 'tab-close', id: tab.id })}
        >
          <Icon name="close" size={11} />
        </button>
      )}
      <Favicon tab={tab} />
      {!tab.pinned && <span className="tab-title">{(tab.title && !/^[a-z]+:\/\//i.test(tab.title) ? tab.title : hostOf(tab.displayUrl)) || t('chrome.startPage')}</span>}
      {(tab.audible || tab.muted) && (
        <button
          className="tab-audio"
          title={tab.muted ? t('chrome.tab.unmute') : t('chrome.tab.mute')}
          aria-label={tab.muted ? t('chrome.tab.unmute') : t('chrome.tab.mute')}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => void cmd({ type: 'tab-mute', id: tab.id, muted: !tab.muted })}
        >
          <Icon name={tab.muted ? 'mute' : 'speaker'} size={12} />
        </button>
      )}
    </div>
  );
}

const PANELS: { id: SidebarPanel; icon: IconName; label: MessageKey }[] = [
  { id: 'tabs', icon: 'tabs', label: 'chrome.sidebar.tabs' },
  { id: 'bookmarks', icon: 'bookmark', label: 'chrome.sidebar.bookmarks' },
  { id: 'reading-list', icon: 'glasses', label: 'chrome.sidebar.readingList' },
  { id: 'history', icon: 'history', label: 'chrome.sidebar.history' },
  { id: 'agent', icon: 'agent', label: 'chrome.sidebar.agent' },
];

const SHOW_ALL: Partial<Record<SidebarPanel, MessageKey>> = {
  bookmarks: 'chrome.sidebar.showAllBookmarks',
  'reading-list': 'chrome.sidebar.showAllReadingList',
  history: 'chrome.sidebar.showAllHistory',
};

function Sidebar({ state }: { state: WindowState }): JSX.Element {
  const panel = state.settings.sidebarPanel;
  const grouped = useMemo(() => {
    const loose = state.tabs.filter((t) => !t.groupId || !state.groups.some((g) => g.id === t.groupId));
    return { loose, groups: state.groups.map((g) => ({ group: g, tabs: state.tabs.filter((t) => t.groupId === g.id) })) };
  }, [state.tabs, state.groups]);
  const row = (tab: TabState): JSX.Element => (
    <div
      key={tab.id}
      className={`side-row${tab.id === state.activeTabId ? ' is-active' : ''}`}
      onClick={() => void cmd({ type: 'tab-activate', id: tab.id })}
      onContextMenu={(e) => {
        e.preventDefault();
        void cmd({ type: 'tab-context-menu', id: tab.id });
      }}
    >
      <Favicon tab={tab} />
      <span className="side-row-title">{tab.title || t('chrome.startPage')}</span>
      <button
        className="side-row-close"
        aria-label={t('chrome.tab.closeNamed', { title: tab.title })}
        onClick={(e) => {
          e.stopPropagation();
          void cmd({ type: 'tab-close', id: tab.id });
        }}
      >
        <Icon name="close" size={11} />
      </button>
    </div>
  );
  return (
    <aside className="sidebar">
      <div className="segmented" role="tablist">
        {PANELS.map((p) => (
          <button
            key={p.id}
            role="tab"
            aria-selected={panel === p.id}
            title={t(p.label)}
            className={panel === p.id ? 'is-active' : ''}
            onClick={() => void cmd({ type: 'settings-set', patch: { sidebarPanel: p.id } })}
          >
            <Icon name={p.icon} />
          </button>
        ))}
      </div>
      <div className="sidebar-body">
        {panel === 'tabs' && (
          <>
            <div className="side-heading">
              {t('chrome.sidebar.tabCount', {
                owner: state.agentSession ? t('chrome.toolbar.agentSession') : state.isPrivate ? t('chrome.toolbar.private') : (state.userProfile?.displayName ?? ''),
                count: state.tabs.length,
              })}
            </div>
            {grouped.loose.map(row)}
            {grouped.groups.map(({ group, tabs }) => (
              <div key={group.id} className="side-group">
                <button
                  className="side-group-header"
                  onClick={() => void cmd({ type: 'group-update', id: group.id, collapsed: !group.collapsed })}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    void cmd({ type: 'group-remove', id: group.id });
                  }}
                >
                  <Icon name={group.collapsed ? 'chevronRight' : 'chevronDown'} size={11} />
                  <span className="side-group-dot" style={{ background: group.color }} />
                  <span>{group.name}</span>
                  <span className="side-group-count">{tabs.length}</span>
                </button>
                {!group.collapsed && tabs.map(row)}
              </div>
            ))}
            <button className="side-action" onClick={() => void cmd({ type: 'tab-new' })}>
              <Icon name="plus" size={13} /> {t('chrome.sidebar.newTab')}
            </button>
          </>
        )}
        {panel === 'agent' && <AgentPanel />}
        {panel !== 'tabs' && panel !== 'agent' && <SidebarData panel={panel} refreshKey={`::`} />}
      </div>
    </aside>
  );
}

function SideItems({ items, panel, depth = 0 }: { items: SidebarItem[]; panel: SidebarPanel; depth?: number }): JSX.Element {
  return (
    <>
      {items.map((item) =>
        item.url ? (
          <div
            key={item.id}
            className={`side-row${item.read ? ' is-read' : ''}`}
            style={{ marginLeft: depth * 12 }}
            title={item.url}
            onClick={(e) => {
              if (e.ctrlKey || e.metaKey) void cmd({ type: 'tab-new', url: item.url, background: true });
              else void cmd({ type: 'navigate', input: item.url! });
              if (panel === 'reading-list' && !item.read) void cmd({ type: 'reading-toggle', id: item.id, read: true });
            }}
            onAuxClick={() => void cmd({ type: 'tab-new', url: item.url, background: true })}
          >
            <span className="favicon favicon-fallback">
              <Icon name={panel === 'history' ? 'history' : panel === 'reading-list' ? 'glasses' : 'globe'} size={13} />
            </span>
            <span className="side-row-title">{item.title}</span>
            {item.detail && <span className="side-row-detail">{item.detail}</span>}
          </div>
        ) : (
          <div key={item.id}>
            <div className="side-heading" style={{ marginLeft: depth * 12 }}>
              {item.title}
            </div>
            {item.children && item.children.length > 0 ? (
              <SideItems items={item.children} panel={panel} depth={depth + 1} />
            ) : (
              <div className="side-hint">{t('chrome.sidebar.empty')}</div>
            )}
          </div>
        ),
      )}
    </>
  );
}

function SidebarData({ panel, refreshKey }: { panel: SidebarPanel; refreshKey: string }): JSX.Element {
  const [items, setItems] = useState<SidebarItem[] | null>(null);
  useEffect(() => {
    void cmd<SidebarItem[]>({ type: 'sidebar-data', panel }).then(setItems);
  }, [panel, refreshKey]);
  const labelKey = PANELS.find((p) => p.id === panel)?.label;
  const label = labelKey ? t(labelKey) : '';
  const showAll = SHOW_ALL[panel];
  const page = panel === 'history' ? 'history' : 'bookmarks';
  return (
    <>
      {panel !== 'bookmarks' && <div className="side-heading">{label}</div>}
      {items && items.length === 0 && (
        <div className="side-hint">{panel === 'reading-list' ? t('chrome.sidebar.readingHint') : t('chrome.sidebar.empty')}</div>
      )}
      {items && <SideItems items={items} panel={panel} />}
      {panel === 'reading-list' && (
        <button className="side-action" onClick={() => void cmd({ type: 'reading-add' })}>
          <Icon name="plus" size={13} /> {t('chrome.sidebar.addCurrentPage')}
        </button>
      )}
      <button className="side-action" onClick={() => void cmd({ type: 'open-internal', page })}>
        <Icon name="external" size={13} /> {showAll ? t(showAll) : label}
      </button>
    </>
  );
}

function AgentPanel(): JSX.Element {
  const [sessions, setSessions] = useState<SidebarItem[]>([]);
  useEffect(() => {
    const load = (): void => void cmd<SidebarItem[]>({ type: 'sidebar-data', panel: 'agent' }).then(setSessions).catch(() => undefined);
    load();
    const timer = setInterval(load, 2500);
    return () => clearInterval(timer);
  }, []);
  return (
    <>
      <div className="side-heading">{t('chrome.agent.heading')}</div>
      {sessions.length === 0 ? (
        <div className="side-hint">{t('chrome.agent.empty')}</div>
      ) : (
        sessions.map((session) => (
          <button key={session.id} className="side-item" title={session.url} onClick={() => void cmd({ type: 'agent-focus', id: session.id })}>
            <Icon name="agent" size={14} />
            <span className="side-item-title">{session.title}</span>
            <span className="side-item-detail">{session.detail}</span>
          </button>
        ))
      )}
      <button className="side-action" onClick={() => void cmd({ type: 'open-internal', page: 'dashboard' })}>
        <Icon name="external" size={13} /> {t('chrome.agent.openDashboard')}
      </button>
    </>
  );
}

function FavoritesBar({ refreshKey }: { refreshKey: string }): JSX.Element | null {
  const [items, setItems] = useState<SidebarItem[]>([]);
  useEffect(() => {
    void cmd<SidebarItem[]>({ type: 'favorites' }).then(setItems);
  }, [refreshKey]);
  if (items.length === 0) return <div className="favbar favbar-empty">{t('chrome.favbar.empty')}</div>;
  return (
    <div className="favbar">
      {items.slice(0, 24).map((item) => (
        <button key={item.id} className="favbar-item" title={item.url} onClick={() => void cmd({ type: 'navigate', input: item.url! })} onAuxClick={() => void cmd({ type: 'tab-new', url: item.url, background: true })}>
          {item.title}
        </button>
      ))}
    </div>
  );
}

function FindBar({ result, onClose }: { result: { active: number; matches: number }; onClose: () => void }): JSX.Element {
  const [text, setText] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const search = (value: string, next = false, forward = true): void => void cmd({ type: 'find', text: value, next, forward });
  return (
    <div className="findbar">
      <Icon name="search" size={13} />
      <input
        ref={ref}
        value={text}
        placeholder={t('chrome.find.placeholder')}
        aria-label={t('chrome.find.placeholder')}
        onChange={(e) => {
          setText(e.target.value);
          search(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') search(text, true, !e.shiftKey);
          if (e.key === 'Escape') onClose();
        }}
      />
      <span className="findbar-count">{text ? t('chrome.find.count', { active: result.active, matches: result.matches }) : ''}</span>
      <IconButton icon="back" title={t('chrome.find.previous')} onClick={() => search(text, true, false)} />
      <IconButton icon="forward" title={t('chrome.find.next')} onClick={() => search(text, true, true)} />
      <button className="findbar-done" onClick={onClose}>
        {t('chrome.find.done')}
      </button>
    </div>
  );
}

function Overview({ state, onClose }: { state: WindowState; onClose: () => void }): JSX.Element {
  const [thumbs, setThumbs] = useState<Record<string, string | null>>({});
  useEffect(() => {
    void cmd<Record<string, string | null>>({ type: 'thumbnails' }).then(setThumbs);
  }, []);
  return (
    <div className="overview" onClick={onClose}>
      <div className="overview-grid">
        {state.tabs.map((tab) => (
          <div
            key={tab.id}
            className={`overview-card${tab.id === state.activeTabId ? ' is-active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              void cmd({ type: 'tab-activate', id: tab.id });
              onClose();
            }}
          >
            <div className="overview-title">
              <Favicon tab={tab} />
              <span>{tab.title || t('chrome.startPage')}</span>
              <button
                aria-label={t('chrome.tab.closeNamed', { title: tab.title })}
                onClick={(e) => {
                  e.stopPropagation();
                  void cmd({ type: 'tab-close', id: tab.id });
                }}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
            <div className="overview-thumb">{thumbs[tab.id] ? <img src={thumbs[tab.id]!} alt="" /> : <Icon name="globe" size={28} />}</div>
          </div>
        ))}
        <button
          className="overview-card overview-new"
          onClick={() => {
            void cmd({ type: 'tab-new' });
            onClose();
          }}
        >
          <Icon name="plus" size={24} />
        </button>
      </div>
    </div>
  );
}

export function App(): JSX.Element | null {
  const [state, setState] = useState<WindowState | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findResult, setFindResult] = useState({ active: 0, matches: 0 });
  const [overview, setOverview] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [toast, setToast] = useState('');
  const slotRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef<WindowState | null>(null);
  stateRef.current = state;

  useEffect(() => {
    const off = window.bonnie.onEvent((event) => {
      switch (event.type) {
        case 'state':
          setState(event.state);
          break;
        case 'focus-address':
          setFocusSignal((n) => n + 1);
          break;
        case 'find-open':
          setFindOpen(true);
          break;
        case 'find-result':
          setFindResult({ active: event.active, matches: event.matches });
          break;
        case 'toggle-sidebar':
          if (stateRef.current) void cmd({ type: 'settings-set', patch: { sidebarOpen: !stateRef.current.settings.sidebarOpen } });
          break;
        case 'show-overview':
          setOverview((v) => !v);
          break;
        case 'toast':
          if (event.message) {
            setToast(event.message);
            setTimeout(() => setToast(''), 2600);
          }
          break;
      }
    });
    void cmd<WindowState>({ type: 'ready' }).then(setState);
    return off;
  }, []);

  useEffect(() => {
    void cmd({ type: 'overlay', on: overview || suggesting });
  }, [overview, suggesting]);

  useLayoutEffect(() => {
    if (!state) return;
    document.documentElement.dataset['theme'] = state.theme;
    document.documentElement.style.setProperty('--accent', state.settings.accent);
  }, [state?.theme, state?.settings.accent, state]);

  const fullscreen = state?.fullscreen ?? false;
  const hasState = state !== null;
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const report = (): void => {
      const r = slot.getBoundingClientRect();
      void cmd({ type: 'set-content-bounds', bounds: { x: r.x, y: r.y, width: r.width, height: r.height }, radius: fullscreen ? 0 : 10 });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [fullscreen, state?.settings.sidebarOpen, state?.settings.toolbarLayout, state?.settings.showBookmarksBar, findOpen, hasState, state?.tabs.length]);

  if (!state) return null;
  // Set while rendering, before any text of this pass is drawn; a new state redraws the whole chrome.
  setLocale(state.locale);
  const active = state.tabs.find((t) => t.id === state.activeTabId) ?? state.tabs[0];
  if (!active) return null;
  const compact = state.settings.toolbarLayout === 'compact';
  const macControls = state.settings.windowControls === 'mac';
  const address = <AddressField tab={active} focusSignal={focusSignal} onOverlay={setSuggesting} />;

  if (fullscreen) return <div className="shell is-fullscreen"><div className="content-slot" ref={slotRef} /></div>;

  const tabStrip = (
    <div className="tabstrip" role="tablist">
      {state.tabs.map((tab) =>
        compact && tab.id === active.id ? (
          <div key={tab.id} className="tab-active-slot">
            {address}
          </div>
        ) : (
          <TabPill key={tab.id} tab={tab} active={tab.id === active.id} compact={compact} />
        ),
      )}
    </div>
  );

  return (
    <div className={`shell${state.isPrivate ? ' is-private' : ''}${state.maximized ? ' is-maximized' : ''}`}>
      <header className={`toolbar ${compact ? 'is-compact' : 'is-separate'}`}>
        <div className="toolbar-row">
          {macControls && <WindowControls state={state} />}
          <div className="toolbar-group">
            <IconButton
              icon="sidebar"
              title={t('chrome.toolbar.sidebar')}
              active={state.settings.sidebarOpen}
              onClick={() => void cmd({ type: 'settings-set', patch: { sidebarOpen: !state.settings.sidebarOpen } })}
            />
            <IconButton icon="back" title={t('chrome.toolbar.back')} disabled={!active.canGoBack} onClick={() => void cmd({ type: 'back' })} />
            <IconButton icon="forward" title={t('chrome.toolbar.forward')} disabled={!active.canGoForward} onClick={() => void cmd({ type: 'forward' })} />
          </div>
          {state.agentSession ? (
            <span className="private-badge agent-badge" title={t('chrome.toolbar.agentSessionNamed', { id: state.agentSession })}>
              <Icon name="agent" size={12} /> {t('chrome.toolbar.agentSession')}
            </span>
          ) : (
            state.isPrivate && (
              <span className="private-badge">
                <Icon name="moon" size={12} /> {t('chrome.toolbar.private')}
              </span>
            )
          )}
          {compact ? tabStrip : <div className="address-center">{address}</div>}
          <div className="toolbar-group">
            <IconButton
              icon="star"
              title={active.bookmarked ? t('chrome.toolbar.removeBookmark') : t('chrome.toolbar.addBookmark')}
              filled={active.bookmarked}
              active={active.bookmarked}
              disabled={!active.displayUrl}
              onClick={() => void cmd({ type: 'bookmark-toggle' })}
            />
            <IconButton
              icon="share"
              title={t('chrome.toolbar.share')}
              disabled={!active.displayUrl}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                void cmd({ type: 'share', x: r.left, y: r.bottom + 4 });
              }}
            />
            <IconButton icon="plus" title={t('chrome.toolbar.newTab')} onClick={() => void cmd({ type: 'tab-new' })} />
            <IconButton icon="overview" title={t('chrome.toolbar.overview')} active={overview} onClick={() => setOverview((v) => !v)} />
            <IconButton
              icon="menu"
              title={t('chrome.toolbar.menu')}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                void cmd({ type: 'app-menu', x: r.left, y: r.bottom + 4 });
              }}
            />
          </div>
          {!macControls && <WindowControls state={state} />}
        </div>
        {!compact && state.tabs.length > 1 && <div className="toolbar-row toolbar-tabs">{tabStrip}</div>}
        {state.settings.showBookmarksBar && <FavoritesBar refreshKey={`:`} />}
      </header>
      {findOpen && (
        <FindBar
          result={findResult}
          onClose={() => {
            setFindOpen(false);
            void cmd({ type: 'find-stop' });
          }}
        />
      )}
      <div className="body">
        {state.settings.sidebarOpen && <Sidebar state={state} />}
        <div className="content-slot" ref={slotRef} />
      </div>
      {overview && <Overview state={state} onClose={() => setOverview(false)} />}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}
