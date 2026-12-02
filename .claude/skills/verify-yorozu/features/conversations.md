# Conversations

The user creates, renames, archives and searches conversations from the conversation list, and the host keeps the same list (a second device or a relaunch sees it).

Proof status: unproven. `conv-new`, `conv-rename`, `conv-archive`, and `conv-search` are for later PRs.

## Sub-features

- `conv-new` creates a conversation.
- `conv-rename` renames it.
- `conv-archive` archives it and shows it under Archived.
- `conv-search` finds a message by text.

## How to get to it (user POV)

- Conversation list: New (`conversations.new`), a row's context menu for Rename and Archive, Archived (`conversations.archived`), the search field.

## Driving it with bin/drive

Preconditions:

- Paired; `send-and-reply` done once so a conversation with known text exists.

- **New.** Tap `conversations.new`. The composer opens. Send the known message as in `send-and-reply` so the new chat appears in the list.
- **Rename.** Open the row's context menu with `bin/drive press '<row label from ui.json>'`, choose Rename, type into `conversations.rename.field`, confirm. The row shows the new title.
- **Archive.** Context menu, Archive. The row leaves the list and appears under `conversations.archived`.
- **Search.** Type `verify ping` into search. A `search.result.<id>` row appears for that message.
- **Host side.** Run `bin/drive background` then `bin/drive relaunch`. Check that the renamed title and archived state come back from the host.

## Gotchas

- Context menus need a long press in the runner, not a tap.
