import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import type { IHttpRequestOptions } from 'n8n-workflow';

import {
	clearMatrixTokenCache,
	homeserverOfPerson,
	homeserverUrlOf,
	loginToMatrix,
	retryWithNewLogin,
} from '../packages/n8n-nodes-twakechat/credentials/matrixToken.ts';

const credentials = {
	accessTokenUrl: 'https://sso.test/oauth2/token',
	clientId: 'n8n',
	clientSecret: 'secret',
	apiUrl: 'https://matrix.test/',
	oauthTokenData: { access_token: 'sso', refresh_token: 'refresh', id_token: 'old' },
};

function makeHelper(responses: unknown[]) {
	const calls: IHttpRequestOptions[] = [];
	return {
		calls,
		helper: {
			helpers: {
				httpRequest: async (options: IHttpRequestOptions) => {
					calls.push(options);
					const response = responses.shift();
					if (response instanceof Error) throw response;
					return response;
				},
			},
		},
	};
}

beforeEach(clearMatrixTokenCache);

test('refreshes at the SSO, then logs in to Matrix with the id_token on the n8n device', async () => {
	const { calls, helper } = makeHelper([{ id_token: 'fresh' }, { access_token: 'matrix' }]);
	const output = await loginToMatrix.call(helper as never, credentials);

	assert.deepEqual(output, {
		oauthTokenData: { access_token: 'matrix', refresh_token: 'refresh', id_token: 'old' },
	});
	assert.equal(calls[0].url, 'https://sso.test/oauth2/token');
	assert.match(calls[0].body as string, /grant_type=refresh_token&refresh_token=refresh/);
	assert.equal(calls[1].url, 'https://matrix.test/_matrix/client/v3/login');
	assert.deepEqual(calls[1].body, {
		type: 'org.matrix.login.jwt',
		token: 'fresh',
		device_id: 'N8N',
		initial_device_display_name: 'n8n',
	});
});

const tokenOf = async (helper: unknown) =>
	(
		(await loginToMatrix.call(helper as never, credentials)).oauthTokenData as {
			access_token: string;
		}
	).access_token;

test('reuses the Matrix token for an hour', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: 0 });
	const { calls, helper } = makeHelper([
		{ id_token: 'fresh' },
		{ access_token: 'matrix' },
		{ id_token: 'fresh' },
		{ access_token: 'matrix2' },
	]);
	assert.equal(await tokenOf(helper), 'matrix');
	assert.equal(await tokenOf(helper), 'matrix');
	assert.equal(calls.length, 2);

	t.mock.timers.tick(60 * 60 * 1000);
	assert.equal(await tokenOf(helper), 'matrix2');
	assert.equal(calls.length, 4);
});

test('retries once with a new Matrix login after a 401', async () => {
	const { calls, helper } = makeHelper([
		{ id_token: 'fresh' },
		{ access_token: 'revoked' },
		{ access_token: 'matrix' },
	]);
	await tokenOf(helper);

	// As n8n does, each request runs the preAuthentication, then sends with the token it returns.
	const sent: string[] = [];
	const request = async () => {
		const token = await tokenOf(helper);
		sent.push(token);
		if (token === 'revoked') throw Object.assign(new Error('401'), { httpCode: '401' });
		return 'ok';
	};
	assert.equal(await retryWithNewLogin(credentials, request), 'ok');
	assert.deepEqual(sent, ['revoked', 'matrix']);
	assert.equal(calls.length, 3, 'the new login reuses the id_token refreshed a moment ago');
});

test('does not retry another error', async () => {
	let attempts = 0;
	const request = async () => {
		attempts++;
		throw Object.assign(new Error('403'), { httpCode: '403' });
	};
	await assert.rejects(retryWithNewLogin(credentials, request), /403/);
	assert.equal(attempts, 1);
});

test('says which side refused', async () => {
	const sso = makeHelper([new Error('400')]);
	await assert.rejects(loginToMatrix.call(sso.helper as never, credentials), /SSO refused/);

	const matrix = makeHelper([{ id_token: 'fresh' }, new Error('403')]);
	await assert.rejects(
		loginToMatrix.call(matrix.helper as never, credentials),
		/homeserver refused the SSO login/,
	);

	await assert.rejects(
		loginToMatrix.call(makeHelper([]).helper as never, { ...credentials, oauthTokenData: {} }),
		/no refresh token/,
	);
});

const signedIn = { ...credentials, apiUrl: '' };
const stackAccess = async () => ({ instanceUrl: 'https://alice.sso.test', token: 'stack' });
const instance = (attributes: object = {}) => ({ data: { attributes } });
const acme = instance({ org_id: 'acme', org_domain: 'acme.example.com' });
const wellKnown = (url: string) => ({ 'm.homeserver': { base_url: url } });
const homeserverOf = (helper: unknown, filled: object = signedIn, access = stackAccess) =>
	homeserverUrlOf(helper as never, filled as never, access);

test('without a homeserver URL, logs in to the homeserver of the organization of the instance', async () => {
	const { calls, helper } = makeHelper([
		{ id_token: 'fresh' },
		acme,
		wellKnown('https://matrix.acme.example.com/'),
		{ access_token: 'matrix' },
	]);
	await loginToMatrix.call(helper as never, signedIn, stackAccess);

	assert.equal(calls.length, 4, 'one refresh serves the discovery and the login');
	assert.equal(calls[1].url, 'https://alice.sso.test/settings/instance');
	assert.equal((calls[1].headers as { Authorization: string }).Authorization, 'Bearer stack');
	assert.equal(calls[2].url, 'https://matrix.acme.example.com/.well-known/matrix/client');
	assert.equal(calls[3].url, 'https://matrix.acme.example.com/_matrix/client/v3/login');
	assert.equal(calls[3].disableFollowRedirect, true);
});

test('gives the stack access the id_token it refreshed', async () => {
	const given: string[] = [];
	const access = async (_helper: unknown, _credentials: unknown, idToken: string) => {
		given.push(idToken);
		return stackAccess();
	};
	const { helper } = makeHelper([
		{ id_token: 'fresh' },
		acme,
		wellKnown('https://matrix.acme.example.com'),
	]);
	await homeserverOf(helper, signedIn, access as never);
	assert.deepEqual(given, ['fresh']);
});

test('a person with no organization gets the homeserver of the domain of the SSO', async () => {
	const { calls, helper } = makeHelper([
		{ id_token: 'fresh' },
		instance(),
		wellKnown('https://matrix.sso.test'),
	]);
	const signUp = { ...signedIn, accessTokenUrl: 'https://sign-up.sso.test/oauth2/token' };
	assert.equal(await homeserverOf(helper, signUp), 'https://matrix.sso.test');
	assert.equal(calls[2].url, 'https://matrix.sso.test/.well-known/matrix/client');
});

test('tells whether the homeserver found is the one of the organization', async () => {
	const signUp = { ...signedIn, accessTokenUrl: 'https://sign-up.sso.test/oauth2/token' };
	const of = async (answers: object[], filled: object = signUp) =>
		await homeserverOfPerson(makeHelper(answers).helper as never, filled as never, stackAccess);

	assert.deepEqual(
		await of([{ id_token: 'fresh' }, acme, wellKnown('https://matrix.acme.example.com')]),
		{ url: 'https://matrix.acme.example.com', organization: true },
	);
	clearMatrixTokenCache();
	assert.deepEqual(
		await of([{ id_token: 'fresh' }, instance(), wellKnown('https://matrix.sso.test')]),
		{
			url: 'https://matrix.sso.test',
			organization: false,
		},
	);
	assert.deepEqual(await of([], credentials), { url: 'https://matrix.test', organization: null });
});

test('refuses an instance that is neither in an organization nor under the domain of the SSO', async () => {
	const elsewhere = async () => ({ instanceUrl: 'https://alice.other.test', token: 'stack' });
	const { calls, helper } = makeHelper([{ id_token: 'fresh' }, instance()]);
	await assert.rejects(
		homeserverOf(helper, signedIn, elsewhere),
		/not under the domain of the SSO/,
	);
	assert.equal(calls.length, 2);
});

test('refuses an instance of an organization with no domain', async () => {
	const { calls, helper } = makeHelper([{ id_token: 'fresh' }, instance({ org_id: 'acme' })]);
	await assert.rejects(homeserverOf(helper), /organization with no domain/);
	assert.equal(calls.length, 2, 'never the homeserver of the people with no organization');
});

test('refuses an organization domain that is not a domain, without calling it', async () => {
	const { calls, helper } = makeHelper([
		{ id_token: 'fresh' },
		instance({ org_domain: 'acme.example.com/x' }),
	]);
	await assert.rejects(homeserverOf(helper), /domain of your homeserver/);
	assert.equal(calls.length, 2);
});

test('only follows a well-known to an https host of the domain', async () => {
	const refused = [
		'http://matrix.acme.example.com',
		'https://evil.example',
		'https://matrix.acme.example.com.evil.example',
		'https://evil-acme.example.com',
		'https://10.0.0.1',
		'https://169.254.169.254:443/x',
		'https://[::1]',
		'https://user:secret@matrix.acme.example.com',
		'https://:secret@matrix.acme.example.com',
		'https://matrix.acme.example.com/?next=x',
		'https://matrix.acme.example.com/#x',
		'not a url',
	];
	for (const url of refused) {
		clearMatrixTokenCache();
		const { helper } = makeHelper([{ id_token: 'fresh' }, acme, wellKnown(url)]);
		await assert.rejects(homeserverOf(helper), /homeserver of acme\.example\.com/, url);
	}

	const accepted = {
		'https://acme.example.com': 'https://acme.example.com',
		'https://MATRIX.acme.example.com:443/base/': 'https://matrix.acme.example.com/base',
	};
	for (const [url, homeserver] of Object.entries(accepted)) {
		clearMatrixTokenCache();
		const { helper } = makeHelper([{ id_token: 'fresh' }, acme, wellKnown(url)]);
		assert.equal(await homeserverOf(helper), homeserver);
	}
});

test('reads an organization domain in any case', async () => {
	const { calls, helper } = makeHelper([
		{ id_token: 'fresh' },
		instance({ org_id: 'acme', org_domain: ' ACME.Example.COM ' }),
		wellKnown('https://matrix.acme.example.com'),
	]);
	assert.equal(await homeserverOf(helper), 'https://matrix.acme.example.com');
	assert.equal(calls[2].url, 'https://matrix.acme.example.com/.well-known/matrix/client');
});

test('says when the instance or the well-known does not answer', async () => {
	const settings = makeHelper([{ id_token: 'fresh' }, new Error('403')]);
	await assert.rejects(homeserverOf(settings.helper), /refused to give its settings/);

	clearMatrixTokenCache();
	const missing = makeHelper([{ id_token: 'fresh' }, acme, new Error('404')]);
	await assert.rejects(homeserverOf(missing.helper), /homeserver of acme\.example\.com/);
});

test('finds the homeserver once an hour per login, and each person their own', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: 0 });
	const bob = { ...signedIn, oauthTokenData: { refresh_token: 'bob' } };
	const other = instance({ org_id: 'other', org_domain: 'other.example.com' });
	const { calls, helper } = makeHelper([
		{ id_token: 'alice' },
		acme,
		wellKnown('https://matrix.acme.example.com'),
		{ id_token: 'bob' },
		other,
		wellKnown('https://matrix.other.example.com'),
		{ id_token: 'alice' },
		acme,
		wellKnown('https://matrix.acme.example.com'),
	]);
	assert.equal(await homeserverOf(helper), 'https://matrix.acme.example.com');
	assert.equal(await homeserverOf(helper, bob), 'https://matrix.other.example.com');
	assert.equal(await homeserverOf(helper), 'https://matrix.acme.example.com');
	assert.equal(calls.length, 6);

	t.mock.timers.tick(60 * 60 * 1000 - 1);
	await homeserverOf(helper);
	assert.equal(calls.length, 6);

	t.mock.timers.tick(1);
	await homeserverOf(helper);
	assert.equal(calls.length, 9);
});

test('does not look for a homeserver again for a minute after a failure', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: 0 });
	const { calls, helper } = makeHelper([
		{ id_token: 'fresh' },
		acme,
		new Error('404'),
		acme,
		wellKnown('https://matrix.acme.example.com'),
	]);
	await assert.rejects(homeserverOf(helper), /homeserver of acme/);
	await assert.rejects(homeserverOf(helper), /homeserver of acme/);
	assert.equal(calls.length, 3);

	t.mock.timers.tick(60 * 1000 - 1);
	await assert.rejects(homeserverOf(helper), /homeserver of acme/);
	assert.equal(calls.length, 3);

	t.mock.timers.tick(1);
	assert.equal(await homeserverOf(helper), 'https://matrix.acme.example.com');
});

test('a filled homeserver URL wins over the instance', async () => {
	const { calls, helper } = makeHelper([]);
	assert.equal(await homeserverOf(helper, credentials), 'https://matrix.test');
	assert.equal(calls.length, 0);
});

test('keeps a refreshed id_token five minutes for the login', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: 0 });
	const found = [{ id_token: 'fresh' }, acme, wellKnown('https://matrix.acme.example.com')];
	const { calls, helper } = makeHelper([...found, { access_token: 'matrix' }]);
	await homeserverOf(helper);
	t.mock.timers.tick(5 * 60 * 1000 - 1);
	await loginToMatrix.call(helper as never, signedIn, stackAccess);
	assert.equal(calls.length, 4, 'the login reuses the id_token');
	assert.equal((calls[3].body as { token: string }).token, 'fresh');

	clearMatrixTokenCache();
	const later = makeHelper([...found, { id_token: 'newer' }, { access_token: 'matrix' }]);
	await homeserverOf(later.helper);
	t.mock.timers.tick(5 * 60 * 1000);
	await loginToMatrix.call(later.helper as never, signedIn, stackAccess);
	assert.equal(later.calls.length, 5, 'the login refreshes again');
	assert.equal((later.calls[4].body as { token: string }).token, 'newer');
});
