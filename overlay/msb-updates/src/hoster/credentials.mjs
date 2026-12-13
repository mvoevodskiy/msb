// Откуда system_setup берёт ключ хостера.
// install-secret — ключ этой установки, не учётная запись Telegram.
// pool-platform — токен площадки пула «Максимума»: машина создаётся под клиента.
// Проверка: tests/provision.test.mjs, tests/autoinstall.test.mjs.

export const INSTALL_SECRET_ACCOUNT = 'install-secret';
export const POOL_PLATFORM_ACCOUNT = 'pool-platform';

export function resolveHoster({ platformAccountId, account, secret, platform }) {
  if (platformAccountId === INSTALL_SECRET_ACCOUNT) {
    const token = String(secret?.token || '').trim();
    if (!token) return null;
    return { token, provider: secret.provider || 'netangels' };
  }
  if (platformAccountId === POOL_PLATFORM_ACCOUNT) {
    const token = String(platform?.token || '').trim();
    if (!token || !platform?.provider) return null;
    return { token, provider: platform.provider };
  }
  if (!account?.token) return null;
  return { token: account.token, provider: account.provider };
}
