/** Output formatting helpers. No dependencies; ANSI codes only when color is enabled. */

export function colorEnabled(): boolean {
  if (process.env['NO_COLOR'] !== undefined) return false;
  if (process.argv.includes('--no-color')) return false;
  if (!process.stdout.isTTY) return false;
  return true;
}

function wrap(code: string): (s: string) => string {
  return (s: string) => (colorEnabled() ? `\u001b[${code}m${s}\u001b[39m` : s);
}

export const bold = wrap('1');
export const green = wrap('32');
export const yellow = wrap('33');
export const red = wrap('31');
export const dim = wrap('2');

export function printOk(message: string): void {
  process.stdout.write(`${message}\n`);
}

export function printInfo(message: string): void {
  process.stdout.write(`${message}\n`);
}

export function printWarn(message: string): void {
  process.stderr.write(`${yellow('warning:')} ${message}\n`);
}

export function printError(message: string): void {
  process.stderr.write(`${red('error:')} ${message}\n`);
}

export function printListItem(message: string): void {
  process.stdout.write(`  - ${message}\n`);
}
