<script lang="ts">
import type { ContentMode } from "@largerio/secret-shared";
import Icon from "#lib/components/Icon.svelte";
import PasswordGlyphs from "#lib/components/ui/PasswordGlyphs.svelte";
import { t } from "#lib/i18n/index.svelte.js";
import { copyWithFeedback } from "#lib/utils/clipboard.js";

interface Props {
	text: string;
	mode: ContentMode;
	/** The sanitised HTML of a markdown note. */
	html: string;
	/** Fired once the reader has taken the text, by the button or by hand. */
	oncopied: () => void;
}

const { text, mode, html, oncopied }: Props = $props();

let content: HTMLElement | undefined = $state();
let copied = $state(false);
let copyFailed = $state(false);
// Read out by screen readers: a button's label changing under focus is not announced.
let announcement = $state("");

async function copy(): Promise<void> {
	const ok = await copyWithFeedback(text, (v) => (copied = v), 1600);
	copyFailed = !ok;
	if (!ok) return;
	announcement = mode === "secret" ? t("rv_secret_copied") : t("copied");
	oncopied();
}

// Selected and copied by hand, the text is taken too, whatever part of it the
// reader wanted. Asked of the selection, not of the event's target: a whole
// page selected is copied from its top. Nothing selected copies nothing, but
// fires the event all the same.
function onManualCopy(): void {
	const selection = document.getSelection();
	if (!content || !selection || selection.isCollapsed) return;
	if (selection.getRangeAt(0).intersectsNode(content)) oncopied();
}
</script>

<svelte:document oncopy={onManualCopy} />

{#if mode === "secret"}
	<section class="card pop flex flex-col gap-3.5 p-[18px]" aria-labelledby="secret-label">
		<span id="secret-label" class="text-xs font-medium text-faint">{t("rv_secret_label")}</span>
		<code class="secret" bind:this={content}><PasswordGlyphs value={text} testid="note-secret" /></code>
		<button type="button" class="btn btn-primary btn-lg" onclick={copy}>
			<Icon name={copied ? "check" : "copy"} size={16} />
			{copied ? t("rv_secret_copied") : t("rv_copy_secret")}
		</button>
	</section>
{:else}
	<section class="card pop" aria-labelledby="note-label">
		<div class="flex items-center justify-between gap-2 border-b border-line py-2 pr-2.5 pl-[18px]">
			<span id="note-label" class="text-xs font-medium text-faint">{t("rv_note_label")}</span>
			<button type="button" class="btn btn-outline btn-sm" onclick={copy}>
				<Icon name={copied ? "check" : "copy"} size={14} />
				{copied ? t("copied") : t("rv_copy_text")}
			</button>
		</div>
		<!-- A table wider than the card scrolls in it: its last columns would be cut. -->
		<div class="overflow-x-auto px-5 py-[18px]" bind:this={content}>
			{#if mode === "markdown"}
				<!-- Links in a note load as full pages: routed in place, the reader
				     would keep this note's state under another note's address. -->
				<div class="prose prose-sm max-w-none" data-testid="note-markdown" data-sveltekit-reload>
					{@html html}
				</div>
			{:else}
				<p class="plain m-0" data-testid="note-text">{text}</p>
			{/if}
		</div>
	</section>
{/if}

{#if copyFailed}
	<p class="m-0 text-center text-[13px] text-danger" role="alert">{t("error_clipboard")}</p>
{/if}
<p class="sr-only" role="status">{announcement}</p>

<style>
	.plain {
		font-size: 15px;
		line-height: 1.65;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}

	.secret {
		display: block;
		padding: 18px 16px;
		border-radius: var(--radius-lg);
		background: var(--soft);
		font-family: var(--font-mono);
		font-size: 22px;
		line-height: 1.45;
		letter-spacing: 0.04em;
		text-align: center;
		word-break: break-all;
	}
</style>
