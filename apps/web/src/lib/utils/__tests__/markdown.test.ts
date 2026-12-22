import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../markdown.js";

/** What a note shows, as elements to look into. */
async function shownBy(source: string): Promise<HTMLElement> {
	const shown = document.createElement("div");
	shown.innerHTML = await renderMarkdown(source);
	return shown;
}

/** The tags of what a note shows, each once. */
function tagsOf(shown: HTMLElement): string[] {
	return [...new Set([...shown.querySelectorAll("*")].map((element) => element.localName))];
}

describe("renderMarkdown", () => {
	it("renders markdown to HTML", async () => {
		const html = await renderMarkdown("# Title\n\nSome **bold** text.");
		expect(html).toContain("<h1>Title</h1>");
		expect(html).toContain("<strong>bold</strong>");
	});

	it("returns an empty string for empty input", async () => {
		expect(await renderMarkdown("")).toBe("");
	});

	it("keeps everything Markdown writes", async () => {
		const html = await renderMarkdown(
			[
				...[1, 2, 3, 4, 5, 6].map((level) => `${"#".repeat(level)} H${String(level)}`),
				"**bold** *italic* ~~struck~~ `code`  \nnext line",
				'[link](https://example.com "Title") https://example.org',
				"- item",
				"3. third",
				"- [x] done\n- [ ] to do",
				"> quote",
				"```js\nlet a = 1;\n```",
				"---",
				"| left | centred |\n| --- | :-: |\n| 1 | 2 |",
			].join("\n\n"),
		);

		for (const level of [1, 2, 3, 4, 5, 6]) {
			expect(html).toContain(`<h${String(level)}>H${String(level)}</h${String(level)}>`);
		}
		expect(html).toContain(
			"<strong>bold</strong> <em>italic</em> <del>struck</del> <code>code</code><br>next line",
		);
		expect(html).toContain('<a href="https://example.com" title="Title">link</a>');
		expect(html).toContain('<a href="https://example.org">https://example.org</a>');
		expect(html).toContain("<ul>\n<li>item</li>\n</ul>");
		expect(html).toContain('<ol start="3">\n<li>third</li>\n</ol>');
		expect(html).toContain("<ul>\n<li>☑ done</li>\n<li>☐ to do</li>\n</ul>");
		expect(html).toContain("<blockquote>\n<p>quote</p>\n</blockquote>");
		expect(html).toContain("<pre><code>let a = 1;\n</code></pre>");
		expect(html).toContain("<hr>");
		expect(html.replaceAll("\n", "")).toContain(
			'<table><thead><tr><th>left</th><th align="center">centred</th></tr></thead>' +
				'<tbody><tr><td>1</td><td align="center">2</td></tr></tbody></table>',
		);
	});

	it.each([
		"<p>H<sub>2</sub>O, x<sup>2</sup>, <kbd>Ctrl</kbd>, <mark>m</mark>, <q>q</q></p>",
		"<p><b>b</b>, <i>i</i>, <u>u</u>, <s>s</s>, <strike>k</strike>, <ins>ins</ins><br>next</p>",
		"<p><small>s</small>, <big>b</big>, <samp>s</samp>, <var>v</var>, <tt>t</tt>, <cite>c</cite></p>",
		'<p><abbr title="Virtual private network">VPN</abbr>, <font>f</font>, <span>s</span>, a<wbr>b</p>',
		"<details open><summary>Show</summary>the password</details>",
		'<ol type="a" reversed><li value="4">four</li></ol>',
		'<table><caption>c</caption><colgroup><col></colgroup><tbody><tr><td colspan="2" rowspan="2">1</td></tr></tbody><tfoot><tr><td>2</td></tr></tfoot></table>',
		'<p dir="rtl" lang="ar">نص</p>',
		"<figure>f<figcaption>c</figcaption></figure>",
		"<dl><dt>Login</dt><dd>bob</dd><dt>Password</dt><dd>hunter2</dd></dl>",
		"<div>1 < 2, a <- b &amp; c</div>",
	])("keeps what people write in HTML, having no other way: %s", async (html) => {
		const shown = await shownBy(html);
		const written = document.createElement("div");
		written.innerHTML = html;
		expect(shown.innerHTML.trim()).toBe(written.innerHTML);
	});

	// "Login: bobPassword: hunter2"
	it.each([
		...["address", "article", "aside", "center", "div", "footer", "header", "hgroup"],
		...["main", "nav", "section"],
	])("keeps the words of one <%s> apart from the next's", async (tag) => {
		const shown = await shownBy(`<${tag}>Login: bob</${tag}><${tag}>Password: hunter2</${tag}>`);
		const blocks = [...shown.querySelectorAll(tag)].map((block) => block.textContent);
		expect(blocks).toEqual(["Login: bob", "Password: hunter2"]);
	});

	// The author of a note is not the instance, and the reader trusts the page:
	// what asks for something, or covers it, is no part of a note.
	it.each([
		'<form action="/"><input type="password" name="p"><button>Unlock</button></form>',
		"<fieldset><legend>Password</legend><select><option>b</select></fieldset>",
		"<dialog open>Your session is over</dialog>",
		'<iframe src="https://example.com"></iframe>',
		'<object data="/"></object><embed src="/">',
		'<svg><rect width="9" height="9"/></svg>',
		"<menu>Delete</menu>",
	])("shows as it was typed what could pass for the page: %s", async (html) => {
		for (const source of [html, `Note: ${html}`]) {
			const shown = await shownBy(source);
			expect(shown.textContent?.trim()).toBe(source);
			expect(["p", "pre code"]).toContain(tagsOf(shown).join(" "));
		}
	});

	it("lends a note none of the app's own styles, nor HTML's own ways to draw a page", async () => {
		const attributes =
			'class="card pop" id="note-label" name="n" style="position:fixed;inset:0" hidden popover ' +
			'role="dialog" aria-label="Unlock" data-testid="note" tabindex="0" onclick="alert(1)" ' +
			'width="100%" height="400" bgcolor="#4f46e5" background="https://example.com/b.png"';
		const shown = await shownBy(
			[
				`<p ${attributes}>Password needed</p>`,
				`<div ${attributes}>Session over</div>`,
				`<a ${attributes} href="https://example.com">Unlock</a>`,
				`<table ${attributes}><tr ${attributes}><td ${attributes}>Panel</td></tr></table>`,
				`<font ${attributes} size="7" color="red">Warning</font>`,
			].join("\n\n"),
		);

		const elements = [...shown.querySelectorAll("*")];
		expect(tagsOf(shown).sort()).toEqual(["a", "div", "font", "p", "table", "tbody", "td", "tr"]);
		expect(elements.flatMap((element) => element.getAttributeNames())).toEqual(["href"]);
		// Only the look goes: a note keeps its words.
		const words = ["p", "div", "a", "td", "font"].map(
			(tag) => shown.querySelector(tag)?.textContent,
		);
		expect(words).toEqual(["Password needed", "Session over", "Unlock", "Panel", "Warning"]);
	});

	it.each([
		...["Password: <hunter2>", "Use the <api-key> you were given", "<user>:<password>"],
		// Browsers know some of these, not all the same, and hide the words of a few.
		...["Paste the <image> here, <install> it", "Connect to <rp> with the password hunter2"],
		...["The <title> of the page", "A <script> or a <textarea>, never closed"],
		...["a <?hunter2?> b", "a <!PASSWORD hunter2> b", "<key><![CDATA[hunter2&<x]]></key>"],
		// Not all marked leaves as it is goes by in tags.
		...["i<a.length", 'a <b c="hunter2', "</ hunter2>"],
	])("shows words between angle brackets that are no HTML a note takes: %s", async (source) => {
		const shown = await shownBy(source);
		expect(shown.textContent?.trim()).toBe(source);
		expect(tagsOf(shown)).toEqual(["p"]);
	});

	// Read as HTML, each would lose some of its words, or all of them.
	it.each([
		"<?php\ndefine('DB_USER', 'bob');\n\ndefine('DB_PASSWORD', 'hunter2');\n$a = $b->c;",
		'<component name="db">\n  <option name="PASSWORD" value="hunter2" />\n</component>',
		"<div>\nHost: <base_url>, db: <table_name>, password: <password> &amp; more\n</div>",
		"<p>Ask <user@example.com>, <p.x> or <série></p>",
		"<!DOCTYPE note [<!ENTITY password 'hunter2'>]>",
		"<script>\nfor (let i = 0; i<a.length; i++) log('hunter2');\n</script>",
		"<textarea>if (a<b && c>d) hunter2</textarea>",
		"<div>if (a<b && c>d) hunter2</div>",
		'<div>\n<a href="https://example.com>hunter2</a>\n</div>',
		"<title>hunter2",
		"<!-- hunter2",
	])(
		"shows a block that is no HTML a note takes as it was typed, line by line: %s",
		async (source) => {
			const shown = await shownBy(`${source}\n`);
			expect(tagsOf(shown)).toEqual(["pre", "code"]);
			expect(shown.textContent?.trim()).toBe(source);
		},
	);

	it("goes on after what it shows as it was typed", async () => {
		const html = await renderMarkdown("<title>\n\nThe **password** is hunter2.\n\n<plaintext>");
		expect(html).toContain("<p>The <strong>password</strong> is hunter2.</p>");
	});

	it("leaves comments out", async () => {
		expect(await renderMarkdown("a <!-- <b> --> b")).toBe("<p>a  b</p>\n");
		expect(await renderMarkdown("<!-- a\n<password> -->\n\nb")).toBe("<p>b</p>\n");
	});

	// Where a browser ends each of them, sooner than one would think.
	it.each(["<!--> <hunter2> -->", "<!---> <hunter2> -->", "<!-- a --!> <hunter2> -->"])(
		"hides nothing that follows a comment: %s",
		async (source) => {
			const shown = await shownBy(source);
			expect(tagsOf(shown)).toEqual(["pre", "code"]);
			expect(shown.textContent?.trim()).toBe(source);
		},
	);

	it.each([
		["<code>if (a<b && c>d)</code>", "if (a<b && c>d)", "code"],
		["<kbd><</kbd> or <kbd>&lt;</kbd>", "< or <", "kbd"],
		["`<b>` and `<password>`", "<b> and <password>", "code"],
	])("shows code as it was typed: %s", async (source, words, tag) => {
		const shown = await shownBy(source);
		expect(shown.textContent?.trim()).toBe(words);
		expect(tagsOf(shown)).toEqual(["p", tag]);
	});

	it.each([
		["a link to it", "![A diagram](https://example.com/d.png)", "A diagram", true],
		["a link to it, on any protocol", "![A diagram](//example.com/d.png)", "A diagram", true],
		["its address, without a description", "![](https://example.com/d.png)", undefined, true],
		["its address, with a blank description", "![ ](https://example.com/d.png)", undefined, true],
		["a link to it, in HTML", '<img src="https://example.com/d.png" width="9">', undefined, true],
		["its description alone in a link", "[![A](https://example.com/d.png)](/b)", "A", false],
		["its address in a link", "[![](https://example.com/d.png)](/b)", undefined, false],
		[
			"its description, in the note",
			"![A diagram](data:image/png;base64,iVBO=)",
			"A diagram",
			false,
		],
		["its type, in the note", "![](data:image/png;base64,iVBO=)", "data:image/png", false],
		["its description, on no site", "![A diagram](d.png)", "A diagram", false],
		["its address, on no site", "![](d.png)", "d.png", false],
		["its address, on a disk", "![](file:///srv/d.png)", "file:///srv/d.png", false],
		["its address, on another", "![](C:\\Users\\bob\\d.png)", "C:%5CUsers%5Cbob%5Cd.png", false],
		["its description, nowhere", '<img alt="A diagram">', "A diagram", false],
	])("shows an image as %s", async (_what, source, words, linked) => {
		const address = /(?:https:)?\/\/[^)"]+\.png/.exec(source)?.[0];
		const shown = await shownBy(source);

		expect(shown.querySelector("img")).toBeNull();
		expect(shown.textContent?.trim()).toBe(words ?? address);
		const links = [...shown.querySelectorAll("a")].map((a) => a.getAttribute("href"));
		expect(links).toEqual(linked ? [address] : source.startsWith("[") ? ["/b"] : []);
	});

	it("keeps an image's title on the link to it", async () => {
		expect(await renderMarkdown('![A](https://example.com/a.png "Its title")')).toBe(
			'<p><a href="https://example.com/a.png" title="Its title">A</a></p>\n',
		);
	});

	// The page's address holds the note's key: a link to it would replace it.
	it.each([
		...["[**Top**](#top)", "[**Top**]()", "[**Top**](?)", "[**Top**](?a=1#top)"],
		...["[**Top**](&#1;#top)", '<a href=" #top"><strong>Top</strong></a>'],
		// Its protocol without its slashes: an address relative to the page.
		...[`[**Top**](${location.protocol}#top)`, `[**Top**](${location.protocol})`],
		// And those that lead nowhere at all.
		...["[**Top**](https://)", "<a><strong>Top</strong></a>"],
		'<a href="javascript:alert(1)"><strong>Top</strong></a>',
	])("takes the address off a link that leaves the reader where they are: %s", async (source) => {
		expect(await renderMarkdown(source)).toBe("<p><a><strong>Top</strong></a></p>\n");
	});

	it("makes no link of an image whose address is the page's own", async () => {
		expect(await renderMarkdown(`![Top](${location.protocol}#top)`)).toBe("<p>Top</p>\n");
	});

	// The instance's home among them: it is the page a note is written on, and
	// its preview shows the links its reader will have.
	it.each([
		...["https://example.com/a?b#c", "http://example.com", "//example.com", "mailto:a@b.c"],
		...["/other", "/", "./", "/#top", location.origin, location.href],
	])("keeps a link that leads elsewhere: %s", async (address) => {
		expect(await renderMarkdown(`[Go](${address})`)).toBe(`<p><a href="${address}">Go</a></p>\n`);
	});

	it("shows an address the page won't open, beside the words that would hide it", async () => {
		expect(await renderMarkdown("[**Production**](postgres://bob:p<w@db/prod?a=1&amp=2)")).toBe(
			"<p><strong>Production</strong> (postgres://bob:p&lt;w@db/prod?a=1&amp;amp=2)</p>\n",
		);
		expect(await renderMarkdown("[Go](javascript:alert(1))")).toBe(
			"<p>Go (javascript:alert(1))</p>\n",
		);
		expect((await shownBy("<ssh://bob@example.com>")).textContent).toBe("ssh://bob@example.com\n");
	});
});
