import { useEffect, useState, type JSX } from 'react';
import type { SiteLink, StartPageData, StartPageSections, Wallpaper } from '../../../shared/page-api';
import { Icon } from '../icons';
import { call, hostOf, subscribe, tileColor } from './api';

/** Local addresses all share one host, so their tiles are told apart by the page title instead. */
function tileKey(link: { url: string; title?: string }): string {
  const host = hostOf(link.url);
  return /^(localhost|[\d.]+|\[.*\])(:\d+)?$/.test(host) && link.title ? link.title : host;
}

const WALLPAPERS: { id: Wallpaper; label: string }[] = [
  { id: 'none', label: 'None' },
  { id: 'aurora', label: 'Aurora' },
  { id: 'dune', label: 'Dune' },
  { id: 'tide', label: 'Tide' },
  { id: 'ember', label: 'Ember' },
];

const SECTION_LABELS: Record<keyof StartPageSections, string> = {
  favorites: 'Favorites',
  frequent: 'Frequently Visited',
  privacy: 'Privacy Report',
  readingList: 'Reading List',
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
            <h2>Private Browsing</h2>
            <p>History, cookies and site data from this window are discarded when you close it. Downloads and bookmarks are kept.</p>
          </div>
        </section>
      )}
      {sections.favorites && data.favorites.length > 0 && (
        <section>
          <h2 className="start-heading">Favorites</h2>
          <div className="tiles">
            {data.favorites.slice(0, 12).map((link) => (
              <Tile key={link.url} link={link} />
            ))}
          </div>
        </section>
      )}
      {sections.frequent && data.frequent.length > 0 && (
        <section>
          <h2 className="start-heading">Frequently Visited</h2>
          <div className="tiles">
            {data.frequent.slice(0, 12).map((link) => (
              <Tile key={link.url} link={link} />
            ))}
          </div>
        </section>
      )}
      {sections.privacy && (
        <section>
          <h2 className="start-heading">Privacy Report</h2>
          <div className="start-card privacy">
            <span className="privacy-shield">
              <Icon name="shield" size={20} />
            </span>
            {data.privacy.enabled ? (
              <p>
                In the last {data.privacy.days} days, Bonnie prevented <strong>{data.privacy.blocked.toLocaleString()}</strong>{' '}
                {data.privacy.blocked === 1 ? 'tracker' : 'trackers'} from profiling you across <strong>{data.privacy.sites}</strong>{' '}
                {data.privacy.sites === 1 ? 'site' : 'sites'}.
                {data.privacy.top[0] && <span className="privacy-top"> Most contacted: {data.privacy.top.slice(0, 3).map((t) => t.domain).join(', ')}.</span>}
              </p>
            ) : (
              <p>Tracker blocking is turned off. Turn it on in Settings to see what gets blocked.</p>
            )}
          </div>
        </section>
      )}
      {sections.readingList && data.readingList.length > 0 && (
        <section>
          <h2 className="start-heading">Reading List</h2>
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
          <h1>Welcome to Bonnie</h1>
          <p>Sites you bookmark and visit often will appear here.</p>
          <div className="start-actions">
            <a className="button" href="bonnie://settings/#import">
              Import from another browser
            </a>
            <a className="button button-quiet" href="bonnie://settings/#default">
              Make Bonnie your default
            </a>
          </div>
        </section>
      )}
      <button className="customize-toggle" title="Customize start page" aria-label="Customize start page" onClick={() => setCustomizing((v) => !v)}>
        <Icon name="settings" />
      </button>
      {customizing && (
        <div className="customize start-card" role="dialog" aria-label="Customize start page">
          {(Object.keys(SECTION_LABELS) as (keyof StartPageSections)[]).map((key) => (
            <label key={key} className="check">
              <input type="checkbox" checked={sections[key]} onChange={(e) => update({ sections: { [key]: e.target.checked } })} />
              {SECTION_LABELS[key]}
            </label>
          ))}
          <div className="customize-label">Background</div>
          <div className="wallpapers">
            {WALLPAPERS.map((w) => (
              <button
                key={w.id}
                className={`wallpaper-swatch wallpaper-${w.id}${data.wallpaper === w.id ? ' is-selected' : ''}`}
                title={w.label}
                aria-label={`${w.label} background`}
                onClick={() => update({ wallpaper: w.id })}
              />
            ))}
          </div>
        </div>
      )}
    </main>
  );
}
