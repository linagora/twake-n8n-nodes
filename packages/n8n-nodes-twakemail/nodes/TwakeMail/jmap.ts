import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';

/** Sends an authenticated request to an absolute URL. */
export type Request = (options: IHttpRequestOptions) => Promise<unknown>;

export type MethodCall = [string, IDataObject, string];

export interface Account {
	accountId: string;
	apiUrl: string;
	downloadUrl: string;
}

export const MAIL = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'];
const SUBMISSION = [...MAIL, 'urn:ietf:params:jmap:submission'];

const ACCEPT = { Accept: 'application/json;jmapVersion=rfc-8621' };

// James caps the limit of Email/query at 256.
const PAGE = 256;

export const EMAIL_PROPERTIES = [
	'id',
	'threadId',
	'mailboxIds',
	'keywords',
	'from',
	'to',
	'cc',
	'subject',
	'receivedAt',
	'preview',
	'hasAttachment',
	'size',
];

const FULL_EMAIL_PROPERTIES = [
	...EMAIL_PROPERTIES,
	'textBody',
	'htmlBody',
	'bodyValues',
	'attachments',
	'messageId',
	'inReplyTo',
	'references',
	'replyTo',
	'bcc',
	'sentAt',
];

export interface SearchFilter {
	inMailbox?: string;
	from?: string;
	to?: string;
	subject?: string;
	text?: string;
	after?: string;
	before?: string;
	hasKeyword?: string;
	notKeyword?: string;
	hasAttachment?: boolean;
}

export type Attachment = {
	blobId: string;
	name?: string | null;
	type?: string;
	size?: number;
};

export async function getSession(call: Request, baseUrl: string): Promise<IDataObject> {
	return (await call({
		method: 'GET',
		url: `${baseUrl}/jmap/session`,
		headers: ACCEPT,
	})) as IDataObject;
}

/**
 * The mail account of a session. Its URLs come from the `url.prefix` setting of the server, which may
 * not be the address n8n reaches, so they keep their path on the origin of the credential's URL.
 */
export function mailAccount(session: IDataObject, baseUrl: string): Account {
	const accountId = (session.primaryAccounts as IDataObject | undefined)?.[MAIL[1]];
	if (typeof accountId !== 'string') throw new Error('The JMAP session has no mail account');
	const origin = new URL(baseUrl).origin;
	const rebase = (url: unknown) =>
		String(url ?? '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, origin);
	return { accountId, apiUrl: rebase(session.apiUrl), downloadUrl: rebase(session.downloadUrl) };
}

/** Sends method calls and returns the arguments of each response by call ID. */
export async function jmap(
	call: Request,
	account: Account,
	methodCalls: MethodCall[],
	using: string[] = MAIL,
): Promise<Record<string, IDataObject>> {
	const response = (await call({
		method: 'POST',
		url: account.apiUrl,
		headers: ACCEPT,
		body: { using, methodCalls },
	})) as { methodResponses?: MethodCall[] };
	const results: Record<string, IDataObject> = {};
	// A method error comes with HTTP 200, in place of the response.
	for (const [name, args, id] of response.methodResponses ?? []) {
		if (name === 'error') {
			const description = args.description ? `: ${String(args.description)}` : '';
			throw new Error(`JMAP error ${String(args.type)}${description}`);
		}
		// An implicit call, such as the Email/set of onSuccessUpdateEmail, reuses the ID of its method.
		results[id] ??= args;
	}
	return results;
}

const list = (result: IDataObject | undefined) => (result?.list ?? []) as IDataObject[];

/** The objects of a /get in the order of `ids`, as a /get may answer in any order. */
function inOrder(ids: string[], objects: IDataObject[]): IDataObject[] {
	const byId = new Map(objects.map((object): [unknown, IDataObject] => [object.id, object]));
	return ids.map((id) => byId.get(id)).filter((object) => object !== undefined);
}

/** The created object of a /set, or throws the SetError of `id`. */
function setResult(result: IDataObject | undefined, id: string): IDataObject {
	for (const failed of ['notCreated', 'notUpdated', 'notDestroyed']) {
		const error = (result?.[failed] as Record<string, IDataObject> | undefined)?.[id];
		if (error) {
			const description = error.description ? `: ${String(error.description)}` : '';
			throw new Error(`${String(error.type)}${description}`);
		}
	}
	return ((result?.created as Record<string, IDataObject> | undefined)?.[id] ?? {}) as IDataObject;
}

function requireFound(result: IDataObject, what: string, id: string) {
	if ((result.notFound as string[] | undefined)?.length)
		throw new Error(`No ${what} with the ID ${id}`);
}

/** The JMAP filter of the fields that are set. Several fields are ANDed. */
export function emailFilter(fields: SearchFilter): IDataObject {
	const filter: IDataObject = {};
	for (const [key, value] of Object.entries(fields)) {
		if (value === undefined || value === '') continue;
		filter[key] = key === 'after' || key === 'before' ? utcDate(String(value)) : value;
	}
	return filter;
}

/** A JMAP UTCDate. A date without an offset is in UTC. */
function utcDate(value: string): string {
	const exact = /(z|[+-]\d\d:?\d\d)$/i.test(value);
	const date = new Date(exact ? value : `${value.includes('T') ? value : `${value}T00:00:00`}Z`);
	if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
	return date.toISOString().replace(/\.\d+Z$/, 'Z');
}

/** The newest emails first, without their bodies, up to `limit`. */
export async function searchEmails(
	call: Request,
	account: Account,
	filter: IDataObject,
	limit = Infinity,
): Promise<IDataObject[]> {
	const emails: IDataObject[] = [];
	let position = 0;
	// James has no `anchor`: pages until one is short.
	while (emails.length < limit) {
		const size = Math.min(PAGE, limit - emails.length);
		const { accountId } = account;
		const results = await jmap(call, account, [
			[
				'Email/query',
				{
					accountId,
					filter,
					sort: [{ property: 'receivedAt', isAscending: false }],
					position,
					limit: size,
				},
				'q',
			],
			[
				'Email/get',
				{
					accountId,
					'#ids': { resultOf: 'q', name: 'Email/query', path: '/ids/*' },
					properties: EMAIL_PROPERTIES,
				},
				'g',
			],
		]);
		const ids = (results.q?.ids ?? []) as string[];
		emails.push(...inOrder(ids, list(results.g)));
		position += ids.length;
		if (ids.length < size) break;
	}
	return emails;
}

async function fetchEmail(call: Request, account: Account, emailId: string, args: IDataObject) {
	const { g } = await jmap(call, account, [
		['Email/get', { accountId: account.accountId, ids: [emailId], ...args }, 'g'],
	]);
	requireFound(g, 'email', emailId);
	const [email] = list(g);
	if (!email) throw new Error(`No email with the ID ${emailId}`);
	return email;
}

/** An email with its bodies. */
export async function getEmail(call: Request, account: Account, emailId: string) {
	return await fetchEmail(call, account, emailId, {
		properties: FULL_EMAIL_PROPERTIES,
		fetchTextBodyValues: true,
		fetchHTMLBodyValues: true,
	});
}

/** An email with its bodies, or null when the account has no email with this ID. */
export async function findEmail(
	call: Request,
	account: Account,
	emailId: string,
): Promise<IDataObject | null> {
	const { g } = await jmap(call, account, [
		[
			'Email/get',
			{
				accountId: account.accountId,
				ids: [emailId],
				properties: FULL_EMAIL_PROPERTIES,
				fetchTextBodyValues: true,
				fetchHTMLBodyValues: true,
			},
			'g',
		],
	]);
	return list(g)[0] ?? null;
}

/** The emails of a thread, without their bodies, oldest first as JMAP sorts them. */
export async function getThread(
	call: Request,
	account: Account,
	threadId: string,
): Promise<IDataObject[]> {
	const { accountId } = account;
	const { t, g } = await jmap(call, account, [
		['Thread/get', { accountId, ids: [threadId] }, 't'],
		[
			'Email/get',
			{
				accountId,
				'#ids': { resultOf: 't', name: 'Thread/get', path: '/list/*/emailIds' },
				properties: EMAIL_PROPERTIES,
			},
			'g',
		],
	]);
	requireFound(t, 'thread', threadId);
	return inOrder((list(t)[0]?.emailIds ?? []) as string[], list(g));
}

export async function getAttachments(call: Request, account: Account, emailId: string) {
	const email = await fetchEmail(call, account, emailId, { properties: ['id', 'attachments'] });
	return (email.attachments ?? []) as Attachment[];
}

/** The download URL of a blob, from the RFC 6570 template of the session. */
export function downloadUrl(account: Account, attachment: Attachment): string {
	const values: Record<string, string> = {
		accountId: account.accountId,
		blobId: attachment.blobId,
		type: attachment.type || 'application/octet-stream',
		name: attachment.name || 'attachment',
	};
	return account.downloadUrl.replace(/\{(\w+)\}/g, (_, key: string) =>
		encodeURIComponent(values[key] ?? ''),
	);
}

export async function listMailboxes(call: Request, account: Account): Promise<IDataObject[]> {
	const { m } = await jmap(call, account, [
		[
			'Mailbox/get',
			{ accountId: account.accountId, ids: null, properties: ['id', 'name', 'role'] },
			'm',
		],
	]);
	return list(m);
}

export type Address = { name?: string | null; email: string };

export interface Draft {
	to?: Address[];
	cc?: Address[];
	bcc?: Address[];
	subject?: string;
	body: string;
	html?: boolean;
	inReplyTo?: string[] | null;
	references?: string[] | null;
	attachments?: Attachment[];
}

/** Addresses separated by commas, each "alice@example.com" or "Alice <alice@example.com>". */
export function addresses(value = ''): Address[] {
	return value
		.split(',')
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const match = /^(.*)<([^>]+)>$/.exec(part);
			return match
				? { name: match[1].trim().replace(/^"|"$/g, '') || null, email: match[2].trim() }
				: { email: part };
		});
}

const prefixed = (prefix: string, subject: unknown) => {
	const text = String(subject ?? '');
	return new RegExp(`^${prefix}:`, 'i').test(text) ? text : `${prefix}: ${text}`;
};

const escapeHtml = (text: string) =>
	text.replace(/[&<>"]/g, (char) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[char]};`);

const sameEmail = (a: Address, b: Address) => a.email.toLowerCase() === b.email.toLowerCase();

const REPLY_PROPERTIES = ['from', 'to', 'cc', 'replyTo', 'subject', 'messageId', 'references'];

/** The draft of a reply, to the reply-to or sender address, and with `all` to the other recipients. */
export function replyDraft(
	original: IDataObject,
	me: string,
	all: boolean,
	body: string,
	html = false,
): Draft {
	const replyTo = original.replyTo as Address[] | null;
	const to = replyTo?.length ? replyTo : ((original.from ?? []) as Address[]);
	const others = [...((original.to ?? []) as Address[]), ...((original.cc ?? []) as Address[])];
	const cc = all
		? others.filter(
				(address, index) =>
					!sameEmail(address, { email: me }) &&
					!to.some((other) => sameEmail(other, address)) &&
					others.findIndex((other) => sameEmail(other, address)) === index,
			)
		: [];
	const messageId = original.messageId as string[] | null;
	return {
		to,
		cc,
		subject: prefixed('Re', original.subject),
		body,
		html,
		inReplyTo: messageId,
		references: [...((original.references ?? []) as string[]), ...(messageId ?? [])],
	};
}

const addressList = (addresses: unknown) =>
	((addresses ?? []) as Address[])
		.map((address) => (address.name ? `${address.name} <${address.email}>` : address.email))
		.join(', ');

/** The draft of a forward: the message, then the original email in HTML, with its attachments. */
export function forwardDraft(original: IDataObject, draft: Draft): Draft {
	const values = (original.bodyValues ?? {}) as Record<string, { value: string }>;
	const parts = (body: unknown) =>
		((body ?? []) as Array<{ partId: string; type: string }>).map((part) => ({
			...part,
			value: values[part.partId]?.value ?? '',
		}));
	const html = parts(original.htmlBody).filter((part) => part.type === 'text/html');
	const quoted = html.length
		? html.map((part) => part.value).join('')
		: escapeHtml(
				parts(original.textBody)
					.map((part) => part.value)
					.join('\n'),
			).replace(/\n/g, '<br>');
	const header = [
		'---------- Forwarded message ----------',
		`From: ${addressList(original.from)}`,
		`Date: ${String(original.sentAt ?? original.receivedAt ?? '')}`,
		`Subject: ${String(original.subject ?? '')}`,
		`To: ${addressList(original.to)}`,
		...(original.cc && (original.cc as Address[]).length
			? [`Cc: ${addressList(original.cc)}`]
			: []),
	]
		.map(escapeHtml)
		.join('<br>');
	const message = draft.html ? draft.body : escapeHtml(draft.body).replace(/\n/g, '<br>');
	return {
		...draft,
		subject: prefixed('Fwd', original.subject),
		body: `<div>${message}</div><br><div>${header}<br><br>${quoted}</div>`,
		html: true,
		attachments: (original.attachments ?? []) as Attachment[],
	};
}

/** The identity, the Drafts and Sent mailboxes, and the email `emailId` if given. */
export async function composeContext(call: Request, account: Account, emailId?: string) {
	const { accountId } = account;
	const methodCalls: MethodCall[] = [
		['Identity/get', { accountId, ids: null }, 'i'],
		['Mailbox/get', { accountId, ids: null, properties: ['id', 'role'] }, 'm'],
	];
	if (emailId) {
		methodCalls.push([
			'Email/get',
			{
				accountId,
				ids: [emailId],
				properties: [
					...REPLY_PROPERTIES,
					'sentAt',
					'receivedAt',
					'textBody',
					'htmlBody',
					'bodyValues',
					'attachments',
				],
				fetchTextBodyValues: true,
				fetchHTMLBodyValues: true,
			},
			'e',
		]);
	}
	const { i, m, e } = await jmap(call, account, methodCalls, SUBMISSION);
	const [identity] = list(i);
	if (!identity) throw new Error('The account has no identity to send from');
	const role = (name: string) => list(m).find((mailbox) => mailbox.role === name)?.id as string;
	if (!role('drafts')) throw new Error('The account has no Drafts mailbox');
	let original: IDataObject | undefined;
	if (emailId) {
		requireFound(e, 'email', emailId);
		original = list(e)[0];
		if (!original) throw new Error(`No email with the ID ${emailId}`);
	}
	return { identity, drafts: role('drafts'), sent: role('sent'), original };
}

/** Saves a draft in Drafts, and with `send` submits it and moves it to Sent. */
export async function createEmail(
	call: Request,
	account: Account,
	context: { identity: IDataObject; drafts: string; sent?: string },
	draft: Draft,
	send: boolean,
): Promise<IDataObject> {
	const { accountId } = account;
	const { identity, drafts, sent } = context;
	const email: IDataObject = {
		mailboxIds: { [drafts]: true },
		keywords: { $draft: true, $seen: true },
		from: [{ name: identity.name || null, email: identity.email }],
		subject: draft.subject ?? '',
		bodyValues: { body: { value: draft.body } },
		[draft.html ? 'htmlBody' : 'textBody']: [
			{ partId: 'body', type: draft.html ? 'text/html' : 'text/plain' },
		],
	};
	for (const key of ['to', 'cc', 'bcc', 'inReplyTo', 'references'] as const) {
		const value = draft[key];
		if (value?.length) email[key] = value;
	}
	if (draft.attachments?.length) {
		email.attachments = draft.attachments.map(({ blobId, name, type }) => ({
			blobId,
			name,
			type,
			disposition: 'attachment',
		}));
	}
	const methodCalls: MethodCall[] = [['Email/set', { accountId, create: { draft: email } }, 's']];
	if (send) {
		methodCalls.push([
			'EmailSubmission/set',
			{
				accountId,
				create: { send: { identityId: identity.id, emailId: '#draft' } },
				onSuccessUpdateEmail: {
					'#send': {
						[`mailboxIds/${drafts}`]: null,
						...(sent ? { [`mailboxIds/${sent}`]: true } : {}),
						'keywords/$draft': null,
					},
				},
			},
			'u',
		]);
	}
	const { s, u } = await jmap(call, account, methodCalls, SUBMISSION);
	const created = setResult(s, 'draft');
	if (!send) return created;
	return { ...created, submissionId: setResult(u, 'send').id };
}

/** Applies a JMAP patch to an email, and returns the email as it is now. */
export async function updateEmail(
	call: Request,
	account: Account,
	emailId: string,
	patch: IDataObject,
): Promise<IDataObject> {
	const { accountId } = account;
	const { s, g } = await jmap(call, account, [
		['Email/set', { accountId, update: { [emailId]: patch } }, 's'],
		['Email/get', { accountId, ids: [emailId], properties: EMAIL_PROPERTIES }, 'g'],
	]);
	setResult(s, emailId);
	return list(g)[0] ?? { id: emailId };
}

/** Moves an email to Trash. Nodes never delete for good (D16). */
export async function deleteEmail(
	call: Request,
	account: Account,
	emailId: string,
): Promise<IDataObject> {
	const trash = (await listMailboxes(call, account)).find((mailbox) => mailbox.role === 'trash');
	if (!trash) throw new Error('The account has no Trash mailbox');
	return await updateEmail(call, account, emailId, { mailboxIds: { [String(trash.id)]: true } });
}

const LABELS = [...MAIL, 'com:linagora:params:jmap:labels'];

export async function listLabels(call: Request, account: Account): Promise<IDataObject[]> {
	const { l } = await jmap(
		call,
		account,
		[['Label/get', { accountId: account.accountId, ids: null }, 'l']],
		LABELS,
	);
	return list(l);
}

export async function createLabel(
	call: Request,
	account: Account,
	label: IDataObject,
): Promise<IDataObject> {
	const { s } = await jmap(
		call,
		account,
		[['Label/set', { accountId: account.accountId, create: { label } }, 's']],
		LABELS,
	);
	return { ...label, ...setResult(s, 'label') };
}

/** Sets the keyword of a label on an email. */
export async function applyLabel(
	call: Request,
	account: Account,
	emailId: string,
	labelId: string,
): Promise<IDataObject> {
	const { l } = await jmap(
		call,
		account,
		[['Label/get', { accountId: account.accountId, ids: [labelId] }, 'l']],
		LABELS,
	);
	requireFound(l, 'label', labelId);
	const [label] = list(l);
	if (!label) throw new Error(`No label with the ID ${labelId}`);
	return await updateEmail(call, account, emailId, { [`keywords/${String(label.keyword)}`]: true });
}

const CALENDAR_EVENT = [MAIL[0], 'com:linagora:params:calendar:event'];

export type Answer = 'accept' | 'reject' | 'maybe';

const FAILED: Record<Answer, string> = {
	accept: 'notAccepted',
	reject: 'notRejected',
	maybe: 'notMaybe',
};

/** The blobs of the invitations of an email: its .ics files, else its text/calendar ones, as Twake Mail does. */
export function invitationBlobIds(attachments: Attachment[]): string[] {
	const of = (subtype: string) =>
		attachments
			.filter((attachment) => attachment.type?.toLowerCase().endsWith(`/${subtype}`))
			.map((attachment) => attachment.blobId);
	const ics = of('ics');
	return ics.length ? ics : of('calendar');
}

/** Answers the invitation of an email. The server records the answer and emails the organizer. */
export async function answerInvitation(
	call: Request,
	account: Account,
	emailId: string,
	answer: Answer,
	language?: string,
): Promise<IDataObject> {
	const blobIds = invitationBlobIds(await getAttachments(call, account, emailId));
	if (!blobIds.length) throw new Error(`The email ${emailId} has no invitation`);
	const { r } = await jmap(
		call,
		account,
		[
			[
				`CalendarEvent/${answer}`,
				{ accountId: account.accountId, blobIds, ...(language ? { language } : {}) },
				'r',
			],
		],
		CALENDAR_EVENT,
	);
	const failures = Object.values((r[FAILED[answer]] ?? {}) as Record<string, IDataObject>);
	if (failures.length) {
		const [error] = failures;
		const description = error.description ? `: ${String(error.description)}` : '';
		throw new Error(`${String(error.type)}${description}`);
	}
	if ((r.notFound as string[] | null)?.length) throw new Error('The invitation was not found');
	return r;
}

const TEAM_MAILBOXES = [...MAIL, 'com:linagora:params:jmap:team:mailboxes'];

/** The team mailboxes of the user, with their members and roles. */
export async function listTeamMailboxes(call: Request, account: Account): Promise<IDataObject[]> {
	const { t } = await jmap(
		call,
		account,
		[['TeamMailboxMember/get', { accountId: account.accountId, ids: null }, 't']],
		TEAM_MAILBOXES,
	);
	return list(t);
}

/** Adds a member to a team mailbox or changes their role, or with a null role removes them. */
export async function setTeamMailboxMember(
	call: Request,
	account: Account,
	teamMailbox: string,
	user: string,
	role: 'member' | 'manager' | null,
): Promise<IDataObject> {
	const { accountId } = account;
	const { s, t } = await jmap(
		call,
		account,
		[
			[
				'TeamMailboxMember/set',
				{ accountId, update: { [teamMailbox]: { [`members/${user}`]: role && { role } } } },
				's',
			],
			['TeamMailboxMember/get', { accountId, ids: [teamMailbox] }, 't'],
		],
		TEAM_MAILBOXES,
	);
	setResult(s, teamMailbox);
	return list(t)[0] ?? { id: teamMailbox };
}

/** Removes the access of the user to a team mailbox. */
export async function revokeTeamMailboxAccess(
	call: Request,
	account: Account,
	teamMailbox: string,
): Promise<IDataObject> {
	const { r } = await jmap(
		call,
		account,
		[['TeamMailbox/revokeAccess', { accountId: account.accountId, ids: [teamMailbox] }, 'r']],
		TEAM_MAILBOXES,
	);
	// The server answers a map of SetErrors, not the array of its documentation.
	const error = (r.notRevoked as Record<string, IDataObject> | null | undefined)?.[teamMailbox];
	if (error) {
		const description = error.description ? `: ${String(error.description)}` : '';
		throw new Error(`${String(error.type)}${description}`);
	}
	return r;
}
