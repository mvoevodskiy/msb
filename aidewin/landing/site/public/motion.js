/* Декоративная выдача файла. Вход: событие aide:delivery.
 * Пустой detail отменяет эффект.
 * Проверки и разметка: ../../MOTION.md.
 */
(() => {
  'use strict';
  const compact = matchMedia('(max-width: 880px)');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const compactTeam = matchMedia('(width < 1160px)');
  const deliveries = new WeakMap();
  const blocked = kind => document.hidden || reduced.matches
    || (kind !== 'onboarding' && compact.matches) || (kind === 'team' && compactTeam.matches);

  function cancelDelivery(section) {
    deliveries.get(section)?.animations.forEach(animation => animation.cancel());
    deliveries.delete(section);
  }

  function sendToMemory(agent, scene, delivery) {
    const {phone, result} = delivery.detail;
    const file = phone.querySelector('[data-team-file]');
    const avatars = result.querySelector('.team-memory-agents');
    if (!file || !avatars) return;
    const start = file.getBoundingClientRect();
    const end = avatars.getBoundingClientRect();
    if (start.top < 0 || start.top >= innerHeight || end.bottom <= 0 || end.top >= innerHeight) return;

    const bounds = scene.getBoundingClientRect();
    const size = agent.offsetWidth;
    const startX = start.left - bounds.left - size * .3;
    const startY = start.top + start.height / 2 - bounds.top - size * .5;
    const endX = end.left + end.width / 2 - bounds.left - size * .5;
    const endY = end.top - bounds.top - size * .32;
    const arcY = Math.max(0, Math.min(startY, endY) - size * .42);
    const position = (x, y, tilt, scale = 1) =>
      `translate(${x}px, ${y}px) rotate(${tilt}deg) scale(${-scale}, ${scale})`;

    delivery.animations.push(agent.animate([
      {opacity: 0, transform: position(startX, startY, 5, .72)},
      {opacity: 1, transform: position(startX, startY, 2), offset: .17},
      {opacity: 1, transform: position((startX + endX) / 2, arcY, -9), offset: .53},
      {opacity: 1, transform: position(endX, endY, 2, .82), offset: .77},
      {opacity: 0, transform: position(endX, endY, 0, .56)},
    ], {duration: 1200, easing: 'ease-in-out'}));

    [...avatars.children].forEach((avatar, index) => {
      delivery.animations.push(avatar.animate([
        {transform: 'scale(1)', boxShadow: '0 0 0 1px #bed2f3'},
        {transform: 'scale(1.18)', boxShadow: '0 0 0 5px #448cff38', offset: .44},
        {transform: 'scale(1)', boxShadow: '0 0 0 1px #bed2f3'},
      ], {delay: 850 + index * 115, duration: 420, easing: 'ease-out'}));
    });
  }

  function revealOnboardingSite(delivery) {
    const {phone, result: openButton} = delivery.detail;
    const preview = phone.querySelector('.onboarding-site-preview');
    const previewBox = preview?.getBoundingClientRect();
    if (previewBox && previewBox.bottom > 0 && previewBox.top < innerHeight) {
      delivery.animations.push(preview.animate([
        {opacity: .3, clipPath: 'inset(0 0 100% 0 round 6px)'},
        {opacity: 1, clipPath: 'inset(0 0 0 0 round 6px)'},
      ], {duration: 520, easing: 'ease-out'}));
    }

    const buttonBox = openButton.getBoundingClientRect();
    if (buttonBox.bottom <= 0 || buttonBox.top >= innerHeight) return;
    delivery.animations.push(openButton.animate([
      {backgroundColor: 'transparent', boxShadow: '0 0 0 0 #0869ff00'},
      {backgroundColor: '#e8f0ff', boxShadow: '0 0 0 5px #0869ff2e', offset: .4},
      {backgroundColor: 'transparent', boxShadow: '0 0 0 0 #0869ff00'},
    ], {delay: 320, duration: 840, easing: 'ease-in-out'}));

    const mascot = openButton.parentElement.querySelector('.onboarding-site-mascot');
    const hand = mascot?.querySelector('.onboarding-mascot-hand');
    if (!mascot || !hand) return;

    delivery.animations.push(mascot.animate([
      {opacity: 0, transform: 'translateY(4px) scale(.76)'},
      {opacity: 1, transform: 'translateY(-7px) scale(1.06)', offset: .37},
      {opacity: 1, transform: 'translateY(2px) scale(.97)', offset: .72},
      {opacity: 1, transform: 'none'},
    ], {delay: 120, duration: 650, easing: 'ease-out', fill: 'backwards'}));

    delivery.animations.push(hand.animate([
      {transform: 'rotate(0deg)'},
      {transform: 'rotate(-18deg)', offset: .19},
      {transform: 'rotate(14deg)', offset: .4},
      {transform: 'rotate(-13deg)', offset: .62},
      {transform: 'rotate(8deg)', offset: .8},
      {transform: 'rotate(0deg)'},
    ], {delay: 220, duration: 920, easing: 'ease-in-out'}));
  }

  async function deliverFile(event) {
    const section = event.target;
    const detail = event.detail;
    if (deliveries.get(section)?.detail.key === detail?.key) return;
    cancelDelivery(section);
    if (!detail || blocked(detail.kind)) return;
    const delivery = {detail, animations: []};
    if (detail.kind === 'onboarding') {
      deliveries.set(section, delivery);
      revealOnboardingSite(delivery);
      return;
    }
    const scene = section.querySelector('.delivery-scene');
    if (!scene) return;
    const agent = scene.querySelector('.delivery-agent');
    deliveries.set(section, delivery);
    if (!agent.complete) await agent.decode().catch(() => {});
    if (deliveries.get(section) !== delivery || blocked(detail.kind) || !agent.naturalWidth) return;
    if (detail.kind === 'team') {
      sendToMemory(agent, scene, delivery);
      return;
    }

    const {phone, result, kind} = detail;
    const bounds = scene.getBoundingClientRect();
    const source = phone.getBoundingClientRect();
    const target = result.querySelector('.browser-toolbar').getBoundingClientRect();
    if (target.bottom < 0 || target.top > innerHeight) return;
    const size = agent.offsetWidth;
    const jumps = kind === 'jump';
    const landingX = target.left - bounds.left + target.width * .64;
    const startX = jumps ? landingX - size * .48 : source.right - bounds.left - size * .75;
    const endX = jumps ? landingX : target.left - bounds.left + size * .16;
    const y = target.top - bounds.top - size * (jumps ? .68 : .82);
    const lift = size * (jumps ? .85 : .26);
    const position = (x, rise, tilt) =>
      `translate(${x}px, ${Math.max(0, y - rise)}px) rotate(${tilt}deg)`;

    delivery.animations.push(agent.animate([
      {opacity: 0, transform: position(startX, 0, -8)},
      {opacity: 1, transform: position(startX, 0, -5), offset: .2},
      {opacity: 1, transform: position((startX + endX) / 2, lift, jumps ? 7 : -7), offset: .48},
      {opacity: 1, transform: position(endX, 0, 3), offset: .76},
      {opacity: 0, transform: position(endX, 0, 3)},
    ], {duration: 1350, easing: 'ease-in-out'}));
  }

  function cancelIfHidden() {
    for (const section of document.querySelectorAll('[data-motion]')) {
      const delivery = deliveries.get(section);
      if (delivery && blocked(delivery.detail.kind)) cancelDelivery(section);
    }
  }

  document.addEventListener('aide:delivery', deliverFile);
  compact.addEventListener('change', cancelIfHidden);
  reduced.addEventListener('change', cancelIfHidden);
  compactTeam.addEventListener('change', cancelIfHidden);
  document.addEventListener('visibilitychange', cancelIfHidden);
})();
