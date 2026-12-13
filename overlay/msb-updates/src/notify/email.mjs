// Почтовый транспорт. Письмо уходит, только если задан SMTP и есть адрес.
// SMTP_URL — smtp://пользователь:пароль@хост:587 или smtps://…:465.
// SMTP_FROM — адрес отправителя. Если его нет, берётся пользователь из адреса, когда это почта.
// Без адреса SMTP или отправителя отправка не подменяется успехом.
// Проверка: tests/notify.test.mjs.

import net from 'node:net';
import tls from 'node:tls';

export function parseSmtpUrl(smtpUrl) {
  const url = new URL(smtpUrl);
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') {
    throw Object.assign(new Error('smtp_url'), { code: 'smtp_url' });
  }
  const secure = url.protocol === 'smtps:';
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : (secure ? 465 : 587),
    secure,
    user: decodeURIComponent(url.username || ''),
    pass: decodeURIComponent(url.password || ''),
  };
}

export function smtpFromAddress(smtpUrl, from = '') {
  const given = String(from || '').trim();
  if (given) return given;
  try {
    const user = parseSmtpUrl(smtpUrl).user;
    return user.includes('@') ? user : '';
  } catch {
    return '';
  }
}

function encodeHeader(value) {
  const text = String(value || '');
  return /^[\t\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function messageBody({ from, to, subject, text }) {
  const lines = String(text || '').replaceAll('\r\n', '\n').split('\n').map((line) => (line.startsWith('.') ? `.${line}` : line));
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject || 'Aide')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    ...lines,
  ].join('\r\n');
}

function talk(socket, timeoutMs) {
  let buffer = '';
  let pending = '';
  const waiters = [];
  let failed;
  const fail = (err) => {
    if (failed) return;
    failed = err;
    while (waiters.length) waiters.shift().reject(err);
  };
  socket.setTimeout(timeoutMs, () => fail(Object.assign(new Error('smtp_timeout'), { code: 'smtp_timeout' })));
  socket.on('error', fail);
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let split = buffer.indexOf('\r\n');
    while (split >= 0) {
      const line = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      pending += `${line}\n`;
      if (/^\d{3} /.test(line)) {
        const reply = pending;
        pending = '';
        waiters.shift()?.resolve(reply);
      }
      split = buffer.indexOf('\r\n');
    }
  });
  return {
    async expect(ok) {
      if (failed) throw failed;
      const reply = await new Promise((resolve, reject) => waiters.push({ resolve, reject }));
      if (!ok(reply)) throw Object.assign(new Error('smtp_rejected'), { code: 'smtp_rejected' });
      return reply;
    },
    command(line) {
      socket.write(`${line}\r\n`);
    },
    stop() {
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
      socket.setTimeout(0);
    },
    end() {
      socket.end();
    },
  };
}

function connectSmtp(cfg, timeoutMs) {
  return new Promise((resolve, reject) => {
    const early = [];
    const collect = (chunk) => early.push(chunk);
    const socket = cfg.secure
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
      : net.connect({ host: cfg.host, port: cfg.port });
    socket.on('data', collect);
    socket.once('error', reject);
    socket.once(cfg.secure ? 'secureConnect' : 'connect', () => {
      socket.off('error', reject);
      socket.off('data', collect);
      resolve({ socket, early });
    });
    socket.setTimeout(timeoutMs, () => reject(Object.assign(new Error('smtp_timeout'), { code: 'smtp_timeout' })));
  });
}

async function upgrade(socket, host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: host });
    secure.once('secureConnect', () => resolve(secure));
    secure.once('error', reject);
    secure.setTimeout(timeoutMs, () => reject(Object.assign(new Error('smtp_timeout'), { code: 'smtp_timeout' })));
  });
}

export async function sendSmtp({ smtpUrl, from, to, subject, text, timeoutMs = 8000 }) {
  const cfg = parseSmtpUrl(smtpUrl);
  const sender = smtpFromAddress(smtpUrl, from);
  if (!sender) throw Object.assign(new Error('smtp_from'), { code: 'smtp_from' });
  const opened = await connectSmtp(cfg, timeoutMs);
  let socket = opened.socket;
  let session = talk(socket, timeoutMs);
  const ok = (line) => /^2/.test(line) || /^3/.test(line);
  try {
    const greeting = session.expect((line) => line.startsWith('220'));
    for (const chunk of opened.early) socket.emit('data', chunk);
    await greeting;
    session.command(`EHLO aide.win`);
    const hello = await session.expect(ok);
    if (!cfg.secure && /STARTTLS/i.test(hello)) {
      session.command('STARTTLS');
      await session.expect((line) => line.startsWith('220'));
      session.stop();
      socket = await upgrade(socket, cfg.host, timeoutMs);
      session = talk(socket, timeoutMs);
      session.command('EHLO aide.win');
      await session.expect(ok);
    }
    if (cfg.user) {
      session.command('AUTH LOGIN');
      await session.expect((line) => line.startsWith('334'));
      session.command(Buffer.from(cfg.user).toString('base64'));
      await session.expect((line) => line.startsWith('334'));
      session.command(Buffer.from(cfg.pass).toString('base64'));
      await session.expect((line) => line.startsWith('235'));
    }
    session.command(`MAIL FROM:<${sender}>`);
    await session.expect(ok);
    session.command(`RCPT TO:<${to}>`);
    await session.expect(ok);
    session.command('DATA');
    await session.expect((line) => line.startsWith('354'));
    socket.write(`${messageBody({ from: sender, to, subject, text })}\r\n.\r\n`);
    await session.expect(ok);
    session.command('QUIT');
    session.end();
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

export function createEmailTransport({ smtpUrl = '', from = '', contacts = null, sendImpl = null }) {
  return {
    name: 'email',
    async send(event) {
      if (!smtpUrl) return { status: 'unconfigured' };
      const address = event.email || (await contacts?.get(event.installationId))?.email || '';
      if (!address) return { status: 'skipped' };
      if (!sendImpl && !smtpFromAddress(smtpUrl, from)) return { status: 'unconfigured' };
      try {
        const deliver = sendImpl || sendSmtp;
        await deliver({
          smtpUrl,
          from: smtpFromAddress(smtpUrl, from),
          to: address,
          subject: event.subject || 'Aide',
          text: event.text || '',
        });
        return { status: 'sent' };
      } catch {
        return { status: 'failed' };
      }
    },
  };
}
