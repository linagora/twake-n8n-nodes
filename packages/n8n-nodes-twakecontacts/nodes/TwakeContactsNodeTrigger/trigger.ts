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

export const typeOf = (event: string) => `com.twake.contacts.contact.${event}.v1`;

/** The address book Twake Mail fills with the recipients of your emails. */
export const COLLECTED = 'collected';

/** The parameters of the node, read once per call. */
export interface Settings {
	events: string[];
	includeCollected: boolean;
	includeContact: boolean;
}

/** The subscription, kept in the node's static data. */
export interface State {
	subscriptionId?: string;
	secret?: string;
	/** Your uuid. */
	owner?: string;
}

/**
 * A call to the gateway or to the contacts service, its URL relative to the credential's. It answers
 * null when the call fails with one of the `tolerated` statuses, and throws on any other failure.
 */
export type Request = (
	options: IHttpRequestOptions,
	tolerated?: readonly number[],
) => Promise<unknown>;

/** Why the node cannot subscribe with these settings, or null. */
export function settingsError(settings: Settings): string | null {
	return settings.events.length === 0 ? 'Choose at least one event' : null;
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
	/** The DAV path of the contact, as the contacts service wrote it. */
	subject?: string;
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

/** Where the `subject` of a delivery says the contact is. */
export interface ContactPath {
	/** The DAV path of its address book. */
	addressBook: string;
	/** The name of its address book in your address book home, such as `contacts`. */
	bookName: string;
	/** Its URL at the contacts service. */
	url: string;
}

const isName = (segment: string) => segment !== '' && segment !== '.' && segment !== '..';

/**
 * Reads `addressbooks/<home>/<address book>/<contact>.vcf`. The subject comes from outside n8n and
 * ends up in a URL: anything else, or a path that climbs out of its address book, is no contact.
 */
export function contactPath(subject: unknown): ContactPath | null {
	if (typeof subject !== 'string') return null;
	const [root, home = '', book = '', file = '', ...rest] = subject.split('/');
	if (root !== 'addressbooks' || rest.length > 0) return null;
	if (![home, book, file].every(isName) || !file.endsWith('.vcf')) return null;
	const path = `/addressbooks/${encodeURIComponent(home)}/${encodeURIComponent(book)}`;
	return {
		addressBook: `/addressbooks/${home}/${book}`,
		bookName: book,
		url: `/dav${path}/${encodeURIComponent(file)}`,
	};
}

type Property = [string, IDataObject, string, ...unknown[]];

const texts = (value: unknown) =>
	(Array.isArray(value) ? value : [value]).filter(
		(part): part is string => typeof part === 'string' && part !== '',
	);

/**
 * A contact read from the contacts service: the jCard in `contact`, and in `fields` its `name`, its
 * `emails`, its `phones` and its `organization`.
 */
export function describeContact(jcard: unknown): IDataObject {
	const props = ((jcard as [string, Property[]])[1] ?? []).filter(Array.isArray);
	const values = (name: string) =>
		props.filter((prop) => prop[0] === name).flatMap((prop) => texts(prop[3]));
	const organization = props.find((prop) => prop[0] === 'org');
	return {
		contact: jcard as IDataObject,
		fields: {
			name: values('fn')[0] ?? null,
			emails: values('email').map((email) => email.replace(/^mailto:/i, '')),
			phones: values('tel').map((phone) => phone.replace(/^tel:/i, '')),
			organization: organization ? texts(organization[3]).join(', ') : null,
		},
	};
}

export async function handleCall(
	state: State,
	settings: Settings,
	call: Call,
	api: Request,
): Promise<Outcome> {
	const { secret } = state;
	if (typeof secret !== 'string' || !isSignedBy(secret, call.signature, call.rawBody, call.now)) {
		return { action: 'refuse' };
	}
	const { delivery } = call;
	if (!settings.events.some((chosen) => typeOf(chosen) === delivery.type)) {
		return { action: 'ignore' };
	}
	const path = contactPath(delivery.subject);
	if (!settings.includeCollected && path?.bookName === COLLECTED) return { action: 'ignore' };
	const json: IDataObject = { ...delivery, addressBook: path?.addressBook ?? null };
	if (settings.includeContact) {
		const jcard = path
			? await api(
					{ method: 'GET', url: path.url, headers: { Accept: 'application/vcard+json' } },
					[403, 404],
				)
			: null;
		Object.assign(
			json,
			Array.isArray(jcard) ? describeContact(jcard) : { contact: null, fields: null },
		);
	}
	return { action: 'start', json };
}
