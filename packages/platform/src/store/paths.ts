import { mkdirSync } from 'node:fs';
import path from 'node:path';

/** Layout of the platform data directory. */
export interface DataPaths {
  readonly root: string;
  readonly database: string;
  readonly apiKeyFile: string;
  /** One working directory per live session (holds the user data directory). */
  readonly sessions: string;
  readonly recordings: string;
  readonly downloads: string;
  readonly profiles: string;
  readonly volumes: string;
}

export function resolveDataPaths(dataDir: string): DataPaths {
  const root = path.resolve(dataDir);
  const paths: DataPaths = {
    root,
    database: path.join(root, 'platform.sqlite'),
    apiKeyFile: path.join(root, 'api-key'),
    sessions: path.join(root, 'sessions'),
    recordings: path.join(root, 'recordings'),
    downloads: path.join(root, 'downloads'),
    profiles: path.join(root, 'profiles'),
    volumes: path.join(root, 'volumes'),
  };
  for (const dir of [root, paths.sessions, paths.recordings, paths.downloads, paths.profiles, paths.volumes]) {
    mkdirSync(dir, { recursive: true });
  }
  return paths;
}
