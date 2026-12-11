import { describe, expect, test, vi } from 'vitest';
import { osFor } from '../index';
import type { FileShell, MarkFileSystem } from './types';
import { markStreamPath } from './win32';

function memoryFs(initial: Record<string, string>): MarkFileSystem & { files: Record<string, string> } {
  const files = { ...initial };
  return {
    files,
    exists: (path) => Object.hasOwn(files, path),
    read: (path) => {
      if (!Object.hasOwn(files, path)) throw new Error('ENOENT');
      return files[path]!;
    },
    write: (path, text) => void (files[path] = text),
  };
}

function fakeShell(openError = '') {
  return { openPath: vi.fn(async (_path: string) => openError), showItemInFolder: vi.fn((_path: string) => undefined) } satisfies FileShell;
}

const mark = { url: 'https://files.example/tool.zip', referrer: 'https://page.example/' };

describe('downloads on Windows', () => {
  const { downloads } = osFor('win32');
  const file = 'C:\\Downloads\\tool.zip';

  test('the mark goes to the stream of the file, unless a stricter one is there', () => {
    expect(downloads.hasOriginMark).toBe(true);
    const fs = memoryFs({ [file]: 'data' });
    expect(downloads.writeOriginMark(file, mark, fs)).toBe('written');
    expect(fs.files[markStreamPath(file)]).toBe('[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://page.example/\r\nHostUrl=https://files.example/tool.zip\r\n');
    expect(fs.files[file]).toBe('data');
    const strict = memoryFs({ [file]: 'data', [markStreamPath(file)]: '[ZoneTransfer]\r\nZoneId=4\r\n' });
    expect(downloads.writeOriginMark(file, mark, strict)).toBe('kept-stricter');
    expect(() => downloads.writeOriginMark('C:\\Downloads\\missing.zip', mark, fs)).toThrow(/not there/);
  });

  test('a file is opened and shown by the shell, and a refusal is reported', async () => {
    const shell = fakeShell();
    expect(await downloads.open(file, shell)).toBe('opened');
    expect(shell.openPath).toHaveBeenCalledWith(file);
    expect(downloads.showInFolder(file, shell)).toBe('shown');
    expect(shell.showItemInFolder).toHaveBeenCalledWith(file);
    expect(await downloads.open(file, fakeShell('No application is associated'))).toBe('failed');
  });
});

describe('downloads on Linux', () => {
  const { downloads } = osFor('linux');
  const file = '/home/demo/Downloads/tool.zip';

  test('there is no origin mark and nothing is written', () => {
    expect(downloads.hasOriginMark).toBe(false);
    const fs = memoryFs({ [file]: 'data' });
    expect(downloads.writeOriginMark(file, mark, fs)).toBe('not-applicable');
    expect(Object.keys(fs.files)).toEqual([file]);
  });

  test('a file is opened and shown by the shell, and a refusal is reported', async () => {
    const shell = fakeShell();
    expect(await downloads.open(file, shell)).toBe('opened');
    expect(shell.openPath).toHaveBeenCalledWith(file);
    expect(downloads.showInFolder(file, shell)).toBe('shown');
    expect(shell.showItemInFolder).toHaveBeenCalledWith(file);
    expect(await downloads.open(file, fakeShell('xdg-open failed'))).toBe('failed');
  });
});

describe('downloads on a system without a layer', () => {
  const { downloads } = osFor('aix');

  test('nothing is marked, opened or shown, and every answer says so', async () => {
    const shell = fakeShell();
    const fs = memoryFs({ '/tmp/tool.zip': 'data' });
    expect(downloads.hasOriginMark).toBe(false);
    expect(downloads.writeOriginMark('/tmp/tool.zip', mark, fs)).toBe('not-applicable');
    expect(await downloads.open('/tmp/tool.zip', shell)).toBe('unsupported');
    expect(downloads.showInFolder('/tmp/tool.zip', shell)).toBe('unsupported');
    expect(shell.openPath).not.toHaveBeenCalled();
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
    expect(Object.keys(fs.files)).toEqual(['/tmp/tool.zip']);
  });
});
