import { html, raw } from "hono/html";

/**
 * What the page reads of a JSON Schema. The API's bodies are flat: a field
 * that held an object or a list would need the page to show what is in it.
 * reference.test.ts fails on a schema that says more than this.
 */
interface Schema {
	/** Several when a value may be of any: `["string", "null"]`. */
	readonly type?: string | readonly string[];
	readonly format?: string;
	readonly description?: string;
	readonly minLength?: number;
	readonly maxLength?: number;
	readonly minimum?: number;
	readonly maximum?: number;
	readonly pattern?: string;
	readonly enum?: readonly unknown[];
	readonly default?: unknown;
	readonly example?: unknown;
	/** `{}`: no value fits, so the field is never sent. */
	readonly not?: object;
}

interface BodySchema extends Schema {
	readonly properties?: Readonly<Record<string, Schema>>;
	readonly required?: readonly string[];
	readonly anyOf?: readonly BodySchema[];
}

/** A body, by its media type. */
type Content = Readonly<Record<string, { readonly schema: BodySchema }>>;

interface Operation {
	readonly summary: string;
	readonly description?: string;
	readonly parameters?: ReadonlyArray<{
		readonly name: string;
		readonly in: string;
		readonly required?: boolean;
		readonly schema: Schema;
	}>;
	readonly requestBody?: { readonly content: Content };
	readonly responses: Readonly<
		Record<string, { readonly description: string; readonly content?: Content }>
	>;
}

/** The API's description (OpenAPI), as far as the page shows it. */
export interface ApiDescription {
	readonly info: { readonly title: string; readonly version: string; readonly description: string };
	readonly paths: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
	readonly components: { readonly schemas: { readonly Problem: BodySchema } };
}

/** Text is escaped where `html` takes it, and what `html` wrote is not again. */
type Html = ReturnType<typeof html> | string | ReadonlyArray<Html>;

/**
 * The app's colours (apps/web/src/app.css), in the system's theme. The accent
 * marks what a caller has to fill in, and links.
 */
const STYLE = `
:root {
	color-scheme: light dark;
	--bg: #fbfbfc; --soft: #f4f4f6; --line: #e6e6ea;
	--text: #17171c; --muted: #52525b; --accent: #4f46e5;
}
@media (prefers-color-scheme: dark) {
	:root {
		--bg: #09090b; --soft: #1b1b20; --line: #26262c;
		--text: #f4f4f5; --muted: #a1a1aa; --accent: #9e99f1;
	}
}
body {
	max-width: 46rem; margin: 0 auto; padding: 2.5rem 1.25rem 6rem;
	background: var(--bg); color: var(--text);
	font: 0.9375rem/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
h1, h2, h3, p, ul, dl, dd { margin: 0; }
h1 { font-size: 1.75rem; line-height: 1.25; }
h2 { font-size: 1.2rem; line-height: 1.35; }
h3 { margin-top: 1.5rem; font-size: 0.95rem; }
a { color: var(--accent); text-underline-offset: 0.2em; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
code, .call {
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 0.9em; overflow-wrap: anywhere;
}
header p { margin-top: 0.75rem; }
nav { margin-top: 2.5rem; }
nav ul { margin-top: 0.75rem; padding: 0; list-style: none; }
nav a { display: block; padding: 0.35rem 0; color: var(--text); line-height: 1.4; text-decoration: none; }
nav a:hover { color: var(--accent); }
nav code { display: block; color: var(--muted); font-size: 0.8em; }
section { margin-top: 2.5rem; padding-top: 2.5rem; border-top: 1px solid var(--line); }
section > p { margin-top: 0.75rem; }
.call { padding: 0.6rem 0.85rem; border-radius: 8px; background: var(--soft); }
var { font-style: normal; }
.call var { color: var(--accent); }
dl { margin-top: 0.5rem; }
dl > div { padding: 0.6rem 0; border-top: 1px solid var(--line); }
dl > div:first-child { border-top: 0; }
dt { font-weight: 600; }
.sent .required dt { color: var(--accent); }
.kind { color: var(--muted); }
.shape { margin-top: 1rem; font-weight: 600; }
@media (min-width: 72rem) {
	body {
		display: grid; grid-template-columns: 17rem minmax(0, 1fr); column-gap: 4rem;
		align-items: start; max-width: 67rem;
	}
	header, main { grid-column: 2; }
	nav {
		position: sticky; top: 0; grid-column: 1; grid-row: 1 / span 2; box-sizing: border-box;
		max-height: 100vh; margin-top: -2.5rem; padding: 2.5rem 0.5rem; overflow-y: auto;
	}
	dl > div { display: grid; grid-template-columns: 11rem minmax(0, 1fr); column-gap: 1.5rem; }
	dd { grid-column: 2; }
}
`;

const PROTOCOL_URL = "https://github.com/largerio/secret/blob/main/PROTOCOL.md";

function code(value: unknown): Html {
	return html`<code>${String(value)}</code>`;
}

/** A text of the description, with its `code` and a link where it sends to PROTOCOL.md. */
function prose(text: string): Html {
	return text.split(/(`[^`]+`|PROTOCOL\.md)/).map((part) => {
		if (part === "PROTOCOL.md") return html`<a href="${PROTOCOL_URL}">${part}</a>`;
		return part.startsWith("`") ? code(part.slice(1, -1)) : part;
	});
}

/** "12", "44 to 76", "1 or more" or "up to 1,000", then the unit; nothing without a bound. */
function bounds(min: number | undefined, max: number | undefined, unit: string): string[] {
	const [from, to] = [min, max].map((bound) => bound?.toLocaleString("en-US"));
	if (to === undefined) return from === undefined ? [] : [`${from} or more${unit}`];
	if (from === undefined) return [`up to ${to}${unit}`];
	return [from === to ? `${to}${unit}` : `${from} to ${to}${unit}`];
}

/** What a value is, on one line: "string, 12 characters, such as `aBcDeFgHiJkL`". */
function kindOf(schema: Schema): Html[] {
	if (schema.not) return ["must be absent"];
	const values = schema.enum?.map((value) => code(value)) ?? [];
	return [
		schema.format ?? [schema.type ?? "any value"].flat().join(" or "),
		...bounds(schema.minimum, schema.maximum, ""),
		...bounds(schema.minLength, schema.maxLength, " characters"),
		...(schema.pattern === undefined ? [] : [["matching ", code(schema.pattern)]]),
		...(values.length === 0 ? [] : [["always ", listed(values, " or ")]]),
		...(schema.default === undefined ? [] : [[code(schema.default), " by default"]]),
		...(schema.example === undefined ? [] : [["such as ", code(schema.example)]]),
	];
}

function listed(parts: ReadonlyArray<Html>, separator: string): Html {
	return parts.map((part, i) => (i === 0 ? part : [separator, part]));
}

/** @param place "in the path" and the like, for a parameter. */
function field(name: string, schema: Schema, required: boolean, place: string[] = []): Html {
	const kind = [...place, ...kindOf(schema), ...(required || schema.not ? [] : ["optional"])];
	return html`<div class="${required ? "required" : "optional"}">
<dt>${code(name)}</dt>
<dd class="kind">${listed(kind, ", ")}</dd>
${schema.description ? html`<dd>${prose(schema.description)}</dd>` : ""}
</div>`;
}

/** The fields of a body, or those of each shape it may take; nothing for bytes. */
function fieldsOf({ anyOf, properties, required = [] }: BodySchema): Html {
	if (anyOf) {
		return anyOf.map((shape, i) => [
			html`<p class="shape">${i === 0 ? "Either" : "Or"}</p>`,
			fieldsOf(shape),
		]);
	}
	if (!properties) return "";
	const fields = Object.entries(properties);
	return html`<dl>${fields.map(([name, schema]) => field(name, schema, required.includes(name)))}</dl>`;
}

function bodyOf(content: Content): Html {
	return Object.entries(content).map(([type, { schema }]) => [
		html`<p>${code(type)}</p>`,
		fieldsOf(schema),
	]);
}

/** A path as its caller reads it: what is in braces is theirs to fill in. It breaks at a slash. */
function pathOf(path: string): Html {
	return path.split(/(\{\w+\}|\/)/).map((part) => {
		if (part === "/") return raw("<wbr>/");
		return part.startsWith("{") ? html`<var>${part}</var>` : part;
	});
}

interface Endpoint {
	readonly id: string;
	readonly method: string;
	/** As the description has it, without the API's base. */
	readonly path: string;
	readonly operation: Operation;
}

function endpointsOf(description: ApiDescription): Endpoint[] {
	return Object.entries(description.paths).flatMap(([path, operations]) =>
		Object.entries(operations).map(([method, operation]) => ({
			id: [method, ...path.split(/\W+/)].filter(Boolean).join("-"),
			method: method.toUpperCase(),
			path,
			operation,
		})),
	);
}

function endpointSection({ id, method, path, operation }: Endpoint, base: string): Html {
	const { summary, description, parameters = [], requestBody, responses } = operation;
	// The default answer, an error, is every endpoint's: it has its own section.
	const answers = Object.entries(responses).filter(([status]) => status !== "default");
	return html`<section id="${id}">
<h2>${summary}</h2>
<p class="call">${method} ${pathOf(`${base}${path}`)}</p>
${description ? html`<p>${prose(description)}</p>` : ""}
${
	parameters.length > 0
		? html`<div class="sent"><h3>Parameters</h3><dl>${parameters.map((parameter) =>
				field(parameter.name, parameter.schema, parameter.required ?? false, [
					`in the ${parameter.in}`,
				]),
			)}</dl></div>`
		: ""
}
${requestBody ? html`<div class="sent"><h3>Body</h3>${bodyOf(requestBody.content)}</div>` : ""}
${answers.map(([status, answer]) => [
	html`<h3>Answer ${status}</h3><p>${prose(answer.description)}</p>`,
	bodyOf(answer.content ?? {}),
])}
</section>`;
}

/**
 * The API's description, as a page to read. It runs no script and loads
 * nothing: it is served from the origin the notes are read on, where a
 * viewer's code, or whoever publishes it, could reach them.
 *
 * @param base Where the API lives, in front of the description's paths.
 */
export function renderReference(description: ApiDescription, base: string): string {
	const { title, version, description: about } = description.info;
	const endpoints = endpointsOf(description);
	return String(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} ${version}</title>
<style>${raw(STYLE)}</style>
</head>
<body>
<header>
<h1>${title} ${version}</h1>
<p>${prose(about)}</p>
<p>The same reference, for API clients and code generators: <a href="openapi.json">openapi.json</a>.</p>
</header>
<nav aria-labelledby="endpoints">
<h2 id="endpoints">Endpoints</h2>
<ul>
${endpoints.map(
	({ id, method, path, operation }) =>
		html`<li><a href="#${id}">${operation.summary} <code>${method} ${pathOf(path)}</code></a></li>`,
)}
<li><a href="#errors">Errors</a></li>
</ul>
</nav>
<main>
${endpoints.map((endpoint) => endpointSection(endpoint, base))}
<section id="errors">
<h2>Errors</h2>
<p>${prose("Every endpoint answers its errors in the same form, `application/problem+json`. `code` names the error: PROTOCOL.md lists them (Errors).")}</p>
${fieldsOf(description.components.schemas.Problem)}
</section>
</main>
</body>
</html>
`);
}
