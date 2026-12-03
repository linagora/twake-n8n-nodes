import { createHmac, timingSafeEqual } from 'node:crypto';

import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';

// What the trigger decides, apart from n8n, so that tests can call it with plain functions.

/** The gateway signs a delivery at most this long before the call reaches n8n. */
export const MAX_AGE_SECONDS = 300;

/**
 * Checks the `Twake-Signature: t=<timestamp>,v1=<hex>` header of a delivery of the Twake webhook
 * gateway: an HMAC-SHA256 of `<timestamp>.<body>` with the subscription's secret, signed less than
 * five minutes ago. `now` is in seconds.
 */
export function isSignedBy(
	secret: string,
	header: string | undefined,
	body: Buffer,
	now: number,
): boolean {
	const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
	if (!match) return false;
	const [, timestamp = '', given = ''] = match;
	if (Math.abs(now - Number(timestamp)) > MAX_AGE_SECONDS) return false;
	const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
	return timingSafeEqual(expected, Buffer.from(given, 'hex'));
}

export const typeOf = (event: string) => `com.twake.calendar.event.${event}.v1`;

export type CreatedBy = 'anyone' | 'me' | 'others';

export type Watch = 'anyCalendar' | 'calendar';

/** The parameters of the node, read once per call. */
export interface Settings {
	events: string[];
	createdBy: CreatedBy;
	watch: Watch;
	/** The DAV path of the calendar of One Calendar, such as `/calendars/<home>/<calendar>`. */
	calendar: string;
	includeEvent: boolean;
}

/** The subscription, kept in the node's static data. */
export interface State {
	subscriptionId?: string;
	secret?: string;
	/** Your uuid, for the Created By choices. */
	owner?: string;
}

/**
 * A call to the gateway or to the calendar service, its URL relative to the credential's. It answers
 * null when the call fails with one of the `tolerated` statuses, and throws on any other failure.
 */
export type Request = (
	options: IHttpRequestOptions,
	tolerated?: readonly number[],
) => Promise<unknown>;

/** Why the node cannot subscribe with these settings, or null. */
export function settingsError(settings: Settings): string | null {
	if (settings.events.length === 0) return 'Choose at least one event';
	if (settings.watch === 'calendar' && settings.calendar === '') return 'Choose a calendar';
	return null;
}

const subscriptionUrl = (id: string) => `/subscriptions/${encodeURIComponent(id)}`;

function forget(state: State) {
	delete state.subscriptionId;
	delete state.secret;
	delete state.owner;
}

const sameTypes = (given: unknown, wanted: string[]) =>
	Array.isArray(given) &&
	given.length === wanted.length &&
	wanted.every((type) => given.includes(type));

/**
 * Whether the subscription in `state` still exists at the gateway, for this webhook URL and these
 * events. A subscription for another URL, such as after n8n moved, or for other events, is deleted so
 * that n8n subscribes again; one the gateway does not know anymore is forgotten.
 */
export async function subscriptionExists(
	state: State,
	gateway: Request,
	webhookUrl: string,
	settings: Settings,
): Promise<boolean> {
	if (typeof state.subscriptionId !== 'string') return false;
	const url = subscriptionUrl(state.subscriptionId);
	const existing = (await gateway({ method: 'GET', url }, [404])) as IDataObject | null;
	if (
		existing !== null &&
		existing.url === webhookUrl &&
		sameTypes(existing.types, settings.events.map(typeOf))
	) {
		state.owner = existing.owner as string;
		return true;
	}
	if (existing !== null) await gateway({ method: 'DELETE', url }, [404]);
	forget(state);
	return false;
}

export async function subscribe(
	state: State,
	gateway: Request,
	webhookUrl: string,
	settings: Settings,
): Promise<void> {
	const created = (await gateway({
		method: 'POST',
		url: '/subscriptions',
		body: { url: webhookUrl, types: settings.events.map(typeOf) },
	})) as IDataObject | null;
	state.subscriptionId = created?.id as string;
	state.secret = created?.secret as string;
	state.owner = created?.owner as string;
}

/** Deletes the subscription. False when the gateway could not, so that n8n tries again. */
export async function unsubscribe(state: State, gateway: Request): Promise<boolean> {
	if (typeof state.subscriptionId === 'string') {
		try {
			await gateway({ method: 'DELETE', url: subscriptionUrl(state.subscriptionId) }, [404]);
		} catch {
			return false;
		}
	}
	forget(state);
	return true;
}

export interface Delivery extends IDataObject {
	type?: string;
	/** The DAV path of the event, as the calendar service wrote it. */
	subject?: string;
	/** The uuid of who created the event, when the gateway knows them. */
	twakeactorid?: string;
}

/** A call of the gateway to the webhook. `now` is in seconds. */
export interface Call {
	signature: string | undefined;
	rawBody: Buffer;
	delivery: Delivery;
	now: number;
}

/**
 * What n8n does with a call: refuse it with a 401, or answer 200 and start the workflow or not. An
 * event filtered out is answered 200 all the same, so that the gateway does not deliver it again.
 */
export type Outcome =
	| { action: 'refuse' }
	| { action: 'ignore' }
	| { action: 'start'; json: IDataObject };

/** Where the `subject` of a delivery says the event is. */
export interface EventPath {
	/** The DAV path of its calendar, as the Calendar parameter gives it. */
	calendar: string;
	/** The `uid` the Twake Calendar node finds the event by. */
	uid: string;
	/** Its URL at the calendar service. */
	url: string;
}

const isName = (segment: string) => segment !== '' && segment !== '.' && segment !== '..';

/**
 * Reads `calendars/<home>/<calendar>/<uid>.ics`. The subject comes from outside n8n and ends up in a
 * URL: anything else, or a path that climbs out of its calendar, is no event.
 */
export function eventPath(subject: unknown): EventPath | null {
	if (typeof subject !== 'string') return null;
	const [root, home = '', calendar = '', file = '', ...rest] = subject.split('/');
	if (root !== 'calendars' || rest.length > 0) return null;
	if (![home, calendar, file].every(isName) || !file.endsWith('.ics')) return null;
	const path = `/calendars/${encodeURIComponent(home)}/${encodeURIComponent(calendar)}`;
	return {
		calendar: `/calendars/${home}/${calendar}`,
		uid: file.slice(0, -'.ics'.length),
		url: `/dav${path}/${encodeURIComponent(file)}`,
	};
}

/**
 * Whether the event is in the calendar of One Calendar: its DAV path, as the list gives it, or the ID
 * of one of your calendars, as an expression may.
 */
export function isWatched(path: EventPath | null, calendar: string): boolean {
	if (path === null) return false;
	const wanted = calendar.trim().replace(/\.json$/, '');
	return wanted.startsWith('/calendars/')
		? path.calendar === wanted
		: path.calendar.split('/')[3] === wanted;
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Whether who created the event passes the Created By choice. `me` is your uuid. The gateway only
 * names the people it knows: an event without `actorId` was created by someone else.
 */
export function isWantedCreator(
	choice: CreatedBy,
	actorId: string | undefined,
	me: string | undefined,
): boolean {
	if (choice === 'anyone') return true;
	const mine = actorId !== undefined && me !== undefined && sameId(actorId, me);
	return choice === 'me' ? mine : !mine;
}

/** What Include Event adds to the item, from the event in jCal. */
export type Describe = (jcal: unknown) => IDataObject;

export async function handleCall(
	state: State,
	settings: Settings,
	call: Call,
	api: Request,
	describe: Describe,
): Promise<Outcome> {
	const { secret, owner: me } = state;
	if (typeof secret !== 'string' || !isSignedBy(secret, call.signature, call.rawBody, call.now)) {
		return { action: 'refuse' };
	}
	const { delivery } = call;
	if (!settings.events.some((chosen) => typeOf(chosen) === delivery.type)) {
		return { action: 'ignore' };
	}
	if (!isWantedCreator(settings.createdBy, delivery.twakeactorid, me)) return { action: 'ignore' };
	const path = eventPath(delivery.subject);
	if (settings.watch === 'calendar' && !isWatched(path, settings.calendar)) {
		return { action: 'ignore' };
	}
	const json: IDataObject = {
		...delivery,
		calendar: path?.calendar ?? null,
		uid: path?.uid ?? null,
	};
	if (settings.includeEvent) {
		const jcal = path
			? await api(
					{ method: 'GET', url: path.url, headers: { Accept: 'application/calendar+json' } },
					[403, 404],
				)
			: null;
		Object.assign(json, Array.isArray(jcal) ? describe(jcal) : { event: null, fields: null });
	}
	return { action: 'start', json };
}
