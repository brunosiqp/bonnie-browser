/** Portable bookmark tree used by importers and exporters. */
export interface BookmarkTreeNode {
  kind: 'bookmark' | 'folder';
  title: string;
  /** Present on bookmarks. */
  url?: string;
  /** Present on folders. */
  children?: BookmarkTreeNode[];
  /** Creation time, Unix milliseconds. */
  addedAt?: number;
  /** Marks the folder that holds the bookmarks bar. */
  toolbar?: boolean;
}

export interface ImportedVisit {
  url: string;
  title: string;
  /** Unix time in milliseconds. */
  at: number;
  transition: 'link' | 'typed' | 'bookmark' | 'reload' | 'form_submit' | 'generated' | 'other';
}

export interface ImportedPassword {
  name: string;
  url: string;
  username: string;
  password: string;
  note: string;
}
