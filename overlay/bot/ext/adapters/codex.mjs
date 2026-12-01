/**
 * Codex exec/resume и разбор ответа. Управляемый foreground → [app-server](./codex-app-server.mjs).
 * При обычном сбое сохраняет завершённые фрагменты.
 * [Обвязка](../shim/run-turn.mjs) передаёт результат, [проверки](../tests/reference/provider-switch.test.mjs)
 * проходят от Telegram до CLI. Transport error не запускает повтор в новом thread.
 * Foreground stop is propagated from the shim to MCP preflight and app-server.
 */
import os from 'node:os';
import profile from '../../shared/profile.cjs';
import { findBin, runCli } from './run-cli.mjs';
import { runCodexAppServerTurn } from './codex-app-server.mjs';
import { isCodexStreamCutMessage } from './codex-stream-cut.mjs';
export { isCodexStreamCutMessage } from './codex-stream-cut.mjs';
import { codexChildEnvironment } from '../codex-auth-env.mjs';
import {prepareCodexMcp} from '../codex-mcp-launch.mjs';
import {prepareIntroductionSummary} from '../intro-summary-policy.mjs';
import { decodeExtSession, getSelectedModel, getSelectedEffort } from '../store.mjs';
import { enrichPath, ensureProviderCli } from '../ensure-cli.mjs';
import {
  codexHome,
  readCodexNativeConfig,
  resolveCodexModel,
  resolveCodexEffort,
  isValidCodexThreadId,
  isCodexSessionSentinel,
} from '../codex-native.mjs';
import {
  ensureCodexStableTransport,
  codexHttpProviderOverrides,
} from '../codex-transport.mjs';

export function parseCodexStdout(stdout) {
  const lines = String(stdout || '')
    .split(/\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let last = '';
  const assistantMessages = [];
  let threadId = null;
  let usage = null;
  let turnCompleted = false;
  let turnFailed = null;
  let streamCutSeen = false;
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'thread.started' && ev.thread_id) threadId = ev.thread_id;
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string' && ev.item.text) {
        last = ev.item.text;
        if (isCodexStreamCutMessage(last)) streamCutSeen = true;
        else if (last.trim()) assistantMessages.push(last.trim());
      }
      if (ev.type === 'turn.completed') {
        turnCompleted = true;
        // Успешное завершение важнее промежуточных Reconnecting… в agent_message.
        turnFailed = null;
        if (ev.usage && typeof ev.usage === 'object') usage = ev.usage;
        if (typeof ev.result === 'string' && ev.result.trim()) last = ev.result;
      }
      if (ev.type === 'turn.failed') {
        turnFailed = ev.error?.message || ev.message || 'turn.failed';
        if (isCodexStreamCutMessage(turnFailed)) streamCutSeen = true;
      }
      if (ev.type === 'error' && (ev.message || ev.error)) {
        turnFailed = String(ev.message || ev.error);
        if (isCodexStreamCutMessage(turnFailed)) streamCutSeen = true;
      }
    } catch {
      /* JSONL only */
    }
  }
  // Обрыв WS — ошибка только если ход так и не завершился (иначе HTTP-fallback успел).
  if (!turnCompleted && streamCutSeen && !turnFailed) {
    turnFailed = last || 'stream disconnected before completion (websocket)';
  }
  return {
    text: last,
    assistantText: assistantMessages.join('\n\n'),
    lastAssistantText: assistantMessages.at(-1) || '',
    threadId,
    usage,
    turnCompleted,
    turnFailed,
    streamCut: streamCutSeen && !turnCompleted,
  };
}

export function buildCodexExecArgs({ model, effort, resumeId, forceHttp = true, httpProviderId, mcpArgs=[], summaryArgs=null }) {
  const args = [
    'exec',
    '--json',
    '--sandbox',
    summaryArgs ? 'read-only' : 'danger-full-access',
    '--skip-git-repo-check',
    '-c',
    'approval_policy="never"',
    ...codexHttpProviderOverrides(forceHttp, httpProviderId),
    ...mcpArgs,
    ...(summaryArgs || []),
  ];
  if (model) {
    args.push('-m', model);
    args.push('-c', `model=${JSON.stringify(model)}`);
  }
  if (effort) {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  }
  if (resumeId) {
    args.push('resume', resumeId);
  }
  args.push('-');
  return args;
}

function resolveResumeId(parsed) {
  const decoded = parsed?.resume ? decodeExtSession(parsed.resume) : null;
  if (decoded?.providerId === 'codex') {
    if (isValidCodexThreadId(decoded.nativeId)) {
      return { resumeId: decoded.nativeId, dropped: null };
    }
    console.error(
      `[msb/ext/codex] drop bad resume id (${decoded.nativeId || 'empty'}${
        isCodexSessionSentinel(decoded.nativeId) ? ', sentinel' : ''
      }) → new thread`,
    );
    return { resumeId: null, dropped: decoded.nativeId || 'invalid' };
  }
  if (parsed?.resume && !decoded) {
    console.error(`[msb/ext/codex] ignore non-ext resume → new thread`);
    return { resumeId: null, dropped: 'non-ext' };
  }
  return { resumeId: null, dropped: null };
}

function failureWithDraft(before, text, after = '') {
  return { text: before + text + after, ...(text ? { draft: { text, before, after } } : {}) };
}

function streamCutFailure(raw, partial) {
  const notice = 'Codex: связь с моделью оборвалась (websocket). Если повтор не помог — напиши ещё раз.';
  const before = notice + (partial ? '\n\nЧерновик до обрыва:\n' : '');
  const after = raw && raw !== partial ? '\n\n' + String(raw).slice(0, 500) : '';
  return failureWithDraft(before, partial, after);
}

async function execOnce({
  bin,
  prompt,
  cwd,
  childEnv,
  model,
  effort,
  resumeId,
  forceHttp,
  httpProviderId,
  mcpArgs,
  summaryArgs,
  onThreadStarted,
}) {
  const args = buildCodexExecArgs({ model, effort, resumeId, forceHttp, httpProviderId, mcpArgs, summaryArgs });
  let threadAnnounced = false;
  const res = await runCli(bin, args, {
    cwd,
    env: childEnv,
    input: prompt,
    forwardStderr: false,
    onStdoutLine: onThreadStarted && (line => {
      if (threadAnnounced) return;
      const { threadId } = parseCodexStdout(line);
      if (!isValidCodexThreadId(threadId)) return;
      threadAnnounced = true;
      onThreadStarted(threadId);
    }),
  });
  const parsedOut = parseCodexStdout(res.stdout);
  // Иногда reconnect пишет только в stderr
  const errTail = String(res.stderr || '').trim();
  if (!parsedOut.turnCompleted && isCodexStreamCutMessage(errTail)) {
    parsedOut.streamCut = true;
    parsedOut.turnFailed = parsedOut.turnFailed || errTail.slice(-500);
  }
  if (res.timedOut) {
    const text = resumeId && parsedOut.threadId && parsedOut.threadId !== resumeId ? '' : parsedOut.text;
    const before = 'Codex: таймаут ожидания ответа' + (text ? '\n\nЧерновик:\n' : '');
    const failure = text && text.trim() === parsedOut.lastAssistantText
      ? failureWithDraft(before, text) : { text: before + text };
    return {
      ok: false,
      ...failure,
      model: model || undefined,
      streamCut: true,
      nativeSessionId: isValidCodexThreadId(parsedOut.threadId) ? parsedOut.threadId : undefined,
    };
  }
  return { res, parsedOut, model };
}

export function finalizeParsed({ res, parsedOut, model, resumeRequested }) {
  if (resumeRequested && parsedOut.resumeRejected) {
    return {
      ok: false,
      text: 'Codex не смог продолжить выбранную сессию. Выбери другую в /sessions или начни новую командой /newtask.',
      model: model || undefined,
    };
  }
  const text = (parsedOut.text || '').trim();
  let threadId = parsedOut.threadId;
  const foreignThread = resumeRequested && threadId && threadId !== resumeRequested;
  const interrupted = parsedOut.streamCut || isCodexStreamCutMessage(parsedOut.turnFailed) || isCodexStreamCutMessage(text);
  const contextLimit = /ran out of room in the model's context window/i.test(parsedOut.turnFailed || '');
  if (parsedOut.assistantText && (parsedOut.turnFailed || res.code !== 0) && !foreignThread && !interrupted && !contextLimit) {
    return {
      ok: false,
      text: parsedOut.assistantText,
      partial: true,
      nativeSessionId: isValidCodexThreadId(threadId) ? threadId : undefined,
      model: model || undefined,
      usage: parsedOut.usage || undefined,
    };
  }
  if (parsedOut.turnFailed) {
    const raw = String(parsedOut.turnFailed);
    const streamCut = parsedOut.streamCut || isCodexStreamCutMessage(raw);
    const draft = !foreignThread && parsedOut.lastAssistantText === text ? text : '';
    return {
      ok: false,
      ...(streamCut ? streamCutFailure(raw, draft) : { text: 'Codex: ' + raw }),
      model: model || undefined,
      streamCut,
    };
  }

  if (resumeRequested && !threadId) {
    if (!(res.code === 0 && parsedOut.turnCompleted && text)) {
      return {
        ok: false,
        text: 'Codex не смог продолжить выбранную сессию. Выбери другую в /sessions или начни новую командой /newtask.',
        model: model || undefined,
      };
    }
    threadId = resumeRequested;
  } else if (foreignThread) {
    return { ok: false, text: 'Codex вернул другую сессию. Исходная беседа сохранена.', model };
  }

  const ok =
    res.code === 0 &&
    parsedOut.turnCompleted &&
    !!text &&
    !isCodexStreamCutMessage(text) &&
    isValidCodexThreadId(threadId);

  if (!ok) {
    const why = [];
    if (res.code !== 0) why.push(`код ${res.code}`);
    if (!parsedOut.turnCompleted) why.push('нет turn.completed');
    if (!text) why.push('пустой ответ');
    if (!isValidCodexThreadId(threadId)) why.push('нет валидной native session');
    const streamCut = parsedOut.streamCut || isCodexStreamCutMessage(text);
    return {
      ok: false,
      ...(streamCut ? streamCutFailure(text, '') : { text: text || 'Codex не завершил ход (' + why.join(', ') + ')' }),
      model: model || undefined,
      usage: parsedOut.usage || undefined,
      streamCut,
    };
  }

  return {
    ok: true,
    text,
    nativeSessionId: threadId,
    model: model || undefined,
    usage: parsedOut.usage || undefined,
  };
}

export async function runCodexTurn({ prompt, parsed, cwd, env = process.env, home = env.HOME || os.homedir(), onThreadStarted, onSteerReady, signal }) {
  const introSummary = env.MSB_CODEX_INTRO_SUMMARY === '1';
  const topicSummary = env.MSB_SEPARATE_TOPIC === '1' && env.MSB_TOPIC_SUMMARY === '1';
  const envPath = { ...env, PATH: enrichPath(env, home) };
  let bin = findBin('codex', envPath);
  if (!bin) {
    if (topicSummary) return { ok: false, text: 'Codex CLI не установлен.' };
    const ensured = await ensureProviderCli('codex', { env: envPath, home });
    if (!ensured.ok) return { ok: false, text: ensured.error || 'Codex CLI не установлен' };
    bin = ensured.bin;
  }

  const auth = await codexChildEnvironment(env, home, cwd);
  if (!auth.configured) {
    return {
      ok: false,
      text:
        'Нет нативной авторизации Codex (~/.codex/auth.json). Подключи ChatGPT через «🔌 Подключение» → Codex → «Войти».',
    };
  }

  // The default bot profile keeps its managed HTTP workaround. An external
  // CODEX_HOME owns its transport and must not be edited by an ordinary turn.
  let httpProviderId = profile.resolveProfile(env, home).codexHttpProviderId;
  let forceHttp = auth.profileDir === codexHome(home);
  if (forceHttp && !introSummary && !topicSummary) {
    try {
      const tr = await ensureCodexStableTransport(home, env);
      httpProviderId = tr.providerId;
      forceHttp = !tr.skippedProviderSwitch;
      if (tr.changed) {
        console.error(
          '[msb/ext/codex] transport → ' + tr.providerId + (tr.baseUrl ? ' (' + tr.baseUrl + ')' : ''),
        );
      }
    } catch (err) {
      console.error('[msb/ext/codex] ensure transport failed:', err?.message || err);
    }
  }
  // A private summary uses the existing profile as-is, without rewriting its transport.
  if (introSummary || topicSummary) forceHttp = false;

  const nativeConfig = await readCodexNativeConfig(home, auth.profileDir);
  const preferred = await getSelectedModel('codex', env, home);
  const preferredEffort = await getSelectedEffort('codex', env, home);
  const model = resolveCodexModel(parsed?.model, nativeConfig, preferred);
  const effort = preferredEffort || resolveCodexEffort(nativeConfig);

  const { resumeId: resumeRequested } = resolveResumeId(parsed);
  if (topicSummary && !resumeRequested) return {ok:false,text:'Codex: нет сессии темы для подведения итогов.'};
  if (introSummary && !resumeRequested) return {ok:false,text:'Codex: нет сессии знакомства для подведения итогов.'};
  let childEnv, mcpArgs, summaryArgs=null;
  if (introSummary) {
    const policy = await prepareIntroductionSummary({command:bin,cwd,env:auth.env,schemaFile:env.MSB_CODEX_INTRO_SCHEMA});
    if (!policy.ok) return {ok:false,text:policy.error};
    childEnv = {...auth.env};
    delete childEnv.MSB_TURN_MCP_TEMPLATES;
    delete childEnv.MSB_TURN_MCP_REMOVE;
    delete childEnv.MSB_TURN_MCP_CUSTOM;
    mcpArgs=[]; summaryArgs=policy.args;
  } else if (topicSummary) {
    // Reuse the fail-closed resolved MCP policy; topic summaries do not need its output schema.
    const policy = await prepareIntroductionSummary({command:bin,cwd,env:auth.env,schemaFile:cwd});
    if (!policy.ok) return {ok:false,text:policy.error};
    childEnv = {...auth.env};
    delete childEnv.MSB_TURN_MCP_TEMPLATES;
    delete childEnv.MSB_TURN_MCP_REMOVE;
    delete childEnv.MSB_TURN_MCP_CUSTOM;
    mcpArgs=[]; summaryArgs=[...policy.args];
    const schemaIndex = summaryArgs.indexOf('--output-schema');
    if (schemaIndex < 0) return {ok:false,text:'Codex: не удалось безопасно подготовить резюме темы.'};
    summaryArgs.splice(schemaIndex, 2);
  } else {
    const prepared=await prepareCodexMcp(bin,cwd,auth.env,{signal});
    if(prepared.blocked)return {ok:false,text:'Codex: '+prepared.error};
    childEnv=prepared.env; mcpArgs=prepared.args;
  }

  const run = (resumeId) => {
    const options = {
      bin,
      prompt,
      cwd,
      childEnv,
      model,
      effort,
      resumeId,
      forceHttp,
      httpProviderId,
      mcpArgs,
      summaryArgs,
      onThreadStarted: parsed?.resume ? undefined : onThreadStarted,
    };
    // Codex 0.166 app-server rejects --profile before initialization.
    // The existing exec route loads the private custom MCP profile and resumes
    // the same thread. Choose before launch so the prompt is sent only once.
    const canSteer = typeof onSteerReady === 'function' && !introSummary && !topicSummary &&
      !mcpArgs.includes('--profile');
    return canSteer ? runCodexAppServerTurn({ ...options, onSteerReady, signal }) : execOnce(options);
  };

  const raw = await run(resumeRequested);
  if (raw.ok === false) return raw;
  // Never replay a tool-capable request in a fresh thread after a transport error.
  return finalizeParsed({ ...raw, resumeRequested });
}
