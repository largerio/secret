import { randomBytes } from "node:crypto";
// Extends Zod with `.openapi()` before `@largerio/secret-shared` builds its
// schemas, as the routes expect (the production entry point does the same).
import "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "../db/index.js";
import { type ApiDescription, renderReference } from "../routes/reference.js";
import { LocalStorage } from "../storage/local.js";
import { createTestApp } from "./testApp.js";

const PROTOCOL = "https://github.com/largerio/secret/blob/main/PROTOCOL.md";

// biome-ignore lint/suspicious/noExplicitAny: any part of an OpenAPI document.
type Keyed = Record<string, any>;

/** What a reader sees of a piece of the page, spaces aside. */
function textOf(html: string): string {
	return html
		.replaceAll("<wbr>", "")
		.replace(/<[^>]+>/g, " ")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&#39;", "'")
		.replaceAll("&amp;", "&")
		.replace(/\s+/g, " ")
		.replace(/ ([,.:)])/g, "$1")
		.replaceAll("( ", "(")
		.trim();
}

/** The section of an endpoint, or of the errors, by its id. */
function sectionOf(page: string, id: string): string {
	const start = page.indexOf(`<section id="${id}">`);
	expect(start, `section ${id}`).toBeGreaterThan(-1);
	return page.slice(start, page.indexOf("</section>", start));
}

const DESCRIPTION: ApiDescription = {
	info: { title: "Test <API>", version: "1.2.3", description: "See PROTOCOL.md." },
	paths: {
		"/things/{id}/parts/{part}": {
			put: {
				summary: "Replace a part",
				description: "Answers `409` while <another> writes. PROTOCOL.md says more.",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string", minLength: 12, maxLength: 12, example: "aBc" },
					},
					{
						name: "x-hash",
						in: "header",
						schema: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Of the `body`" },
					},
				],
				requestBody: { content: { "application/octet-stream": { schema: { format: "binary" } } } },
				responses: {
					200: {
						description: "Replaced",
						content: {
							"application/json": {
								schema: {
									properties: { done: { type: "boolean", enum: [true] } },
									required: ["done"],
								},
							},
						},
					},
					default: { description: "An error" },
				},
			},
			delete: { summary: "Delete a part", responses: { 204: { description: "Gone" } } },
		},
		"/things": {
			post: {
				summary: "Create a thing",
				responses: { 201: { description: "Created" } },
				requestBody: {
					content: {
						"application/json": {
							schema: {
								anyOf: [
									{
										properties: {
											text: { type: "string", minLength: 1, maxLength: 9 },
											name: { type: "string", minLength: 1 },
											note: { type: "string", maxLength: 5 },
										},
										required: ["text"],
									},
									{
										properties: {
											reads: { type: "integer", minimum: 0, maximum: 1000, default: 1 },
											mode: { type: "string", enum: ["text", "secret"] },
											text: { type: "string", not: {} },
											extra: {},
											until: { type: ["integer", "null"], minimum: 1 },
										},
										required: ["mode"],
									},
								],
							},
						},
					},
				},
			},
		},
	},
	components: {
		schemas: { Problem: { properties: { code: { type: "string" } }, required: ["code"] } },
	},
};

describe("renderReference", () => {
	const page = renderReference(DESCRIPTION, "/api/v9");

	it("says what an endpoint takes and answers", () => {
		const section = sectionOf(page, "put-things-id-parts-part");

		expect(textOf(section)).toBe(
			[
				"Replace a part PUT /api/v9/things/ {id} /parts/ {part}",
				"Answers 409 while <another> writes. PROTOCOL.md says more.",
				"Parameters",
				"id in the path, string, 12 characters, such as aBc",
				"x-hash in the header, string, matching ^[0-9a-f]{64}$, optional Of the body",
				"Body application/octet-stream",
				"Answer 200 Replaced application/json",
				"done boolean, always true",
			].join(" "),
		);
		// Marked in the accent: what the caller fills in.
		expect(section).toContain("/things<wbr>/<var>{id}</var><wbr>/parts<wbr>/<var>{part}</var>");
		expect(section).toContain(`<a href="${PROTOCOL}">PROTOCOL.md</a> says more`);
	});

	it("shows each shape a body may take, and the bounds of its fields", () => {
		expect(textOf(sectionOf(page, "post-things"))).toBe(
			[
				"Create a thing POST /api/v9/things",
				"Body application/json",
				"Either",
				"text string, 1 to 9 characters",
				"name string, 1 or more characters, optional",
				"note string, up to 5 characters, optional",
				"Or",
				"reads integer, 0 to 1,000, 1 by default, optional",
				"mode string, always text or secret",
				"text must be absent",
				"extra any value, optional",
				"until integer or null, 1 or more, optional",
				"Answer 201 Created",
			].join(" "),
		);
	});

	it("leaves out what an endpoint does not have, the error they all share included", () => {
		expect(textOf(sectionOf(page, "delete-things-id-parts-part"))).toBe(
			"Delete a part DELETE /api/v9/things/ {id} /parts/ {part} Answer 204 Gone",
		);
		expect(textOf(sectionOf(page, "errors"))).toContain("code string");
	});

	it("opens on what the API is, and where its description is for other tools", () => {
		const header = page.slice(page.indexOf("<header>"), page.indexOf("</header>"));
		expect(textOf(header)).toBe(
			"Test <API> 1.2.3 See PROTOCOL.md. " +
				"The same reference, for API clients and code generators: openapi.json.",
		);
		expect(header).toContain('<a href="openapi.json">openapi.json</a>');
	});

	it("lists every endpoint, and the errors, with a link to each", () => {
		const nav = page.slice(page.indexOf("<nav"), page.indexOf("</nav>"));
		expect(textOf(nav)).toBe(
			[
				"Endpoints",
				"Replace a part PUT /things/ {id} /parts/ {part}",
				"Delete a part DELETE /things/ {id} /parts/ {part}",
				"Create a thing POST /things",
				"Errors",
			].join(" "),
		);
		expect([...nav.matchAll(/href="#([^"]+)"/g)].map(([, id]) => id)).toEqual([
			"put-things-id-parts-part",
			"delete-things-id-parts-part",
			"post-things",
			"errors",
		]);
	});

	it("escapes the description", () => {
		expect(page).toContain("<title>Test &lt;API&gt; 1.2.3</title>");
		expect(page).not.toContain("<another>");
	});
});

describe("the API's own reference", () => {
	const DB_PATH = "./data/test-reference.db";
	let sqlite: ReturnType<typeof createDatabase>["sqlite"];
	let stop: () => void;
	let page: string;
	let openapi: Keyed;

	beforeAll(async () => {
		const created = createDatabase(DB_PATH);
		sqlite = created.sqlite;
		const testApp = createTestApp({
			db: created.db,
			serverKey: randomBytes(32),
			storage: new LocalStorage("./data/test-reference-files"),
		});
		stop = testApp.stop;
		page = await (await testApp.app.request("/api/v1/docs")).text();
		openapi = await (await testApp.app.request("/api/v1/openapi.json")).json();
	});

	afterAll(() => {
		stop();
		sqlite.close();
	});

	it("gives the endpoints' addresses in full", () => {
		expect(textOf(sectionOf(page, "post-notes"))).toContain("POST /api/v1/notes ");
	});

	it("runs no script and loads nothing", () => {
		expect(page).not.toMatch(/<script|<link|<img|<iframe|@import|url\(|\son\w+=/i);
	});

	// What the page does not know, it would leave out without a word: once the
	// description says more, the page has to show it (ApiDescription). It knows
	// two things it does not show: an endpoint's tags, all the same, and whether
	// a body is required, which its fields say.
	it("knows all that the API's description says", () => {
		const unknown: string[] = [];
		const check = (where: string, value: Keyed, known: string) => {
			const names = known.split(" ");
			unknown.push(
				...Object.keys(value)
					.filter((key) => !names.includes(key))
					.map((key) => `${where}: ${key}`),
			);
		};
		const checkField = (where: string, field: Keyed) =>
			check(
				where,
				field,
				"type format description minLength maxLength minimum maximum pattern enum default example not",
			);
		const checkBody = (where: string, body: Keyed) => {
			check(where, body, "type format properties required anyOf");
			for (const shape of body["anyOf"] ?? []) checkBody(where, shape);
			for (const [name, field] of Object.entries<Keyed>(body["properties"] ?? {})) {
				checkField(`${where}, ${name}`, field);
			}
		};
		const checkContent = (where: string, content: Keyed = {}) => {
			for (const media of Object.values<Keyed>(content)) {
				check(where, media, "schema");
				checkBody(where, media["schema"]);
			}
		};

		check("the document", openapi, "openapi info servers paths components webhooks");
		check("info", openapi["info"], "title version description");
		check("components", openapi["components"], "schemas parameters");
		check("schemas", openapi["components"].schemas, "Problem");
		checkBody("Problem", openapi["components"].schemas.Problem);
		let endpoints = 0;
		for (const [path, operations] of Object.entries<Keyed>(openapi["paths"])) {
			for (const [method, operation] of Object.entries<Keyed>(operations)) {
				endpoints++;
				const where = `${method} ${path}`;
				check(where, operation, "tags summary description parameters requestBody responses");
				check(where, operation["requestBody"] ?? {}, "required content");
				for (const parameter of operation["parameters"] ?? []) {
					// A header's own description repeats its schema's.
					check(where, parameter, "name in required schema description");
					checkField(`${where}, ${parameter.name}`, parameter.schema);
				}
				checkContent(where, operation["requestBody"]?.content);
				for (const [status, answer] of Object.entries<Keyed>(operation["responses"])) {
					check(`${where}, ${status}`, answer, "description content");
					if (status !== "default") checkContent(`${where}, ${status}`, answer["content"]);
				}
			}
		}

		expect(unknown).toEqual([]);
		// One more, for the errors.
		expect(page.match(/<section id=/g)).toHaveLength(endpoints + 1);
	});
});
