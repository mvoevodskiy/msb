/**
 * Ввод Claude auth: сохранение и запрос перезапуска, без собственного polling.
 * Вход: [form dispatcher](../forms.mjs); pending и lifecycle принадлежат createBot.
 * [Контракт](../../../tests/reference/parity-forms-contract.txt),
 * [handler tests](../../../tests/auth-input.test.mjs).
 */
import { updateState } from '../../state.mjs';
import { projectLocations } from '../../projects/paths.mjs';
import { bootstrapWorkspaceReady } from '../../agent/bootstrap-workspace.mjs';
import { hasOrdinaryConversation } from '../../agent/codex-bootstrap.mjs';

export async function handleAuthInput({ ctx, text, pending, chatId, restart }) {
  const token = text.replace(/\s+/g, '');
  // Old token-specific privacy behavior; env-value messages are not deleted.
  try { await ctx.api.deleteMessage(chatId, ctx.message.message_id); } catch { /* best effort */ }
  if ((!token.startsWith('sk-') && token.length < 50) || token.length < 20) {
    await ctx.reply('Не похоже на токен. Запусти в терминале: <code>claude setup-token</code>', { parse_mode: 'HTML' });
    return;
  }
  // setup-token emits sk-ant-oat*, which is OAuth, not an Anthropic API key.
  // A recognized prefix only selects the existing storage route, not live auth.
  const key = token.startsWith('sk-ant-api') ? 'ANTHROPIC_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN';
  const { setEnvKey } = await import('../../env/store.mjs');
  try {
    // Old s1 internal:true: only the dedicated auth form may replace this key.
    await setEnvKey(key, token, process.env, { internal: true });
    process.env[key] = token;
    if (key === 'ANTHROPIC_API_KEY') process.env.MSB_ANTHROPIC_API_KEY = token;
    const workspace = projectLocations(process.env).workspace;
    const workspaceReady = await bootstrapWorkspaceReady(workspace).catch(() => true);
    await updateState((s) => {
      s.authMode = 'subscription';
      s.hasSubscriptionAuth = true;
      if (!workspaceReady && !hasOrdinaryConversation(s) && s.engine !== 'oc') {
        s.claudeIntroPending = true;
        s.pendingIntroAfterRestart = {
          chatId,
          userId: ctx.from?.id,
          threadId: ctx.message?.message_thread_id,
        };
      }
      return s;
    });
  } catch (err) { await ctx.reply(`Токен не сохранён: ${err.message}`); return; }
  pending.delete(chatId);
  await ctx.reply('Токен сохранён. Перезапускаюсь…');
  restart();
}
