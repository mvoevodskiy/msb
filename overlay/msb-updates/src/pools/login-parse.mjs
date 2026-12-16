// Разбор вывода CLI агента при входе на сервере (docs/agent-login-on-server.md, шаг 1).
// CLI рисуют вывод с ANSI-цветами под pty: сначала вычищаем ESC-последовательности и \r,
// затем ищем ссылку, код и срок по шаблонам AGENT_AUTH[agent].loginFlow.
// Значения (ссылка, код) отдаются только в сессию; для журнала есть redactLoginOutput.

import { AGENT_AUTH } from './agent-auth.mjs';

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
// CSI (цвета, курсор), OSC (заголовки окна, гиперссылки), прочие ESC-последовательности из двух-трёх байт.
const ANSI_RE = new RegExp(
  ESC + '\\[[0-?]*[ -/]*[@-~]'
  + '|' + ESC + '\\][^' + BEL + ESC + ']*(?:' + BEL + '|' + ESC + '\\\\)'
  + '|' + ESC + '[@-Z\\\\-_]',
  'g',
);

/** Убирает ANSI-последовательности, \r (pty даёт \r\n) и backspace-перерисовки. */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/.\x08/g, '');
}

function flowOf(agent) {
  const flow = AGENT_AUTH[agent]?.loginFlow;
  if (!flow) throw Object.assign(new Error('bad_agent'), { code: 'bad_agent', status: 400 });
  return flow;
}

/**
 * Разбирает накопленный вывод сессии входа.
 * Возвращает { url, code, expiresInMin, needsInput, complete }:
 * complete — есть ссылка и, если агент выдаёт код, код.
 */
export function parseLoginOutput(agent, raw) {
  const flow = flowOf(agent);
  const text = stripAnsi(raw);
  const url = flow.urlRe ? (flow.urlRe.exec(text)?.[0] || null) : null;
  let code = null;
  if (flow.codeRe) {
    // Код ищем после ссылки, чтобы не принять за код кусок текста выше.
    const from = url ? text.indexOf(url) + url.length : 0;
    code = flow.codeRe.exec(text.slice(from))?.[0] || null;
  }
  let expiresInMin = null;
  if (flow.expiresRe) {
    const m = flow.expiresRe.exec(text);
    if (m) expiresInMin = Number(m[1]) || null;
  }
  const complete = Boolean(url) && (!flow.codeRe || Boolean(code));
  return { url: url ? url.replace(/[).,;]+$/, '') : null, code, expiresInMin, needsInput: flow.needsInput === true, complete };
}

/** Вывод для журнала при unparsed_output: без параметров ссылок и без кодов. */
export function redactLoginOutput(agent, raw, limit = 2000) {
  const flow = AGENT_AUTH[agent]?.loginFlow || {};
  let text = stripAnsi(raw);
  text = text.replace(/(https?:\/\/[^\s?#]+)\?\S*/g, '$1?…');
  if (flow.codeRe) text = text.replace(new RegExp(flow.codeRe.source, 'g'), '****');
  text = text.replace(/\b[A-Za-z0-9_-]{32,}\b/g, '…');
  return text.length > limit ? text.slice(-limit) : text;
}
