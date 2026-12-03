import {
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
	type IHookFunctions,
	type INodeType,
	type INodeTypeDescription,
	type IWebhookFunctions,
	type IWebhookResponseData,
	type JsonObject,
} from 'n8n-workflow';

import {
	handleCall,
	settingsError,
	subscribe,
	subscriptionExists,
	unsubscribe,
	type Delivery,
	type Request,
	type Settings,
	type State,
} from './trigger';

const CREDENTIAL_TYPE = 'twakeContactsOAuth2Api';

interface Credentials {
	apiUrl: string;
	gatewayUrl?: string;
}

type Context = IHookFunctions | IWebhookFunctions;

const statusOf = (error: unknown) =>
	Number((error as { httpCode?: string }).httpCode ?? (error as { status?: number }).status);

/** Calls the gateway or the contacts service, at the URL of the credential, with the user's token. */
function requestOf(context: Context, base: 'apiUrl' | 'gatewayUrl'): Request {
	return async (options, tolerated = []) => {
		const credentials = await context.getCredentials<Credentials>(CREDENTIAL_TYPE);
		const url = credentials[base];
		if (!url) {
			throw new NodeOperationError(
				context.getNode(),
				'The credential has no Webhook Gateway URL: ask your n8n admin to set it',
			);
		}
		try {
			return await context.helpers.httpRequestWithAuthentication.call(context, CREDENTIAL_TYPE, {
				json: true,
				...options,
				url: `${url.replace(/\/+$/, '')}${options.url}`,
			});
		} catch (error) {
			if (tolerated.includes(statusOf(error))) return null;
			throw new NodeApiError(context.getNode(), error as JsonObject);
		}
	};
}

function settingsOf(context: Context): Settings {
	return {
		events: context.getNodeParameter('events') as string[],
		includeCollected: context.getNodeParameter('includeCollected', false) as boolean,
		includeContact: context.getNodeParameter('includeContact', true) as boolean,
	};
}

const stateOf = (context: Context) => context.getWorkflowStaticData('node') as State;

export class TwakeContactsNodeTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Twake Contacts Trigger',
		// The action node's name plus Trigger, so that n8n shows both under one app.
		name: 'twakeContactsNodeTrigger',
		icon: { light: 'file:icon.svg', dark: 'file:icon.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["events"].join(", ")}}',
		description: 'Starts the workflow when a contact is created in one of your Twake address books',
		defaults: { name: 'Twake Contacts Trigger' },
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
				default: ['created'],
				options: [
					{
						name: 'Contact Created',
						value: 'created',
						description:
							'A contact is added to one of your address books, or you add one to an address book delegated to you',
					},
				],
			},
			{
				displayName: 'Include Collected Contacts',
				name: 'includeCollected',
				type: 'boolean',
				default: false,
				description:
					'Whether the contacts Twake Mail collects from the recipients of your emails start the workflow too',
			},
			{
				displayName: 'Include Contact',
				name: 'includeContact',
				type: 'boolean',
				default: true,
				description:
					'Whether to read the contact from its address book and output it as `contact`, in jCard, with its main fields in `fields`; both are null when you cannot see it anymore',
			},
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				return subscriptionExists(
					stateOf(this),
					requestOf(this, 'gatewayUrl'),
					this.getNodeWebhookUrl('default') ?? '',
					settingsOf(this),
				);
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const settings = settingsOf(this);
				const error = settingsError(settings);
				if (error) throw new NodeOperationError(this.getNode(), error);
				const webhookUrl = this.getNodeWebhookUrl('default') ?? '';
				await subscribe(stateOf(this), requestOf(this, 'gatewayUrl'), webhookUrl, settings);
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				return unsubscribe(stateOf(this), requestOf(this, 'gatewayUrl'));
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
		const outcome = await handleCall(
			stateOf(this),
			settingsOf(this),
			call,
			requestOf(this, 'apiUrl'),
		);
		if (outcome.action === 'refuse') {
			this.getResponseObject().status(401).json({ error: 'invalid_signature' });
			return { noWebhookResponse: true };
		}
		if (outcome.action === 'ignore') return {};
		return { workflowData: [[{ json: outcome.json }]] };
	}
}
