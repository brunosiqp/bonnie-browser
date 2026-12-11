/** Helpers of the operating system the application may start. */
export type SystemProgram = 'reg.exe' | 'powershell.exe' | 'xdg-settings';

/** Base directories of the person, as the system defines them. */
export interface UserDirectories {
  /** Settings that follow the person. */
  config: string;
  /** Data that stays on this machine. */
  data: string;
  /** Files that can be rebuilt. */
  cache: string;
}

export interface OsPaths {
  /** How paths are written and compared on this system. */
  readonly flavour: 'win32' | 'posix';
  /** Directory the system helpers live in and are started from. Throws where none is known. */
  systemDirectory(env: NodeJS.ProcessEnv): string;
  /** Full path of a system helper. Names that are not helpers of this system are refused. */
  systemProgramPath(program: SystemProgram, env: NodeJS.ProcessEnv): string;
  /** Base directories of the person whose home directory is `home`; null where the layout is not known. */
  userDirectories(env: NodeJS.ProcessEnv, home: string): UserDirectories | null;
  /** True when `child` is `parent` itself or lies below it, compared as this system compares paths. */
  isInside(child: string, parent: string): boolean;
}
