/**
 * Text for VS Code notifications (CWE-94). A notification is not Markdown, but VS Code does turn
 * `[label](target)` with an http(s), command or file target into a link. Text from session logs,
 * local files, the network or error messages may not add such a link.
 */

/**
 * `message` with every `](` split by a space, so VS Code finds no link in it. All other text stays
 * as it is: backslash escapes would be shown literally. Pass the complete message, because a link
 * could otherwise be put together from two values. Modal dialogs show plain text and don't need it.
 */
export function plainNotificationText(message: string): string {
	return message.replaceAll('](', '] (');
}
