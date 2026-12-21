/**
 * After a turn: optional verification and bounded auto-continue in the same session.
 * - Verification: a per-project check command (projectSettings[project].verify, /verify);
 *   for git projects a status snapshot before and a diff-stat after.
 * - Auto-continue when the check fails or the turn was cut (time limit, agent protocol
 *   abort), with loop protection: max continues per message (autoContinueMax, default 2),
 *   stop on no progress (same failure output, or nothing changed between attempts),
 *   total time budget; the owner is always told when and why it stopped.
 * Wording is agent- and model-neutral. Checks: tests/post-turn.test.mjs.
 */
import { spawn } from 'node:child_process';
import { findGitRoot } from './work-protocol.mjs';
import { projectSettings } from './work-settings.mjs';

export const DEFAULT_AUTO_CONTINUE = 2;
export const DEFAULT_BUDGET_MS = 60 * 60_000;
const INTERRUPTED = /timed?\s*out|timeout|тайм-?аут|превыш\p{L}* врем|\bACP\b.{0,40}(?:abort|cancel|fail|прерв)|stopReason\W{0,3}cancel|connection (?:closed|reset)/iu;

function run(command, args, { cwd, timeoutMs = 600_000, shell = false } = {}) {
  return new Promise(resolve => {
    let out = '';
    let child;
    try { child = spawn(command, args, { cwd, shell, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (error) { resolve({ code: -1, out: String(error?.message || error) }); return; }
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } }, timeoutMs);
    const take = chunk => { out = (out + chunk).slice(-20000); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', error => { clearTimeout(timer); resolve({ code: -1, out: String(error?.message || error) }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, out }); });
  });
}

export function autoContinueSettings(state = {}, project = state.activeProject) {
  const own = projectSettings(state, project);
  const max = Number.isInteger(own.autoContinueMax) ? own.autoContinueMax
    : Number.isInteger(state.autoContinueMax) ? state.autoContinueMax : DEFAULT_AUTO_CONTINUE;
  return { max: Math.max(0, Math.min(5, max)), verify: typeof own.verify === 'string' && own.verify.trim() ? own.verify.trim() : '',
    budgetMs: DEFAULT_BUDGET_MS };
}

export async function gitSnapshot(cwd) {
  const root = cwd ? await findGitRoot(cwd) : null;
  if (!root) return null;
  const [status, head] = await Promise.all([run('git', ['status', '--porcelain'], { cwd: root, timeoutMs: 20_000 }),
    run('git', ['rev-parse', 'HEAD'], { cwd: root, timeoutMs: 20_000 })]);
  if (status.code !== 0) return null;
  return { root, status: status.out.trim(), head: head.code === 0 ? head.out.trim() : '' };
}

export async function gitChangeSummary(before) {
  if (!before) return null;
  const after = await gitSnapshot(before.root);
  if (!after) return null;
  const commits = before.head && after.head && before.head !== after.head
    ? Number((await run('git', ['rev-list', '--count', before.head + '..' + after.head], { cwd: before.root })).out.trim()) || 0 : 0;
  const diff = await run('git', ['diff', '--shortstat'], { cwd: before.root, timeoutMs: 20_000 });
  const stat = diff.code === 0 ? diff.out.trim() : '';
  return { after, commits, stat, changed: after.status !== before.status || after.head !== before.head };
}

export async function runVerify(command, cwd, { timeoutMs = 600_000 } = {}) {
  const result = await run(command, [], { cwd, shell: true, timeoutMs });
  return { ok: result.code === 0, output: result.out.trim().slice(-4000) };
}

export function wasInterrupted(out) {
  if (!out || out.ok || out.error === 'aborted') return false;
  return INTERRUPTED.test(String(out.text || '') + ' ' + String(out.result?.stderr || ''));
}

export function continuationPrompt({ reason, failure }) {
  return reason === 'verify'
    ? 'Проверка проекта после твоего хода не прошла. Разберись в причине и исправь, затем снова проверь.\n\nВывод проверки (конец):\n' + failure
    : 'Предыдущий ход прервался (лимит времени или сбой связи с агентом). Продолжи ту же задачу с места остановки; не повторяй уже сделанное.';
}

const STOP = {
  limit: n => 'Остановил автопродолжение: достигнут предел ' + n + ' попыток на одно сообщение.',
  'no-progress': () => 'Остановил автопродолжение: между попытками ничего не изменилось (та же ошибка или те же файлы).',
  time: () => 'Остановил автопродолжение: исчерпан общий бюджет времени.',
};

/**
 * Wrap one owner message. rerun(prompt) runs a turn in the same session.
 * cwd: project directory for git/verify (null = no project checks).
 */
export async function continueAfterTurn({ out, rerun, cwd, settings, before, signal, now = () => Date.now(), verify = runVerify } = {}) {
  const started = now();
  const notes = [];
  let attempts = 0;
  let lastFailure = null;
  let lastStatus = before?.status ?? null;
  let current = out;
  for (;;) {
    if (signal?.aborted || !current || current.error === 'aborted') break;
    let reason = null;
    let failure = '';
    if (wasInterrupted(current)) reason = 'interrupted';
    else if (current.ok && settings?.verify && cwd) {
      const check = await verify(settings.verify, cwd);
      if (!check.ok) { reason = 'verify'; failure = check.output; }
      else notes.push('✔ Проверка проекта прошла: ' + settings.verify);
    }
    const change = await gitChangeSummary(before).catch(() => null);
    if (!reason) {
      if (change && (change.commits || change.stat)) notes.push('Изменения: ' + [change.commits ? 'коммитов ' + change.commits : '', change.stat].filter(Boolean).join(', ') + '.');
      break;
    }
    const status = change?.after?.status ?? null;
    let stop = null;
    if (attempts >= (settings?.max ?? DEFAULT_AUTO_CONTINUE)) stop = STOP.limit(settings?.max ?? DEFAULT_AUTO_CONTINUE);
    else if (attempts > 0 && ((reason === 'verify' && failure === lastFailure) || (status !== null && status === lastStatus && reason === lastFailure?.reason))) stop = STOP['no-progress']();
    else if (now() - started > (settings?.budgetMs ?? DEFAULT_BUDGET_MS)) stop = STOP.time();
    if (stop) {
      notes.push((reason === 'verify' ? '✖ Проверка не прошла. ' : '⚠️ Ход прервался. ') + stop);
      break;
    }
    if ((settings?.max ?? DEFAULT_AUTO_CONTINUE) === 0) break;
    attempts++;
    notes.push('↻ Автопродолжение ' + attempts + ': ' + (reason === 'verify' ? 'проверка не прошла' : 'ход прервался') + '.');
    lastFailure = reason === 'verify' ? failure : { reason };
    lastStatus = status;
    current = await rerun(continuationPrompt({ reason, failure }));
  }
  if (!notes.length) return current;
  return { ...current, text: String(current?.text || '') + '\n\n' + notes.join('\n'), autoContinued: attempts };
}
