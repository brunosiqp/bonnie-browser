import { useState, type JSX, type ReactNode } from 'react';
import { isLanguageSetting, t, type LanguageSetting, type MessageKey } from '../../../shared/i18n';
import type { AppInfo } from '../../../shared/page-api';
import type { UiSettings } from '../../../shared/types';
import { call } from './api';
import { Page, errorText, useData } from './common';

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

/** The languages of the interface. Each one is named in its own language. */
const LANGUAGES: { id: LanguageSetting; label: MessageKey }[] = [
  { id: 'system', label: 'settings.language.system' },
  { id: 'pt-BR', label: 'settings.language.ptBR' },
  { id: 'en-US', label: 'settings.language.enUS' },
];

const UPDATE_STATES: Record<string, MessageKey> = {
  checking: 'updates.state.checking',
  available: 'updates.state.available',
  downloading: 'updates.state.downloading',
  ready: 'updates.state.ready',
  'up-to-date': 'updates.state.upToDate',
  error: 'updates.state.error',
  unsupported: 'updates.state.unsupported',
};

interface ProfileEntry {
  id: string;
  name: string;
  current: boolean;
}

function ProfilesCard(): JSX.Element {
  const [profiles, reload] = useData<ProfileEntry[]>('profiles.list');
  const [name, setName] = useState('');
  const [status, setStatus] = useState('');
  const fail = (error: Error): void => setStatus(errorText(error));
  const create = (): void => {
    void call<ProfileEntry>('profiles.create', name)
      .then((profile) => {
        setName('');
        setStatus(t('profiles.created', { name: profile.name }));
        reload();
      })
      .catch(fail);
  };
  return (
    <section className="card" id="profiles">
      <h2>{t('profiles.title')}</h2>
      <p className="note">{t('profiles.note')}</p>
      {(profiles ?? []).map((profile) => (
        <Row key={profile.id} label={profile.name} hint={profile.current ? t('profiles.thisWindow') : undefined}>
          {!profile.current && (
            <button className="button button-quiet" onClick={() => void call('profiles.open', profile.id).catch(fail)}>
              {t('profiles.open')}
            </button>
          )}
          {!profile.current && profile.id !== 'default' && (
            <button
              className="button button-quiet"
              onClick={() => {
                if (confirm(t('profiles.remove.confirm', { name: profile.name }))) void call('profiles.remove', profile.id).then(reload).catch(fail);
              }}
            >
              {t('profiles.remove')}
            </button>
          )}
        </Row>
      ))}
      <div className="inline-form">
        <input
          className="search"
          placeholder={t('profiles.namePlaceholder')}
          value={name}
          maxLength={40}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && name.trim() && create()}
        />
        <button className="button" disabled={!name.trim()} onClick={create}>
          {t('profiles.add')}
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
  const updateState = UPDATE_STATES[data.update.state];
  const updateHint = [
    t('updates.version', { version: data.info.version }),
    ...(data.update.state !== 'idle' ? [updateState ? t(updateState) : data.update.state] : []),
    ...(data.update.version && data.update.state !== 'up-to-date' ? [data.update.version] : []),
  ].join(' · ');
  return (
    <Page title={t('settings.title')}>
      <section className="card" id="default">
        <h2>{t('settings.general')}</h2>
        <Row label={t('settings.defaultBrowser')} hint={t(data.info.isDefaultBrowser ? 'settings.defaultBrowser.yes' : 'settings.defaultBrowser.no')}>
          <button className="button" disabled={data.info.isDefaultBrowser} onClick={() => void call('app.makeDefault')}>
            {t('settings.defaultBrowser.make')}
          </button>
        </Row>
        <Row label={t('settings.searchEngine')}>
          <select value={data.ui.searchEngine} onChange={(e) => setUi({ searchEngine: e.target.value })}>
            {data.engines.map((engine) => (
              <option key={engine.id} value={engine.id}>
                {engine.name}
              </option>
            ))}
          </select>
        </Row>
        <Row label={t('settings.language')} hint={t('settings.language.hint')}>
          <select
            id="language"
            value={isLanguageSetting(data.ui.language) ? data.ui.language : 'system'}
            onChange={(e) => isLanguageSetting(e.target.value) && setUi({ language: e.target.value })}
          >
            {LANGUAGES.map((language) => (
              <option key={language.id} value={language.id}>
                {t(language.label)}
              </option>
            ))}
          </select>
        </Row>
        <Row label={t('updates.label')} hint={updateHint}>
          {data.update.downloadUrl && (
            <button className="button" onClick={() => void call('app.openUpdateDownload')}>
              {t('updates.download', { version: data.update.version ?? '' })}
            </button>
          )}
          {data.update.state === 'ready' && (
            <button className="button" onClick={() => void call('app.installUpdate')}>
              {t('updates.restart')}
            </button>
          )}
          <button className="button button-quiet" onClick={() => void call<string>('app.checkForUpdates').then(setStatus)}>
            {t('updates.check')}
          </button>
        </Row>
        {(status || data.update.message) && <p className="note">{status || data.update.message}</p>}
      </section>

      <ProfilesCard />

      <section className="card">
        <h2>{t('settings.appearance')}</h2>
        <Row label={t('settings.theme')}>
          <Segmented
            value={data.ui.theme}
            options={[
              { id: 'system', label: t('settings.theme.system') },
              { id: 'light', label: t('settings.theme.light') },
              { id: 'dark', label: t('settings.theme.dark') },
            ]}
            onChange={(theme) => setUi({ theme })}
          />
        </Row>
        <Row label={t('settings.accent')}>
          <div className="swatches">
            {ACCENTS.map((color) => (
              <button
                key={color}
                className={`swatch${data.ui.accent === color ? ' is-selected' : ''}`}
                style={{ background: color }}
                aria-label={t('settings.accent.swatch', { color })}
                onClick={() => setUi({ accent: color })}
              />
            ))}
          </div>
        </Row>
        <Row label={t('settings.tabLayout')} hint={t('settings.tabLayout.hint')}>
          <Segmented
            value={data.ui.toolbarLayout}
            options={[
              { id: 'compact', label: t('settings.tabLayout.compact') },
              { id: 'separate', label: t('settings.tabLayout.separate') },
            ]}
            onChange={(toolbarLayout) => setUi({ toolbarLayout })}
          />
        </Row>
        <Row label={t('settings.windowControls')}>
          <Segmented
            value={data.ui.windowControls}
            options={[
              { id: 'mac', label: t('settings.windowControls.mac') },
              { id: 'windows', label: t('settings.windowControls.windows') },
            ]}
            onChange={(windowControls) => setUi({ windowControls })}
          />
        </Row>
      </section>

      <section className="card">
        <h2>{t('settings.privacy')}</h2>
        <Row label={t('settings.blocking')} hint={t('settings.blocking.hint')}>
          <input type="checkbox" className="switch" checked={data.blocking} onChange={(e) => setFlag('blocking', e.target.checked)} />
        </Row>
        <Row label={t('settings.httpsFirst')} hint={t('settings.httpsFirst.hint')}>
          <input type="checkbox" className="switch" checked={data.httpsFirst} onChange={(e) => setFlag('httpsFirst', e.target.checked)} />
        </Row>
        <Row label={t('settings.suspendTabs')} hint={t('settings.suspendTabs.hint')}>
          <input type="checkbox" className="switch" checked={data.suspendTabs} onChange={(e) => setFlag('suspendTabs', e.target.checked)} />
        </Row>
        <Row label={t('settings.browsingData')}>
          <button
            className="button button-quiet"
            onClick={() => {
              if (confirm(t('settings.clearData.confirm'))) void call<string>('app.clearBrowsingData').then(setStatus);
            }}
          >
            {t('settings.clearData')}
          </button>
        </Row>
      </section>

      <section className="card" id="import">
        <h2>{t('settings.import')}</h2>
        <p className="note">{t('settings.import.note')}</p>
        {data.importSources.length === 0 && <p className="note">{t('settings.import.none')}</p>}
        {data.importSources.map((source) => (
          <Row key={source.id} label={`${source.browser} — ${source.profile}`}>
            <button
              className="button button-quiet"
              onClick={() =>
                void call<{ bookmarks: number; history: number }>('import.run', source.id).then((r) =>
                  setStatus(t('settings.import.done', { bookmarks: r.bookmarks, history: r.history, browser: source.browser })),
                )
              }
            >
              {t('settings.import.run')}
            </button>
          </Row>
        ))}
        <Row label={t('settings.import.passwords')}>
          <a className="button button-quiet" href="bonnie://passwords/">
            {t('settings.import.openPasswords')}
          </a>
        </Row>
      </section>
    </Page>
  );
}
