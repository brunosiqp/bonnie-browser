import type { JSX } from 'react';
import { t } from '../../../shared/i18n';
import type { BookmarkNode } from '../../../shared/page-api';
import { Icon } from '../icons';
import { call, hostOf } from './api';
import { Empty, Page, SiteIcon, useData } from './common';

function BookmarkTree({ nodes, reload, depth = 0 }: { nodes: BookmarkNode[]; reload: () => void; depth?: number }): JSX.Element {
  return (
    <ul className="list" style={{ marginLeft: depth ? 22 : 0 }}>
      {nodes.map((node) =>
        node.url ? (
          <li key={node.id} className="list-row">
            <SiteIcon url={node.url} />
            <a href={node.url} className="list-title">
              {node.title || node.url}
            </a>
            <span className="list-sub">{hostOf(node.url)}</span>
            <button className="row-button" aria-label={t('bookmarks.remove')} onClick={() => void call('bookmarks.remove', node.id).then(reload)}>
              <Icon name="trash" size={13} />
            </button>
          </li>
        ) : (
          <li key={node.id}>
            <div className="list-row list-folder">
              <Icon name="bookmark" size={14} />
              <span className="list-title">{node.title}</span>
              <span className="list-sub">{t('bookmarks.items', { count: node.children?.length ?? 0 })}</span>
            </div>
            {node.children && node.children.length > 0 && <BookmarkTree nodes={node.children} reload={reload} depth={depth + 1} />}
          </li>
        ),
      )}
    </ul>
  );
}

export function BookmarksPage(): JSX.Element {
  const [tree, reload] = useData<BookmarkNode[]>('bookmarks.tree');
  const total = (nodes: BookmarkNode[]): number => nodes.reduce((sum, n) => sum + (n.url ? 1 : total(n.children ?? [])), 0);
  return (
    <Page
      title={t('bookmarks.title')}
      actions={
        <>
          <button className="button button-quiet" onClick={() => void call('bookmarks.importHtml').then(reload)}>
            {t('bookmarks.importHtml')}
          </button>
          <button className="button button-quiet" onClick={() => void call('bookmarks.exportHtml')}>
            {t('bookmarks.exportHtml')}
          </button>
        </>
      }
    >
      {tree && total(tree) === 0 && <Empty icon="star" text={t('bookmarks.empty')} />}
      {tree && <BookmarkTree nodes={tree} reload={reload} />}
    </Page>
  );
}
