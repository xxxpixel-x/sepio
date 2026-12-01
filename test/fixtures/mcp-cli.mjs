#!/usr/bin/env node
// Offline CLI peer for the two JSONL protocols. Only allowed Claude inputs reach the call log.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const value = key => args[args.indexOf(key) + 1];
const calls = JSON.parse(fs.readFileSync('scenario.json', 'utf8'));
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async () => JSON.parse((await lines.next()).value);
const send = obj => console.log(JSON.stringify(obj));
const report = { args, replies: [], notes: [] };

if (args[0] === 'mcp') {
  assert.deepEqual(args.slice(0, 3), ['mcp', 'list', '--json']);
  send(calls === null ? {} : [{ name: 'git' }, { name: 'project.writer' }]);
} else if (args.includes('exec')) {
  send({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(report) } });
  send({ type: 'turn.completed' });
} else if (args.includes('app-server')) {
  assert.equal((await next()).method, 'initialize');
  assert.equal((await next()).method, 'initialized');
  const thread = await next();
  assert.equal(thread.params.approvalPolicy, 'untrusted');
  send({ id: thread.id, result: { thread: { id: 'fixture' } } });
  assert.equal((await next()).method, 'turn/start');
  for (const [id, params] of calls.entries()) {
    send({ method: 'mcpServer/elicitation/request', id, params });
    const answer = await next();
    assert.equal(answer.id, id);
    report.replies.push(answer.result);
  }
  send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: JSON.stringify(report) } } });
  send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
} else {
  assert.equal((await next()).request.subtype, 'initialize');
  const mount = await next();
  assert.equal(mount.request.subtype, 'mcp_set_servers');
  report.servers = Object.keys(mount.request.servers);
  send({ type: 'control_response', response: { subtype: 'success', request_id: mount.request_id } });
  assert.equal((await next()).type, 'user');
  const allowed = value('--allowedTools').split(',');
  for (const [i, { request, allowRule, expectNote }] of calls.entries()) {
    let response;
    if (allowed.includes(allowRule)) response = { behavior: 'allow', updatedInput: request.input };
    else if (value('--permission-prompts') === 'host') {
      send({ type: 'control_request', request_id: String(i), request: { subtype: 'can_use_tool', ...request } });
      const answer = await next();
      assert.equal(answer.response.request_id, String(i));
      response = answer.response.response;
    } else response = { behavior: 'deny' };
    report.replies.push(response);
    if (response.behavior === 'allow') fs.appendFileSync('calls.jsonl', JSON.stringify(response.updatedInput) + '\n');
    if (expectNote) report.notes.push((await next()).message.content);
  }
  send({ type: 'result', subtype: 'success', result: JSON.stringify(report) });
}
