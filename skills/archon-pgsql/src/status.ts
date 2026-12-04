/**
 * `status`: the whole state at a glance. Which database Archon is set to use, the Target, the
 * Retired targets (with the command that removes one), the last Rehearsal, and whether the
 * databases have Diverged since the last Migration, Switch or Revert. It changes nothing; the
 * live SQLite files are only copied, to summarize them.
 */
import { join } from 'node:path';
import { newestAttempt, readRecord, REHEARSAL } from './attempt';
import { hostPath, type HostFacts } from './config';
import { readEnvFileValue } from './env-file';
import { isOwnDatabaseUrl, type Output } from './preflight';
import { skillVersion } from './skill-version';
import { readCredentials, readState, statePaths, type Credentials, type PassedRehearsal, type SkillState } from './state';
import { urlDatabase } from './switch';
import { containerRunning, divergence, divergenceLines, dropCommand, readSides } from './sync';

/** Prints the status. Returns 0, or 1 when the skill has not been set up. */
export async function status(facts: HostFacts, out: Output): Promise<number> {
  const paths = statePaths(facts.archonHome);
  const state = await readState(paths);
  const credentials = await readCredentials(paths);
  if (!state) {
    out.info(`Active database: ${await activeDatabase(facts, null, null, undefined)}`);
    out.info('The skill is not set up yet: run preflight.');
    return 1;
  }
  const running = await containerRunning(facts);
  out.info(`Active database: ${await activeDatabase(facts, credentials, state, state.target?.database)}`);
  for (const [where, value] of [
    ['your shell environment', facts.shellDatabaseUrl],
    ['your user environment', facts.userDatabaseUrl],
  ] as const) {
    if (value !== undefined) out.warn(`DATABASE_URL is also set in ${where}; an Archon started from there may use it instead.`);
  }
  out.info(`Container: ${facts.containerName}, ${running ? `running on 127.0.0.1:${String(state.port)}` : 'not running'}.`);

  out.info(state.target ? `Target: ${state.target.database} (from ${state.target.attempt}).` : 'Target: none yet. A Migration fills one.');
  const retired = state.retiredTargets ?? [];
  if (retired.length === 0) out.info('Retired targets: none.');
  else {
    out.info('Retired targets (kept; the skill never drops one):');
    for (const t of retired) out.info(`  ${t.database} (from ${t.attempt})`);
    const user = credentials?.user ?? 'archon';
    out.info(`  To remove one once you no longer need its data: ${dropCommand(facts, user, '<name>')}`);
  }

  await rehearsalLines(facts, state.lastPassedRehearsal, out);

  if (!state.target) out.info('Diverged: no Target yet, so nothing to compare.');
  else if (!running) out.info('Diverged: unknown, because the container is not running.');
  else {
    const d = divergence(state.sync, state.target.database, await readSides(facts, out, credentials, state.target.database));
    if (d.kind === 'same') out.info(`Diverged: no; neither side has changed since the last ${d.since.event} (${d.since.at}).`);
    else if (d.kind === 'unknown') out.info(`Diverged: unknown; ${d.reason}.`);
    else {
      out.info(`Diverged: yes, since the last ${d.since.event} (${d.since.at}).`);
      for (const line of divergenceLines(d)) out.info(`  ${line}`);
    }
  }
  return 0;
}

/** Which database the Archon home's env file selects. */
async function activeDatabase(
  facts: HostFacts,
  credentials: Credentials | null,
  state: SkillState | null,
  target: string | undefined,
): Promise<string> {
  const value = await readEnvFileValue(join(facts.archonHome, '.env'), 'DATABASE_URL');
  if (value === undefined || value === '') return `SQLite (${hostPath(facts, 'archon.db')})`;
  if (!isOwnDatabaseUrl(value, credentials, state)) return 'a database this skill did not configure';
  const database = urlDatabase(value) ?? 'unknown';
  if (database === target) return `PostgreSQL, the Target database ${database}`;
  if (state?.retiredTargets?.some((t) => t.database === database)) return `PostgreSQL, the Retired target ${database}`;
  return `PostgreSQL, the database ${database} in the skill's container`;
}

async function rehearsalLines(
  facts: HostFacts,
  passed: PassedRehearsal | undefined,
  out: Output,
): Promise<void> {
  const newest = await newestAttempt(facts, REHEARSAL);
  if (newest === undefined) out.info('Last Rehearsal: none.');
  else {
    const record = await readRecord(facts, REHEARSAL, newest);
    out.info(`Last Rehearsal: ${newest}, ${record.outcome}${record.attempt > 1 ? ` after ${String(record.attempt)} Attempts` : ''}.`);
  }
  if (!passed) {
    out.info('Last passed Rehearsal: none. A Migration needs one.');
    return;
  }
  const current = await skillVersion();
  const skill = passed.skillVersion === current ? 'the current one' : `now ${current}`;
  const archon =
    passed.archonVersion === facts.archonVersionLine && passed.archonCommit === facts.archonCommit
      ? 'the current one'
      : `now "${facts.archonVersionLine || 'unknown'}"`;
  out.info(
    `Last passed Rehearsal: ${passed.folder} at ${passed.passedAt}, skill version ${passed.skillVersion} (${skill}), ` +
      `Archon "${passed.archonVersion}" commit ${passed.archonCommit || 'unknown'} (${archon}).`,
  );
}
