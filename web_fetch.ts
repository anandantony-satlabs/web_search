/**
 * web_fetch — Fetch web content and store it as a text file.
 *
 * Usage:
 *   - drop into ~/.pi/agent/extensions/ for auto-discovery (or run pi -e web_fetch.ts)
 *   - LLM: call the web_fetch tool
 *   - interactive: /webfetch <url> [--filename <name>] [--dir <dir>]
 *
 * Environment configuration:
 *   WEB_FETCH_TIMEOUT_MS — per-request timeout (default 15000)
 *   WEB_FETCH_BASE_DIR   — base directory to store files (default ./fetched)
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

// � ━�━ Types � ━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━

interface FetchOutcome {
	success: boolean;
	filePath: string | null;
	error: string | null;
	statusCode: number | null;
	contentType: string | null;
	bytes: number;
}

interface FetchOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	onUpdate?: (text: string) => void;
	filename?: string;
	dir?: string;
}

// � ━�━ Constants / config � ━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_BASE_DIR = "./fetched";

function timeoutMs(): number {
	return Number(process.env.WEB_FETCH_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
}

function baseDir(): string {
	return process.env.WEB_FETCH_BASE_DIR ?? DEFAULT_BASE_DIR;
}

// � ━�━ Small helpers � ━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━

function errMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

function cleanFilename(name: string): string {
	// Remove unsafe characters for filenames
	return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").trim();
}

function getExtensionFromContentType(contentType: string | null): string {
	if (!contentType) return ".txt";
	const type = contentType.toLowerCase();
	if (type.includes("html")) return ".html";
	if (type.includes("xml")) return ".xml";
	if (type.includes("json")) return ".json";
	if (type.includes("markdown")) return ".md";
	if (type.includes("text")) return ".txt";
	// Default to .txt for unknown text types
	return ".txt";
}

// � ━�━ HTTP helper (outer signal + timeout) � ━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━

async function fetchWithTimeout(
	url: string,
	timeoutMs: number,
	init: RequestInit = {},
	outerSignal?: AbortSignal,
): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error(`request timed out after ${timeoutMs}ms`)),
		timeoutMs,
	);
	const abortListener = () => controller.abort(outerSignal?.reason ?? new Error("aborted by caller"));
	if (outerSignal) {
		if (outerSignal.aborted) {
			clearTimeout(timer);
			controller.abort(outerSignal.reason);
		} else {
			outerSignal.addEventListener("abort", abortListener, { once: true });
		}
	}
	try {
		return await fetch(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
		if (outerSignal) outerSignal.removeEventListener("abort", abortListener);
	}
}

// � ━�━ Fetch logic � ━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━

async function fetchUrl(
	url: string,
	opts: FetchOptions = {},
): Promise<FetchOutcome> {
	const timeout = opts.timeoutMs ?? timeoutMs();
	const signal = opts.signal;
	const onUpdate = opts.onUpdate;

	onUpdate?.(`Fetching ${url}...`);

	try {
		const res = await fetchWithTimeout(url, timeout, {}, signal);
		const contentType = res.headers.get("content-type") ?? null;
		const status = res.status;

		// Get the data as text (we assume text content for now)
		const text = await res.text();
		const bytes = Buffer.byteLength(text, "utf8");

		// Determine file name and path
		let filename = opts.filename;
		let dir = opts.dir ?? baseDir();

		if (!filename) {
			// Try to get filename from URL
			const urlObj = new URL(url);
			let name = urlObj.pathname.split("/").pop() ?? "fetch";
			// Remove query and fragment
			name = name.split(/[?#]/)[0];
			if (!name || name === ".") name = "fetch";
			// Add extension based on content-type if no extension
			const ext = extname(name);
			if (!ext) {
				name += getExtensionFromContentType(contentType);
			}
			filename = name;
		} else {
			// If filename provided, ensure it has an extension
			const ext = extname(filename);
			if (!ext) {
				filename += getExtensionFromContentType(contentType);
			}
		}

		// Clean filename
		filename = cleanFilename(filename);

		// Ensure directory exists
		await mkdir(dir, { recursive: true });

		const filePath = join(dir, filename);
		await writeFile(filePath, text, "utf8");

		onUpdate?.(`Saved to ${filePath}`);

		return {
			success: true,
			filePath,
			error: null,
			statusCode: status,
			contentType,
			bytes,
		};
	} catch (err) {
		onUpdate?.(`Error: ${errMessage(err)}`);
		return {
			success: false,
			filePath: null,
			error: errMessage(err),
			statusCode: null,
			contentType: null,
			bytes: 0,
		};
	}
}

// � ━�━ Extension � ━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━

export default function (pi: ExtensionAPI) {
	// � ━�━ web_fetch tool � ━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━
	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch the content of a URL and store it as a text file in the repository. " +
			"By default, files are saved in the ./fetched directory. " +
			"The tool returns the path to the saved file and metadata about the fetch.",
		promptSnippet: "Fetch web content and store it locally",
		promptGuidelines: [
			"Use web_fetch when you need to retrieve the full content of a webpage for later processing or analysis.",
			"Use web_save to save snippets or specific parts of a page.",
		],
		parameters: Type.Object({
			url: Type.String({ description: "The URL to fetch." }),
			filename: Type.Optional(
				Type.String({ description: "Optional filename to save as (without path). If not provided, derived from URL." }),
			),
			dir: Type.Optional(
				Type.String({ description: "Optional directory to save in (relative to repo root). Defaults to ./fetched." }),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			if (!params.url) {
				return {
					content: [{ type: "text" as const, text: "Error: URL is required." }],
					isError: true,
				};
			}

			const outcome = await fetchUrl(params.url, {
				signal,
				onUpdate: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
				filename: params.filename,
				dir: params.dir,
			});

			const details = {
				url: params.url,
				filename: params.filename,
				dir: params.dir,
				...outcome,
			};

			if (!outcome.success) {
				return {
					content: [{ type: "text" as const, text: `Fetch failed: ${outcome.error}` }],
					details,
					isError: true,
				};
			}

			return {
				content: [
					{
						type: "text" as const,
						text: `Successfully fetched ${params.url}\nSaved to: ${outcome.filePath}\nSize: ${outcome.bytes} bytes\nStatus: ${outcome.statusCode}\nContent-Type: ${outcome.contentType || "unknown"}`,
					},
				],
				details,
			};
		},
		renderCall(args, theme) {
			const a = args as any;
			const u = String(a?.url ?? "");
			const preview = u.length > 60 ? u.slice(0, 57) + "..." : u;
			return new Text(
				theme.fg("toolTitle", theme.bold("web_fetch ")) +
				theme.fg("accent", preview),
				0, 0,
			);
		},
		renderResult(result, options, theme) {
			const d = (result as any).details as any;
			if (!d?.success) {
				return new Text(theme.fg("error", "��✗ web fetch failed"), 0, 0);
			}
			const head =
				theme.fg("success", "��✓ ") +
				theme.fg("accent", "web_fetch") +
				theme.fg("dim", ` · ${d.bytes} bytes`);
			if (!options.expanded) return new Text(head, 0, 0);
			const rows = [
				`URL: ${d.url}`,
				`Saved: ${d.filePath}`,
				`Status: ${d.statusCode}`,
				`Type: ${d.contentType || "unknown"}`,
			].join("\n");
			return new Text(head + "\n" + rows, 0, 0);
		},
	});

	// � ━�━ /webfetch interactive command � ━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━�━
	pi.registerCommand("webfetch", {
		description:
			"Fetch a URL and save its content. Usage: /webfetch <url> [--filename <name>] [--dir <dir>]",
		handler: async (args, ctx) => {
			// Simple arg parsing
			let argsStr = args ?? "";
			let url = "";
			let filename: string | undefined;
			let dir: string | undefined;

			// Extract --filename and --dir
			const filenameMatch = argsStr.match(/--filename\s+([^\s]+)/);
			if (filenameMatch) {
				filename = filenameMatch[1];
				argsStr = argsStr.replace(/--filename\s+[^\s]+/, "");
			}
			const dirMatch = argsStr.match(/--dir\s+([^\s]+)/);
			if (dirMatch) {
				dir = dirMatch[1];
				argsStr = argsStr.replace(/--dir\s+[^\s]+/, "");
			}
			url = argsStr.trim();

			if (!url) {
				ctx.ui.notify(
					"Usage: /webfetch <url> [--filename <name>] [--dir <dir>]",
					"warning",
				);
				return;
			}

			ctx.ui.notify(`Fetching: ${url}`, "info");
			const outcome = await fetchUrl(url, {
				signal: ctx.signal,
				onUpdate: (text) => ctx.ui.notify(text, "info"),
				filename,
				dir,
			});

			if (outcome.success) {
				ctx.ui.notify(
					`Saved to ${outcome.filePath} (${outcome.bytes} bytes)`,
					"success",
				);
				try {
					pi.sendMessage(
						{
							customType: "webfetch-result",
							content: `Fetched ${url} and saved to ${outcome.filePath}`,
							display: true,
							details: {
								url,
								filePath: outcome.filePath,
								bytes: outcome.bytes,
								statusCode: outcome.statusCode,
								contentType: outcome.contentType,
							},
						},
						{ deliverAs: "nextTurn" },
					);
				} catch {
					// best-effort
				}
			} else {
				ctx.ui.notify(`Fetch failed: ${outcome.error}`, "error");
			}
		},
	});
}