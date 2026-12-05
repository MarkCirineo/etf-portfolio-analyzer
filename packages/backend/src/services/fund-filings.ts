import config from "@config";
import logger from "@logger";
import { redisGetJSON, redisSetJSON } from "@redis";
import { XMLParser } from "fast-xml-parser";

/**
 * Mutual fund holdings from the SEC. Every US mutual fund files Form N-PORT each month and
 * the SEC publishes the quarter-end ones about 60 days later: every position the fund
 * holds, stocks, bonds and other funds alike, with its share of net assets. etf.com only
 * covers ETFs, so this is where mutual funds (and funds of funds such as target-date
 * funds) are looked through.
 *
 * Three steps, each cached: ticker → series (the SEC's mutual fund ticker list), series →
 * latest NPORT-P filing (EDGAR's filing index), filing → holdings (its primary_doc.xml).
 */
const TICKERS_URL = "https://www.sec.gov/files/company_tickers_mf.json";
const FILING_INDEX_URL = "https://www.sec.gov/cgi-bin/browse-edgar";
const ARCHIVES_URL = "https://www.sec.gov/Archives/edgar/data";

const TICKERS_CACHE_KEY = "sec:mf-tickers";
const FILING_CACHE_PREFIX = "sec:nport";
/** New share classes are rare; a weekly refresh of the ticker list is plenty. */
const TICKERS_REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const TICKERS_HARD_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A new filing appears at most monthly; check for one daily. */
const FILING_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
/** Keep serving an old filing until this long after it was fetched. */
const FILING_HARD_TTL_MS = 120 * 24 * 60 * 60 * 1000;
const ERROR_TTL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 60 * 1000;
/** The SEC allows 10 requests a second; stay well under it. */
const MIN_REQUEST_INTERVAL_MS = 150;
/** Filings run to megabytes, so a few download at once rather than one after another. */
const MAX_CONCURRENT_REQUESTS = 4;
const DEFAULT_USER_AGENT = "etf-portfolio-analyzer";
/** Bumped when the record shape changes; older cached records are fetched again. */
const FILING_RECORD_VERSION = 2;

export type FundSeries = {
	cik: number;
	/** The fund itself, e.g. S000067479 for the American Funds 2065 Target Date fund. */
	seriesId: string;
	/** The share class the ticker names; every class of a series holds the same portfolio. */
	classId: string;
	symbol: string;
};

/**
 * N-PORT's asset categories, as filed: EC equity, EP preferred, DBT debt, ABS-MBS
 * mortgage-backed, ABS-O other asset-backed, STIV short-term investment vehicle (a cash
 * sweep fund), DIR/DCR/DFE/DE/DO derivatives, LON loans, RE real estate, and so on.
 */
export type FilingHolding = {
	name: string;
	/** The security's title ("META PLATFORMS INC CL A", "UST 4.25% 2034"). */
	title: string | null;
	cusip: string | null;
	isin: string | null;
	ticker: string | null;
	/** Percent of the fund's net assets, 0-100. Negative for short positions. */
	weight: number;
	valueUsd: number | null;
	/** Shares (units "NS") or principal amount (units "PA"), in `currency`. */
	balance: number | null;
	units: string | null;
	/** ISO currency of the balance. */
	currency: string | null;
	assetCategory: string | null;
	/** CORP, UST (Treasury), USGA (US agency), USGSE, MUN, NUSS (foreign sovereign), RF (a registered fund), … */
	issuerCategory: string | null;
	/** ISO country code. */
	country: string | null;
	/** Debt only. */
	maturityDate: string | null;
	couponRate: number | null;
};

export type FundFilingRecord = {
	/** "not-found": the SEC lists no mutual fund under this ticker (it may be an ETF or a stock). */
	status: "ok" | "not-found" | "error";
	series: FundSeries | null;
	seriesName: string | null;
	/** End of the month the holdings describe. */
	asOf: string | null;
	filedAt: string | null;
	accession: string | null;
	netAssets: number | null;
	holdings: FilingHolding[];
	fetchedAt: number;
	version?: number;
	error?: string;
};

type TickerSnapshot = { fetchedAt: number; rows: [number, string, string, string][] };

let tickerMemory: { snapshot: TickerSnapshot; bySymbol: Map<string, FundSeries> } | null = null;
let tickerRefresh: Promise<void> | null = null;
let lastTickerFailureAt = 0;

const inFlight = new Map<string, Promise<FundFilingRecord>>();
let activeRequests = 0;
const waitingForSlot: (() => void)[] = [];
let lastRequestAt = 0;

/** The mutual fund series and share class a ticker names, or null when it is not one. */
export const findFundSeries = async (symbol: string): Promise<FundSeries | null | undefined> => {
	const map = await getTickerMap();

	if (!map) {
		// undefined: the list could not be loaded, so the answer is unknown
		return undefined;
	}

	return map.get(symbol.trim().toUpperCase()) ?? null;
};

/** Every mutual fund ticker the SEC lists, for search. */
export const listFundTickers = async (): Promise<Map<string, FundSeries> | null> => getTickerMap();

/** The holdings in the latest N-PORT filing for a mutual fund ticker. */
export const getFundFiling = async (symbol: string): Promise<FundFilingRecord> => {
	const normalized = symbol.trim().toUpperCase();
	const series = await findFundSeries(normalized);

	if (series === undefined) {
		return errorRecord(null, "SEC ticker list unavailable");
	}

	if (series === null) {
		return { ...errorRecord(null, ""), status: "not-found", error: undefined };
	}

	// Cached per series: every share class (RCPTX, RFITX, …) holds the same portfolio
	const cacheKey = `${FILING_CACHE_PREFIX}:${series.seriesId}`;
	let cached: FundFilingRecord | null = null;

	try {
		const entry = await redisGetJSON<FundFilingRecord>(cacheKey);

		if (entry && entry.version === FILING_RECORD_VERSION && Array.isArray(entry.holdings)) {
			cached = entry;
		}
	} catch (error) {
		logger.warn(`[fund-filings] Failed to read cache for ${normalized}: ${describe(error)}`);
	}

	if (cached && Date.now() - cached.fetchedAt < FILING_REFRESH_AFTER_MS) {
		return { ...cached, series };
	}

	const record = await lookupOnce(series, cached);

	if (record.status === "error" && cached && cached.status === "ok") {
		logger.warn(`[fund-filings] Refresh failed for ${normalized}, serving cached filing`);
		return { ...cached, series };
	}

	record.version = FILING_RECORD_VERSION;
	const ttl = record.status === "error" ? ERROR_TTL_MS : FILING_HARD_TTL_MS;

	await redisSetJSON(cacheKey, record, ttl).catch((error) => {
		logger.warn(`[fund-filings] Failed to cache ${normalized}: ${describe(error)}`);
	});

	return { ...record, series };
};

const lookupOnce = (series: FundSeries, cached: FundFilingRecord | null) => {
	const existing = inFlight.get(series.seriesId);

	if (existing) {
		return existing;
	}

	const pending = fetchLatestFiling(series, cached).finally(() =>
		inFlight.delete(series.seriesId)
	);
	inFlight.set(series.seriesId, pending);

	return pending;
};

const fetchLatestFiling = async (
	series: FundSeries,
	cached: FundFilingRecord | null
): Promise<FundFilingRecord> => {
	try {
		const latest = await findLatestFiling(series.seriesId);

		if (!latest) {
			return errorRecord(series, "no NPORT-P filing found");
		}

		// Same filing as last time: only the check is new
		if (cached?.status === "ok" && cached.accession === latest.accession) {
			return { ...cached, fetchedAt: Date.now() };
		}

		const folder = latest.accession.replace(/-/g, "");
		const xml = await secText(`${ARCHIVES_URL}/${series.cik}/${folder}/primary_doc.xml`);
		const record = parseNport(xml, series, latest);

		logger.info(
			`[fund-filings] ${series.symbol} (${record.seriesName ?? series.seriesId}): ${record.holdings.length} holdings as of ${record.asOf ?? "unknown"}, filed ${latest.filedAt}`
		);

		return record;
	} catch (error) {
		return errorRecord(series, describe(error));
	}
};

/**
 * EDGAR's filing index accepts a series id in place of a CIK, which narrows a trust's
 * filings (one trust files for dozens of funds) to the one fund.
 */
const findLatestFiling = async (
	seriesId: string
): Promise<{ accession: string; filedAt: string } | null> => {
	const url = new URL(FILING_INDEX_URL);
	url.searchParams.set("action", "getcompany");
	url.searchParams.set("CIK", seriesId);
	url.searchParams.set("type", "NPORT-P");
	url.searchParams.set("owner", "include");
	url.searchParams.set("count", "10");
	url.searchParams.set("output", "atom");

	const atom = await secText(url);
	const entries = Array.from(atom.matchAll(/<entry>([\s\S]*?)<\/entry>/g));

	for (const [, entry] of entries) {
		const type = entry.match(/<filing-type>([^<]*)/)?.[1];
		const accession = entry.match(/<accession-number>([^<]*)/)?.[1];
		const filedAt = entry.match(/<filing-date>([^<]*)/)?.[1];

		// Amendments (NPORT-P/A) restate an older period; the newest original filing wins
		if (type === "NPORT-P" && accession && filedAt) {
			return { accession, filedAt };
		}
	}

	return null;
};

const xmlParser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "",
	removeNSPrefix: true,
	parseTagValue: false,
	isArray: (name) => name === "invstOrSec"
});

export const parseNport = (
	xml: string,
	series: FundSeries,
	filing: { accession: string; filedAt: string }
): FundFilingRecord => {
	const doc = xmlParser.parse(xml);
	const formData = doc?.edgarSubmission?.formData;

	if (!formData) {
		throw new Error("unexpected_nport_document");
	}

	const info = formData.genInfo ?? {};
	const fund = formData.fundInfo ?? {};
	const rows: any[] = formData.invstOrSecs?.invstOrSec ?? [];

	const holdings: FilingHolding[] = [];

	for (const row of rows) {
		const weight = toNumber(row.pctVal);

		if (weight === null || weight === 0) {
			continue;
		}

		const ids = row.identifiers ?? {};
		const debt = row.debtSec ?? null;

		holdings.push({
			name: decode(text(row.name)) ?? "Unnamed",
			title: decode(text(row.title)),
			cusip: identifier(text(row.cusip)),
			isin: identifier(ids.isin?.value),
			ticker: identifier(ids.ticker?.value)?.toUpperCase() ?? null,
			weight: round(weight),
			valueUsd: toNumber(row.valUSD),
			balance: toNumber(row.balance),
			units: text(row.units),
			currency: text(row.curCd) ?? text(row.currencyConditional?.curCd),
			assetCategory: text(row.assetCat) ?? text(row.assetConditional?.assetCat),
			issuerCategory: text(row.issuerCat) ?? text(row.issuerConditional?.issuerCat),
			country: text(row.invCountry),
			maturityDate: debt ? text(debt.maturityDt) : null,
			couponRate: debt ? toNumber(debt.annualizedRt) : null
		});
	}

	holdings.sort((a, b) => b.weight - a.weight);

	return {
		status: "ok",
		series,
		seriesName: decode(text(info.seriesName)),
		asOf: text(info.repPdDate),
		filedAt: filing.filedAt,
		accession: filing.accession,
		netAssets: toNumber(fund.netAssets),
		holdings,
		fetchedAt: Date.now()
	};
};

const getTickerMap = async () => {
	if (!tickerMemory || Date.now() - tickerMemory.snapshot.fetchedAt >= TICKERS_REFRESH_AFTER_MS) {
		tickerRefresh ??= refreshTickers().finally(() => {
			tickerRefresh = null;
		});
		await tickerRefresh;
	}

	return tickerMemory?.bySymbol ?? null;
};

const refreshTickers = async () => {
	if (!tickerMemory) {
		const cached = await redisGetJSON<TickerSnapshot>(TICKERS_CACHE_KEY).catch(() => null);

		if (cached && typeof cached.fetchedAt === "number" && Array.isArray(cached.rows)) {
			rememberTickers(cached);

			if (Date.now() - cached.fetchedAt < TICKERS_REFRESH_AFTER_MS) {
				return;
			}
		}
	}

	if (Date.now() - lastTickerFailureAt < ERROR_TTL_MS) {
		return;
	}

	try {
		const payload = JSON.parse(await secText(TICKERS_URL));

		if (!Array.isArray(payload?.data)) {
			throw new Error("unexpected_response");
		}

		const snapshot: TickerSnapshot = { fetchedAt: Date.now(), rows: payload.data };
		rememberTickers(snapshot);
		await redisSetJSON(TICKERS_CACHE_KEY, snapshot, TICKERS_HARD_TTL_MS).catch(() => {});
		logger.info(`[fund-filings] Loaded ${snapshot.rows.length} mutual fund tickers`);
	} catch (error) {
		lastTickerFailureAt = Date.now();
		logger.warn(`[fund-filings] Failed to load the SEC ticker list: ${describe(error)}`);
	}
};

const rememberTickers = (snapshot: TickerSnapshot) => {
	const bySymbol = new Map<string, FundSeries>();

	for (const [cik, seriesId, classId, symbol] of snapshot.rows) {
		if (typeof symbol === "string" && symbol && typeof seriesId === "string") {
			bySymbol.set(symbol.toUpperCase(), { cik, seriesId, classId, symbol });
		}
	}

	tickerMemory = { snapshot, bySymbol };
};

/**
 * GETs a sec.gov URL as text. At most MAX_CONCURRENT_REQUESTS at once, each started at
 * least MIN_REQUEST_INTERVAL_MS after the last, per the SEC's fair-access limits.
 */
export const secText = async (url: string | URL): Promise<string> => {
	while (activeRequests >= MAX_CONCURRENT_REQUESTS) {
		await new Promise<void>((resolve) => waitingForSlot.push(resolve));
	}

	activeRequests += 1;

	try {
		// Claim a start time before waiting, so concurrent callers space out among themselves
		const startAt = Math.max(Date.now(), lastRequestAt + MIN_REQUEST_INTERVAL_MS);
		lastRequestAt = startAt;

		if (startAt > Date.now()) {
			await new Promise((resolve) => setTimeout(resolve, startAt - Date.now()));
		}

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

			return await response.text();
		} finally {
			clearTimeout(timeout);
		}
	} finally {
		activeRequests -= 1;
		waitingForSlot.shift()?.();
	}
};

const errorRecord = (series: FundSeries | null, error: string): FundFilingRecord => {
	if (error && series) {
		logger.warn(`[fund-filings] Failed to fetch holdings for ${series.symbol}: ${error}`);
	}

	return {
		status: "error",
		series,
		seriesName: null,
		asOf: null,
		filedAt: null,
		accession: null,
		netAssets: null,
		holdings: [],
		fetchedAt: Date.now(),
		error
	};
};

const text = (value: unknown): string | null => {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed ? trimmed : null;
	}

	return typeof value === "number" ? String(value) : null;
};

/** Filers write "N/A" or zeros where an identifier does not exist. */
const identifier = (value: unknown): string | null => {
	const cleaned = text(value);
	return cleaned && !/^(n\/?a|none|0+)$/i.test(cleaned) ? cleaned : null;
};

const decode = (value: string | null) =>
	value
		?.replace(/&amp;/g, "&")
		.replace(/&apos;/g, "'")
		.replace(/&quot;/g, '"') ?? null;

const toNumber = (value: unknown): number | null => {
	const parsed = typeof value === "number" ? value : parseFloat(String(value ?? ""));
	return Number.isFinite(parsed) ? parsed : null;
};

const round = (value: number) => Math.round(value * 10000) / 10000;

const describe = (error: unknown) => {
	if (error instanceof Error) {
		return error.name === "AbortError" ? "timeout" : error.message;
	}

	return String(error);
};
