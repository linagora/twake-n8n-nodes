import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import type { IHttpRequestOptions } from 'n8n-workflow';

import {
	contactPath,
	describeContact,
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
} from '../packages/n8n-nodes-twakecontacts/nodes/TwakeContactsNodeTrigger/trigger.ts';

const secret = 'whsec_test';
const now = 1_800_000_000;
const me = '6208ad54-5683-1041-8c8f-c9e6dccfd4ac';
const webhookUrl = 'https://n8n.example/webhook/abc/webhook';
const subject = 'addressbooks/home1/contacts/c1.vcf';

function header(timestamp: number, key: string, signed: Buffer) {
	const digest = createHmac('sha256', key).update(`${timestamp}.`).update(signed).digest('hex');
	return `t=${timestamp},v1=${digest}`;
}

const settings = (changes: Partial<Settings> = {}): Settings => ({
	events: ['created'],
	includeCollected: false,
	includeContact: false,
	...changes,
});

const JCARD = [
	'vcard',
	[
		['version', {}, 'text', '4.0'],
		['fn', {}, 'text', 'Alice Martin'],
		['n', {}, 'text', ['Martin', 'Alice', '', '', '']],
		['email', { type: 'work' }, 'text', 'alice@example.com'],
		['email', { type: 'home' }, 'text', 'mailto:alice@home.example'],
		['tel', { type: 'cell' }, 'uri', 'tel:+33600000000'],
		['org', {}, 'text', ['Linagora', 'R&D']],
	],
];

function fail(status: number, tolerated: readonly number[] = []) {
	if (tolerated.includes(status)) return null;
	throw Object.assign(new Error(`HTTP ${status}`), { httpCode: String(status) });
}

/** Calls handleCall with a delivery signed with the state's secret, and records the API calls. */
async function deliver(
	delivery: Delivery,
	options: { settings?: Settings; state?: State; signature?: string; status?: number } = {},
) {
	const rawBody = Buffer.from(JSON.stringify(delivery));
	const calls: IHttpRequestOptions[] = [];
	const outcome = await handleCall(
		options.state ?? { subscriptionId: 's1', secret, owner: me },
		options.settings ?? settings(),
		{ signature: options.signature ?? header(now, secret, rawBody), rawBody, delivery, now },
		async (request, tolerated) => {
			calls.push(request);
			return options.status ? fail(options.status, tolerated) : JCARD;
		},
	);
	return { outcome, calls };
}

const created = (changes: Partial<Delivery> = {}): Delivery => ({
	id: 'e1',
	type: 'com.twake.contacts.contact.created.v1',
	subject,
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

test('reads the address book of a contact from its subject', () => {
	assert.deepEqual(contactPath('addressbooks/home1/contacts/a b.vcf'), {
		addressBook: '/addressbooks/home1/contacts',
		bookName: 'contacts',
		url: '/dav/addressbooks/home1/contacts/a%20b.vcf',
	});
});

test('finds no contact in a subject that is not the path of one', () => {
	for (const bad of [
		undefined,
		42,
		'',
		'addressbooks/home1/contacts',
		'addressbooks/home1/contacts/c1.ics',
		'addressbooks/home1/contacts/sub/c1.vcf',
		'addressbooks/home1/../c1.vcf',
		'addressbooks//contacts/c1.vcf',
		'calendars/home1/cal1/c1.vcf',
		'/addressbooks/home1/contacts/c1.vcf',
	]) {
		assert.equal(contactPath(bad), null, String(bad));
	}
});

test('names the main fields of a contact', () => {
	assert.deepEqual(describeContact(JCARD), {
		contact: JCARD,
		fields: {
			name: 'Alice Martin',
			emails: ['alice@example.com', 'alice@home.example'],
			phones: ['+33600000000'],
			organization: 'Linagora, R&D',
		},
	});
	assert.deepEqual(describeContact(['vcard', [['version', {}, 'text', '4.0']]]).fields, {
		name: null,
		emails: [],
		phones: [],
		organization: null,
	});
});

test('refuses to subscribe without an event', () => {
	assert.equal(settingsError(settings()), null);
	assert.equal(settingsError(settings({ events: [] })), 'Choose at least one event');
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
		types: ['com.twake.contacts.contact.created.v1'],
	});
	assert.deepEqual(state, { subscriptionId: 's1', secret, owner: me });
});

test('keeps a subscription for this URL and these events, and replaces any other', async () => {
	const existing = { url: webhookUrl, types: ['com.twake.contacts.contact.created.v1'], owner: me };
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
	const down: Request = async () => fail(503);
	assert.equal(await unsubscribe(state, down), false);
	assert.equal(state.subscriptionId, 's1');
	assert.equal(await unsubscribe(state, async () => null), true);
	assert.deepEqual(state, {});
});

test('refuses a call with a bad signature, or before the node has a secret', async () => {
	const rawBody = Buffer.from('{}');
	const forged = await deliver(created(), { signature: header(now, 'whsec_other', rawBody) });
	assert.deepEqual(forged.outcome, { action: 'refuse' });
	assert.deepEqual((await deliver(created(), { state: {} })).outcome, { action: 'refuse' });
});

test('ignores an event that is not chosen, without reading it', async () => {
	const { outcome, calls } = await deliver(
		created({ type: 'com.twake.contacts.contact.deleted.v1' }),
		{ settings: settings({ includeContact: true }) },
	);
	assert.deepEqual(outcome, { action: 'ignore' });
	assert.equal(calls.length, 0);
});

test('starts with the event of the gateway and the address book of the contact', async () => {
	const { outcome, calls } = await deliver(created());
	assert.deepEqual(outcome, {
		action: 'start',
		json: { ...created(), addressBook: '/addressbooks/home1/contacts' },
	});
	assert.equal(calls.length, 0);
});

test('ignores the contacts Twake Mail collects, unless they are included', async () => {
	const collected = created({ subject: 'addressbooks/home1/collected/c2.vcf' });
	assert.deepEqual((await deliver(collected)).outcome, { action: 'ignore' });
	const included = await deliver(collected, { settings: settings({ includeCollected: true }) });
	assert.equal(included.outcome.action, 'start');
});

test('Include Contact reads the contact in jCard and names its main fields', async () => {
	const { outcome, calls } = await deliver(created(), {
		settings: settings({ includeContact: true }),
	});
	assert.equal(calls[0].url, '/dav/addressbooks/home1/contacts/c1.vcf');
	assert.deepEqual(calls[0].headers, { Accept: 'application/vcard+json' });
	assert.deepEqual((outcome as { json: unknown }).json, {
		...created(),
		addressBook: '/addressbooks/home1/contacts',
		...describeContact(JCARD),
	});
});

test('outputs a null contact when you cannot see it anymore, or when its subject is no path', async () => {
	const include = settings({ includeContact: true });
	for (const status of [403, 404]) {
		const { outcome } = await deliver(created(), { settings: include, status });
		assert.deepEqual((outcome as { json: unknown }).json, {
			...created(),
			addressBook: '/addressbooks/home1/contacts',
			contact: null,
			fields: null,
		});
	}
	const odd = created({ subject: 'somewhere/else' });
	const { outcome, calls } = await deliver(odd, { settings: include });
	assert.deepEqual((outcome as { json: unknown }).json, {
		...odd,
		addressBook: null,
		contact: null,
		fields: null,
	});
	assert.equal(calls.length, 0);
});

test('fails the call when the contacts service fails otherwise, so that the gateway retries', async () => {
	await assert.rejects(
		deliver(created(), { settings: settings({ includeContact: true }), status: 500 }),
		/HTTP 500/,
	);
});
