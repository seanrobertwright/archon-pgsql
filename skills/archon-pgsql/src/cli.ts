import { readHostFacts } from './config';
import { preflight, type Output } from './preflight';
import { parseAttemptName, parseExitCode, rehearseBegin, rehearseFinish } from './rehearse';
import { revertToSource, switchToTarget } from './switch';

const USAGE = `Usage: archon-pgsql <command>

Commands:
  preflight            Check this Archon installation and bring up the skill's PostgreSQL container
  rehearse [--replace] [--retry]
                       Copy a Snapshot of the live SQLite database into a throwaway PostgreSQL
                       database built by the installed Archon, and verify it: row counts and
                       content checksums.
                       --replace drops a leftover archon_rehearsal database first
                       --retry runs the next Attempt of the newest failed Rehearsal, on its Snapshot
  switch               Point Archon at the Target database: sets only the DATABASE_URL line of the
                       Archon home's env file, after a backup. Restart Archon afterwards.
  revert               Point Archon back at its SQLite database: restores the DATABASE_URL line it
                       had before the Switch, after a backup, and first reports what exists only
                       in PostgreSQL. Restart Archon afterwards.`;

/** Writes results to stdout, or to stderr when stdout carries data for the entry point. */
function output(infoToStderr: boolean): Output {
  return {
    info: (line) => {
      if (infoToStderr) console.error(line);
      else console.log(line);
    },
    warn: (line) => {
      console.error(`warning: ${line}`);
    },
    refuse: (line) => {
      console.error(`refused: ${line}`);
    },
  };
}

function usageError(message: string): number {
  console.error(`archon-pgsql: ${message}\n\n${USAGE}`);
  return 2;
}

async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  switch (command) {
    case 'preflight':
      if (rest.length > 0) return usageError('preflight takes no arguments.');
      return preflight(readHostFacts(process.env), output(false));
    case 'switch':
      if (rest.length > 0) return usageError('switch takes no arguments.');
      return switchToTarget(readHostFacts(process.env), output(false));
    case 'revert':
      if (rest.length > 0) return usageError('revert takes no arguments.');
      return revertToSource(readHostFacts(process.env), output(false));
    case 'rehearse':
      return usageError('run rehearse through bin/archon-pgsql, which runs Archon on the host between its steps.');
    case 'rehearse-begin': {
      // Internal: the entry point's first Rehearsal step. Its stdout is one line for the entry point.
      const flags = new Set(rest);
      if (flags.size !== rest.length || rest.some((arg) => arg !== '--replace' && arg !== '--retry')) {
        return usageError('rehearse takes no arguments other than --replace and --retry.');
      }
      const handoff = await rehearseBegin(readHostFacts(process.env), output(true), {
        replace: flags.has('--replace'),
        retry: flags.has('--retry'),
      });
      if (!handoff) return 1;
      process.stdout.write(`${handoff.attempt}\t${handoff.url}\n`);
      return 0;
    }
    case 'rehearse-finish': {
      // Internal: the entry point's last Rehearsal step, after Archon built its schema.
      if (rest.length !== 2) return usageError('rehearse-finish takes an attempt name and an exit code.');
      return rehearseFinish(readHostFacts(process.env), output(false), parseAttemptName(rest[0]), parseExitCode(rest[1]));
    }
    default:
      return usageError(`unknown command "${command}".`);
  }
}

try {
  process.exitCode = await main(Bun.argv.slice(2));
} catch (error) {
  console.error(`archon-pgsql: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
