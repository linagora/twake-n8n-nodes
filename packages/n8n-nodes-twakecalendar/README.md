# @linagora/n8n-nodes-twakecalendar

n8n community node to manage the calendars and events of a [Twake Workplace](https://twake.app/)
user.

## Operations

- **Calendar > Get Many**: one item per calendar of the connected user: personal, delegated and
  subscribed. Fields are the raw answer of the service.
- **Event > Create**: creates an event in a calendar, with its title, start and end, and optionally
  a description, a location, attendees, rooms and alarms. With attendees or rooms, the user becomes
  the organizer and the calendar service sends the invitations. Outputs the `uid` of the event and
  the event as stored, in jCal.
- **Event > Update**: changes the fields that are set. Attendees, rooms and alarms replace the
  previous ones, and an attendee still invited keeps their answer. For a recurring event, the main
  event changes and its exceptions stay as they are. Outputs like Create.
- **Event > Delete**: deletes an event, which cancels it for its attendees.
- **Free/Busy > Get**: one item per email, with the `userId`, the periods its calendars are busy
  between the start and the end (`busy`, each with a `start` and an `end`), and `available`, true
  when there are none. An email with no Twake user fails the item.
- **Video Conference > Create**: creates a video conference room owned by the user, and outputs its
  `url`. The room is not attached to any event, and cannot be deleted from n8n. Requires video
  conferences (Twake Visio) to be enabled on the calendar side service.

An event is found by its calendar and its `uid`. Dates without a time zone are in the time zone of
the workflow. Rooms and equipment are booked by their email.

## Trigger

The **Twake Calendar Trigger** node starts a workflow on this event:

- **Event Created**: an event is created in one of your calendars, by you or by a delegate, or you
  create one in a calendar delegated to you. An invitation you receive starts nothing, as the
  calendar service does not announce it, and neither does importing a calendar.

**Created By** narrows it to the events you create (**Me**) or to those a delegate creates
(**Someone Else**), and **Watch** to one calendar.

It does not poll the calendar. When the workflow is published, or listens for a test event, the node
subscribes its webhook URL at the Twake webhook gateway (ADR 075); when the workflow is unpublished,
it deletes the subscription. When n8n publishes the workflow again, a subscription for another URL,
such as after n8n moved, or for other events is replaced. Each call is signed, and the node refuses
one whose signature is wrong or older than five minutes.

The gateway sends the path of the event only. Each item holds the event of the gateway: `id`, `type`,
`time`, `subject` (the path of the event) and `twakeactorid` (the uuid of who created it, when the
gateway knows them), plus the `calendar` and the `uid` the **Twake Calendar** node finds the event
by. With **Include Event** on, the default, the node reads the event from its calendar with your
token and outputs it as `event`, in jCal as **Event > Create** does, with its main fields in
`fields`: `title`, `start`, `end`, `allDay`, `description`, `location`, `organizer`, `attendees` and
`rooms`. Both are `null` when you cannot see the event anymore.

An event that lands in several of your calendars starts the workflow once per calendar. The gateway
delivers at least once, in no set order: deduplicate on `id` where it matters. An n8n unreachable for
more than 24 hours loses the events of that time.

## Usage

Set up the credential and add the node. The calendars of the connected user come out as one item
each.

Example workflow: keep a list of calendars in a spreadsheet.

1. **Schedule Trigger**, once a week.
2. **Twake Calendar**, **Calendar > Get Many**.
3. **Google Sheets**, appending `{{ $json["dav:name"] }}`.

## Credentials

The node uses the **Twake Calendar OAuth2 API** credential, which logs in through the Twake SSO. The
access token goes straight to the calendar side service, without exchange.

1. In the SSO, register a confidential OIDC client for n8n, for example `n8n`, with the
   `openid profile email offline_access` scopes and the **OAuth Redirect URL** of the credential. Its
   access token must be accepted by the calendar side service.
2. In the credential, fill in the Calendar API URL, the SSO URL, the client ID and secret, and click
   **Connect**.

The trigger also needs the **Webhook Gateway URL** of the credential, and an access token that the
gateway accepts: the SSO adds the gateway to the audiences of the n8n client, and the gateway
allows the webhook URLs of this n8n.

To cut access, revoke the login at the SSO.
