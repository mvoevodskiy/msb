#!/usr/bin/env node
/** node src/migrations/cli.mjs [--dry-run] — apply or preview this bot's pending migrations. */
import { runMigrations } from './runner.mjs';
import { MIGRATIONS } from './list.mjs';

const dryRun = process.argv.includes('--dry-run');
const out = await runMigrations({ migrations: MIGRATIONS, dryRun });
console.log(JSON.stringify(out, null, 2));
process.exitCode = out.failed.length ? 1 : 0;
