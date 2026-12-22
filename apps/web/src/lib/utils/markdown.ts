import type { Tokens } from "marked";

/**
 * The HTML a note may hold: the tags Markdown writes, and those people write in
 * Markdown for want of a syntax. Any other shows as it was typed.
 *
 * The author of a note is not the instance, and nothing in a note may pass for
 * the page around it: a form could ask for a password on the app's own origin,
 * or a `<dialog>` cover the page.
 */
const TAGS = new Set([
	...["h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "blockquote", "pre", "code"],
	...["strong", "em", "del", "a", "img", "ul", "ol", "li", "dl", "dt", "dd"],
	...["table", "caption", "colgroup", "col", "thead", "tbody", "tfoot", "tr", "th", "td"],
	...["b", "i", "u", "s", "strike", "ins", "mark", "sub", "sup", "kbd", "samp", "var", "tt"],
	...["cite", "q", "abbr", "small", "big", "font", "span", "wbr", "details", "summary"],
	...["figure", "figcaption", "div", "center", "address", "article", "aside", "footer"],
	...["header", "hgroup", "main", "nav", "section"],
]);

/**
 * What stays of their attributes: what says something, rather than how it
 * looks. `class` would lend a note the app's own buttons and panels.
 */
const ATTRIBUTES = [
	...["href", "src", "alt", "title", "align", "start", "type", "reversed", "value"],
	...["open", "colspan", "rowspan", "dir", "lang"],
];

/**
 * A comment, up to where a browser ends it or, left open, to the end of the
 * text; or a tag written in full: its name, then its attributes.
 */
const MARKUP =
	/<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<\/?([a-z][a-z0-9]*)(?:\s+[a-z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/gi;

const escapeTags = (text: string) => text.replaceAll("<", "&lt;");
const escapeText = (text: string) => escapeTags(text.replaceAll("&", "&amp;"));

/**
 * A piece of HTML from a note: as it is when it holds TAGS and nothing else, or
 * else as it was typed. Taken for HTML, "<password>" would vanish, and "<?php"
 * or a quote left open take what follows along.
 */
function htmlOf({ text, block }: Tokens.HTML | Tokens.Tag): string {
	const rest = text.replace(MARKUP, (markup, tag?: string) => {
		const taken = tag === undefined ? /--!?>$/.test(markup) : TAGS.has(tag.toLowerCase());
		return taken ? " " : markup;
	});
	if (!/<[a-z/!?]/i.test(rest)) return text;
	return block ? `<pre><code>${escapeText(text)}</code></pre>\n` : escapeText(text);
}

/**
 * The words shown for an image: its description, or else its address, in a
 * link to it when it is on the web. The page shows no image: its policy would
 * load one from the instance only, and one held in the note, which says its
 * type here, could draw the page's own dialogs.
 */
function wordsOf(image: HTMLImageElement): string | Node {
	const address = image.getAttribute("src") ?? "";
	const words = image.alt.trim() || address.replace(/^(data:[^;,]*).*$/is, "$1");
	if (!/^(?:https?:)?\/\//i.test(address) || image.closest("a")) return words;
	const link = document.createElement("a");
	link.href = address;
	if (image.title) link.title = image.title;
	link.textContent = words;
	return link;
}

/**
 * Whether a link leads away from the note it is in. "#top" does not, nor
 * "https:#top", which browsers read as the same: a note has no part to go to,
 * and the page's address would lose the note's key. It is read as it will be
 * on a note's page: a preview is on the instance's home, which a note may well
 * link to.
 */
function leadsAway(link: HTMLAnchorElement): boolean {
	const note = new URL("/a-note", location.origin);
	try {
		const { origin, pathname } = new URL(link.getAttribute("href") ?? "", note);
		return origin !== note.origin || pathname !== note.pathname;
	} catch {
		return false; // No address a browser can read.
	}
}

/**
 * Render markdown to sanitized HTML. marked and DOMPurify are lazy-imported so
 * the markdown pipeline stays out of the initial bundle — it only loads when a
 * markdown note is previewed or viewed. DOMPurify sanitizes in the page's own
 * DOM: the app only ever renders in the browser.
 */
export async function renderMarkdown(text: string): Promise<string> {
	const [{ Marked }, { default: DOMPurify }] = await Promise.all([
		import("marked"),
		import("dompurify"),
	]);
	// marked writes what a renderer answers `false` for.
	const marked = new Marked({
		renderer: {
			html: htmlOf,
			// Within `<code>` or `<kbd>`, marked leaves the text unescaped. A "<" there
			// is no tag: marked would have made it a token of its own.
			text: (token) =>
				"escaped" in token && token.escaped === true ? escapeTags(token.text) : false,
			// A box to tick would be a control of the page's.
			checkbox: ({ checked }) => (checked ? "☑ " : "☐ "),
			// An address the page won't open goes beside the words, which would hide it.
			link(token) {
				const { href, tokens } = token;
				if (token.text === href || DOMPurify.isValidAttribute("a", "href", href)) return false;
				return `${this.parser.parseInline(tokens)} (${escapeText(href)})`;
			},
		},
	});
	const note = DOMPurify.sanitize(marked.parse(text, { async: false }), {
		ALLOWED_TAGS: [...TAGS],
		ALLOWED_ATTR: ATTRIBUTES,
		ALLOW_ARIA_ATTR: false,
		ALLOW_DATA_ATTR: false,
		// Any address of an image, which words replace.
		ADD_URI_SAFE_ATTR: ["src"],
		RETURN_DOM: true,
		// Null without a document to read it in, which a page always has.
	}) as Element;
	for (const image of note.querySelectorAll("img")) {
		image.replaceWith(wordsOf(image));
	}
	for (const link of note.querySelectorAll("a")) {
		if (!leadsAway(link)) link.removeAttribute("href");
	}
	return note.innerHTML;
}
