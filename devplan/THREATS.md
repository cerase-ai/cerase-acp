# Threat model — cerase-acp

It covers the relay (`src/relay/`), which holds the Cerase app of each chat channel and carries messages
between the chat vendors and the customers' boxes. An entry is `### T-<AREA>-<N> — B<n>, <STRIDE category>`,
then its asset, the concrete failure, its **Control** and its **Verify** list. A retired ID is never reused, and
a change to one of these boundaries updates its section. Every test below runs with `npx vitest run src/relay`,
in CI on each push.

## Boundaries

B10 chat vendor ↔ relay · B11 relay ↔ box. The numbers continue those of `cerase-core`, whose own boundaries
are outside this file.

### T-HOOK-1 — B10, spoofing

Asset: an assistant's conversation. STRIDE: spoofing.

Somebody who is not the vendor posts a message to the relay's public address, or posts an old one again.
**Control:** Telegram's secret and Slack's signature on the raw body are compared in constant time before the
body is read; a Slack request older than five minutes is refused. **Verify:** `src/relay/channels.test.ts`
(«answers 401 before parsing the body for a wrong or missing secret»), `src/relay/slack.test.ts` («refuses a
forged, unsigned, late or altered request before it looks for a box», «refuses everything while the relay has no
signing secret»), `src/relay/telegram.test.ts` («answers 401 for a wrong, missing or unset secret and delivers
nothing»).

### T-LINK-1 — B10, spoofing

Asset: a person's chat or a company's workspace. STRIDE: spoofing.

A person is led to link their chat or workspace to a company that is not theirs. **Control:** the company's name,
which the box cannot change, is shown before consent, and a workspace or a chat that belongs to one machine is
refused to another. **Verify:** `src/relay/linking.test.ts` («names the company in the chat, shows the account to
the machine, and opens the chat only once both said yes», «ends the link when the person in the chat says it was
not them»), `src/relay/slack-install.test.ts` («names the company, asks Slack for consent, and gives the token to
the machine once», «refuses a workspace that belongs to another machine, and lets its own machine link it again»),
`src/relay/discord-install.test.ts` («names the company, asks Discord for consent with the server permissions, and
binds the server once», «refuses a server bound to another machine, does not make the bot leave, and lets its own
machine link it again»).

### T-LINK-2 — B10, spoofing

Asset: a pairing link. STRIDE: spoofing.

Somebody uses a link meant for another person. **Control:** a link is valid once, for ten minutes, in the chat or
browser that opened it, and a chat opens only after the signed-in person confirms it. **Verify:**
`src/relay/linking.test.ts` («refuses an expired, a used and an invented code with the same words», «takes the
answer only from the chat that opened the code»), `src/relay/slack-install.test.ts` («refuses a return without the
cookie, or with another browser's, before it asks Slack anything», «refuses a link another browser already opened, a
made-up one, and one that expired»), `src/relay/discord-install.test.ts` («refuses a return without the cookie, or
with another browser's, before it asks Discord anything», «refuses another browser's link, a made-up one, and one
that expired», «refuses a code or state of one kind by the other»), `src/relay/store.test.ts` («uses a link code
once, only on its channel and only within ten minutes, and once under twenty uses»).

### T-BOX-1 — B11, spoofing

Asset: a machine's identity. STRIDE: spoofing.

A box connects as another customer's machine, or replays a proof it recorded. **Control:** each connection signs
a fresh challenge that names the copy; the relay finds the machine from its key, and the box never states who it
is. **Verify:** `src/relay/handshake.test.ts` («refuses a proof with the wrong signature, copy, version, nonce, key
id or key», «refuses a proof recorded on copy A when it is presented to copy B», «does not accept a nonce twice»),
`src/relay/client.test.ts` («refuses a challenge that names another copy»), `src/relay/store.test.ts` («refuses a key
id that another machine holds, and counts in the log the routes its keys cannot open»).

### T-BOX-2 — B11, elevation of privilege

Asset: another customer's chat. STRIDE: elevation of privilege.

A box under somebody else's control writes, edits, deletes or reads a file in a chat that is not its own.
**Control:** the route's owner is checked on every operation, vendor ids leave the relay only as sealed references
bound to their route, and the operations are a fixed list. A Discord webhook the box asks to delete is read from
Discord first and must be in the channel of the box's own route. **Verify:** `src/relay/server.test.ts` («refuses an
operation on another machine's route and on a missing route alike, without calling the vendor»),
`src/relay/guard.test.ts` («keeps two machines in one chat apart, refuses foreign refs and ids, and returns only
refs», «refuses a message or a file named without its ref»), `src/relay/files.test.ts` («gives one machine's file to
no other, and nothing without a ticket or to a machine whose chat was removed»), `src/relay/discord-install.test.ts`
(«refuses machine B in machine A's server and a user outside the server», «refuses to delete another channel's
webhook and leaves both routes alone», «reads missed messages for this machine's Discord route only, with a valid
after id»).

### T-BOX-3 — B11, information disclosure

Asset: a person's message. STRIDE: information disclosure.

A message reaches the wrong box. **Control:** one lookup gives one route or none, and the box does not hand on a
route it does not know. **Verify:** `src/relay/store.test.ts` («gives two machines in one chat with different topics
their own routes and keeps them apart»), `src/relay/linking.test.ts` («lets one Telegram account work with two
companies, each in its own topics»), `src/relay/chats.test.ts` («reaches the assistant its route belongs to, and
nobody else», «waits for a route the configuration does not name yet»).

### T-USE-1 — B10, denial of service

Asset: the vendor's limit, which every customer shares. STRIDE: denial of service.

One customer's traffic uses up the limit and the others' answers wait. **Control:** machines take turns, answers
start before statuses, and a machine has at most 200 calls waiting. **Verify:** `src/relay/pacer.test.ts` («gives a
newly queued machine a turn within two calls», «rejects the 201st waiting call of a machine as busy and still
accepts another machine»), `src/relay/server.test.ts` («paces operations across machines, keeps 200 waiting per
machine and answers the rest busy»).

### T-USE-2 — B11, denial of service

Asset: the relay's memory and connections. STRIDE: denial of service.

A box sends frames that are too large or malformed, or more operations than the relay can hold. **Control:** limits
on the frame, on the operations remembered and on a file's size; a connection that breaks the protocol is closed.
**Verify:** `src/relay/server.test.ts` («closes with 4400 for an oversized, invalid, binary, unknown or incomplete
frame, and ignores extra fields», «keeps at most 10,000 operation ids per machine and forgets the oldest finished
first»), `src/relay/files.test.ts` («refuses a file over the channel's limit before any byte moves», «stops reading a
file that is larger than the machine asked for»).

### T-DATA-1 — B10, information disclosure

Asset: tokens, message text, chat and workspace ids. STRIDE: information disclosure.

A secret or a text is written to a log or an error, or a copy of the database names who writes to whom. **Control:**
vendor addresses and bodies are removed before logging; no message is stored; ids are kept as keyed hashes and
sealed values. **Verify:** `src/relay/store.test.ts` («keeps no workspace, chat, topic or link code readable in any
row of any table», «keeps every planted id, code and key out of the captured logs and errors»),
`src/relay/channels.test.ts` («delivers a hook update to the box and sends the box's reply to Telegram without
leaking secrets»), `src/relay/telegram.test.ts` («logs one info line per routed update with machine, channel, result
and duration, and no private data»), `src/relay/slack.test.ts` («logs the machine and the result, and nothing Slack
sent»), `src/relay/discord.test.ts` («keeps the token, client secret, message text and Discord ids out of the
logs»), `src/relay/app.test.ts` («never logs the admin token, a key or the database password»).

### T-ADMIN-1 — B11, elevation of privilege

Asset: the list of machines and keys. STRIDE: elevation of privilege.

Somebody without the console's credential adds a machine, a key or a channel's app. **Control:** administration has
its own port and a bearer token compared in constant time. **Verify:** `src/relay/app.test.ts` («refuses every
administration path without the right bearer token and changes nothing»), `src/relay/channels.test.ts` («refuses every
channel administration call without the right bearer token and changes nothing»).

## Outside this model

Who linked a chat, when and with which account is recorded by the box, and is `cerase-core`'s to test.
