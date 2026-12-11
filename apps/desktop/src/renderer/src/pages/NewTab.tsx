import { useEffect, useState, type JSX } from 'react';
import { formatNumber, t, type MessageKey } from '../../../shared/i18n';
import type { SiteLink, StartPageData, StartPageSections, Wallpaper } from '../../../shared/page-api';
import { tRich } from '../i18n';
import { Icon } from '../icons';
import { call, hostOf, subscribe, tileColor } from './api';

/** Local addresses all share one host, so their tiles are told apart by the page title instead. */
function tileKey(link: { url: string; title?: string }): string {
  const host = hostOf(link.url);
  return /^(localhost|[\d.]+|\[.*\])(:\d+)?$/.test(host) && link.title ? link.title : host;
}

const WALLPAPERS: { id: Wallpaper; label: MessageKey }[] = [
  { id: 'none', label: 'newtab.wallpaper.none' },
  { id: 'aurora', label: 'newtab.wallpaper.aurora' },
  { id: 'dune', label: 'newtab.wallpaper.dune' },
  { id: 'tide', label: 'newtab.wallpaper.tide' },
  { id: 'ember', label: 'newtab.wallpaper.ember' },
];

const SECTION_LABELS: Record<keyof StartPageSections, MessageKey> = {
  favorites: 'newtab.favorites',
  frequent: 'newtab.frequent',
  privacy: 'newtab.privacy',
  readingList: 'newtab.readingList',
};

function Tile({ link }: { link: SiteLink }): JSX.Element {
  const host = hostOf(link.url);
  return (
    <a className="tile" href={link.url} title={link.title || host}>
      <span className="tile-icon" style={{ background: tileColor(tileKey(link)) }}>
        {(tileKey(link)[0] ?? '?').toUpperCase()}
      </span>
      <span className="tile-label">{link.title || host}</span>
    </a>
  );
}

export function NewTab(): JSX.Element | null {
  const [data, setData] = useState<StartPageData | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const load = (): void => void call<StartPageData>('newtab.data').then(setData).catch(() => undefined);

  useEffect(() => {
    load();
    return subscribe((event) => {
      if (event.type === 'data-changed') load();
    });
  }, []);

  useEffect(() => {
    document.documentElement.dataset['wallpaper'] = data?.wallpaper ?? 'none';
  }, [data?.wallpaper]);

  if (!data) return null;
  const { sections } = data;
  const update = (patch: { sections?: Partial<StartPageSections>; wallpaper?: Wallpaper }): void => {
    void call('newtab.configure', patch).then(load);
  };

  return (
    <main className="start">
      {data.isPrivate && (
        <section className="start-card start-private">
          <Icon name="moon" size={18} />
          <div>
            <h2>{t('newtab.private.heading')}</h2>
            <p>{t('newtab.private.text')}</p>
          </div>
        </section>
      )}
      {sections.favorites && data.favorites.length > 0 && (
        <section>
          <h2 className="start-heading">{t('newtab.favorites')}</h2>
          <div className="tiles">
            {data.favorites.slice(0, 12).map((link) => (
              <Tile key={link.url} link={link} />
            ))}
          </div>
        </section>
      )}
      {sections.frequent && data.frequent.length > 0 && (
        <section>
          <h2 className="start-heading">{t('newtab.frequent')}</h2>
          <div className="tiles">
            {data.frequent.slice(0, 12).map((link) => (
              <Tile key={link.url} link={link} />
            ))}
          </div>
        </section>
      )}
      {sections.privacy && (
        <section>
          <h2 className="start-heading">{t('newtab.privacy')}</h2>
          <div className="start-card privacy">
            <span className="privacy-shield">
              <Icon name="shield" size={20} />
            </span>
            {data.privacy.enabled ? (
              <p>
                {tRich(
                  'newtab.privacy.summary',
                  {
                    trackers: tRich('newtab.privacy.trackers', { number: <strong>{formatNumber(data.privacy.blocked)}</strong> }, { count: data.privacy.blocked }),
                    sites: tRich('newtab.privacy.sites', { number: <strong>{formatNumber(data.privacy.sites)}</strong> }, { count: data.privacy.sites }),
                  },
                  { days: data.privacy.days },
                )}
                {data.privacy.top[0] && (
                  <span className="privacy-top">
                    {' '}
                    {tRich('newtab.privacy.top', {
                      domains: data.privacy.top
                        .slice(0, 3)
                        .map((entry) => entry.domain)
                        .join(', '),
                    })}
                  </span>
                )}
              </p>
            ) : (
              <p>{t('newtab.privacy.off')}</p>
            )}
          </div>
        </section>
      )}
      {sections.readingList && data.readingList.length > 0 && (
        <section>
          <h2 className="start-heading">{t('newtab.readingList')}</h2>
          <div className="reading">
            {data.readingList.slice(0, 6).map((item) => (
              <a key={item.id} className={`start-card reading-item${item.read ? ' is-read' : ''}`} href={item.url}>
                <span className="tile-icon" style={{ background: tileColor(tileKey(item)) }}>
                  {(tileKey(item)[0] ?? '?').toUpperCase()}
                </span>
                <span>
                  <strong>{item.title || hostOf(item.url)}</strong>
                  <small>{hostOf(item.url)}</small>
                </span>
              </a>
            ))}
          </div>
        </section>
      )}
      {!data.isPrivate && data.favorites.length === 0 && data.frequent.length === 0 && (
        <section className="start-empty">
          <img src="./icon.svg" alt="" width={72} height={72} />
          <h1>{t('newtab.welcome')}</h1>
          <p>{t('newtab.welcome.text')}</p>
          <div className="start-actions">
            <a className="button" href="bonnie://settings/#import">
              {t('newtab.welcome.import')}
            </a>
            <a className="button button-quiet" href="bonnie://settings/#default">
              {t('newtab.welcome.default')}
            </a>
          </div>
        </section>
      )}
      <button className="customize-toggle" title={t('newtab.customize')} aria-label={t('newtab.customize')} onClick={() => setCustomizing((v) => !v)}>
        <Icon name="settings" />
      </button>
      {customizing && (
        <div className="customize start-card" role="dialog" aria-label={t('newtab.customize')}>
          {(Object.keys(SECTION_LABELS) as (keyof StartPageSections)[]).map((key) => (
            <label key={key} className="check">
              <input type="checkbox" checked={sections[key]} onChange={(e) => update({ sections: { [key]: e.target.checked } })} />
              {t(SECTION_LABELS[key])}
            </label>
          ))}
          <div className="customize-label">{t('newtab.background')}</div>
          <div className="wallpapers">
            {WALLPAPERS.map((w) => (
              <button
                key={w.id}
                className={`wallpaper-swatch wallpaper-${w.id}${data.wallpaper === w.id ? ' is-selected' : ''}`}
                title={t(w.label)}
                aria-label={t('newtab.background.named', { name: t(w.label) })}
                onClick={() => update({ wallpaper: w.id })}
              />
            ))}
          </div>
        </div>
      )}
    </main>
  );
}
