import { type Component, flushSync, mount, unmount } from "svelte";
import { afterEach } from "vitest";

const mounted: Record<string, unknown>[] = [];

/** Renders a component in the document, for the test that asked for it. */
export function render<Props extends Record<string, unknown>>(
	component: Component<Props, Record<string, unknown>, string>,
	props: Props,
): HTMLElement {
	const target = document.body.appendChild(document.createElement("div"));
	mounted.push(mount(component, { target, props }));
	flushSync();
	return target;
}

/** The one element a selector finds: a test about a missing element says so. */
export function one<Found extends Element = HTMLElement>(
	root: ParentNode,
	selector: string,
): Found {
	const [found, ...others] = root.querySelectorAll<Found>(selector);
	if (!found || others.length > 0) {
		throw new Error(`${others.length + (found ? 1 : 0)} elements match ${selector}`);
	}
	return found;
}

afterEach(async () => {
	for (const component of mounted.splice(0)) await unmount(component);
	document.body.replaceChildren();
});
