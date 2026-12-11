import type { JSX } from 'react';
import { errorPageParams } from '../../../shared/error-page';
import { t } from '../../../shared/i18n';
import type { AppInfo } from '../../../shared/page-api';
import { tRich } from '../i18n';
import { Icon } from '../icons';
import { call, hostOf } from './api';
import { useData } from './common';

/** The About page, which also stands in for a page that failed to load or was held back as insecure. */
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
        <h1>{t('errors.insecure.heading')}</h1>
        <p className="lead">{tRich('errors.insecure.lead', { host: <strong>{hostOf(insecure)}</strong> })}</p>
        <div className="start-actions">
          <button className="button" onClick={() => history.back()}>
            {t('errors.insecure.back')}
          </button>
          <button className="button button-quiet" onClick={() => void call('app.allowInsecure', insecure)}>
            {t('errors.insecure.continue')}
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
        <h1>{t('errors.load.heading')}</h1>
        <p className="lead">
          {failedUrl ? tRich('errors.load.site', { host: <strong>{hostOf(failedUrl)}</strong>, error }) : tRich('errors.load.page', { error })}
        </p>
        {failedUrl && (
          <a className="button" id="retry" href={failedUrl} rel="noreferrer">
            {t('errors.load.retry')}
          </a>
        )}
      </main>
    );
  }
  return (
    <main className="page page-center">
      <img src="./icon.svg" alt="" width={96} height={96} />
      <h1>Bonnie Browser</h1>
      <p className="lead">{t('about.tagline')}</p>
      {info && (
        <dl className="facts">
          <dt>{t('about.version')}</dt>
          <dd>{info.version}</dd>
          <dt>Chromium</dt>
          <dd>{info.chromium}</dd>
          <dt>{t('about.runtime')}</dt>
          <dd>
            Electron {info.electron} · Node {info.node}
          </dd>
          <dt>{t('about.platform')}</dt>
          <dd>{info.platform}</dd>
        </dl>
      )}
      <p className="note">{t('about.license')}</p>
    </main>
  );
}
