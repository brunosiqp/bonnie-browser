import type { OriginMark } from '../../../shared/origin-mark';

/** File system calls the mark needs; replaced in tests. */
export interface MarkFileSystem {
  exists(path: string): boolean;
  read(path: string): string;
  write(path: string, text: string): void;
}

export type MarkResult = 'written' | 'kept-stricter' | 'not-applicable';

/** The part of the application shell used to hand a file to the system; replaced in tests. */
export interface FileShell {
  /** Resolves with an empty text on success and with the reason otherwise. */
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
}

export interface OsDownloads {
  /** Whether a file can carry a mark saying it came from the internet. */
  readonly hasOriginMark: boolean;
  /**
   * Marks a downloaded file as coming from the internet; `not-applicable` where the system has
   * no such mark. Throws when the mark cannot be written; the file itself is never touched.
   */
  writeOriginMark(file: string, mark: OriginMark, fs: MarkFileSystem): MarkResult;
  /** Opens a file with the application the system has for it. */
  open(path: string, shell: FileShell): Promise<'opened' | 'failed' | 'unsupported'>;
  /** Shows a file in the file manager of the system. */
  showInFolder(path: string, shell: FileShell): 'shown' | 'unsupported';
}
