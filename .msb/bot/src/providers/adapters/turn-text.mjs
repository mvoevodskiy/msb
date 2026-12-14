/**
 * Agent-independent final answer of a streamed turn.
 * Agents narrate between tool calls ("Читаю…", "Исправляю…"); those remarks are
 * interim. The answer the owner gets is the text after the last tool call; when
 * nothing follows the last tool call, the whole text is kept so nothing is lost.
 * Users: [cursor-acp](./cursor-acp.mjs), [grok-acp](./grok-acp.mjs),
 * [openclaw protocol](../../agent/openclaw-protocol.mjs).
 */
export function createTurnText() {
  const all = [];
  let tail = [];
  let sawTool = false;
  return {
    /** Assistant text chunk. */
    text(chunk) {
      const value = String(chunk ?? '');
      if (!value) return;
      all.push(value);
      tail.push(value);
    },
    /** A tool call started: everything said so far was interim narration. */
    tool() {
      sawTool = true;
      tail = [];
    },
    reset() {
      all.length = 0;
      tail = [];
      sawTool = false;
    },
    full() {
      return all.join('').trim();
    },
    final() {
      const after = sawTool ? tail.join('').trim() : '';
      return after || all.join('').trim();
    },
  };
}

/** ACP session/update kinds that mark a tool call boundary. */
export function isAcpToolUpdate(update) {
  return update?.sessionUpdate === 'tool_call';
}
