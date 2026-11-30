#!/usr/bin/env node
// Disposable native app-server. A thread can recall only its own synthetic marker.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';

if (!globalThis[Symbol.for('msb.reference.networkBlocked')]) throw Error('Expected isolated fake Codex');
const dir = path.join(process.env.HOME, 'native-fixture');
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
if (process.argv[2] === 'exec') {
  const args = process.argv.slice(2);
  const id = args[args.indexOf('resume') + 1];
  if (args[args.indexOf('--sandbox') + 1] !== 'read-only' || !id || id === 'exec') throw Error('Unsafe fake summary');
  for await (const _chunk of process.stdin) {}
  const previous = await fs.readFile(path.join(dir,id),'utf8');
  await fs.appendFile(path.join(dir,'summary-trace'), id + '\n');
  send({type:'thread.started',thread_id:id});
  send({type:'item.completed',item:{type:'agent_message',text:'Справка: ' + previous}});
  send({type:'turn.completed'});
  process.exit(0);
}
if (!process.argv.slice(2).includes('app-server')) throw Error('Expected isolated Codex app-server');
let threadId;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: {} });
  else if (method === 'config/read') send({id,result:{config:{mcp_servers:{}}}});
  else if (method === 'thread/start' || method === 'thread/resume') {
    threadId = method === 'thread/start' ? randomUUID() : params.threadId;
    await fs.appendFile(path.join(dir, 'trace'), JSON.stringify({ method, threadId, cwd: params.cwd }) + '\n');
    send({ id, result: { thread: { id: threadId } } });
  } else if (method === 'turn/start') {
    if (threadId !== params.threadId) throw Error('Wrong thread');
    const marker = params.input[0].text.split('\n\n---\n\n').at(-1);
    const file = path.join(dir, threadId);
    const previous = await fs.readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return 'empty';
    });
    const turnId = randomUUID();
    send({ id, result: { turn: { id: turnId } } });
    if (marker === 'wait') {
      await fs.writeFile(path.join(dir, 'waiting'), '');
      while (!await fs.access(path.join(dir, 'release')).then(() => true, () => false)) await setTimeout(10);
    }
    const failed = marker === 'fail';
    if (!failed) await fs.writeFile(file, marker);
    send({ method: 'turn/completed', params: { threadId, turn: {
      id: turnId, status: failed ? 'failed' : 'completed',
      ...(failed ? { error: { message: 'Fixture failure' } } : {
        items: [{ id: 'reply', type: 'agentMessage', text: previous }],
      }),
    } } });
  }
}
