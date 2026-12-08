import config from "@config";
import logger from "@logger";
import { redisGetJSON, redisSetJSON } from "@redis";
import { listFundTickers } from "@services/fund-filings";

/**
 * Names for mutual fund tickers, for search. Nasdaq's directory only has exchange-traded
 * securities, and the SEC's ticker list (fund-filings.ts) has no names, so names come from
 * the SEC's Investment Company Series and Class report: "American Funds 2065 Target Date
 * Retirement Fund, Class R-3" for RCPTX. The report is published once a year; tickers
 * added since then are still found, under the ticker alone.
 */
const DATASET_PAGE_URL =
	"https://www.sec.gov/data-research/sec-markets-data/investment-company-series-class-information";
const SEC_ORIGIN = "https://www.sec.gov";
const CACHE_KEY = "sec:mf-names";
/** The report changes yearly; a weekly look for a new edition is plenty. */
const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const HARD_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 60 * 1000;
const DEFAULT_USER_AGENT = "etf-portfolio-analyzer";
const SNAPSHOT_VERSION = 1;

export type MutualFundListing = { symbol: string; name: string };

/** Class id → display name. Keyed by class rather than ticker, which the report may lag on. */
type NamesSnapshot = {
	version: number;
	fetchedAt: number;
	byClass: Record<string, string>;
	bySeries: Record<string, string>;
};

let names: NamesSnapshot | null = null;
let cacheRead: Promise<void> | null = null;
let pending: Promise<void> | null = null;
let lastFailureAt = 0;
let memo: { tickers: unknown; names: unknown; listings: MutualFundListing[] } | null = null;

/** Every mutual fund share class with a ticker, named where the SEC's report names it. */
export const getMutualFundListings = async (): Promise<MutualFundListing[] | null> => {
	await ensureNames();
	const tickers = await listFundTickers();

	if (!tickers) {
		return null;
	}

	if (memo?.tickers !== tickers || memo?.names !== names) {
		const listings: MutualFundListing[] = [];

		for (const fund of tickers.values()) {
			listings.push({
				symbol: fund.symbol.toUpperCase(),
				name: names?.byClass[fund.classId] ?? names?.bySeries[fund.seriesId] ?? fund.symbol
			});
		}

		memo = { tickers, names, listings };
	}

	return memo.listings;
};

/**
 * Index providers fund names carry and drop: Vanguard renamed its Total Stock Market Index
 * Fund to "Vanguard Morningstar Total Stock Market Index Fund" after the yearly report came
 * out, and filings use the new name.
 */
const INDEX_PROVIDER_WORDS = new Set(["morningstar", "crsp", "ftse", "msci"]);

let nameIndex: {
	tickers: unknown;
	names: unknown;
	exact: Map<string, Set<string>>;
	loose: Map<string, Set<string>>;
	symbolsBySeries: Map<string, string[]>;
} | null = null;

/**
 * Every share-class ticker of the fund a filing names without a ticker ("Vanguard Total
 * Bond Market II Index Fund"): Vanguard's target-date funds list the funds they hold by
 * CUSIP and name alone. Matched on the series name in the SEC's report, then again with
 * index providers' names dropped; empty unless exactly one fund matches.
 */
export const findFundTickersByName = async (name: string): Promise<string[]> => {
	await ensureNames();
	const tickers = await listFundTickers();

	if (!names || !tickers) {
		return [];
	}

	if (nameIndex?.tickers !== tickers || nameIndex?.names !== names) {
		const symbolsBySeries = new Map<string, string[]>();

		for (const fund of tickers.values()) {
			const symbols = symbolsBySeries.get(fund.seriesId) ?? [];
			symbols.push(fund.symbol.toUpperCase());
			symbolsBySeries.set(fund.seriesId, symbols);
		}

		const exact = new Map<string, Set<string>>();
		const loose = new Map<string, Set<string>>();
		const index = (map: Map<string, Set<string>>, key: string, seriesId: string) =>
			map.set(key, (map.get(key) ?? new Set()).add(seriesId));

		for (const [seriesId, seriesName] of Object.entries(names.bySeries)) {
			// A fund with no ticker could not be looked up anyway
			if (symbolsBySeries.has(seriesId)) {
				index(exact, normalizeFundName(seriesName), seriesId);
				index(loose, looseFundName(seriesName), seriesId);
			}
		}

		nameIndex = { tickers, names, exact, loose, symbolsBySeries };
	}

	const matches = [
		nameIndex.exact.get(normalizeFundName(name)),
		nameIndex.loose.get(looseFundName(name))
	].find((match) => match !== undefined && match.size > 0);

	if (!matches || matches.size !== 1) {
		return [];
	}

	const [seriesId] = matches;
	return [...(nameIndex.symbolsBySeries.get(seriesId) ?? [])].sort();
};

export const normalizeFundName = (name: string) =>
	name
		.toLowerCase()
		.replace(/&/g, " and ")
		.replace(/[^a-z0-9]+/g, " ")
		.trim()
		.replace(/^the /, "");

const looseFundName = (name: string) =>
	normalizeFundName(name)
		.split(" ")
		.filter((word) => !INDEX_PROVIDER_WORDS.has(word))
		.join(" ");

const ensureNames = async () => {
	if (!names) {
		cacheRead ??= loadCached();
		await cacheRead;
	}

	if (!names) {
		await refresh();
	} else if (Date.now() - names.fetchedAt >= REFRESH_AFTER_MS) {
		void refresh();
	}
};

const loadCached = async () => {
	const cached = await redisGetJSON<NamesSnapshot>(CACHE_KEY).catch(() => null);

	if (cached?.version === SNAPSHOT_VERSION && cached.byClass) {
		names = cached;
	}
};

const refresh = () => {
	if (pending) {
		return pending;
	}

	pending = (async () => {
		if (Date.now() - lastFailureAt < RETRY_AFTER_MS) {
			return;
		}

		const snapshot = await download();

		if (!snapshot) {
			lastFailureAt = Date.now();
			return;
		}

		names = snapshot;
		await redisSetJSON(CACHE_KEY, snapshot, HARD_TTL_MS).catch((error) => {
			logger.warn(`[mf-names] Failed to cache fund names: ${describe(error)}`);
		});
	})().finally(() => {
		pending = null;
	});

	return pending;
};

const download = async (): Promise<NamesSnapshot | null> => {
	try {
		// The report's URL carries its year, so find the newest one on the dataset page
		const page = await secFetch(DATASET_PAGE_URL).then((response) => response.text());
		const path = page.match(/href="([^"]*investment-company-series-class[^"]*\.csv)"/i)?.[1];

		if (!path) {
			logger.warn("[mf-names] No series and class report found on the SEC's dataset page");
			return null;
		}

		// Latin-1, with a byte-order mark
		const buffer = await secFetch(new URL(path, SEC_ORIGIN)).then((response) =>
			response.arrayBuffer()
		);
		const rows = parseCsv(new TextDecoder("latin1").decode(buffer).replace(/^﻿|^ï»¿/, ""));
		const [header, ...records] = rows;
		const at = (name: string) => header?.findIndex((column) => column.trim() === name) ?? -1;
		const [seriesIdAt, seriesNameAt, classIdAt, classNameAt] = [
			at("Series ID"),
			at("Series Name"),
			at("Class ID"),
			at("Class Name")
		];

		if ([seriesIdAt, seriesNameAt, classIdAt, classNameAt].includes(-1)) {
			logger.warn(`[mf-names] Unexpected report header: ${header?.join(",")}`);
			return null;
		}

		const byClass: Record<string, string> = {};
		const bySeries: Record<string, string> = {};

		for (const record of records) {
			const seriesId = record[seriesIdAt]?.trim();
			const seriesName = tidy(record[seriesNameAt]);
			const classId = record[classIdAt]?.trim();
			const className = tidy(record[classNameAt]);

			if (seriesId && seriesName) {
				bySeries[seriesId] = seriesName;
			}

			if (classId && seriesName) {
				// Some filers repeat the fund's name as the class name
				const distinct = className && className.toLowerCase() !== seriesName.toLowerCase();
				byClass[classId] = distinct ? `${seriesName}, ${className}` : seriesName;
			}
		}

		logger.info(
			`[mf-names] Loaded names for ${Object.keys(byClass).length} fund share classes`
		);

		return { version: SNAPSHOT_VERSION, fetchedAt: Date.now(), byClass, bySeries };
	} catch (error) {
		logger.warn(`[mf-names] Failed to load fund names: ${describe(error)}`);
		return null;
	}
};

const secFetch = async (url: string | URL) => {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

	try {
		const response = await fetch(url, {
			signal: controller.signal,
			headers: { "User-Agent": config.sec_user_agent || DEFAULT_USER_AGENT }
		});

		if (!response.ok) {
			throw new Error(`http_${response.status}`);
		}

		// Read the body before the timeout is cleared, so a stalled download still aborts
		const body = await response.arrayBuffer();
		return new Response(body);
	} finally {
		clearTimeout(timeout);
	}
};

/** RFC 4180: commas inside quotes, doubled quotes as a literal quote. */
export const parseCsv = (text: string): string[][] => {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let quoted = false;

	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];

		if (quoted) {
			if (char === '"' && text[index + 1] === '"') {
				field += '"';
				index += 1;
			} else if (char === '"') {
				quoted = false;
			} else {
				field += char;
			}
		} else if (char === '"') {
			quoted = true;
		} else if (char === ",") {
			row.push(field);
			field = "";
		} else if (char === "\n" || char === "\r") {
			if (char === "\r" && text[index + 1] === "\n") {
				index += 1;
			}
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
		} else {
			field += char;
		}
	}

	if (field || row.length > 0) {
		row.push(field);
		rows.push(row);
	}

	return rows;
};

const tidy = (value: string | undefined) => (value ?? "").replace(/\s+/g, " ").trim();

const describe = (error: unknown) => {
	if (error instanceof Error) {
		return error.name === "AbortError" ? "timeout" : error.message;
	}

	return String(error);
};
