import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/app.ts';
import { cron } from '../src/approvals.ts';
import { mailConfirmations, requestSignup, sweepSignups } from '../src/confirm.ts';
import { forget, subscribe, subscribed } from '../src/contacts.ts';
import { sha256 } from '../src/util.ts';
import { fakeSes, reader, rows, testEnv } from './helpers.ts';

const ses = fakeSes();
beforeEach(() => { ses.outbox.length = 0; ses.fail.length = 0; });
const quiet = (t: { mock: { method: (o: object, m: string, f: () => void) => { mock: { calls: { arguments: unknown[] }[] } } } }) => t.mock.method(console, 'error', () => {});

const email = 'reader@example.com';
const signup = { email: 'Reader@Example.com', list: 'the-source', consent: 'the-source-2026-11', source: 'web', firstName: 'Robin', country: 'SE' };
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
const link = (n = -1) => ses.outbox.at(n)!.Content.Simple.Body.Text.Data.match(/https:\/\/news\.test\/confirm\/[0-9a-f]{32}/)![0];

async function ask(env: ReturnType<typeof testEnv>, s = signup, now = new Date()) {
  assert.deepEqual(await requestSignup(env, s, now), { ok: true });
  return mailConfirmations(env);
}

test('a sign-up is on no list until the button behind the mailed link is pressed', async () => {
  const env = testEnv();
  assert.equal(await ask(env), 1);
  assert.deepEqual(ses.outbox[0].Destination.ToAddresses, [email]);
  assert.equal(ses.outbox[0].FromEmailAddress, 'Test Org <the-source@news.test>');
  assert.equal(await subscribed(env, email, 'the-source'), false);
  assert.deepEqual(await rows(env, 'SELECT * FROM contacts'), []);

  // Mail scanners open links, so a GET changes nothing however often it comes.
  for (let i = 0; i < 2; i++) {
    const page = await handle(reader(link()), env);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Sign up for The Source\?.*<form method="post">/s);
  }
  assert.equal(await subscribed(env, email, 'the-source'), false);

  const done = await handle(reader(link(), 'POST'), env);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /You are signed up/);
  assert.deepEqual(await rows(env, 'SELECT c.email, c.first_name, c.country, s.list, s.consent, s.source FROM subscriptions s JOIN contacts c ON c.id = s.contact_id'),
    [{ email, first_name: 'Robin', country: 'SE', list: 'the-source', consent: 'the-source-2026-11', source: 'web' }]);
  assert.deepEqual(await rows(env, 'SELECT * FROM signups'), [], 'the waiting copy is gone');
  assert.equal((await handle(reader(link(), 'POST'), env)).status, 404, 'the link works once');
});

test('the consent time is when the owner confirmed, not when the form was sent', async () => {
  const env = testEnv();
  await ask(env, signup, hoursAgo(30));
  await handle(reader(link(), 'POST'), env);
  const [{ at }] = await rows<{ at: string }>(env, 'SELECT consented_at AS at FROM subscriptions');
  assert.ok(Date.now() - Date.parse(at) < 60_000);
});

test('someone else cannot put back a reader who left; the reader can, from the mail', async () => {
  for (const reason of ['unsubscribe', 'mailchimp-unsubscribed'] as const) {
    const env = testEnv();
    await subscribe(env, signup);
    await forget(env, email, 'the-source', reason);
    await ask(env);
    assert.equal(await subscribed(env, email, 'the-source'), false, reason);
    assert.deepEqual(await rows(env, 'SELECT scope, reason FROM suppressions'), [{ scope: 'the-source', reason }], 'the form alone lifts nothing');
    await handle(reader(link(), 'POST'), env);
    assert.equal(await subscribed(env, email, 'the-source'), true, reason);
  }
});

test('no mail to someone on the list, nor to an address that bounced, complained or was taken off by hand', async () => {
  const env = testEnv();
  await subscribe(env, signup);
  assert.equal(await ask(env), 0);
  for (const [scope, reason] of [['*', 'bounce'], ['*', 'complaint'], ['*', 'mailchimp-cleaned'], ['the-source', 'manual']] as const) {
    const e = testEnv();
    await forget(e, email, scope, reason);
    assert.equal(await ask(e), 0, reason);
    assert.deepEqual(await rows(e, 'SELECT * FROM signups'), [], reason);
  }
  assert.equal(ses.outbox.length, 0);
});

test('one mail a day per address and list, however often a form is sent', async () => {
  const env = testEnv();
  await ask(env, signup, hoursAgo(25));
  const old = link();
  assert.equal(await ask(env), 1, 'a day later: a new link');
  for (let i = 0; i < 5; i++) assert.equal(await ask(env, { ...signup, firstName: 'Other' }), 0);
  assert.equal((await handle(reader(old), env)).status, 404, 'the old link is replaced');
  assert.equal((await handle(reader(link()), env)).status, 200);
  assert.equal(await ask(env, { ...signup, list: 'ftw-news' }), 1, 'another list is another question');
});

test('the mail carries nothing the person at the form typed', async () => {
  const env = testEnv();
  await ask(env, { ...signup, firstName: 'Buy Now', country: 'XX', source: 'typed-source' });
  const { Subject, Body, Headers } = ses.outbox[0].Content.Simple;
  assert.doesNotMatch(JSON.stringify([Subject, Body, Headers]), /Buy Now|XX|typed-source/);
});

test('a link older than two days is dead, and the sweep deletes the address', async () => {
  const env = testEnv();
  await ask(env, signup, hoursAgo(49));
  assert.equal((await handle(reader(link()), env)).status, 404);
  assert.equal((await handle(reader(link(), 'POST'), env)).status, 404);
  assert.equal(await subscribed(env, email, 'the-source'), false);
  await ask(env, { ...signup, email: 'fresh@example.com' });
  await sweepSignups(env);
  assert.deepEqual(await rows(env, 'SELECT email FROM signups'), [{ email: 'fresh@example.com' }]);
});

test('an address that complains about the mail stays off, and is not told it is on', async () => {
  const env = testEnv();
  await ask(env);
  await forget(env, email, '*', 'complaint');
  const res = await handle(reader(link(), 'POST'), env);
  assert.equal(res.status, 404);
  assert.doesNotMatch(await res.text(), /signed up/i);
  assert.equal(await subscribed(env, email, 'the-source'), false);
});

test('only the token\'s hash is stored, and the log holds neither address nor token', async t => {
  const env = testEnv();
  const log = quiet(t);
  await ask(env);
  const token = link().split('/').at(-1)!;
  assert.deepEqual(await rows(env, 'SELECT token_hash FROM signups'), [{ token_hash: await sha256(token) }]);
  ses.fail.push({ status: 400, type: 'MessageRejectedException' });
  await ask(env, { ...signup, email: 'refused@example.com' });
  const logged = JSON.stringify(log.mock.calls.map(c => c.arguments));
  assert.match(logged, /confirmation_failed/);
  assert.doesNotMatch(logged, /refused@|reader@/);
  assert.equal((await rows(env, `SELECT 1 FROM signups WHERE email = 'refused@example.com'`)).length, 0, 'an address SES refuses is not kept');
});

test('a mail that did not go out goes with the next cron run; one SES may have taken is not repeated', async t => {
  quiet(t);
  const env = testEnv();
  ses.fail.push({ status: 429, type: 'TooManyRequestsException' });
  assert.equal(await ask(env), 0);
  await cron(env);
  assert.equal(ses.outbox.length, 1);
  assert.equal((await handle(reader(link()), env)).status, 200);

  ses.fail.push('network');
  assert.equal(await ask(env, { ...signup, email: 'unsure@example.com' }), 0);
  await cron(env);
  assert.equal(ses.outbox.length, 1);
});

test('two runs at once send one mail', async () => {
  const env = testEnv();
  await requestSignup(env, signup);
  const sent = await Promise.all([mailConfirmations(env), mailConfirmations(env)]);
  assert.equal(sent[0] + sent[1], 1);
  assert.equal(ses.outbox.length, 1);
});

test('a form answers before the mail goes out, and the same when it fails', async t => {
  quiet(t);
  const env = testEnv();
  env.CONFIG = { ...env.CONFIG, lists: { ...env.CONFIG.lists, 'the-source': { ...env.CONFIG.lists['the-source'], consent: 'c' } }, forms: { web: { lists: ['the-source'], origins: ['https://example.com'], verified: true } } };
  const post = (address: string) => new Request('https://news.test/subscribe', { method: 'POST', headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' }, body: JSON.stringify({ email: address, list: 'the-source', consent: 'c' }) });
  const pending: Promise<unknown>[] = [];
  ses.fail.push('network');
  const res = await handle(post(email), env, work => { pending.push(work); });
  assert.deepEqual([res.status, await res.json()], [200, { ok: true }]);
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  // `verified` means nothing on a form without a key: anyone can post from a browser.
  assert.equal(await subscribed(env, email, 'the-source'), false);
});
