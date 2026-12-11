import { useState, type JSX } from 'react';
import { getLocale, t } from '../../../shared/i18n';
import type { HistoryEntry } from '../../../shared/page-api';
import { Icon } from '../icons';
import { call, hostOf } from './api';
import { Empty, Page, SiteIcon, useData } from './common';

export function HistoryPage(): JSX.Element {
  const [query, setQuery] = useState('');
  const [entries, reload] = useData<HistoryEntry[]>('history.list', [query, 300], [query]);
  const locale = getLocale();
  const groups = new Map<string, HistoryEntry[]>();
  for (const entry of entries ?? []) {
    const day = new Date(entry.at).toLocaleDateString(locale, { weekday: 'long', month: 'long', day: 'numeric' });
    groups.set(day, [...(groups.get(day) ?? []), entry]);
  }
  return (
    <Page
      title={t('history.title')}
      actions={
        <>
          <input className="search" placeholder={t('history.search')} value={query} onChange={(e) => setQuery(e.target.value)} />
          <button
            className="button button-quiet"
            onClick={() => {
              if (confirm(t('history.clear.confirm'))) void call('history.clear').then(reload);
            }}
          >
            {t('history.clear')}
          </button>
        </>
      }
    >
      {entries && entries.length === 0 && <Empty icon="history" text={query ? t('history.noMatches') : t('history.empty')} />}
      {[...groups.entries()].map(([day, items]) => (
        <section key={day} className="list-section">
          <h2>{day}</h2>
          <ul className="list">
            {items.map((item) => (
              <li key={`${item.url}-${item.at}`} className="list-row">
                <span className="list-time">{new Date(item.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</span>
                <SiteIcon url={item.url} />
                <a href={item.url} className="list-title">
                  {item.title || item.url}
                </a>
                <span className="list-sub">{hostOf(item.url)}</span>
                <button className="row-button" aria-label={t('history.remove')} onClick={() => void call('history.remove', item.url).then(reload)}>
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
