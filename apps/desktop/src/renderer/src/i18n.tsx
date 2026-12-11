import { Fragment, type ReactNode } from 'react';
import { t, type MessageKey, type MessageParams } from '../../shared/i18n';

/**
 * A text in which some placeholders stand for elements instead of plain text, such as a name
 * in bold. `params` fills the plain placeholders and picks the plural form; every placeholder
 * named in `nodes` is replaced by its element. Values that come from a page or from the
 * network belong in `nodes`, so nothing in them is ever read as a placeholder.
 */
export function tRich(key: MessageKey, nodes: Readonly<Record<string, ReactNode>>, params?: MessageParams): ReactNode[] {
  return t(key, params)
    .split(/\{(\w+)\}/g)
    .map((part, index) => (index % 2 === 1 ? <Fragment key={index}>{Object.hasOwn(nodes, part) ? nodes[part] : `{${part}}`}</Fragment> : part));
}
