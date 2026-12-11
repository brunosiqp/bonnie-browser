import { useEffect, type JSX } from 'react';
import { t } from '../../../shared/i18n';
import type { AppInfo } from '../../../shared/page-api';
import { call } from './api';
import { Page, useData } from './common';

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
    <Page title={t('diagnostics.title')} actions={<button className="button button-quiet" onClick={() => void call('diagnostics.openLogs')}>{t('diagnostics.openLogs')}</button>}>
      <section className="stats">
        <div className="stat"><strong>{data.totals.memoryMB} MB</strong><span>{t('diagnostics.memory')}</span></div>
        <div className="stat"><strong>{data.totals.processes}</strong><span>{t('diagnostics.processes')}</span></div>
        <div className="stat"><strong>{data.totals.tabs}</strong><span>{t('diagnostics.tabs')}</span></div>
        <div className="stat"><strong>{data.platform.sessions}</strong><span>{t('diagnostics.agentSessions')}</span></div>
        <div className="stat"><strong>{Math.round(data.totals.uptimeSec / 60)} min</strong><span>{t('diagnostics.uptime')}</span></div>
      </section>
      <section className="card">
        <h2>{t('diagnostics.processes')}</h2>
        <table className="table">
          <thead><tr><th>{t('diagnostics.column.type')}</th><th>{t('diagnostics.column.name')}</th><th>{t('diagnostics.column.memory')}</th><th>{t('diagnostics.column.cpu')}</th></tr></thead>
          <tbody>
            {data.processes.map((p, i) => (
              <tr key={i}><td>{p.type}</td><td>{p.name}</td><td>{p.memoryMB} MB</td><td>{p.cpu.toFixed(1)}%</td></tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="card">
        <h2>{t('diagnostics.platform')}</h2>
        <p className="note">{data.platform.running ? t('diagnostics.platform.listening', { url: data.platform.url }) : t('diagnostics.platform.stopped')}</p>
      </section>
      <section className="card">
        <h2>{t('diagnostics.log')}</h2>
        <pre className="log">{data.log.join('\n') || t('diagnostics.log.empty')}</pre>
      </section>
    </Page>
  );
}
