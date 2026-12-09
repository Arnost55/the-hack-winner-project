#!/usr/bin/env node
import { buildProgram, CliError, CancelledError } from './cli.js';
import { redactSecrets } from '../security/redact.js';

const program = buildProgram();
program.exitOverride();

function isExitPromptError(err: unknown): boolean {
  return err instanceof Error && err.name === 'ExitPromptError';
}

function isCommanderError(err: unknown): err is { exitCode?: number; code?: string; message?: string } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'exitCode' in err &&
    typeof (err as { exitCode?: unknown }).exitCode === 'number' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
  );
}

try {
  await program.parseAsync(process.argv);
} catch (err) {
  if (err instanceof CancelledError || isExitPromptError(err)) {
    process.stderr.write('Cancelled. No changes were applied.\n');
    process.exitCode = 130;
  } else if (err instanceof CliError) {
    process.stderr.write(`${redactSecrets(err.message)}\n`);
    process.exitCode = err.exitCode ?? 1;
  } else if (isCommanderError(err)) {
    if (err.code !== 'commander.helpDisplayed') {
      const msg = err.message ?? 'Command failed.';
      process.stderr.write(`${redactSecrets(msg)}\n`);
    }
    process.exitCode = err.exitCode || 1;
  } else {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${redactSecrets(message)}\n`);
    process.exitCode = 1;
  }
}
