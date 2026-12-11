import { useState, type JSX } from 'react';
import { t } from '../../../shared/i18n';
import type { PasswordEntry } from '../../../shared/page-api';
import { Icon } from '../icons';
import { call, hostOf } from './api';
import { Empty, Page, SiteIcon, useData } from './common';

export function PasswordsPage(): JSX.Element {
  const [items, reload] = useData<PasswordEntry[]>('passwords.list');
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [imported, setImported] = useState<number | null>(null);
  const [vaultStatus] = useData<string | null>('passwords.vaultStatus');
  return (
    <Page
      title={t('passwords.title')}
      actions={
        <button
          className="button button-quiet"
          onClick={() =>
            void call<{ imported: number } | null>('passwords.importCsv').then((result) => {
              if (result) setImported(result.imported);
              reload();
            })
          }
        >
          {t('passwords.importCsv')}
        </button>
      }
    >
      <p className="note">{t('passwords.note')}</p>
      {vaultStatus && (
        <p className="note note-warn" id="vault-status" role="status">
          {vaultStatus}
        </p>
      )}
      {imported !== null && <p className="note note-good">{t('passwords.imported', { count: imported })}</p>}
      {items && items.length === 0 && <Empty icon="key" text={t('passwords.empty')} />}
      <ul className="list">
        {(items ?? []).map((item) => (
          <li key={item.id} className="list-row">
            <SiteIcon url={item.origin} />
            <span className="list-title">{hostOf(item.origin)}</span>
            <span className="list-sub">{item.username}</span>
            <code className="secret">{revealed[item.id] ?? '••••••••••'}</code>
            <button
              className="row-button"
              aria-label={t('passwords.show')}
              onClick={() => {
                if (revealed[item.id]) setRevealed(({ [item.id]: _hidden, ...rest }) => rest);
                else void call<string>('passwords.reveal', item.id).then((value) => setRevealed((r) => ({ ...r, [item.id]: value })));
              }}
            >
              <Icon name="eye" size={13} />
            </button>
            <button className="row-button" aria-label={t('passwords.delete')} onClick={() => void call('passwords.remove', item.id).then(reload)}>
              <Icon name="trash" size={13} />
            </button>
          </li>
        ))}
      </ul>
    </Page>
  );
}
