/**
 * File types that run code when opened from the file manager or the shell. A download of one
 * of these is never started from the downloads list: its folder is shown instead.
 */
const EXECUTABLE_EXTENSIONS = new Set([
  'exe', 'msi', 'msp', 'msix', 'msixbundle', 'appx', 'appxbundle', 'appinstaller', 'com', 'scr', 'pif', 'cpl',
  'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'ps1xml', 'vbs', 'vbe', 'js', 'jse', 'ws', 'wsf', 'wsh', 'wsc', 'hta',
  'jar', 'jnlp', 'lnk', 'url', 'scf', 'reg', 'inf', 'msc', 'chm', 'hlp', 'gadget', 'application', 'settingcontent-ms',
  'dll', 'sys', 'drv', 'ocx', 'iso', 'img', 'vhd', 'vhdx', 'library-ms', 'search-ms', 'xll', 'wll', 'sct', 'diagcab',
  'py', 'pyw', 'pyz', 'rb', 'pl', 'sh', 'bash', 'command', 'run', 'bin', 'app', 'apk', 'deb', 'rpm', 'dmg', 'pkg', 'appimage', 'desktop',
]);

/** True when opening the file would run it. Decided on the last extension, ignoring case and trailing dots or spaces. */
export function isExecutableFileName(name: string): boolean {
  // Windows drops trailing dots and spaces from a file name before it picks the handler.
  const clean = name.replace(/[. ]+$/, '');
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return false;
  return EXECUTABLE_EXTENSIONS.has(clean.slice(dot + 1).toLowerCase());
}
