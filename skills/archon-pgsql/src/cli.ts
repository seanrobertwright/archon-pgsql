import { readHostFacts } from './config';
import { preflight, type Output } from './preflight';

const USAGE = `Usage: archon-pgsql <command>

Commands:
  preflight   Check this Archon installation and bring up the skill's PostgreSQL container`;

const out: Output = {
  info: (line) => {
    console.log(line);
  },
  warn: (line) => {
    console.error(`warning: ${line}`);
  },
  refuse: (line) => {
    console.error(`refused: ${line}`);
  },
};

async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command !== 'preflight') {
    console.error(`archon-pgsql: unknown command "${command}".\n\n${USAGE}`);
    return 2;
  }
  if (rest.length > 0) {
    console.error(`archon-pgsql: preflight takes no arguments.\n\n${USAGE}`);
    return 2;
  }
  return preflight(readHostFacts(process.env), out);
}

try {
  process.exitCode = await main(Bun.argv.slice(2));
} catch (error) {
  console.error(`archon-pgsql: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
