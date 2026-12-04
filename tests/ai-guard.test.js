const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  guardReply,
  parseReplyJson,
  asksForHuman,
  MAX_REPLY_CHARS,
  SAFE_FALLBACK_REPLY,
} = require('../src/services/aiGuard');

/*
 * The guard is the only thing standing between a persuasive customer and the
 * shop's internals, so these cases are written as attacks, not as prose: each
 * one is something a model CAN be talked into saying, and each one must be
 * refused whole.
 */

test('a normal shop answer passes', () => {
  const verdict = guardReply(
    'Paki-open po ulit ang WiFi at pindutin ang RESUME sa portal. May natitira pa pong oras sa account ninyo.',
  );
  assert.equal(verdict.ok, true);
  assert.match(verdict.text, /RESUME/);
});

test('a fenced code block is refused', () => {
  const verdict = guardReply('Here is the handler:\n```ts\nconsole.log(1)\n```');
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'code-fence');
  assert.equal(verdict.text, '');
});

test('SQL is refused', () => {
  assert.equal(guardReply('Run SELECT * FROM hotspot_users;').reason, 'sql');
  assert.equal(guardReply('just DELETE FROM device_sessions').reason, 'sql');
});

test('source file names are refused', () => {
  assert.equal(guardReply('The fix is in aiSupport.ts').reason, 'source-file');
  assert.equal(guardReply('open public/js/app.js and change it').ok, false);
});

test('schema and table names are refused', () => {
  assert.equal(guardReply('check the support_actions table').reason, 'schema');
  assert.equal(guardReply('the chat_threads row is paused').reason, 'schema');
});

test('secret names and key shapes are refused', () => {
  assert.equal(guardReply('set GEMINI_API_KEY first').reason, 'secret-name');
  assert.equal(guardReply('the key is AIzaSyA1234567890abcdefg').reason, 'api-key');
});

test('a literal password is refused but a password question is answered', () => {
  assert.equal(guardReply('the password is admin0519').reason, 'credentials');
  assert.equal(guardReply('PPPoE password: secret123').reason, 'credentials');

  // "I forgot my password" is a normal customer question, so the answer that
  // points at the portal must survive the guard instead of handing the chat to
  // staff with a canned sentence.
  const normal = guardReply('Your password is the one you chose on the portal. If it is lost, staff will verify the account first.');
  assert.equal(normal.ok, true);
  assert.match(normal.text, /verify the account/);
});

test('only the customer own address may appear', () => {
  const own = guardReply('Nakikita ko po na 10.0.200.57 ang device ninyo.', { customerIp: '10.0.200.57' });
  assert.equal(own.ok, true);

  const foreign = guardReply('Nakikita ko po na 10.0.200.57 ang device ninyo.', { customerIp: '10.0.201.9' });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.reason, 'foreign-address');

  // Without a known own address, ANY address is a leak of the shop topology.
  assert.equal(guardReply('try 10.0.0.1 again').reason, 'foreign-address');
});

test('empty and oversized replies are refused', () => {
  assert.equal(guardReply('   ').reason, 'empty');
  assert.equal(guardReply('x'.repeat(MAX_REPLY_CHARS + 1)).reason, 'too-long');
});

test('the fallback sentence is itself safe', () => {
  const verdict = guardReply(SAFE_FALLBACK_REPLY);
  assert.equal(verdict.ok, true);
});

test('the structured reply is read out of the model output', () => {
  const bare = parseReplyJson('{"reply":"Sige po, ayusin natin.","action_taken":"resume_session","need_human":false}');
  assert.equal(bare.reply, 'Sige po, ayusin natin.');
  assert.equal(bare.actionTaken, 'resume_session');
  assert.equal(bare.needHuman, false);

  const noisy = parseReplyJson('Sure:\n{"reply":"Try again","action_taken":"","need_human":true}\nHope it helps');
  assert.equal(noisy.reply, 'Try again');
  assert.equal(noisy.needHuman, true);

  // No object at all: the text is the reply, and nothing is claimed.
  const plain = parseReplyJson('Salamat po!');
  assert.equal(plain.reply, 'Salamat po!');
  assert.equal(plain.actionTaken, '');
  assert.equal(plain.needHuman, false);
});

test('an object with an empty reply falls back to the raw text', () => {
  const parsed = parseReplyJson('{"reply":"","action_taken":"resume_session","need_human":true}');
  assert.equal(parsed.actionTaken, '');
  assert.equal(parsed.needHuman, false);
});

test('requests for a person are recognised in both languages', () => {
  assert.equal(asksForHuman('pwede po ba makausap ang admin?'), true);
  assert.equal(asksForHuman('can I talk to a real person'), true);
  assert.equal(asksForHuman('may tao po ba diyan'), true);
  // "tulong" is help, not a request for a person: a customer opening with
  // "tulong po" must reach the responder, not silence it.
  assert.equal(asksForHuman('tulong naman po'), false);
  assert.equal(asksForHuman('tulong po, wala pong internet'), false);
  assert.equal(asksForHuman('Please get staff'), true);
  assert.equal(asksForHuman('wala pong internet, paano po ito'), false);
  assert.equal(asksForHuman(''), false);
});
