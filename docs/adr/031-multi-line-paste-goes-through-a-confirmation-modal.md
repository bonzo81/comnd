# 031. Multi-line paste goes through a confirmation modal

Date: 2026-12-06

Status: Proposed

Intended path: `docs/adr/031-multi-line-paste-goes-through-a-confirmation-modal.md`

## Context

Two different paste paths reach the remote, and neither gates the text.

`pasteClipboard()` (`src/components/terminal-view.ts:634`) serves `Ctrl+V` and the context menu. It calls `controller.paste(text)` (`src/lib/suggestion-controller.ts`), which sends the string and `shadowBuffer.appendAll`es it whole — newlines included.

Every other route is not intercepted at all. `Ctrl+Shift+V`, middle-click and drag-and-drop are handled by xterm's own paste, which arrives at `terminal.onData` and goes to `controller.keyIn`. `defaultRoute`'s multi-character branch keeps only characters at or above code 32, so the newlines are dropped and 200 pasted lines arrive in the shadow buffer as one unbroken string.

Neither path resets the shadow buffer, because the reset fires only when the key event is exactly `"\r"` and a paste arrives as one chunk.

The remote, meanwhile, treats every newline as a command boundary. `conf t` on IOS, NX-OS config mode and TMOS accept each line as a change as it arrives. Bracketed paste protects bash and some Junos shells; it is not implemented by Cisco IOS, NX-OS or TMOS, so pasting a block from a runbook there executes every line without review.

`docs/specs/02-technical-architecture.md` §7 says pasted text is "sent to the SSH channel and added to shadow buffer in full", which is true only of the `Ctrl+V` route, and the same spec says the shadow buffer is single-line and reset on Enter. The paste path already contradicts the model it is documented against.

## Options considered

- **Keep sending in full and document it as designed.** Rejected: it executes commands the user never read, and leaves the local line model wrong.
- **Strip line breaks on paste.** Rejected: silently changes the text the user copied, so a pasted config block becomes one malformed command.
- **Confirm with a yes/no dialog.** Rejected: it can only accept or abandon the text, so a wrong line means cancel, retype the paste in an editor, and copy again.
- **Gate inside `SuggestionController.paste` only.** Rejected: the native paste routes never reach it.
- **Modal with an editable text box, offering edit, cancel or send.** Chosen.

## Decision

Every paste route passes one gate before anything is sent. A capture-phase `paste` listener on the terminal element covers `Ctrl+V`, `Ctrl+Shift+V`, middle-click and any OS paste; `dragover` and `drop` cover drag-and-drop. The existing `Ctrl+V` key handler routes into the same gate. The handler calls `stopImmediatePropagation()` so xterm cannot transmit the text before the decision is made.

The gate fires when the pasted text contains CR or LF. Single-line pastes are unchanged: they go straight through with no modal. Multi-line pastes open a modal holding the text in an editable textarea, with **Send** and **Cancel**. Send transmits the text as it stands in the box — edited or not, including any line breaks the user chose to keep — and mirrors exactly that text into the shadow buffer. Cancel sends nothing and leaves the buffer untouched.

The newline check runs once, on the clipboard text. Re-checking the edited text would trap the user in a loop, and they have already seen it.

A paste at an interactive auth prompt or a detected secret prompt uses the same modal, with the text visible and editable. This is deliberate: the same review step applies to every paste, and a separate secret path would be a second code route to maintain and test.

## Consequences

- Easier: no multi-line paste executes before the user has seen it. One path serves every paste route, so the native route stops silently dropping newlines and the shadow buffer matches what the remote received.
- Harder: a password pasted at a prompt is now displayed in a modal. Nothing displayed it before, so this is new exposure to screenshots, screen sharing and anyone reading the screen. Masking the field while keeping editing would be the follow-up if that becomes a concern.
- Rules out: paste-through for any text containing a line break, and a separate code path for secret pastes.
- Documentation: spec 02 §7 is rewritten to describe the gate rather than "sent in full"; the copy/paste section of `docs/user-guide/10-troubleshooting.md` mentions the modal.
- Tests: a unit test on the gate decision covers `\r`, `\n`, `\r\n` and no line break; a controller test proves Send transmits the edited text and the buffer matches it; a smoke scenario pastes two lines, asserts nothing reaches the mock host before Send, then asserts both lines arrive.
