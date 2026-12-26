import type { StackAccess } from './matrixToken';
import { exchangeForStackToken, instanceUrlOf } from './stackToken';

// stackToken.ts is shared with Drive and Account, whose credentials have an Instance URL field.
function forChat(error: unknown): unknown {
	if (!(error instanceof Error)) return error;
	const message = error.message
		.replace('fill in the instance URL', 'fill in the homeserver URL')
		.replace('Check the instance URL, that', 'Check that');
	return message === error.message ? error : new Error(message, { cause: error });
}

export const stackAccess: StackAccess = async (helper, credentials, idToken) => {
	try {
		const { oauthTokenData } = await exchangeForStackToken.call(helper, credentials, idToken);
		return {
			instanceUrl: instanceUrlOf(credentials, idToken),
			token: (oauthTokenData as { access_token: string }).access_token,
		};
	} catch (error: unknown) {
		throw forChat(error);
	}
};
