import type { ICredentialDataDecryptedObject, IDataObject, IHttpRequestHelper } from 'n8n-workflow';

interface SsoTokenData extends IDataObject {
	refresh_token?: string;
	id_token?: string;
}

// One Matrix device per user for n8n: a new login replaces the token of that device instead of
// adding a device. Two n8n processes or credentials of one user therefore replace each other's token,
// and each recovers on its next 401 with one more login.
const DEVICE_ID = 'N8N';

// Matrix tokens don't expire, this bounds how long one is used after the SSO login is revoked.
const CACHE_DURATION_MS = 60 * 60 * 1000;

// Finding the homeserver and logging in both need a fresh id_token: one refresh serves both.
const ID_TOKEN_DURATION_MS = 5 * 60 * 1000;

// A homeserver not found is not looked for again on every run for a while.
const FAILURE_DURATION_MS = 60 * 1000;

// Per-process caches keyed by refresh token, so each queue worker logs in on its own.
const cache = new Map<string, { accessToken: string; expiresAt: number }>();
const idTokens = new Map<string, { idToken: string; expiresAt: number }>();
const homeservers = new Map<string, { found?: Homeserver; failure?: Error; expiresAt: number }>();

/** The homeserver of the person, and whether it is the one of their organization. */
export interface Homeserver {
	url: string;
	/** Null when the URL is filled in the credential. */
	organization: boolean | null;
}

// Synapse serves the homeserver of a Twake domain at matrix.<domain>.
const DOMAIN =
	/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

// A credential has no node to build a NodeApiError with.
function refusal(message: string, cause: unknown): Error {
	return new Error(message, { cause });
}

export function clearMatrixTokenCache(): void {
	cache.clear();
	idTokens.clear();
	homeservers.clear();
}

/** The person's instance, and a stack token for it, from the token exchange of this id_token. */
export type StackAccess = (
	helper: IHttpRequestHelper,
	credentials: ICredentialDataDecryptedObject,
	idToken: string,
) => Promise<{ instanceUrl: string; token: string }>;

function refreshTokenOf(credentials: ICredentialDataDecryptedObject): string {
	const refreshToken = (credentials.oauthTokenData as SsoTokenData | undefined)?.refresh_token;
	if (!refreshToken) {
		throw new Error('This credential has no refresh token, connect it again');
	}
	return refreshToken;
}

/** An id_token refreshed at the SSO a few minutes ago at most, as Synapse refuses an expired one. */
async function freshIdToken(
	helper: IHttpRequestHelper,
	credentials: ICredentialDataDecryptedObject,
	refreshToken: string,
): Promise<string> {
	const cached = idTokens.get(refreshToken);
	if (cached && cached.expiresAt > Date.now()) {
		return cached.idToken;
	}

	let refreshed: { id_token?: string };
	try {
		refreshed = (await helper.helpers.httpRequest({
			method: 'POST',
			url: credentials.accessTokenUrl as string,
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'refresh_token',
				refresh_token: refreshToken,
				client_id: credentials.clientId as string,
				client_secret: credentials.clientSecret as string,
			}).toString(),
			json: true,
		})) as { id_token?: string };
	} catch (error: unknown) {
		throw refusal(
			'The SSO refused to refresh this credential, it may be revoked. Connect it again',
			error,
		);
	}
	if (!refreshed.id_token) {
		throw new Error('The SSO did not return an id_token when refreshing this credential');
	}

	idTokens.set(refreshToken, {
		idToken: refreshed.id_token,
		expiresAt: Date.now() + ID_TOKEN_DURATION_MS,
	});
	return refreshed.id_token;
}

const parentOf = (host: string): string => host.split('.').slice(1).join('.');

/**
 * The domain of the homeserver of the person: the domain of their organization, which their
 * instance knows, or else, for a person with no organization, the Twake domain of the SSO when
 * their instance is under it.
 */
async function homeserverDomainOf(
	helper: IHttpRequestHelper,
	credentials: ICredentialDataDecryptedObject,
	stackAccess: StackAccess,
	idToken: string,
): Promise<{ domain: string; organization: boolean }> {
	const { instanceUrl, token } = await stackAccess(helper, credentials, idToken);
	let settings: { data?: { attributes?: { org_domain?: unknown; org_id?: unknown } } };
	try {
		settings = (await helper.helpers.httpRequest({
			method: 'GET',
			url: `${instanceUrl}/settings/instance`,
			headers: { Accept: 'application/vnd.api+json', Authorization: `Bearer ${token}` },
			json: true,
		})) as typeof settings;
	} catch (error: unknown) {
		throw refusal('The instance refused to give its settings, fill in the homeserver URL', error);
	}

	const { org_domain: orgDomain, org_id: orgId } = settings?.data?.attributes ?? {};
	if (typeof orgDomain === 'string' && orgDomain.trim()) {
		return { domain: orgDomain.trim().toLowerCase(), organization: true };
	}
	if (typeof orgId === 'string' && orgId.trim()) {
		throw new Error(
			'Your instance belongs to an organization with no domain, fill in the homeserver URL',
		);
	}

	const domain = parentOf(new URL(instanceUrl).hostname.toLowerCase());
	const ssoDomain = parentOf(new URL(String(credentials.accessTokenUrl)).hostname.toLowerCase());
	if (!domain || domain !== ssoDomain) {
		throw new Error('Your instance is not under the domain of the SSO, fill in the homeserver URL');
	}
	return { domain, organization: false };
}

/**
 * The homeserver URL, rebuilt from its parts, when it is an https host of the domain; the id_token is
 * sent there.
 */
function trustedHomeserver(url: string, domain: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	const host = parsed.hostname;
	const trusted =
		parsed.protocol === 'https:' &&
		!parsed.username &&
		!parsed.password &&
		!parsed.search &&
		!parsed.hash &&
		!host.startsWith('[') &&
		!IPV4.test(host) &&
		(host === domain || host.endsWith(`.${domain}`));
	return trusted ? `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '') : null;
}

async function findHomeserver(
	helper: IHttpRequestHelper,
	credentials: ICredentialDataDecryptedObject,
	stackAccess: StackAccess,
	refreshToken: string,
): Promise<Homeserver> {
	const idToken = await freshIdToken(helper, credentials, refreshToken);
	const { domain, organization } = await homeserverDomainOf(
		helper,
		credentials,
		stackAccess,
		idToken,
	);
	if (!DOMAIN.test(domain)) {
		throw new Error('Could not find the domain of your homeserver, fill in the homeserver URL');
	}

	let url = '';
	try {
		const wellKnown = (await helper.helpers.httpRequest({
			method: 'GET',
			url: `https://matrix.${domain}/.well-known/matrix/client`,
			json: true,
		})) as { 'm.homeserver'?: { base_url?: unknown } };
		const baseUrl = wellKnown?.['m.homeserver']?.base_url;
		url = typeof baseUrl === 'string' ? baseUrl.trim() : '';
	} catch {
		// Answered below, with the domain
	}
	const homeserver = trustedHomeserver(url, domain);
	if (!homeserver) {
		throw new Error(`Could not find the homeserver of ${domain}, fill in the homeserver URL`);
	}
	return { url: homeserver, organization };
}

/**
 * The homeserver URL filled in the credential, or else the homeserver of the person, from the Matrix
 * well-known of matrix.<domain>.
 */
export async function homeserverUrlOf(
	this: void,
	helper: IHttpRequestHelper,
	credentials: ICredentialDataDecryptedObject,
	stackAccess: StackAccess,
): Promise<string> {
	return (await homeserverOfPerson(helper, credentials, stackAccess)).url;
}

/** As homeserverUrlOf, with whether the homeserver found is the one of the person's organization. */
export async function homeserverOfPerson(
	this: void,
	helper: IHttpRequestHelper,
	credentials: ICredentialDataDecryptedObject,
	stackAccess: StackAccess,
): Promise<Homeserver> {
	const filled = String(credentials.apiUrl ?? '').trim();
	if (filled) {
		return { url: filled.replace(/\/+$/, ''), organization: null };
	}

	const refreshToken = refreshTokenOf(credentials);
	const cached = homeservers.get(refreshToken);
	if (cached && cached.expiresAt > Date.now()) {
		if (cached.failure) throw cached.failure;
		if (cached.found) return cached.found;
	}

	try {
		const found = await findHomeserver(helper, credentials, stackAccess, refreshToken);
		homeservers.set(refreshToken, { found, expiresAt: Date.now() + CACHE_DURATION_MS });
		return found;
	} catch (error: unknown) {
		const failure = error instanceof Error ? error : new Error(String(error));
		homeservers.set(refreshToken, { failure, expiresAt: Date.now() + FAILURE_DURATION_MS });
		throw failure;
	}
}

/**
 * Sends a homeserver request, and once more after a 401 with a new Matrix login: the token was
 * revoked, or replaced by another login on the n8n device.
 */
export async function retryWithNewLogin<T>(
	credentials: ICredentialDataDecryptedObject,
	request: () => Promise<T>,
): Promise<T> {
	let failure: unknown;
	try {
		return await request();
	} catch (error) {
		failure = error;
	}
	// n8n wraps the answer in a NodeApiError, whose httpCode is a string
	if ((failure as { httpCode?: string }).httpCode !== '401') throw failure;
	const refreshToken = (credentials.oauthTokenData as SsoTokenData | undefined)?.refresh_token;
	if (refreshToken) cache.delete(refreshToken);
	return await request();
}

/**
 * Swaps the SSO tokens n8n holds for a Matrix access token, through Synapse's JWT login with the
 * SSO id_token. n8n doesn't save what this returns, so it has to work from the stored refresh token.
 */
export async function loginToMatrix(
	this: IHttpRequestHelper,
	credentials: ICredentialDataDecryptedObject,
	stackAccess: StackAccess,
): Promise<IDataObject> {
	const tokenData = credentials.oauthTokenData as SsoTokenData | undefined;
	const refreshToken = refreshTokenOf(credentials);

	const cached = cache.get(refreshToken);
	if (cached && cached.expiresAt > Date.now()) {
		return { oauthTokenData: { ...tokenData, access_token: cached.accessToken } };
	}

	const idToken = await freshIdToken(this, credentials, refreshToken);
	const homeserverUrl = await homeserverUrlOf(this, credentials, stackAccess);
	let login: { access_token?: string };
	try {
		login = (await this.helpers.httpRequest({
			method: 'POST',
			url: `${homeserverUrl}/_matrix/client/v3/login`,
			body: {
				type: 'org.matrix.login.jwt',
				token: idToken,
				device_id: DEVICE_ID,
				initial_device_display_name: 'n8n',
			},
			json: true,
			// A redirect would carry the id_token to another host
			disableFollowRedirect: true,
		})) as { access_token?: string };
	} catch (error: unknown) {
		// Matrix answers { errcode, error }, which says why, such as an audience the JWT login refuses
		const reason = (error as { response?: { data?: { error?: string } } }).response?.data?.error;
		throw refusal(
			`The homeserver refused the SSO login${reason ? ` (${reason})` : ''}. Check the homeserver URL, and that its JWT login accepts this SSO client`,
			error,
		);
	}
	if (!login.access_token) {
		throw new Error('The homeserver did not return an access token');
	}

	cache.set(refreshToken, {
		accessToken: login.access_token,
		expiresAt: Date.now() + CACHE_DURATION_MS,
	});
	return { oauthTokenData: { ...tokenData, access_token: login.access_token } };
}
