# @linagora/n8n-nodes-twakecontacts

n8n community node to read the address books of a [Twake Workplace](https://twake.app/) user, and
to start a workflow when a contact is created.

## Operations

- **Address Book > Get Many**: one item per address book of the connected user: personal, shared
  and subscribed. Fields are the raw answer of the service.

## Trigger

The **Twake Contacts Trigger** node starts a workflow on this event:

- **Contact Created**: a contact is added to one of your address books, or you add one to an address
  book delegated to you. Importing a vCard file starts the workflow once per contact.

Twake Mail adds the recipients of your emails to your **Collected** address book. These contacts
start nothing, unless **Include Collected Contacts** is on.

It does not poll the address books. When the workflow is published, or listens for a test event, the
node subscribes its webhook URL at the Twake webhook gateway (ADR 075); when the workflow is
unpublished, it deletes the subscription. When n8n publishes the workflow again, a subscription for
another URL, such as after n8n moved, or for other events is replaced. Each call is signed, and the
node refuses one whose signature is wrong or older than five minutes.

The gateway sends the path of the contact only. Each item holds the event of the gateway: `id`,
`type`, `time`, `subject` (the path of the contact) and `twakeactorid` (the uuid of who created it,
when the gateway knows them), plus `addressBook`, the path of its address book. With **Include
Contact** on, the default, the node reads the contact from its address book with your token and
outputs it as `contact`, in jCard, with its main fields in `fields`: `name`, `emails`, `phones` and
`organization`. Both are `null` when you cannot see the contact anymore.

The gateway delivers at least once, in no set order: deduplicate on `id` where it matters. An n8n
unreachable for more than 24 hours loses the events of that time.

## Usage

Set up the credential and add the node. The address books of the connected user come out as one
item each.

Example workflow:

1. **Schedule Trigger**, once a week.
2. **Twake Contacts**, **Address Book > Get Many**.
3. Any node that stores `{{ $json["dav:name"] }}` and `{{ $json.numberOfContacts }}`.

## Credentials

The node uses the **Twake Contacts OAuth2 API** credential, which logs in through the Twake SSO. The
access token goes straight to the calendar side service, without exchange.

1. In the SSO, register a confidential OIDC client for n8n, for example `n8n`, with the
   `openid profile email offline_access` scopes and the **OAuth Redirect URL** of the credential. Its
   access token must be accepted by the calendar side service.
2. In the credential, fill in the Contacts API URL, the SSO URL, the client ID and secret, and click
   **Connect**.

The trigger also needs the **Webhook Gateway URL** of the credential, and an access token that the
gateway accepts: the SSO adds the gateway to the audiences of the n8n client, and the gateway
allows the webhook URLs of this n8n.

To cut access, revoke the login at the SSO.
