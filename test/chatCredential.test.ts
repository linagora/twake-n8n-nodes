import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import type { IHttpRequestOptions } from 'n8n-workflow';

import { TwakeChatOAuth2Api } from '../packages/n8n-nodes-twakechat/credentials/TwakeChatOAuth2Api.credentials.ts';
import { clearMatrixTokenCache } from '../packages/n8n-nodes-twakechat/credentials/matrixToken.ts';
import { stackAccess } from '../packages/n8n-nodes-twakechat/credentials/stackAccess.ts';
import { clearStackTokenCache } from '../packages/n8n-nodes-twakechat/credentials/stackToken.ts';
import { homeserverOf } from '../packages/n8n-nodes-twakechat/nodes/TwakeChat/api.ts';

const idToken = (claims: object) =>
	`header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

const fresh = idToken({ workplaceFqdn: 'alice.sso.test' });

const credentials = {
	accessTokenUrl: 'https://sso.test/oauth2/token',
	clientId: 'n8n',
	clientSecret: 'secret',
	apiUrl: '',
	oauthTokenData: { access_token: 'sso', refresh_token: 'refresh' },
};

const discovery = [
	{ id_token: fresh },
	{ access_token: 'stack', scope: '@io.cozy.apps/n8n' },
	{ data: { attributes: { org_id: 'acme', org_domain: 'acme.example.com' } } },
	{ 'm.homeserver': { base_url: 'https://matrix.acme.example.com' } },
];

function makeHelper(responses: unknown[]) {
	const calls: IHttpRequestOptions[] = [];
	const httpRequest = async (options: IHttpRequestOptions) => {
		calls.push(options);
		const response = responses.shift();
		if (response instanceof Error) throw response;
		return response;
	};
	return { calls, helper: { helpers: { httpRequest } } };
}

beforeEach(() => {
	clearMatrixTokenCache();
	clearStackTokenCache();
});

test('the stack access exchanges the id_token it is given at the instance of that id_token', async () => {
	const { calls, helper } = makeHelper([{ access_token: 'stack', scope: '@io.cozy.apps/n8n' }]);
	assert.deepEqual(await stackAccess(helper as never, credentials, fresh), {
		instanceUrl: 'https://alice.sso.test',
		token: 'stack',
	});
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, 'https://alice.sso.test/auth/token_exchange');
});

test('the stack access says to fill in the homeserver URL, the field Chat has', async () => {
	await assert.rejects(
		stackAccess(makeHelper([]).helper as never, credentials, idToken({})),
		/fill in the homeserver URL/,
	);
	await assert.rejects(
		stackAccess(makeHelper([new Error('400')]).helper as never, credentials, fresh),
		(error: Error) =>
			/^The instance refused the token exchange\. Check that the n8n app/.test(error.message),
	);
});

test('the credential logs in to the homeserver it finds', async () => {
	const { calls, helper } = makeHelper([...discovery, { access_token: 'matrix' }]);
	const output = await new TwakeChatOAuth2Api().preAuthentication.call(
		helper as never,
		credentials,
	);

	assert.equal((output.oauthTokenData as { access_token: string }).access_token, 'matrix');
	assert.equal(calls[4].url, 'https://matrix.acme.example.com/_matrix/client/v3/login');
	assert.equal((calls[4].body as { token: string }).token, fresh);
});

test('the node calls the homeserver it finds, never with a refresh of the SSO token', async () => {
	const { helper } = makeHelper([...discovery]);
	const sent: { options: IHttpRequestOptions; extra: unknown }[] = [];
	const context = {
		getCredentials: async () => credentials,
		helpers: {
			...helper.helpers,
			httpRequestWithAuthentication: async (
				_type: string,
				options: IHttpRequestOptions,
				extra: unknown,
			) => {
				sent.push({ options, extra });
				return { user_id: '@alice:acme.example.com' };
			},
		},
	};
	const call = await homeserverOf(context as never);
	await call({ method: 'GET', url: '/client/v3/account/whoami' });

	assert.equal(
		sent[0].options.url,
		'https://matrix.acme.example.com/_matrix/client/v3/account/whoami',
	);
	assert.deepEqual(sent[0].extra, { oauth2: { skipTokenRefresh: true } });
});
