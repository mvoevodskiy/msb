// Кому какой канал. VK — клиентским ботам. Max — только нашему разговору с клиентом.
// Проверка: tests/channels.test.mjs.

const CLIENT = Object.freeze(['telegram', 'vk']);
const PORTAL = Object.freeze(['telegram', 'max']);

export function channelsFor(audience) {
  return audience === 'portal' ? PORTAL : CLIENT;
}

export function channelAllowed(audience, channel) {
  return channelsFor(audience).includes(channel);
}
