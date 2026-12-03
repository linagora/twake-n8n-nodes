import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import type { IHttpRequestOptions } from 'n8n-workflow';

import { findEmail } from '../packages/n8n-nodes-twakemail/nodes/TwakeMail/jmap.ts';
import {
	emailPath,
	handleCall,
	isSignedBy,
	settingsError,
	subscribe,
	subscriptionExists,
	unsubscribe,
	type Delivery,
	type Request,
	type Settings,
	type State,
} from '../packages/n8n-nodes-twakemail/nodes/TwakeMailNodeTrigger/trigger.ts';

const secret = 'whsec_test';
const now = 1_800_000_000;
const me = '6208ad54-5683-1041-8c8f-c9e6dccfd4ac';
const webhookUrl = 'https://n8n.example/webhook/abc/webhook';
const subject = 'mailboxes/mb-inbox/email-1';
const EMAIL = { id: 'email-1', subject: 'Hello', mailboxIds: { 'mb-inbox': true } };

function header(timestamp: number, key: string, signed: Buffer) {
	const digest = createHmac('sha256', key).update(`${timestamp}.`).update(signed).digest('hex');
	return `t=${timestamp},v1=${digest}`;
}

const settings = (changes: Partial<Settings> = {}): Settings => ({
	events: ['received'],
	watch: 'anyMailbox',
	mailboxId: '',
	includeEmail: false,
	...changes,
});

/** Calls handleCall with a delivery signed with the state's secret, and records the emails read. */
async function deliver(
	delivery: Delivery,
	options: { settings?: Settings; state?: State; signature?: string; email?: null | Error } = {},
) {
	const rawBody = Buffer.from(JSON.stringify(delivery));
	const read: string[] = [];
	const outcome = await handleCall(
		options.state ?? { subscriptionId: 's1', secret, owner: me },
		options.settings ?? settings(),
		{ signature: options.signature ?? header(now, secret, rawBody), rawBody, delivery, now },
		async (emailId) => {
			read.push(emailId);
			if (options.email instanceof Error) throw options.email;
			return options.email === null ? null : EMAIL;
		},
	);
	return { outcome, read };
}

const received = (changes: Partial<Delivery> = {}): Delivery => ({
	id: 'e1',
	type: 'com.twake.mail.email.received.v1',
	subject,
	twakeactorid: me,
	data: {},
	...changes,
});

test('accepts a delivery signed with the secret less than five minutes ago', () => {
	const body = Buffer.from('{"id":"e1"}');
	assert.equal(isSignedBy(secret, header(now - 10, secret, body), body, now), true);
	assert.equal(isSignedBy(secret, header(now - 301, secret, body), body, now), false);
	assert.equal(isSignedBy(secret, header(now, 'whsec_other', body), body, now), false);
	assert.equal(isSignedBy(secret, undefined, body, now), false);
});

test('reads the mailbox and the email of a subject, and nothing else', () => {
	assert.deepEqual(emailPath(subject), { mailboxId: 'mb-inbox', emailId: 'email-1' });
	for (const bad of [
		undefined,
		42,
		'',
		'mailboxes/mb-inbox',
		'mailboxes//email-1',
		'mailboxes/mb-inbox/email-1/more',
		'calendars/mb-inbox/email-1',
	]) {
		assert.equal(emailPath(bad), null, String(bad));
	}
});

test('refuses to subscribe without an event, or without the mailbox of One Mailbox', () => {
	assert.equal(settingsError(settings()), null);
	assert.equal(settingsError(settings({ events: [] })), 'Choose at least one event');
	assert.equal(settingsError(settings({ watch: 'mailbox' })), 'Choose a mailbox');
	assert.equal(settingsError(settings({ watch: 'mailbox', mailboxId: 'mb-inbox' })), null);
});

test('subscribes the webhook URL to the chosen events and keeps the secret', async () => {
	const state: State = {};
	const calls: IHttpRequestOptions[] = [];
	const gateway: Request = async (options) => {
		calls.push(options);
		return { id: 's1', secret, owner: me };
	};
	await subscribe(state, gateway, webhookUrl, settings());
	assert.deepEqual(calls[0].body, {
		url: webhookUrl,
		types: ['com.twake.mail.email.received.v1'],
	});
	assert.deepEqual(state, { subscriptionId: 's1', secret, owner: me });
});

test('keeps a subscription for this URL and these events, and replaces any other', async () => {
	const existing = { url: webhookUrl, types: ['com.twake.mail.email.received.v1'], owner: me };
	const state: State = { subscriptionId: 's1', secret };
	assert.equal(await subscriptionExists(state, async () => existing, webhookUrl, settings()), true);
	assert.equal(state.owner, me);

	const methods: unknown[] = [];
	const moved: Request = async (options) => {
		methods.push(options.method);
		return { ...existing, url: 'https://old.example/webhook' };
	};
	assert.equal(await subscriptionExists(state, moved, webhookUrl, settings()), false);
	assert.deepEqual(methods, ['GET', 'DELETE']);
	assert.deepEqual(state, {});
});

test('forgets a subscription once deleted, and keeps it when the gateway fails', async () => {
	const state: State = { subscriptionId: 's1', secret, owner: me };
	const down: Request = async () => {
		throw new Error('HTTP 503');
	};
	assert.equal(await unsubscribe(state, down), false);
	assert.equal(state.subscriptionId, 's1');
	assert.equal(await unsubscribe(state, async () => null), true);
	assert.deepEqual(state, {});
});

test('refuses a call with a bad signature, or before the node has a secret', async () => {
	const rawBody = Buffer.from('{}');
	const forged = await deliver(received(), { signature: header(now, 'whsec_other', rawBody) });
	assert.deepEqual(forged.outcome, { action: 'refuse' });
	assert.deepEqual((await deliver(received(), { state: {} })).outcome, { action: 'refuse' });
});

test('ignores an event that is not chosen, without reading the email', async () => {
	const { outcome, read } = await deliver(received({ type: 'com.twake.mail.email.sent.v1' }), {
		settings: settings({ includeEmail: true }),
	});
	assert.deepEqual(outcome, { action: 'ignore' });
	assert.deepEqual(read, []);
});

test('starts with the event of the gateway, the mailbox and the ID of the email', async () => {
	const { outcome, read } = await deliver(received());
	assert.deepEqual(outcome, {
		action: 'start',
		json: { ...received(), mailboxId: 'mb-inbox', emailId: 'email-1' },
	});
	assert.deepEqual(read, []);
});

test('One Mailbox ignores the emails delivered to the other mailboxes', async () => {
	const inbox = settings({ watch: 'mailbox', mailboxId: 'mb-inbox' });
	assert.equal((await deliver(received(), { settings: inbox })).outcome.action, 'start');
	const elsewhere = received({ subject: 'mailboxes/mb-news/email-2' });
	assert.deepEqual((await deliver(elsewhere, { settings: inbox })).outcome, { action: 'ignore' });
	const odd = received({ subject: 'somewhere/else' });
	assert.deepEqual((await deliver(odd, { settings: inbox })).outcome, { action: 'ignore' });
});

test('Include Email reads the email, null when it is gone or its subject is no path', async () => {
	const include = settings({ includeEmail: true });
	const found = await deliver(received(), { settings: include });
	assert.deepEqual(found.read, ['email-1']);
	assert.deepEqual((found.outcome as { json: { email: unknown } }).json.email, EMAIL);

	const gone = await deliver(received(), { settings: include, email: null });
	assert.equal((gone.outcome as { json: { email: unknown } }).json.email, null);

	const odd = received({ subject: 'somewhere/else' });
	const { outcome, read } = await deliver(odd, { settings: include });
	assert.deepEqual((outcome as { json: unknown }).json, {
		...odd,
		mailboxId: null,
		emailId: null,
		email: null,
	});
	assert.deepEqual(read, []);
});

test('fails the call when the email cannot be read, so that the gateway retries', async () => {
	await assert.rejects(
		deliver(received(), { settings: settings({ includeEmail: true }), email: new Error('down') }),
		/down/,
	);
});

test('finds an email with its bodies by its ID, or null', async () => {
	const account = { accountId: 'a1', apiUrl: 'https://jmap.example/jmap', downloadUrl: '' };
	const bodies: unknown[] = [];
	const answering =
		(list: unknown[], notFound: string[]) => async (options: IHttpRequestOptions) => {
			bodies.push(options.body);
			return { methodResponses: [['Email/get', { list, notFound }, 'g']] };
		};
	assert.deepEqual(await findEmail(answering([EMAIL], []), account, 'email-1'), EMAIL);
	const [, args] = (bodies[0] as { methodCalls: [string, Record<string, unknown>][] })
		.methodCalls[0];
	assert.deepEqual(args.ids, ['email-1']);
	assert.equal(args.fetchTextBodyValues, true);
	assert.equal(args.fetchHTMLBodyValues, true);
	assert.equal(await findEmail(answering([], ['email-1']), account, 'email-1'), null);
});
