import { MIGRATION, parseAttemptName, parseExitCode, REHEARSAL } from './attempt';
import { readHostFacts } from './config';
import { migrateBegin, migrateCopy, migrateFinish, quiesceCheck } from './migrate';
import { preflight, type Output } from './preflight';
import { rehearseBegin, rehearseFinish, type Handoff } from './rehearse';
import { status } from './status';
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
  quiesce-check        Run while Archon is up, before stopping it for a Migration: checks the approved
                       Restart plan, a Rehearsal passed with this skill and Archon version, and that no
                       workflow run is running.
  migrate [--retry]    Run after Archon is stopped: takes a Snapshot of archon.db, -wal and -shm,
                       copies it into a new PostgreSQL database built by the installed Archon, and
                       verifies it: row counts, content checksums, and Archon's own run list and
                       doctor report on both sides. A pass makes it the Target database.
                       --retry runs the next Attempt of the newest failed Migration, on its Snapshot
  switch [--use-existing-target]
                       Point Archon at the Target database: sets only the DATABASE_URL line of the
                       Archon home's env file, after a backup. Restart Archon afterwards. Refuses
                       when the databases have Diverged since the last Migration, Switch or Revert.
                       --use-existing-target switches anyway, copying nothing
  revert               Point Archon back at its SQLite database: restores the DATABASE_URL line it
                       had before the Switch, after a backup, and first reports what exists only
                       in PostgreSQL. Restart Archon afterwards.
  status               Show the active database, the Target, the Retired targets, the last
                       Rehearsal, and whether the databases have Diverged.`;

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

/** Prints a first step's handoff, one tab-separated line, for the entry point. */
function writeHandoff(handoff: Handoff | null): number {
  if (!handoff) return 1;
  process.stdout.write(`${handoff.attempt}\t${handoff.url}\n`);
  return 0;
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
      if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--use-existing-target')) {
        return usageError('switch takes no arguments other than --use-existing-target.');
      }
      return switchToTarget(readHostFacts(process.env), output(false), { useExistingTarget: rest.length === 1 });
    case 'status':
      if (rest.length > 0) return usageError('status takes no arguments.');
      return status(readHostFacts(process.env), output(false));
    case 'revert':
      if (rest.length > 0) return usageError('revert takes no arguments.');
      return revertToSource(readHostFacts(process.env), output(false));
    case 'rehearse':
    case 'migrate':
    case 'quiesce-check':
      return usageError(`run ${command} through bin/archon-pgsql, which runs Archon on the host.`);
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
      return writeHandoff(handoff);
    }
    case 'rehearse-finish': {
      // Internal: the entry point's last Rehearsal step, after Archon built its schema.
      if (rest.length !== 2) return usageError('rehearse-finish takes an attempt name and an exit code.');
      const attempt = parseAttemptName(REHEARSAL, command, rest[0]);
      return rehearseFinish(readHostFacts(process.env), output(false), attempt, parseExitCode(command, rest[1]));
    }
    case 'quiesce-check-run': {
      // Internal: stdin is `archon workflow runs --all --json` output; the argument its exit code.
      if (rest.length !== 1) return usageError('quiesce-check-run takes an exit code.');
      const code = parseExitCode(command, rest[0]);
      return quiesceCheck(readHostFacts(process.env), output(false), await Bun.stdin.text(), code);
    }
    case 'migrate-begin': {
      // Internal: the entry point's first Migration step. Its stdout is one line for the entry point.
      if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--retry')) {
        return usageError('migrate takes no arguments other than --retry.');
      }
      const handoff = await migrateBegin(readHostFacts(process.env), output(true), { retry: rest[0] === '--retry' });
      return writeHandoff(handoff);
    }
    case 'migrate-copy': {
      // Internal: after Archon built its schema in the Attempt's database.
      if (rest.length !== 2) return usageError('migrate-copy takes an attempt name and an exit code.');
      const attempt = parseAttemptName(MIGRATION, command, rest[0]);
      return migrateCopy(readHostFacts(process.env), output(false), attempt, parseExitCode(command, rest[1]));
    }
    case 'migrate-finish': {
      // Internal: after the host ran Archon's run list and doctor on both sides.
      if (rest.length !== 5) return usageError('migrate-finish takes an attempt name and four exit codes.');
      const attempt = parseAttemptName(MIGRATION, command, rest[0]);
      const [sqliteRuns = 1, sqliteDoctor = 1, pgRuns = 1, pgDoctor = 1] = rest.slice(1).map((code) => parseExitCode(command, code));
      return migrateFinish(readHostFacts(process.env), output(false), attempt, { sqliteRuns, sqliteDoctor, pgRuns, pgDoctor });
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
