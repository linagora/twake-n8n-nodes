import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import type { IHttpRequestOptions } from 'n8n-workflow';

import { describeEvent } from '../packages/n8n-nodes-twakecalendar/nodes/TwakeCalendar/events.ts';
import {
	eventPath,
	handleCall,
	isSignedBy,
	isWantedCreator,
	isWatched,
	settingsError,
	subscribe,
	subscriptionExists,
	unsubscribe,
	type Delivery,
	type Request,
	type Settings,
	type State,
} from '../packages/n8n-nodes-twakecalendar/nodes/TwakeCalendarNodeTrigger/trigger.ts';

const secret = 'whsec_test';
const now = 1_800_000_000;
const me = '6208ad54-5683-1041-8c8f-c9e6dccfd4ac';
const other = '7a1e0c3b-0000-4000-8000-000000000002';
const webhookUrl = 'https://n8n.example/webhook/abc/webhook';
const subject = 'calendars/home1/cal1/ev1.ics';

function header(timestamp: number, key: string, signed: Buffer) {
	const digest = createHmac('sha256', key).update(`${timestamp}.`).update(signed).digest('hex');
	return `t=${timestamp},v1=${digest}`;
}

const settings = (changes: Partial<Settings> = {}): Settings => ({
	events: ['created'],
	createdBy: 'anyone',
	watch: 'anyCalendar',
	calendar: '',
	includeEvent: false,
	...changes,
});

const JCAL = [
	'vcalendar',
	[['version', {}, 'text', '2.0']],
	[
		[
			'vevent',
			[
				['uid', {}, 'text', 'ev1'],
				['summary', {}, 'text', 'Review'],
				['dtstart', { tzid: 'Europe/Paris' }, 'date-time', '2026-12-10T10:00:00Z'],
				['dtend', { tzid: 'Europe/Paris' }, 'date-time', '2026-12-10T11:00:00Z'],
				['location', {}, 'text', 'Room 2'],
				['organizer', {}, 'cal-address', 'mailto:Alice@Example.com'],
				['attendee', { cutype: 'INDIVIDUAL' }, 'cal-address', 'mailto:bob@example.com'],
				['attendee', { cutype: 'ROOM' }, 'cal-address', 'mailto:room2@example.com'],
			],
			[],
		],
	],
];

const describe = (jcal: unknown) => describeEvent(jcal, 'UTC');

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
			return options.status ? fail(options.status, tolerated) : JCAL;
		},
		describe,
	);
	return { outcome, calls };
}

const created = (changes: Partial<Delivery> = {}): Delivery => ({
	id: 'e1',
	type: 'com.twake.calendar.event.created.v1',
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

test('reads the calendar and the uid of an event from its subject', () => {
	assert.deepEqual(eventPath('calendars/home1/cal1/abc@google.com.ics'), {
		calendar: '/calendars/home1/cal1',
		uid: 'abc@google.com',
		url: '/dav/calendars/home1/cal1/abc%40google.com.ics',
	});
});

test('finds no event in a subject that is not the path of one', () => {
	for (const bad of [
		undefined,
		42,
		'',
		'calendars/home1/cal1',
		'calendars/home1/cal1/ev1.vcf',
		'calendars/home1/cal1/sub/ev1.ics',
		'calendars/home1/../ev1.ics',
		'calendars//cal1/ev1.ics',
		'addressbooks/home1/contacts/c1.ics',
		'/calendars/home1/cal1/ev1.ics',
	]) {
		assert.equal(eventPath(bad), null, String(bad));
	}
});

test('Created By tells your events from those of the others', () => {
	assert.equal(isWantedCreator('anyone', undefined, me), true);
	assert.equal(isWantedCreator('me', me.toUpperCase(), me), true);
	assert.equal(isWantedCreator('me', other, me), false);
	assert.equal(isWantedCreator('others', other, me), true);
	assert.equal(isWantedCreator('others', me, me), false);
});

test('an event whose creator the gateway does not name is from someone else', () => {
	assert.equal(isWantedCreator('me', undefined, me), false);
	assert.equal(isWantedCreator('others', undefined, me), true);
});

test('One Calendar takes the path of the list or the ID of one of your calendars', () => {
	const path = eventPath(subject);
	assert.equal(isWatched(path, '/calendars/home1/cal1'), true);
	assert.equal(isWatched(path, '/calendars/home1/cal1.json'), true);
	assert.equal(isWatched(path, 'cal1'), true);
	assert.equal(isWatched(path, '/calendars/home1/cal2'), false);
	assert.equal(isWatched(path, 'cal2'), false);
	assert.equal(isWatched(null, 'cal1'), false);
});

test('refuses to subscribe without an event, or without the calendar of One Calendar', () => {
	assert.equal(settingsError(settings()), null);
	assert.equal(settingsError(settings({ events: [] })), 'Choose at least one event');
	assert.equal(settingsError(settings({ watch: 'calendar' })), 'Choose a calendar');
	assert.equal(settingsError(settings({ watch: 'calendar', calendar: 'cal1' })), null);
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
		types: ['com.twake.calendar.event.created.v1'],
	});
	assert.deepEqual(state, { subscriptionId: 's1', secret, owner: me });
});

test('keeps a subscription for this URL and these events, and replaces any other', async () => {
	const existing = { url: webhookUrl, types: ['com.twake.calendar.event.created.v1'], owner: me };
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
		created({ type: 'com.twake.calendar.event.deleted.v1' }),
		{ settings: settings({ includeEvent: true }) },
	);
	assert.deepEqual(outcome, { action: 'ignore' });
	assert.equal(calls.length, 0);
});

test('starts with the event of the gateway, its calendar and its uid', async () => {
	const { outcome, calls } = await deliver(created());
	assert.deepEqual(outcome, {
		action: 'start',
		json: { ...created(), calendar: '/calendars/home1/cal1', uid: 'ev1' },
	});
	assert.equal(calls.length, 0);
});

test('Created By and One Calendar filter the events', async () => {
	const mine = settings({ createdBy: 'me' });
	assert.equal((await deliver(created(), { settings: mine })).outcome.action, 'start');
	const theirs = created({ twakeactorid: other });
	assert.deepEqual((await deliver(theirs, { settings: mine })).outcome, { action: 'ignore' });

	const elsewhere = settings({ watch: 'calendar', calendar: '/calendars/home1/cal2' });
	assert.deepEqual((await deliver(created(), { settings: elsewhere })).outcome, {
		action: 'ignore',
	});
	const here = settings({ watch: 'calendar', calendar: '/calendars/home1/cal1' });
	assert.equal((await deliver(created(), { settings: here })).outcome.action, 'start');
});

test('Include Event reads the event in jCal and names its main fields', async () => {
	const { outcome, calls } = await deliver(created(), {
		settings: settings({ includeEvent: true }),
	});
	assert.equal(calls[0].url, '/dav/calendars/home1/cal1/ev1.ics');
	assert.deepEqual(calls[0].headers, { Accept: 'application/calendar+json' });
	assert.equal(outcome.action, 'start');
	const { json } = outcome as { json: { event: unknown; fields: unknown } };
	assert.deepEqual(json.fields, {
		title: 'Review',
		start: '2026-12-10T09:00:00.000Z',
		end: '2026-12-10T10:00:00.000Z',
		allDay: false,
		description: null,
		location: 'Room 2',
		organizer: 'alice@example.com',
		attendees: ['bob@example.com'],
		rooms: ['room2@example.com'],
	});
	// The time of a zoned date is local: its misleading "Z" is dropped, as Create outputs it.
	const [, , [[, props]]] = json.event as [string, unknown, [[string, unknown[][]]]];
	assert.deepEqual(props[2], [
		'dtstart',
		{ tzid: 'Europe/Paris' },
		'date-time',
		'2026-12-10T10:00:00',
	]);
});

test('outputs a null event when you cannot see it anymore, or when its subject is no path', async () => {
	const include = settings({ includeEvent: true });
	for (const status of [403, 404]) {
		const { outcome } = await deliver(created(), { settings: include, status });
		assert.deepEqual((outcome as { json: unknown }).json, {
			...created(),
			calendar: '/calendars/home1/cal1',
			uid: 'ev1',
			event: null,
			fields: null,
		});
	}
	const odd = created({ subject: 'somewhere/else' });
	const { outcome, calls } = await deliver(odd, { settings: include });
	assert.deepEqual((outcome as { json: unknown }).json, {
		...odd,
		calendar: null,
		uid: null,
		event: null,
		fields: null,
	});
	assert.equal(calls.length, 0);
});

test('fails the call when the calendar service fails otherwise, so that the gateway retries', async () => {
	await assert.rejects(
		deliver(created(), { settings: settings({ includeEvent: true }), status: 500 }),
		/HTTP 500/,
	);
});
