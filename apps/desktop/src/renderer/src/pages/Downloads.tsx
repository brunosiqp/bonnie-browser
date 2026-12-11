import { useEffect, type JSX } from 'react';
import { t, type MessageKey } from '../../../shared/i18n';
import type { DownloadEntry } from '../../../shared/page-api';
import { Icon } from '../icons';
import { call, formatBytes, hostOf, subscribe } from './api';
import { Empty, Page, useData } from './common';

/** States that are spelled out; a download in progress shows its progress and a finished one its size. */
const STATE_LABELS: Partial<Record<DownloadEntry['state'], MessageKey>> = {
  cancelled: 'downloads.state.cancelled',
  interrupted: 'downloads.state.interrupted',
  paused: 'downloads.state.paused',
};

export function DownloadsPage(): JSX.Element {
  const [items, reload] = useData<DownloadEntry[]>('downloads.list');
  useEffect(() => subscribe((event) => event.type === 'downloads-changed' && reload()), [reload]);
  return (
    <Page
      title={t('downloads.title')}
      actions={
        <button className="button button-quiet" onClick={() => void call('downloads.clear').then(reload)}>
          {t('downloads.clear')}
        </button>
      }
    >
      {items && items.length === 0 && <Empty icon="download" text={t('downloads.empty')} />}
      <ul className="list">
        {(items ?? []).map((item) => {
          const progress = item.totalBytes ? Math.round((item.receivedBytes / item.totalBytes) * 100) : 0;
          const stateLabel = STATE_LABELS[item.state];
          return (
            <li key={item.id} className="list-row list-row-tall">
              <span className="site-icon site-icon-quiet">
                <Icon name="download" size={14} />
              </span>
              <span className="list-main">
                <strong>{item.filename}</strong>
                <small>
                  {item.state === 'progressing'
                    ? t('downloads.progress', { received: formatBytes(item.receivedBytes), total: formatBytes(item.totalBytes), percent: String(progress) })
                    : `${item.state === 'completed' ? formatBytes(item.totalBytes || item.receivedBytes) : stateLabel ? t(stateLabel) : item.state} · ${hostOf(item.url)}`}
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
                    {t('downloads.open')}
                  </button>
                  <button className="button button-quiet" onClick={() => void call('downloads.show', item.id)}>
                    {t('downloads.showInFolder')}
                  </button>
                </>
              )}
              {item.state === 'progressing' && (
                <button className="button button-quiet" onClick={() => void call('downloads.cancel', item.id)}>
                  {t('downloads.cancel')}
                </button>
              )}
              <button className="row-button" aria-label={t('downloads.remove')} onClick={() => void call('downloads.remove', item.id).then(reload)}>
                <Icon name="close" size={12} />
              </button>
            </li>
          );
        })}
      </ul>
    </Page>
  );
}
