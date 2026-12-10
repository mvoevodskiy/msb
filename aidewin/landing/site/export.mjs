/** Export the same YAML-rendered Hero as a static folder and one offline HTML.
 * No browser or tests are run. Shared rendering/asset reconstruction: render.mjs.
 */
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { renderHero, loadCopy, loadYaml, readPublicAsset, publicDir, siteDir } from './render.mjs';

const heroDir = path.resolve(siteDir, '..');
const outDir = path.join(heroDir, 'dist');
const assetsDir = path.join(outDir, 'assets');
mkdirSync(assetsDir, { recursive: true });
const copy = loadCopy();
const heroHtml = renderHero(copy);
const markupImages = [...heroHtml.matchAll(/<img\b[^>]*?\ssrc="(assets\/[^"]+)"/g)].map(match => match[1]);
const assetPaths = new Set([
  copy.demo.assets.cover, copy.demo.assets.wallpaper, copy.demo.assets.keyboard,
  ...copy.demo.scenarios.map(scenario => scenario.result.cover).filter(Boolean),
  ...copy.demo.scenarios.map(scenario => scenario.result.sketch).filter(Boolean),
  ...copy.demo.scenarios.map(scenario => scenario.draftCover).filter(Boolean),
  ...copy.demo.scenarios.map(scenario => scenario.sketchCover).filter(Boolean),
  ...copy.demo.scenarios.map(scenario => scenario.revision?.result?.cover).filter(Boolean),
  ...copy.demo.scenarios.map(scenario => scenario.voiceAudio).filter(Boolean),
  ...copy.demo.bots.map(bot => bot.avatar), ...markupImages, 'assets/favicon.svg',
  ...copy.team.roles.map(role => role.avatar),
  ...copy.team.roles.map(role => role.result?.cover).filter(Boolean),
  ...copy.onboarding.turns.flatMap(turn => turn.recording?.voiceAudio ?? []),
  copy.onboarding.result.src, ...Object.values(copy.onboarding.siteMockup.assets),
]);
const assets = new Map();
for (const asset of assetPaths) {
  const bytes = readPublicAsset(asset);
  const svg = asset.endsWith('.svg');
  const mp3 = asset.endsWith('.mp3');
  if (!svg && !mp3) {
    if (!asset.endsWith('.webp') || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
      throw new Error(`Подготовьте изображение WebP для выкладки: ${asset}`);
    }
    if (bytes.length > 300 * 1024) {
      throw new Error(`Изображение превышает 300 КиБ: ${asset}`);
    }
  }
  const mime = mp3 ? 'audio/mpeg' : svg ? 'image/svg+xml' : 'image/webp';
  assets.set(asset, `data:${mime};base64,${bytes.toString('base64')}`);
  const filename = path.join(outDir, asset);
  mkdirSync(path.dirname(filename), { recursive: true });
  writeFileSync(filename, bytes);
}
const stylesheets = [...heroHtml.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)];
const scripts = [...heroHtml.matchAll(/<script src="([^"]+)" defer><\/script>/g)];
const version = source => createHash('sha256').update(source).digest('hex').slice(0, 12);
const inlineAssets = content => {
  for (const [asset, data] of assets) content = content.replaceAll(asset, data);
  return content;
};

const voiceRoot = path.resolve(heroDir, '..', 'aide-voice');
const withChat = !process.argv.includes('--no-chat');
const widget = withChat ? readFileSync(path.join(voiceRoot, 'widget.html'), 'utf8') : '';
let staticHtml = heroHtml.replace('</body>', () => widget + '</body>');
let standalone = inlineAssets(heroHtml);
const inlineScripts = [];
for (const [tag, file] of [...stylesheets, ...scripts]) {
  const source = readFileSync(path.join(publicDir, file), 'utf8');
  writeFileSync(path.join(outDir, file), source);
  staticHtml = staticHtml.replace(tag, () => tag.replace(`"${file}"`, `"${file}?v=${version(source)}"`));
  if (file.endsWith('.css')) {
    const css = inlineAssets(source).replace(/<\/style/gi, '<\\/style');
    standalone = standalone.replace(tag, () => `<style>${css}</style>`);
  } else {
    inlineScripts.push(`<script>${source.replace(/<\/script/gi, '<\\/script')}</script>`);
    standalone = standalone.replace(tag, '');
  }
}
writeFileSync(path.join(outDir, 'index.html'), staticHtml);
// The server-side knowledge file shares the current product facts, without checkout or prices.
const {plans} = loadYaml(path.join(heroDir, 'content'), 'pricing.yaml');
const faq = loadYaml(path.join(heroDir, 'content'), 'faq.yaml');
const knowledge = {
  plans: plans.map(({name, fit, features}) => ({name, fit, features})),
  faq: faq.flatMap(({items}) => items.map(({question, answer}) => ({question, answer}))),
};
if (process.argv.includes('--sync-knowledge')) {
  writeFileSync(path.join(voiceRoot, 'content', 'knowledge.json'), JSON.stringify(knowledge, null, 2) + '\n');
}
standalone = standalone.replace('</body>', () => `${inlineScripts.join('\n')}\n</body>`);
writeFileSync(path.join(heroDir, 'hero-preview.html'), standalone);

// dist/assets is a generated directory. Remove files left by earlier builds.
for (const entry of readdirSync(assetsDir, {withFileTypes: true})) {
  if (entry.isFile() && !assetPaths.has(`assets/${entry.name}`)) unlinkSync(path.join(assetsDir, entry.name));
}
console.log('Created hero-preview.html (offline) and dist/ (site files).');
