// Нет связи VM с api.telegram.org при установке. Для живого клиента это стоп (бот стоял бы молча).
// Для e2e-установки (почта E2E_EMAIL в контактах Портала) — предупреждение: владелец решил 16.12.2026,
// что недоступность Telegram при тестировании не блокирует прогон. Предупреждение пишется в журнал
// задания и в карточку установки (warnings), tools/e2e/client-journey.mjs выносит его в историю.
// Проверка: tests/telegram-gate.test.mjs.

import { E2E_EMAIL } from '../e2e/purge.mjs';

/** Признак тестовой установки по почте в контактах Портала. */
export function testInstallationCheck(contacts) {
  return async (installationId) => {
    if (!contacts || !installationId) return false;
    try {
      const contact = await contacts.get(installationId);
      return E2E_EMAIL.test(String(contact?.email || ''));
    } catch {
      return false;
    }
  };
}

/** true — установку продолжить (тестовая, записано предупреждение); false — остановить как раньше. */
export async function telegramUnreachableIsWarning({ intent, isTestInstallation, intents, clients }) {
  if (!isTestInstallation || !intent?.installation_id) return false;
  if (!(await isTestInstallation(intent.installation_id))) return false;
  await intents.appendLog(intent.id, 'telegram unreachable — e2e: warning, install continues');
  if (clients) {
    const rec = await clients.getInstallation(intent.installation_id).catch(() => null);
    const warnings = [...new Set([...(Array.isArray(rec?.warnings) ? rec.warnings : []), 'telegram_unreachable'])];
    await clients.updateInstallation(intent.installation_id, { warnings });
  }
  return true;
}
