import nodePath from 'node:path';

/**
 * True when `child` is `parent` itself or lies below it. Both are made absolute first; with the
 * Windows flavour the comparison ignores case, as the file system does.
 */
export function isInside(child: string, parent: string, flavour: 'win32' | 'posix'): boolean {
  if (!child || !parent) return false;
  const path = nodePath[flavour];
  const fold = (value: string): string => (flavour === 'win32' ? value.toLowerCase() : value);
  const strip = (value: string): string => (value.length > path.parse(value).root.length ? value.replace(/[\\/]+$/, '') : value);
  const inner = fold(strip(path.resolve(child)));
  const outer = fold(strip(path.resolve(parent)));
  if (inner === outer) return true;
  return inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
}
