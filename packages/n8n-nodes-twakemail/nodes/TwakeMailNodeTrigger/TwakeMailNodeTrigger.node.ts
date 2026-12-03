import {
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
	type IHookFunctions,
	type ILoadOptionsFunctions,
	type INodePropertyOptions,
	type INodeType,
	type INodeTypeDescription,
	type IWebhookFunctions,
	type IWebhookResponseData,
	type JsonObject,
} from 'n8n-workflow';

import {
	findEmail,
	getSession,
	listMailboxes,
	mailAccount,
	type Request as JmapRequest,
} from '../TwakeMail/jmap';
import {
	handleCall,
	settingsError,
	subscribe,
	subscriptionExists,
	unsubscribe,
	type Delivery,
	type ReadEmail,
	type Request,
	type Settings,
	type State,
	type Watch,
} from './trigger';

const CREDENTIAL_TYPE = 'twakeMailOAuth2Api';

interface Credentials {
	apiUrl: string;
	gatewayUrl?: string;
}

type Context = IHookFunctions | IWebhookFunctions | ILoadOptionsFunctions;

const statusOf = (error: unknown) =>
	Number((error as { httpCode?: string }).httpCode ?? (error as { status?: number }).status);

/** Calls the gateway, at the URL of the credential, with the user's token. */
function gatewayOf(context: Context): Request {
	return async (options, tolerated = []) => {
		const { gatewayUrl } = await context.getCredentials<Credentials>(CREDENTIAL_TYPE);
		if (!gatewayUrl) {
			throw new NodeOperationError(
				context.getNode(),
				'The credential has no Webhook Gateway URL: ask your n8n admin to set it',
			);
		}
		try {
			return await context.helpers.httpRequestWithAuthentication.call(context, CREDENTIAL_TYPE, {
				json: true,
				...options,
				url: `${gatewayUrl.replace(/\/+$/, '')}${options.url}`,
			});
		} catch (error) {
			if (tolerated.includes(statusOf(error))) return null;
			throw new NodeApiError(context.getNode(), error as JsonObject);
		}
	};
}

/** The mail account of the user, and how to call the JMAP server with their token. */
async function connect(context: Context) {
	const { apiUrl } = await context.getCredentials<Credentials>(CREDENTIAL_TYPE);
	const baseUrl = apiUrl.replace(/\/+$/, '');
	const call: JmapRequest = async (options) => {
		try {
			return await context.helpers.httpRequestWithAuthentication.call(context, CREDENTIAL_TYPE, {
				json: true,
				...options,
			});
		} catch (error) {
			throw new NodeApiError(context.getNode(), error as JsonObject);
		}
	};
	return { call, account: mailAccount(await getSession(call, baseUrl), baseUrl) };
}

function settingsOf(context: IHookFunctions | IWebhookFunctions): Settings {
	const watch = context.getNodeParameter('watch', 'anyMailbox') as Watch;
	return {
		events: context.getNodeParameter('events') as string[],
		watch,
		mailboxId: watch === 'mailbox' ? (context.getNodeParameter('mailbox', '') as string) : '',
		includeEmail: context.getNodeParameter('includeEmail', true) as boolean,
	};
}

const stateOf = (context: IHookFunctions | IWebhookFunctions) =>
	context.getWorkflowStaticData('node') as State;

export class TwakeMailNodeTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Twake Mail Trigger',
		// The action node's name plus Trigger, so that n8n shows both under one app.
		name: 'twakeMailNodeTrigger',
		icon: { light: 'file:icon.svg', dark: 'file:icon.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["events"].join(", ")}}',
		description: 'Starts the workflow when you receive an email in Twake Mail',
		defaults: { name: 'Twake Mail Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: CREDENTIAL_TYPE, required: true }],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				required: true,
				default: ['received'],
				options: [
					{
						name: 'Email Received',
						value: 'received',
						description:
							'An email is delivered to one of your mailboxes, Spam and Trash aside. Team mailboxes start nothing.',
					},
				],
			},
			{
				displayName: 'Watch',
				name: 'watch',
				type: 'options',
				default: 'anyMailbox',
				options: [
					{ name: 'Any Mailbox', value: 'anyMailbox' },
					{ name: 'One Mailbox', value: 'mailbox' },
				],
			},
			{
				displayName: 'Mailbox Name or ID',
				name: 'mailbox',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getMailboxes' },
				required: true,
				default: '',
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
				displayOptions: { show: { watch: ['mailbox'] } },
			},
			{
				displayName: 'Include Email',
				name: 'includeEmail',
				type: 'boolean',
				default: true,
				description:
					'Whether to read the email with its bodies and output it as `email`, null when it is not in your account anymore',
			},
		],
	};

	methods = {
		loadOptions: {
			async getMailboxes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const { call, account } = await connect(this);
				return (await listMailboxes(call, account)).map((mailbox) => ({
					name: String(mailbox.name ?? mailbox.id),
					value: String(mailbox.id),
				}));
			},
		},
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				return subscriptionExists(
					stateOf(this),
					gatewayOf(this),
					this.getNodeWebhookUrl('default') ?? '',
					settingsOf(this),
				);
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const settings = settingsOf(this);
				const error = settingsError(settings);
				if (error) throw new NodeOperationError(this.getNode(), error);
				const webhookUrl = this.getNodeWebhookUrl('default') ?? '';
				await subscribe(stateOf(this), gatewayOf(this), webhookUrl, settings);
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				return unsubscribe(stateOf(this), gatewayOf(this));
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const call = {
			signature: this.getHeaderData()['twake-signature'] as string | undefined,
			rawBody: this.getRequestObject().rawBody,
			delivery: this.getBodyData() as Delivery,
			now: Math.floor(Date.now() / 1000),
		};
		// The account is only looked up when an email is read.
		const readEmail: ReadEmail = async (emailId) => {
			const { call: jmapCall, account } = await connect(this);
			return await findEmail(jmapCall, account, emailId);
		};
		const outcome = await handleCall(stateOf(this), settingsOf(this), call, readEmail);
		if (outcome.action === 'refuse') {
			this.getResponseObject().status(401).json({ error: 'invalid_signature' });
			return { noWebhookResponse: true };
		}
		if (outcome.action === 'ignore') return {};
		return { workflowData: [[{ json: outcome.json }]] };
	}
}
