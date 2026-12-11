import { useState, type JSX } from 'react';
import { t } from '../../../shared/i18n';
import { Icon } from '../icons';
import { call } from './api';
import { Empty, Page, errorText, useData } from './common';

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
    setStatus(t('extensions.installing'));
    void call<string>('extensions.install', input)
      .then((name) => {
        setStatus(t('extensions.installed', { name }));
        setInput('');
        reload();
      })
      .catch((error: Error) => setStatus(errorText(error)));
  };
  return (
    <Page
      title={t('extensions.title')}
      actions={
        <button className="button button-quiet" onClick={() => void call('extensions.loadUnpacked').then(reload)}>
          {t('extensions.loadUnpacked')}
        </button>
      }
    >
      <section className="card">
        <h2>{t('extensions.store.heading')}</h2>
        <p className="note">{t('extensions.store.note')}</p>
        <div className="inline-form">
          <input className="search" placeholder="https://chromewebstore.google.com/detail/…" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && install()} />
          <button className="button" disabled={!input.trim()} onClick={install}>
            {t('extensions.install')}
          </button>
        </div>
        {status && <p className="note">{status}</p>}
      </section>
      {items && items.length === 0 && <Empty icon="puzzle" text={t('extensions.empty')} />}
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
              {t('extensions.remove')}
            </button>
          </li>
        ))}
      </ul>
    </Page>
  );
}
