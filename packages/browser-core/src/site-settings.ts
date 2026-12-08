import type { Clock, Db } from './db.js';
import { normalizeOrigin } from './passwords.js';

export type PermissionValue = 'allow' | 'block' | 'ask';

export type KnownPermission =
  | 'camera'
  | 'microphone'
  | 'geolocation'
  | 'notifications'
  | 'popups'
  | 'clipboard-read'
  | 'midi'
  | 'screen-capture'
  | 'fullscreen'
  | 'pointer-lock'
  | 'autoplay'
  | 'downloads'
  | 'javascript'
  | 'images'
  | 'cookies';

/** Known permissions, while still accepting names added by newer code. */
export type PermissionName = KnownPermission | (string & {});

/** Value used when the user has not decided for an origin. */
export const DEFAULT_PERMISSIONS: Record<KnownPermission, PermissionValue> = {
  camera: 'ask',
  microphone: 'ask',
  geolocation: 'ask',
  notifications: 'ask',
  popups: 'block',
  'clipboard-read': 'ask',
  midi: 'ask',
  'screen-capture': 'ask',
  fullscreen: 'allow',
  'pointer-lock': 'ask',
  autoplay: 'allow',
  downloads: 'ask',
  javascript: 'allow',
  images: 'allow',
  cookies: 'allow',
};

export const DEFAULT_ZOOM = 1;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 5;

export interface SitePermission {
  origin: string;
  permission: PermissionName;
  value: PermissionValue;
  updatedAt: number;
}

const VALUES: readonly string[] = ['allow', 'block', 'ask'];

export class SiteSettingsRepository {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  defaultPermission(permission: PermissionName): PermissionValue {
    return (DEFAULT_PERMISSIONS as Record<string, PermissionValue>)[permission] ?? 'ask';
  }

  /** The stored decision for an origin, or the default for that permission. */
  getPermission(origin: string, permission: PermissionName): PermissionValue {
    const row = this.db.get<{ value: PermissionValue }>(
      'SELECT value FROM site_permissions WHERE origin = ? AND permission = ?',
      [normalizeOrigin(origin), permission],
    );
    return row?.value ?? this.defaultPermission(permission);
  }

  setPermission(origin: string, permission: PermissionName, value: PermissionValue): void {
    if (!VALUES.includes(value)) throw new Error(`Invalid permission value: ${String(value)}`);
    this.db.run(
      `INSERT INTO site_permissions (origin, permission, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(origin, permission) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [normalizeOrigin(origin), permission, value, this.now()],
    );
  }

  /** Forgets a stored decision so the default applies again. */
  resetPermission(origin: string, permission: PermissionName): boolean {
    return (
      this.db.run('DELETE FROM site_permissions WHERE origin = ? AND permission = ?', [
        normalizeOrigin(origin),
        permission,
      ]).changes > 0
    );
  }

  /** Explicit decisions stored for one origin. */
  permissionsForOrigin(origin: string): Record<string, PermissionValue> {
    const rows = this.db.all<{ permission: string; value: PermissionValue }>(
      'SELECT permission, value FROM site_permissions WHERE origin = ? ORDER BY permission',
      [normalizeOrigin(origin)],
    );
    return Object.fromEntries(rows.map((row) => [row.permission, row.value]));
  }

  /** Every explicit decision, optionally for a single permission. */
  listPermissions(permission?: PermissionName): SitePermission[] {
    const columns = 'origin, permission, value, updated_at AS updatedAt';
    return permission
      ? this.db.all<SitePermission>(
          `SELECT ${columns} FROM site_permissions WHERE permission = ? ORDER BY origin`,
          [permission],
        )
      : this.db.all<SitePermission>(`SELECT ${columns} FROM site_permissions ORDER BY origin, permission`);
  }

  getZoom(origin: string): number {
    return (
      this.db.get<{ zoom: number }>('SELECT zoom FROM site_zoom WHERE origin = ?', [normalizeOrigin(origin)])?.zoom ??
      DEFAULT_ZOOM
    );
  }

  /** Stores a zoom factor (1 = 100%), clamped. Setting the default removes the entry. */
  setZoom(origin: string, zoom: number): number {
    if (!Number.isFinite(zoom)) throw new Error('Zoom must be a finite number');
    const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
    const key = normalizeOrigin(origin);
    if (clamped === DEFAULT_ZOOM) this.db.run('DELETE FROM site_zoom WHERE origin = ?', [key]);
    else {
      this.db.run(
        'INSERT INTO site_zoom (origin, zoom) VALUES (?, ?) ON CONFLICT(origin) DO UPDATE SET zoom = excluded.zoom',
        [key, clamped],
      );
    }
    return clamped;
  }

  zoomLevels(): Array<{ origin: string; zoom: number }> {
    return this.db.all<{ origin: string; zoom: number }>('SELECT origin, zoom FROM site_zoom ORDER BY origin');
  }

  /** Forgets every permission and zoom level stored for one origin. */
  clearOrigin(origin: string): void {
    const key = normalizeOrigin(origin);
    this.db.transaction(() => {
      this.db.run('DELETE FROM site_permissions WHERE origin = ?', [key]);
      this.db.run('DELETE FROM site_zoom WHERE origin = ?', [key]);
    });
  }

  clear(): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM site_permissions');
      this.db.run('DELETE FROM site_zoom');
    });
  }
}
