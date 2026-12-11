import { useCallback, useEffect, useState, type JSX, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons';
import { call, hostOf, subscribe, tileColor } from './api';

/** Loads a value through the page bridge and loads it again whenever the data behind the pages changes. */
export function useData<T>(method: string, args: unknown[] = [], deps: unknown[] = []): [T | null, () => void] {
  const [value, setValue] = useState<T | null>(null);
  const reload = useCallback(() => {
    void call<T>(method, ...args).then(setValue).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [method, ...deps]);
  useEffect(() => {
    reload();
    return subscribe((event) => {
      if (event.type === 'data-changed') reload();
    });
  }, [reload]);
  return [value, reload];
}

export function Page({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <main className="page">
      <header className="page-header">
        <h1>{title}</h1>
        <div className="page-actions">{actions}</div>
      </header>
      {children}
    </main>
  );
}

export function Empty({ icon, text }: { icon: IconName; text: string }): JSX.Element {
  return (
    <div className="empty">
      <Icon name={icon} size={28} />
      <p>{text}</p>
    </div>
  );
}

export function SiteIcon({ url }: { url: string }): JSX.Element {
  const host = hostOf(url);
  return (
    <span className="site-icon" style={{ background: tileColor(host) }}>
      {(host[0] ?? '?').toUpperCase()}
    </span>
  );
}

/** The message of a failed bridge call, without the wrapping the bridge puts around it. */
export function errorText(error: unknown): string {
  return String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}
