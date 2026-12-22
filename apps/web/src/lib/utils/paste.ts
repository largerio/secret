/**
 * The files a paste attaches to the note: none when text comes with them,
 * which is left to the field it goes to. A spreadsheet's cells, or a
 * document's words, are copied as an image too.
 *
 * Files copied in a file manager come without text: it writes their names or
 * their paths beside them, which browsers keep from pages.
 */
export function pastedFiles(clipboard: DataTransfer | null): File[] {
	if (!clipboard || clipboard.getData("text/plain").trim()) return [];
	return Array.from(clipboard.files);
}
