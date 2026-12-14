/**
 * Turn time limit for every agent adapter: MSB_TURN_TIMEOUT_MIN (bot .env, /settings →
 * «🔑 Переменные окружения»), 5–240 minutes, default 30.
 */
export const DEFAULT_TURN_TIMEOUT_MIN = 30;

export function turnTimeoutMs(env = process.env) {
  const minutes = Number(env.MSB_TURN_TIMEOUT_MIN);
  const value = Number.isFinite(minutes) && minutes > 0 ? Math.min(240, Math.max(5, minutes)) : DEFAULT_TURN_TIMEOUT_MIN;
  return Math.round(value * 60_000);
}
