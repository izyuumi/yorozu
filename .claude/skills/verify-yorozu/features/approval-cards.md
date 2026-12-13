# Approval cards

A reply can carry a card (`presentation`): a titled, read-only block of text, tables, charts and notes under the agent's message ([Cards](../../../../docs/ios-relay-contract.md#cards-presentation)). The plugin leaves buttons, selects and approval ids out of a card, so nothing in a card approves or denies an action today; the one card with actions is the sign-in card ([ChatGPT sign-in](./sign-in.md)). When a Hermes run asks for an approval, the host denies it and the reply says so in a line starting "Denied:".

Proof status: nothing here is proven. No recipe below has been run to green.

## Sub-features

- `card-shown` shows a reply's card under its text, live.
- `card-history` shows the same card after a relaunch, from the `history` page.
- `card-no-actions` shows no button for a card whose source had buttons or an approval id.
- `approval-denied` shows the "Denied: … needed an approval Yorozu can't show yet." line when a Hermes run asks for an approval.

## How to get to it (user POV)

- Ask the agent for something it answers with a card (a table, a chart). The card appears under the reply.
- Close and reopen the app, open the conversation: the card is still there.
- On the Hermes backend, ask for something that needs an approval: the reply names what was denied.

## Driving it with bin/drive

Preconditions:

- Paired (`bin/drive pair`).
- A host that can send a card. Neither host of this skill can yet: the fake host does not list the `presentation` capability and plays only `testdata/chat-turn/` traces, none of which carries a card; the isolated gateway's fixed reply backend answers with plain text.

- **Blocked: `card-shown`, `card-history`, `card-no-actions`.** They need a fake-host turn that replays the plugin's card fixture (`plugins/openclaw-yorozu/test/fixtures/genui-wire.json`) with `presentation` listed in the host's capabilities. Until a helper does that, report these as not driven, with this precondition.
- **Blocked: `approval-denied`.** It needs the Hermes backend, which the isolated profile does not run (see Gotchas in [Send and get a reply](./send-and-reply.md)).
- **When unblocked.** Send the message, `bin/drive wait` for the card's title, `bin/drive screenshot card`, `bin/drive relaunch`, open the conversation and wait for the title again. For `card-no-actions`, require that the action's `ui.json` holds no button inside the card.

## Gotchas

- The card of a sign-in turn lives only on the live reply; `history` gives the redacted text and no card. Do not use the sign-in card to prove `card-history`.
- Card text is the agent's. Use a fixture with synthetic text, never a real conversation.
- An approval push class exists at the relay and the Live Activity has a needs-you row for it, but the plugin never sends that class. There is nothing to drive there until it does; see Not covered yet in [the index](./README.md).
