// Сервис заданий: очередь, токен установки, подписка, журнал.
// Вход: каталог данных. Выход: задание и решение по числам с диска.
// Банк, SSH и экраны сюда не входят. Проверка: tests/jobs.test.mjs.

import path from 'node:path';
import { id, nowIso, randomToken, readJson, sha256Hex, writeJsonAtomic } from '../util.mjs';
import { deliveryDecision, downgradeAt, errorSupportOpen, resumeCharge, upgradeCharge } from './decide.mjs';
import { deliveryPaths } from './delivery.mjs';
import { tariffLimits } from './limits.mjs';
import { readNumbers, writeNumbers } from './numbers.mjs';

export const JOB_TYPES = Object.freeze([
  'system_setup',
  'system_reinstall',
  'server_recreate',
  'bot_install',
  'bot_reinstall',
  'bot_update',
  'bot_remove',
  'data_wipe',
  'backup_restore',
  'migrate',
  'model_params',
  'tariff_activate',
  'server_delete',
]);

const DESTRUCTIVE = new Set(['system_reinstall', 'server_recreate', 'data_wipe', 'server_delete']);

function coded(code) {
  return Object.assign(new Error(code), { code });
}

export function createJobService(dataDir) {
  const queueFile = path.join(dataDir, 'jobs', 'queue.json');
  const ledgerFile = path.join(dataDir, 'jobs', 'installations.json');
  const journalFile = path.join(dataDir, 'jobs', 'journal.json');

  async function readList(file) {
    const data = await readJson(file, []);
    return Array.isArray(data) ? data : [];
  }

  async function installation(installationId) {
    const all = await readList(ledgerFile);
    return all.find((item) => item.installation_id === installationId) || null;
  }

  async function saveInstallation(rec) {
    const all = await readList(ledgerFile);
    const idx = all.findIndex((item) => item.installation_id === rec.installation_id);
    if (idx >= 0) all[idx] = rec;
    else all.push(rec);
    await writeJsonAtomic(ledgerFile, all);
    return rec;
  }

  return {
    readNumbers: () => readNumbers(dataDir),
    writeNumbers: (patch) => writeNumbers(dataDir, patch),

    async enqueue(input) {
      const type = String(input?.type || '');
      if (!JOB_TYPES.includes(type)) throw coded('bad_job');
      if (!input?.installation_id) throw coded('no_installation');
      if (DESTRUCTIVE.has(type) && input.confirm !== true) throw coded('confirm_required');
      const source = input.source === 'manual' ? 'manual' : 'auto';
      const job = {
        id: id('job'),
        type,
        installation_id: String(input.installation_id),
        source,
        actor: input.actor || null,
        card_payment: source === 'auto',
        payload: input.payload || {},
        status: 'queued',
        created_at: nowIso(),
      };
      const queue = await readList(queueFile);
      queue.push(job);
      await writeJsonAtomic(queueFile, queue);
      const journal = await readList(journalFile);
      journal.push({
        at: job.created_at,
        job_id: job.id,
        type: job.type,
        installation_id: job.installation_id,
        source: job.source,
        actor: job.actor,
        card_payment: job.card_payment,
      });
      await writeJsonAtomic(journalFile, journal);
      return job;
    },

    async listPending() {
      const queue = await readList(queueFile);
      return queue.filter((job) => job.status === 'queued');
    },

    async listFor(installationId, type) {
      const queue = await readList(queueFile);
      return queue.filter((job) => job.installation_id === installationId && (!type || job.type === type));
    },

    async listLinked(intentId) {
      const queue = await readList(queueFile);
      return queue.filter((job) => job.intent_id === intentId && (job.status === 'running' || job.status === 'queued'));
    },

    async claim(jobId, patch = {}) {
      const queue = await readList(queueFile);
      const job = queue.find((item) => item.id === jobId);
      if (!job) throw coded('unknown_job');
      if (job.status !== 'queued') return job;
      job.status = 'running';
      if (patch.intent_id) job.intent_id = patch.intent_id;
      await writeJsonAtomic(queueFile, queue);
      return job;
    },

    async fail(jobId, error) {
      const queue = await readList(queueFile);
      const job = queue.find((item) => item.id === jobId);
      if (!job) throw coded('unknown_job');
      if (job.status === 'done' || job.status === 'failed') return job;
      job.status = 'failed';
      job.finished_at = nowIso();
      job.error = String(error || 'failed').slice(0, 300);
      await writeJsonAtomic(queueFile, queue);
      return job;
    },

    async complete(jobId, result = {}) {
      const queue = await readList(queueFile);
      const job = queue.find((item) => item.id === jobId);
      if (!job) throw coded('unknown_job');
      if (job.type === 'tariff_activate') {
        const numbers = await readNumbers(dataDir);
        if (!numbers.tariffs[String(job.payload?.tariff_id || '')]) throw coded('unknown_tariff');
      }
      job.status = 'done';
      job.finished_at = nowIso();
      job.result = result;
      await writeJsonAtomic(queueFile, queue);
      if (job.type === 'tariff_activate') await activate(job);
      return job;
    },

    async clearTariff(installationId) {
      const rec = await installation(installationId);
      if (!rec) return null;
      rec.tariff_id = null;
      rec.period_end = null;
      await saveInstallation(rec);
      return { tariff_id: null, period_end: null, version: rec.version || null };
    },

    async listSubscriptions() {
      const all = await readList(ledgerFile);
      return all.filter((rec) => rec.tariff_id && rec.period_end).map((rec) => ({
        installation_id: rec.installation_id,
        tariff_id: rec.tariff_id,
        period_end: rec.period_end,
      }));
    },

    async subscription(installationId) {
      const rec = await installation(installationId);
      if (!rec?.tariff_id) return null;
      return {
        tariff_id: rec.tariff_id,
        period_end: rec.period_end || null,
        version: rec.version || null,
      };
    },

    async issueToken(installationId) {
      if (!installationId) throw coded('no_installation');
      const token = randomToken(32);
      const rec = await installation(installationId) || {
        installation_id: String(installationId),
        tariff_id: null,
        period_end: null,
        version: null,
      };
      rec.token_hash = sha256Hex(token);
      await saveInstallation(rec);
      return { installation_id: rec.installation_id, token };
    },

    async viewByToken(token, now = new Date()) {
      const hash = sha256Hex(String(token || ''));
      const all = await readList(ledgerFile);
      const rec = all.find((item) => item.token_hash === hash);
      if (!rec) throw coded('unknown_token');
      const numbers = await readNumbers(dataDir);
      const tariff = numbers.tariffs[rec.tariff_id] || null;
      const paths = tariff ? deliveryPaths(tariff) : [];
      const active = rec.period_end ? deliveryDecision({ now, periodEnd: rec.period_end, paths }) : {
        heartbeat: true,
        updates: false,
        paths: [],
      };
      return {
        installation_id: rec.installation_id,
        tariff_id: rec.tariff_id,
        ...active,
        error_support: rec.period_end ? errorSupportOpen(rec.period_end, now, numbers) : false,
        limits: tariffLimits(tariff),
      };
    },

    async quoteUpgrade(installationId, nextTariffId, daysLeft) {
      const numbers = await readNumbers(dataDir);
      const rec = await installation(installationId);
      const from = numbers.tariffs[rec?.tariff_id];
      const to = numbers.tariffs[nextTariffId];
      if (!from || !to) throw coded('unknown_tariff');
      return {
        amount: upgradeCharge(from.price_month, to.price_month, daysLeft, numbers),
        currency: 'RUB',
      };
    },

    async quoteResume(installationId, offeredVersion) {
      const numbers = await readNumbers(dataDir);
      const rec = await installation(installationId);
      const tariff = numbers.tariffs[rec?.tariff_id];
      if (!tariff) throw coded('unknown_tariff');
      const changed = Boolean(offeredVersion) && offeredVersion !== rec.version;
      return { amount: resumeCharge(tariff.price_month, changed), currency: 'RUB' };
    },

    downgradeAt,
  };

  async function activate(job) {
    const tariffId = String(job.payload?.tariff_id || '');
    const numbers = await readNumbers(dataDir);
    if (!numbers.tariffs[tariffId]) throw coded('unknown_tariff');
    const rec = await installation(job.installation_id) || { installation_id: job.installation_id };
    rec.tariff_id = tariffId;
    rec.period_end = job.payload.period_end;
    rec.version = job.payload.version || rec.version || null;
    await saveInstallation(rec);
  }
}
