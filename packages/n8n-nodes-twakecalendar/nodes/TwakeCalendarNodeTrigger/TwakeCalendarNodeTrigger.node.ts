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

import { calendarOptions, describeEvent } from '../TwakeCalendar/events';
import {
	handleCall,
	settingsError,
	subscribe,
	subscriptionExists,
	unsubscribe,
	type CreatedBy,
	type Delivery,
	type Request,
	type Settings,
	type State,
	type Watch,
} from './trigger';

const CREDENTIAL_TYPE = 'twakeCalendarOAuth2Api';

interface Credentials {
	apiUrl: string;
	gatewayUrl?: string;
}

type Context = IHookFunctions | IWebhookFunctions | ILoadOptionsFunctions;

const statusOf = (error: unknown) =>
	Number((error as { httpCode?: string }).httpCode ?? (error as { status?: number }).status);

/** Calls the gateway or the calendar service, at the URL of the credential, with the user's token. */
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

function settingsOf(context: IHookFunctions | IWebhookFunctions): Settings {
	const watch = context.getNodeParameter('watch', 'anyCalendar') as Watch;
	return {
		events: context.getNodeParameter('events') as string[],
		createdBy: context.getNodeParameter('createdBy', 'anyone') as CreatedBy,
		watch,
		calendar: watch === 'calendar' ? (context.getNodeParameter('calendar', '') as string) : '',
		includeEvent: context.getNodeParameter('includeEvent', true) as boolean,
	};
}

const stateOf = (context: IHookFunctions | IWebhookFunctions) =>
	context.getWorkflowStaticData('node') as State;

export class TwakeCalendarNodeTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Twake Calendar Trigger',
		// The action node's name plus Trigger, so that n8n shows both under one app.
		name: 'twakeCalendarNodeTrigger',
		icon: { light: 'file:icon.svg', dark: 'file:icon.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["events"].join(", ")}}',
		description: 'Starts the workflow when an event is created in one of your Twake calendars',
		defaults: { name: 'Twake Calendar Trigger' },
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
						name: 'Event Created',
						value: 'created',
						description:
							'Someone creates an event in one of your calendars; an invitation you receive starts nothing',
					},
				],
			},
			{
				displayName: 'Created By',
				name: 'createdBy',
				type: 'options',
				default: 'anyone',
				description: 'Who adds the event to the calendar',
				options: [
					{ name: 'Anyone', value: 'anyone' },
					{ name: 'Me', value: 'me', description: 'The events you create yourself' },
					{
						name: 'Someone Else',
						value: 'others',
						description: 'The events a delegate creates in your calendars',
					},
				],
			},
			{
				displayName: 'Watch',
				name: 'watch',
				type: 'options',
				default: 'anyCalendar',
				options: [
					{ name: 'Any Calendar', value: 'anyCalendar' },
					{ name: 'One Calendar', value: 'calendar' },
				],
			},
			{
				displayName: 'Calendar Name or ID',
				name: 'calendar',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getCalendars' },
				required: true,
				default: '',
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
				displayOptions: { show: { watch: ['calendar'] } },
			},
			{
				displayName: 'Include Event',
				name: 'includeEvent',
				type: 'boolean',
				default: true,
				description:
					'Whether to read the event from its calendar and output it as `event`, in jCal, with its main fields in `fields`; both are null when you cannot see it anymore',
			},
		],
	};

	methods = {
		loadOptions: {
			async getCalendars(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				return await calendarOptions(requestOf(this, 'apiUrl'));
			},
		},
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
		const timeZone = this.getTimezone();
		const outcome = await handleCall(
			stateOf(this),
			settingsOf(this),
			call,
			requestOf(this, 'apiUrl'),
			(jcal) => describeEvent(jcal, timeZone),
		);
		if (outcome.action === 'refuse') {
			this.getResponseObject().status(401).json({ error: 'invalid_signature' });
			return { noWebhookResponse: true };
		}
		if (outcome.action === 'ignore') return {};
		return { workflowData: [[{ json: outcome.json }]] };
	}
}
