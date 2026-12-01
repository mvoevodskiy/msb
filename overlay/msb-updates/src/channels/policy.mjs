// Кому какой канал. VK — клиентским ботам. Установщик с клиентом говорит через Telegram.
// Проверка: tests/channels.test.mjs.

const CLIENT = Object.freeze(['telegram', 'vk']);
const PORTAL = Object.freeze(['telegram']);

export function channelsFor(audience) {
  return audience === 'portal' ? PORTAL : CLIENT;
}

export function channelAllowed(audience, channel) {
  return channelsFor(audience).includes(channel);
}
