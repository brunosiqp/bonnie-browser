import type { KeyProtection, StartHelper } from './types';

const TIMEOUT_MS = 15_000;

/** Runs DPAPI for the current user. The value travels over stdin, never on the command line. */
function dpapi(operation: 'Protect' | 'Unprotect', base64: string, startHelper: StartHelper): Promise<string> {
  const script =
    'Add-Type -AssemblyName System.Security;' +
    '$i=[Convert]::FromBase64String([Console]::In.ReadLine());' +
    `$o=[Security.Cryptography.ProtectedData]::${operation}($i,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);` +
    '[Console]::Out.Write([Convert]::ToBase64String($o))';
  return new Promise((resolve, reject) => {
    const child = startHelper('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    let out = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('timed out'));
    }, TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.once('error', (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code: number | null) => {
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolve(out.trim());
      else reject(new Error(`exit code ${code}`));
    });
    child.stdin.end(`${base64}\n`);
  });
}

export const keyProtection: KeyProtection = {
  available: true,
  protect: (base64, startHelper) => dpapi('Protect', base64, startHelper),
  unprotect: (wrapped, startHelper) => dpapi('Unprotect', wrapped, startHelper),
};
