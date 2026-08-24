/**
 * web_search — Web search tool for pi with automatic provider failover.
 *
 * Provider chain (default order, first success wins):
 *   1. Tavily        (needs TAVILY_API_KEY)
 *   2. Google        (needs GOOGLE_SEARCH_API_KEY + GOOGLE_SEARCH_ENGINE_ID)
 *   3. Bing          (needs BING_SEARCH_API_KEY)
 *   4. DuckDuckGo    (no key required — last-resort fallback)
 *
 * Each provider is tried in order; the first one that returns results wins.
 * Providers missing their required env vars are skipped, and every skip or
 * failure is recorded in the tool details so callers can see exactly what
 * happened and which provider served the results.
 *
 * Environment configuration:
 *   TAVILY_API_KEY                  — https://app.tavily.com
 *   GOOGLE_SEARCH_API_KEY           — Google Cloud → Custom Search JSON API
 *   GOOGLE_SEARCH_ENGINE_ID (cx)    — Google Programmable Search Engine ID
 *   BING_SEARCH_API_KEY             — Azure AI Services → Bing Web Search v7 key
 *   WEB_SEARCH_PROVIDERS            — optional comma-separated order override,
 *                                     e.g. "bing,tavily,duckduckgo"
 *   WEB_SEARCH_TIMEOUT_MS           — per-provider timeout (default 12000)
 *   WEB_SEARCH_MAX_RESULTS          — default result count (default 5, max 10)
 *
 * Usage:
 *   - drop into ~/.pi/agent/extensions/ for auto-discovery (or run pi -e web_search.ts)
 *   - LLM: call the web_search tool
 *   - interactive: /websearch <query> [--max N] [--provider tavily|google|bing|duckduckgo]
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// ━━ Types ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

interface ProviderFailure {
	provider: string;
	reason: string;
}

interface SearchOutcome {
	results: SearchResult[];
	provider: string | null;
	order: string[];
	failures: ProviderFailure[];
}

interface RunOptions {
	forcedProvider?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	onUpdate?: (text: string) => void;
}

// ━━ Constants / config ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const KNOWN_PROVIDERS = ["tavily", "google", "bing", "duckduckgo"] as const;

const PROVIDER_LABELS: Record<string, string> = {
	tavily: "Tavily",
	google: "Google",
	bing: "Bing",
	duckduckgo: "DuckDuckGo",
};

const BROWSER_UA =
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// ━━ Small helpers ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function envNum(name: string, fallback: number): number {
	const raw = Number(process.env[name]);
	return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function defaultTimeoutMs(): number {
	return envNum("WEB_SEARCH_TIMEOUT_MS", 12_000);
}

function defaultMaxResults(): number {
	return clampInt(envNum("WEB_SEARCH_MAX_RESULTS", 5), 1, 10);
}

function clampInt(v: number, min: number, max: number): number {
	if (!Number.isFinite(v)) return min;
	return Math.min(Math.max(Math.round(v), min), max);
}

function truncate(s: string, n: number): string {
	return s.length > n ? s.slice(0, Math.max(0, n - 3)) + "..." : s;
}

function errMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

function stripTags(s: string): string {
	return s.replace(/<[^>]*>/g, "");
}

function cleanWhitespace(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

function decodeHtml(s: string): string {
	return s
		.replace(/&#(\d+);/g, (_m, d: string) => {
			try { return String.fromCodePoint(Number(d)); } catch { return ""; }
		})
		.replace(/&#x([0-9a-fA-F]+);/g, (_m, h: string) => {
			try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ""; }
		})
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&");
}

// ━━ HTTP helper (outer signal + per-provider timeout) ━━━━━━━━━━━━━━━━━━━━━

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

// ━━ Provider availability ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function providerAvailable(id: string): boolean {
	switch (id) {
		case "tavily":
			return !!process.env.TAVILY_API_KEY?.trim();
		case "google":
			return !!(
				process.env.GOOGLE_SEARCH_API_KEY?.trim() &&
				(process.env.GOOGLE_SEARCH_ENGINE_ID?.trim() || process.env.GOOGLE_SEARCH_CX?.trim())
			);
		case "bing":
			return !!(
				process.env.BING_SEARCH_API_KEY?.trim() ||
				process.env.BING_SEARCH_V7_SUBSCRIPTION_KEY?.trim()
			);
		case "duckduckgo":
			return true; // no key required
		default:
			return false;
	}
}

function missingKeyReason(id: string): string {
	switch (id) {
		case "tavily":
			return "not configured (set TAVILY_API_KEY)";
		case "google":
			return "not configured (set GOOGLE_SEARCH_API_KEY and GOOGLE_SEARCH_ENGINE_ID)";
		case "bing":
			return "not configured (set BING_SEARCH_API_KEY)";
		case "duckduckgo":
			return "unavailable";
		default:
			return "unknown provider";
	}
}

function resolveProviderOrder(forcedProvider?: string): string[] {
	const envOrder = (process.env.WEB_SEARCH_PROVIDERS ?? "")
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter((s) => s.length > 0);

	let order: string[] = envOrder.length > 0 ? envOrder : [...KNOWN_PROVIDERS];
	// Keep only known providers, drop duplicates, preserve order.
	order = order.filter((p, i) => (KNOWN_PROVIDERS as readonly string[]).includes(p) && order.indexOf(p) === i);
	if (order.length === 0) order = [...KNOWN_PROVIDERS];

	if (forcedProvider) {
		const forced = forcedProvider.toLowerCase();
		if ((KNOWN_PROVIDERS as readonly string[]).includes(forced)) {
			order = [forced, ...order.filter((p) => p !== forced)];
		}
	}
	return order;
}

// ━━ Providers ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function searchTavily(
	query: string,
	maxResults: number,
	timeoutMs: number,
	outerSignal?: AbortSignal,
): Promise<SearchResult[]> {
	const res = await fetchWithTimeout(
		"https://api.tavily.com/search",
		timeoutMs,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				api_key: process.env.TAVILY_API_KEY,
				query,
				max_results: clampInt(maxResults, 1, 20),
				search_depth: "basic",
			}),
		},
		outerSignal,
	);
	const body: any = await res.json();
	if (res.status === 429) throw new Error("Tavily rate limited (429)");
	if (!res.ok) {
		throw new Error(`Tavily API ${res.status}: ${body?.error ?? JSON.stringify(body).slice(0, 200)}`);
	}
	const results = Array.isArray(body?.results) ? body.results : [];
	return results.slice(0, maxResults).map((r: any) => ({
		title: String(r?.title ?? ""),
		url: String(r?.url ?? ""),
		snippet: String(r?.content ?? r?.snippet ?? ""),
	}));
}

async function searchGoogle(
	query: string,
	maxResults: number,
	timeoutMs: number,
	outerSignal?: AbortSignal,
): Promise<SearchResult[]> {
	const key = process.env.GOOGLE_SEARCH_API_KEY!;
	const cx = process.env.GOOGLE_SEARCH_ENGINE_ID || process.env.GOOGLE_SEARCH_CX || "";
	const num = clampInt(maxResults, 1, 10);
	const url =
		`https://www.googleapis.com/customsearch/v1` +
		`?key=${encodeURIComponent(key)}&cx=${encodeURIComponent(cx)}` +
		`&num=${num}&q=${encodeURIComponent(query)}`;
	const res = await fetchWithTimeout(url, timeoutMs, {}, outerSignal);
	const body: any = await res.json();
	if (res.status === 429) throw new Error("Google quota exceeded (429)");
	if (res.status === 403) throw new Error("Google access forbidden (403) — check API key / Custom Search engine");
	if (!res.ok) {
		throw new Error(`Google API ${res.status}: ${body?.error?.message ?? JSON.stringify(body).slice(0, 200)}`);
	}
	const items = Array.isArray(body?.items) ? body.items : [];
	return items.slice(0, maxResults).map((i: any) => ({
		title: String(i?.title ?? ""),
		url: String(i?.link ?? ""),
		snippet: String(i?.snippet ?? ""),
	}));
}

async function searchBing(
	query: string,
	maxResults: number,
	timeoutMs: number,
	outerSignal?: AbortSignal,
): Promise<SearchResult[]> {
	const key = process.env.BING_SEARCH_API_KEY || process.env.BING_SEARCH_V7_SUBSCRIPTION_KEY || "";
	const count = clampInt(maxResults, 1, 50);
	const url =
		`https://api.bing.microsoft.com/v7.0/search` +
		`?q=${encodeURIComponent(query)}&count=${count}&responseFilter=Webpages&mkt=en-US`;
	const res = await fetchWithTimeout(
		url,
		timeoutMs,
		{ headers: { "Ocp-Apim-Subscription-Key": key } },
		outerSignal,
	);
	const body: any = await res.json();
	if (res.status === 429) throw new Error("Bing rate limited (429)");
	if (!res.ok) {
		throw new Error(`Bing API ${res.status}: ${body?.error?.message ?? JSON.stringify(body).slice(0, 200)}`);
	}
	const pages = Array.isArray(body?.webPages?.value) ? body.webPages.value : [];
	return pages.slice(0, maxResults).map((p: any) => ({
		title: String(p?.name ?? ""),
		url: String(p?.url ?? ""),
		snippet: String(p?.snippet ?? ""),
	}));
}

// ━━ DuckDuckGo (no key — scraping + Instant Answer API) ━━━━━━━━━━━━━━━━━━━━

function extractDdgUrl(href: string): string | null {
	let h = href.trim();
	if (h.startsWith("//")) h = "https:" + h;
	try {
		const u = new URL(h);
		const uddg = u.searchParams.get("uddg");
		return uddg || h;
	} catch {
		return h.length > 0 ? h : null;
	}
}

function parseDdgHtml(html: string): SearchResult[] {
	const results: SearchResult[] = [];
	const titleRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
	const snippetRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*href="[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
	const titles: Array<{ href: string; text: string }> = [];
	const snippets: string[] = [];
	let m: RegExpExecArray | null;
	while ((m = titleRe.exec(html))) {
		titles.push({ href: m[1], text: stripTags(decodeHtml(m[2])) });
	}
	while ((m = snippetRe.exec(html))) {
		snippets.push(stripTags(decodeHtml(m[1])));
	}
	for (let i = 0; i < titles.length; i++) {
		const url = extractDdgUrl(titles[i].href);
		if (!url) continue;
		results.push({
			title: cleanWhitespace(titles[i].text),
			url,
			snippet: cleanWhitespace(snippets[i] ?? ""),
		});
	}
	return results;
}

function parseDdgLite(html: string): SearchResult[] {
	const results: SearchResult[] = [];
	const linkRe = /<a[^>]*rel="nofollow"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
	const snippetRe = /<td[^>]*class="[^"]*result-snippet[^"]*"[^>]*>([\s\S]*?)<\/td>/g;
	const links: Array<{ href: string; text: string }> = [];
	const snippets: string[] = [];
	let m: RegExpExecArray | null;
	while ((m = linkRe.exec(html))) {
		links.push({ href: m[1], text: stripTags(decodeHtml(m[2])) });
	}
	while ((m = snippetRe.exec(html))) {
		snippets.push(stripTags(decodeHtml(m[1])));
	}
	for (let i = 0; i < links.length; i++) {
		const url = extractDdgUrl(links[i].href);
		if (!url) continue;
		results.push({
			title: cleanWhitespace(links[i].text),
			url,
			snippet: cleanWhitespace(snippets[i] ?? ""),
		});
	}
	return results;
}

function parseDdgInstantAnswer(body: any): SearchResult[] {
	const results: SearchResult[] = [];
	if (body?.AbstractText && body?.AbstractURL) {
		results.push({
			title: cleanWhitespace(String(body.Heading ?? "DuckDuckGo answer")),
			url: String(body.AbstractURL),
			snippet: cleanWhitespace(String(body.AbstractText)),
		});
	}
	const pushTopic = (t: any) => {
		if (!t || typeof t !== "object") return;
		if (t.Text && t.FirstURL) {
			const text = String(t.Text);
			const dash = text.indexOf(" - ");
			results.push({
				title: cleanWhitespace(dash > 0 ? text.slice(0, dash) : text.slice(0, 120)),
				url: String(t.FirstURL),
				snippet: cleanWhitespace(text),
			});
		}
	};
	const topics = Array.isArray(body?.RelatedTopics) ? body.RelatedTopics : [];
	for (const t of topics) {
		if (Array.isArray(t?.Topics)) {
			for (const sub of t.Topics) pushTopic(sub);
		} else {
			pushTopic(t);
		}
	}
	return results;
}

async function searchDuckDuckGo(
	query: string,
	maxResults: number,
	timeoutMs: number,
	outerSignal?: AbortSignal,
): Promise<SearchResult[]> {
	const q = encodeURIComponent(query);
	const headers = { "User-Agent": BROWSER_UA, "Accept-Language": "en-US,en;q=0.9" };
	const errors: string[] = [];

	const htmlAttempts: Array<{ name: string; url: string; parse: (html: string) => SearchResult[] }> = [
		{ name: "html", url: `https://html.duckduckgo.com/html/?q=${q}`, parse: parseDdgHtml },
		{ name: "lite", url: `https://lite.duckduckgo.com/lite/?q=${q}`, parse: parseDdgLite },
	];
	for (const attempt of htmlAttempts) {
		try {
			const res = await fetchWithTimeout(attempt.url, timeoutMs, { headers }, outerSignal);
			const html = await res.text();
			const results = attempt.parse(html).slice(0, maxResults);
			if (results.length > 0) return results;
			errors.push(`${attempt.name}: no results`);
		} catch (err) {
			errors.push(`${attempt.name}: ${errMessage(err)}`);
		}
	}

	// Final DuckDuckGo strategy: the free Instant Answer API.
	try {
		const url = `https://api.duckduckgo.com/?q=${q}&format=json&no_html=1&skip_disambig=1&t=pi-coding-agent`;
		const res = await fetchWithTimeout(url, timeoutMs, { headers }, outerSignal);
		const body: any = await res.json();
		if (!res.ok) throw new Error(`Instant Answer API HTTP ${res.status}`);
		const results = parseDdgInstantAnswer(body).slice(0, maxResults);
		if (results.length > 0) return results;
		errors.push("instant-answer: no results");
	} catch (err) {
		errors.push(`instant-answer: ${errMessage(err)}`);
	}

	throw new Error(`DuckDuckGo unavailable (${errors.join("; ") || "unknown"})`);
}

// ━━ Failover runner ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function runSearch(query: string, maxResults: number, opts: RunOptions = {}): Promise<SearchOutcome> {
	const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs();
	const order = resolveProviderOrder(opts.forcedProvider);
	const failures: ProviderFailure[] = [];

	for (const id of order) {
		if (!providerAvailable(id)) {
			failures.push({ provider: id, reason: missingKeyReason(id) });
			continue;
		}
		opts.onUpdate?.(`Searching "${truncate(query, 60)}" via ${PROVIDER_LABELS[id] ?? id}...`);
		try {
			let results: SearchResult[];
			switch (id) {
				case "tavily":
					results = await searchTavily(query, maxResults, timeoutMs, opts.signal);
					break;
				case "google":
					results = await searchGoogle(query, maxResults, timeoutMs, opts.signal);
					break;
				case "bing":
					results = await searchBing(query, maxResults, timeoutMs, opts.signal);
					break;
				case "duckduckgo":
					results = await searchDuckDuckGo(query, maxResults, timeoutMs, opts.signal);
					break;
				default:
					results = [];
			}
			if (results.length > 0) {
				return { results, provider: id, order, failures };
			}
			failures.push({ provider: id, reason: "no results for query" });
		} catch (err) {
			failures.push({ provider: id, reason: errMessage(err) });
		}
	}
	return { results: [], provider: null, order, failures };
}

// ━━ Output formatting ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function formatResults(outcome: SearchOutcome): string {
	const lines: string[] = [];
	lines.push(`Search results (${outcome.results.length}) via ${outcome.provider ?? "unknown"}`);
	outcome.results.forEach((r, i) => {
		lines.push("");
		lines.push(`${i + 1}. ${r.title || "(untitled)"}`);
		if (r.url) lines.push(`   ${r.url}`);
		if (r.snippet) lines.push(`   ${truncate(r.snippet, 400)}`);
	});
	if (outcome.failures.length > 0) {
		lines.push("");
		lines.push(
			`Providers skipped/failed: ${outcome.failures.map((f) => `${f.provider} (${f.reason})`).join(", ")}`,
		);
	}
	return lines.join("\n");
}

function failureText(outcome: SearchOutcome): string {
	const lines = ["Web search failed — no provider returned results."];
	if (outcome.failures.length === 0) {
		lines.push("(no providers were available)");
	} else {
		lines.push(...outcome.failures.map((f) => `  ✗ ${f.provider}: ${f.reason}`));
	}
	lines.push(`Configured order: ${outcome.order.join(" → ")}`);
	return lines.join("\n");
}

// ━━ /websearch command arg parsing ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function parseCommandArgs(args: string): { query: string; max?: number; provider?: string } {
	let query = args.trim();
	let max: number | undefined;
	let provider: string | undefined;
	const maxMatch = query.match(/--max\s+(\d+)/);
	if (maxMatch) {
		max = parseInt(maxMatch[1], 10);
		query = query.replace(/--max\s+\d+/, " ");
	}
	const provMatch = query.match(/--provider\s+([a-zA-Z]+)/);
	if (provMatch) {
		provider = provMatch[1].toLowerCase();
		query = query.replace(/--provider\s+[a-zA-Z]+/, " ");
	}
	query = query.replace(/\s+/g, " ").trim();
	return { query, max, provider };
}

// ━━ Extension ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export default function (pi: ExtensionAPI) {
	// ━━ web_search tool ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web for current or external information. Automatically tries Tavily, then Google Custom Search, " +
			"then Bing, then DuckDuckGo; the first provider that returns results wins. " +
			"The details field reports which provider served the results and any providers that were skipped or failed.",
		promptSnippet: "Search the web for current or external information",
		promptGuidelines: [
			"Use web_search when the user asks about current events, external websites, or anything outside this repository.",
			"Use web_search instead of guessing when a fact may have changed after your training data.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "The search query." }),
			max_results: Type.Optional(
				Type.Number({ description: "Maximum number of results to return (1-10, default 5)." }),
			),
			provider: Type.Optional(
				Type.String({
					description: 'Optional provider to try first: "tavily", "google", "bing", or "duckduckgo". Others are still tried as fallbacks.',
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const maxResults = clampInt(params.max_results ?? defaultMaxResults(), 1, 10);
			const outcome = await runSearch(params.query, maxResults, {
				forcedProvider: params.provider,
				signal,
				onUpdate: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
			});

			const details = {
				query: params.query,
				provider: outcome.provider,
				provider_order: outcome.order,
				results_count: outcome.results.length,
				failures: outcome.failures,
				results: outcome.results,
			};

			try {
				pi.appendEntry("websearch-log", {
					query: params.query,
					provider: outcome.provider,
					results_count: outcome.results.length,
					failures: outcome.failures,
				});
			} catch {
				// best-effort
			}

			if (!outcome.provider) {
				return {
					content: [{ type: "text" as const, text: failureText(outcome) }],
					details,
					isError: true,
				};
			}
			return {
				content: [{ type: "text" as const, text: formatResults(outcome) }],
				details,
			};
		},
		renderCall(args, theme) {
			const a = args as any;
			const q = String(a?.query ?? "");
			const preview = q.length > 60 ? q.slice(0, 57) + "..." : q;
			const prov = a?.provider ? ` [${a.provider}]` : "";
			return new Text(
				theme.fg("toolTitle", theme.bold("web_search ")) +
				theme.fg("accent", preview) +
				theme.fg("dim", prov),
				0, 0,
			);
		},
		renderResult(result, options, theme) {
			const d = (result as any).details as any;
			if (!d?.provider) {
				return new Text(theme.fg("error", "✗ web search failed"), 0, 0);
			}
			const head =
				theme.fg("success", "✓ ") +
				theme.fg("accent", d.provider) +
				theme.fg("dim", ` · ${d.results_count} result${d.results_count === 1 ? "" : "s"}`);
			if (!options.expanded) return new Text(head, 0, 0);
			const rows = Array.isArray(d.results)
				? (d.results as SearchResult[])
						.map(
							(r, i) =>
								`${i + 1}. ${theme.fg("accent", r.title || "(untitled)")}\n   ${theme.fg("dim", r.url)}\n   ${theme.fg("muted", truncate(r.snippet, 300))}`,
						)
						.join("\n")
				: "";
			return new Text(head + (rows ? "\n" + rows : ""), 0, 0);
		},
	});

	// ━━ web_search_status tool ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	pi.registerTool({
		name: "web_search_status",
		label: "Web Search Status",
		description:
			"Show which web search providers are configured (Tavily / Google / Bing / DuckDuckGo) and the active failover order.",
		parameters: Type.Object({}),
		async execute() {
			const order = resolveProviderOrder();
			const lines = order.map((id) => {
				const ok = providerAvailable(id);
				return `${ok ? "✓" : "✗"} ${id}${ok ? "" : ` — ${missingKeyReason(id)}`}`;
			});
			const text = `Web search provider order: ${order.join(" → ")}\n${lines.join("\n")}`;
			return {
				content: [{ type: "text" as const, text }],
				details: {
					order,
					available: Object.fromEntries(order.map((id) => [id, providerAvailable(id)])),
				},
			};
		},
		renderResult(result, options, theme) {
			const d = (result as any).details as any;
			const order: string[] = Array.isArray(d?.order) ? d.order : [];
			const bits = order.map((id) => {
				const ok = d?.available?.[id];
				return ok ? theme.fg("success", id) : theme.fg("error", id);
			});
			const head = theme.fg("toolTitle", theme.bold("web_search_status ")) + bits.join(theme.fg("dim", " → "));
			if (!options.expanded) return new Text(head, 0, 0);
			const rows = (((result as any).content?.[0]?.text) as string) ?? "";
			return new Text(head + "\n" + theme.fg("muted", rows), 0, 0);
		},
	});

	// ━━ /websearch interactive command ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	pi.registerCommand("websearch", {
		description:
			"Search the web. Usage: /websearch <query> [--max N] [--provider tavily|google|bing|duckduckgo]",
		handler: async (args, ctx) => {
			const parsed = parseCommandArgs(args ?? "");
			if (!parsed.query) {
				ctx.ui.notify(
					"Usage: /websearch <query> [--max N] [--provider tavily|google|bing|duckduckgo]",
					"warning",
				);
				return;
			}

			ctx.ui.notify(`Searching: ${parsed.query}`, "info");
			const maxResults = clampInt(parsed.max ?? defaultMaxResults(), 1, 10);
			const outcome = await runSearch(parsed.query, maxResults, {
				forcedProvider: parsed.provider,
				signal: ctx.signal,
			});

			const text = outcome.provider ? formatResults(outcome) : failureText(outcome);
			try {
				pi.sendMessage(
					{
						customType: "websearch-results",
						content: text,
						display: true,
						details: {
							query: parsed.query,
							provider: outcome.provider,
							provider_order: outcome.order,
							results_count: outcome.results.length,
							failures: outcome.failures,
							results: outcome.results,
						},
					},
					{ deliverAs: "nextTurn" },
				);
			} catch {
				// best-effort — results are still shown below
			}

			if (outcome.provider) {
				ctx.ui.notify(
					`web search via ${PROVIDER_LABELS[outcome.provider] ?? outcome.provider} — ${outcome.results.length} results`,
					"info",
				);
			} else {
				ctx.ui.notify("web search failed on all providers", "error");
			}
		},
	});
}
