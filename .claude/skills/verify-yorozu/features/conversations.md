# Conversations

The user creates, renames, archives and searches conversations from the conversation list, and the host keeps the same list (a second device or a relaunch sees it).

The fake-host recipe passed in `run-LegPJm` through archived search and the host's archived-list check. See [expanded fake-host run](README.md#expanded-fake-host-run).

## Sub-features

- `conv-new` creates a conversation.
- `conv-rename` renames it.
- `conv-archive` archives it and shows it under Archived.
- `conv-search` finds a message by text.

## How to get to it (user POV)

- Conversation list: New (`conversations.new`), a row's context menu for Rename and Archive, Archived (`conversations.archived`), the search field.

## Driving it with bin/drive

Fake host, paired: `bin/drive conversations`. The manual gateway steps follow.

Preconditions:

- Paired; `send-and-reply` done once so a conversation with known text exists.

- **New.** Tap `conversations.new`. The composer opens. Send the known message as in `send-and-reply` so the new chat appears in the list.
- **Rename.** Open the row's context menu with `bin/drive press '<row label from ui.json>'` and choose Rename. In the Rename Conversation alert, select the field by `conversations.rename.field` or its Title placeholder. Replace the whole value, confirm Rename and check the new row title.
- **Archive.** Context menu, Archive. The row leaves the list and appears under `conversations.archived`.
- **Search.** Type `verify ping` into search. A `search.result.<id>` row appears for that message.
- **Host side.** Run `bin/drive background` then `bin/drive relaunch`. Check that the renamed title and archived state come back from the host.

## Gotchas

- Context menus need a long press in the runner, not a tap.

## Device-origin organization

A thread retains its initial sending device even when it is continued from a different device. The list shows the origin once (as a row label or a device-section heading). Manual folders remain independent. Unknown origins remain unattributed. Opening a thread always shows all messages in chronological order without device labels or filters.

Verification recipe: use two synthetic paired clients with distinct names. Start a thread on the first, send a reply from the second, and open the list on both clients. Verify the same origin label before and after the reply; switch to device sections and confirm that the entire thread stays under the original device. Filter to the second device and confirm it is absent; restore All, open the thread, and confirm both clients’ messages and agent replies remain in order. Check an older unattributed thread does not acquire a device when continued. Exercise relaunch and a device rename. Windows component regression and native model tests cover portions of this recipe; an installed two-device proof is still required.
