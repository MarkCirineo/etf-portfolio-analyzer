import logger from "@logger";
import { redisGetJSON, redisSetJSON } from "@redis";
import type { EtfHolding } from "@services/etf-holdings";
import { getFundFiling, secText } from "@services/fund-filings";
import { getFundProfile } from "@services/fund-profile";
import { getUsListingCiks, getUsListings, isUsListing } from "@services/us-listings";
import { nameWords, stripStateSuffixes } from "@utils/security-identity";

/**
 * Market cap, P/E and P/B for the stocks a mutual fund holds directly, so its size split
 * and valuation can be worked out the way etf.com works out an ETF's. All estimates:
 *
 * - Market cap from the stock's weight in a total-market index fund. Those funds weight
 *   by (float-adjusted) market cap, so a stock's cap is its weight times the market's total,
 *   and the total follows from etf.com's weighted average market cap for the matching ETF:
 *   that average is the sum of weight × cap, which is the total times the sum of squared
 *   weights. VTSAX covers US stocks and VTIAX the rest of the world, matched to the fund's
 *   holdings by ISIN, so tickers that repeat across exchanges are no problem.
 * - Earnings (the last four quarters) and book value from the XBRL financials companies
 *   file with the SEC, a few bulk downloads that cover every filer. Only companies that
 *   file US GAAP statements are covered, which leaves out most foreign stocks.
 *
 * Checked against etf.com on VTI, VOO, VUG, VTV, QQQ and SCHD: P/E mostly lands within about
 * 10% of theirs (SCHD about 20% high), and the size split within a point or two.
 */
export type StockMetrics = {
	/** Dollars, the whole company's (every share class it has). */
	marketCap: number | null;
	/** Null when earnings are negative or unknown. */
	priceToEarnings: number | null;
	priceToBook: number | null;
};

export type StockMetricsLookup = (holding: EtfHolding) => StockMetrics | null;

/** etf.com's size buckets, which these thresholds reproduce on VTI and VXUS. */
export const sizeBucket = (marketCap: number) =>
	marketCap >= 10e9 ? "Large" : marketCap >= 2e9 ? "Mid" : marketCap >= 300e6 ? "Small" : "Micro";

const REFERENCES = [
	{ fund: "VTSAX", etf: "VTI" },
	{ fund: "VTIAX", etf: "VXUS" }
];

const FRAMES_URL = "https://data.sec.gov/api/xbrl/frames/us-gaap";
const CACHE_KEY = "sec:fundamentals";
/** Companies report quarterly; a weekly refresh catches each round of filings. */
const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const HARD_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 60 * 60 * 1000;
/** How long one built lookup is reused before the reference funds are read again. */
const LOOKUP_TTL_MS = 60 * 60 * 1000;
/** A lookup built while some data was unavailable is rebuilt sooner. */
const PARTIAL_LOOKUP_TTL_MS = 5 * 60 * 1000;
const SNAPSHOT_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Earnings or book value out of all proportion to the market cap is a filing error, such
 * as figures tagged in thousands that were already in dollars, rather than a P/E under 2.
 */
const MAX_EARNINGS_YIELD = 0.5;
const MAX_BOOK_TO_PRICE = 20;

/** Dollars by CIK, kept as strings for JSON. */
type FundamentalsSnapshot = {
	version: number;
	fetchedAt: number;
	earnings: Record<string, number>;
	bookValue: Record<string, number>;
};

let lookupMemo: { builtAt: number; ttl: number; lookup: StockMetricsLookup } | null = null;
let building: Promise<StockMetricsLookup> | null = null;
let fundamentals: FundamentalsSnapshot | null = null;
let fundamentalsRead: Promise<void> | null = null;
let fundamentalsRefresh: Promise<void> | null = null;
let lastFundamentalsFailureAt = 0;

export const getStockMetrics = async (): Promise<StockMetricsLookup> => {
	if (lookupMemo && Date.now() - lookupMemo.builtAt < lookupMemo.ttl) {
		return lookupMemo.lookup;
	}

	building ??= buildLookup().finally(() => {
		building = null;
	});

	return building;
};

const buildLookup = async (): Promise<StockMetricsLookup> => {
	const [references, snapshot, listings, ciks] = await Promise.all([
		Promise.all(REFERENCES.map(loadReferenceCaps)),
		loadFundamentals(),
		getUsListings(),
		getUsListingCiks()
	]);

	const lineCaps = new Map<string, number>();

	for (const reference of references) {
		for (const [id, cap] of reference ?? []) {
			lineCaps.set(id, cap);
		}
	}

	const namesToCik = buildNameIndex(listings, ciks);

	const resolveCik = (
		holding: Pick<EtfHolding, "symbol" | "name" | "usStyleTicker" | "country">
	) => {
		if (
			holding.usStyleTicker &&
			listings &&
			ciks &&
			isUsListing(listings, holding.symbol, holding.name)
		) {
			return ciks.get(holding.symbol.replace(/\./g, "-")) ?? null;
		}

		// Some filers (Vanguard) leave tickers out; a US company's name still finds it
		return holding.country === "US"
			? (namesToCik.get(nameKey(holding.name ?? "")) ?? null)
			: null;
	};

	// A company with several share classes (Alphabet's A and C) is one company: its earnings
	// are measured against all of its classes together
	const companyCaps = new Map<number, number>();

	for (const reference of references) {
		for (const [id, cap, row] of reference?.rows ?? []) {
			const cik = resolveCik(row);

			if (cik !== null && lineCaps.get(id) === cap) {
				companyCaps.set(cik, (companyCaps.get(cik) ?? 0) + cap);
			}
		}
	}

	const lookup: StockMetricsLookup = (holding) => {
		const lineCap =
			(holding.isin ? lineCaps.get(`isin:${holding.isin}`) : undefined) ??
			(holding.cusip ? lineCaps.get(`cusip:${holding.cusip}`) : undefined) ??
			null;
		const cik = resolveCik(holding);
		const marketCap = (cik !== null ? companyCaps.get(cik) : undefined) ?? lineCap;

		if (marketCap === null) {
			return null;
		}

		const earnings = cik !== null ? (snapshot?.earnings[cik] ?? null) : null;
		const bookValue = cik !== null ? (snapshot?.bookValue[cik] ?? null) : null;

		return {
			marketCap,
			priceToEarnings:
				earnings !== null && earnings > 0 && earnings / marketCap <= MAX_EARNINGS_YIELD
					? marketCap / earnings
					: null,
			priceToBook:
				bookValue !== null && bookValue > 0 && bookValue / marketCap <= MAX_BOOK_TO_PRICE
					? marketCap / bookValue
					: null
		};
	};

	const complete = references.every(Boolean) && snapshot !== null && listings !== null;
	lookupMemo = {
		builtAt: Date.now(),
		ttl: complete ? LOOKUP_TTL_MS : PARTIAL_LOOKUP_TTL_MS,
		lookup
	};

	return lookup;
};

type ReferenceRow = Pick<EtfHolding, "symbol" | "name" | "usStyleTicker" | "country">;

/**
 * Each security's market cap from its weight in a total-market index fund, keyed
 * "isin:…" and "cusip:…", plus the rows for matching companies to CIKs.
 */
const loadReferenceCaps = async ({ fund, etf }: (typeof REFERENCES)[number]) => {
	const [filing, profile] = await Promise.all([getFundFiling(fund), getFundProfile(etf)]);
	const average = profile.weightedAvgMarketCap;

	if (filing.status !== "ok" || average === null || average <= 0) {
		logger.warn(`[stock-metrics] No market caps from ${fund}/${etf}`);
		return null;
	}

	// One line per security; a fund can list one in more than one lot
	const values = new Map<string, { value: number; row: ReferenceRow; ids: string[] }>();

	for (const holding of filing.holdings) {
		if (
			holding.assetCategory !== "EC" ||
			holding.issuerCategory === "RF" ||
			!holding.valueUsd ||
			holding.valueUsd <= 0
		) {
			continue;
		}

		const ids = [
			holding.isin ? `isin:${holding.isin}` : null,
			holding.cusip ? `cusip:${holding.cusip}` : null
		].filter((id): id is string => id !== null);

		if (ids.length === 0) {
			continue;
		}

		const existing = values.get(ids[0]);

		if (existing) {
			existing.value += holding.valueUsd;
		} else {
			values.set(ids[0], {
				value: holding.valueUsd,
				ids,
				row: {
					symbol: holding.ticker ?? ids[0],
					name: holding.name,
					usStyleTicker: false,
					country: holding.country
				}
			});
		}
	}

	const total = Array.from(values.values()).reduce((sum, entry) => sum + entry.value, 0);
	const sumOfSquares = Array.from(values.values()).reduce(
		(sum, entry) => sum + (entry.value / total) ** 2,
		0
	);

	if (total <= 0 || sumOfSquares <= 0) {
		return null;
	}

	const marketTotal = average / sumOfSquares;
	const caps = new Map<string, number>();
	const rows: [string, number, ReferenceRow][] = [];

	for (const entry of values.values()) {
		const cap = (entry.value / total) * marketTotal;

		for (const id of entry.ids) {
			caps.set(id, cap);
		}

		rows.push([entry.ids[0], cap, entry.row]);
	}

	return Object.assign(caps, { rows });
};

/** Registered company names → CIK, for holdings filed without a ticker. Unique names only. */
const buildNameIndex = (listings: Map<string, string> | null, ciks: Map<string, number> | null) => {
	const candidates = new Map<string, Set<number>>();

	for (const [ticker, title] of listings ?? []) {
		const cik = ciks?.get(ticker);
		const key = nameKey(title);

		if (cik !== undefined && key) {
			candidates.set(key, (candidates.get(key) ?? new Set()).add(cik));
		}
	}

	const index = new Map<string, number>();

	for (const [key, set] of candidates) {
		if (set.size === 1) {
			index.set(key, [...set][0]);
		}
	}

	return index;
};

const nameKey = (name: string) =>
	Array.from(new Set(nameWords(stripStateSuffixes(name))))
		.sort()
		.join(" ");

const loadFundamentals = async (): Promise<FundamentalsSnapshot | null> => {
	if (!fundamentals) {
		fundamentalsRead ??= redisGetJSON<FundamentalsSnapshot>(CACHE_KEY)
			.catch(() => null)
			.then((cached) => {
				if (cached?.version === SNAPSHOT_VERSION && cached.earnings) {
					fundamentals ??= cached;
				}
			});
		await fundamentalsRead;
	}

	if (!fundamentals) {
		await refreshFundamentals();
	} else if (Date.now() - fundamentals.fetchedAt >= REFRESH_AFTER_MS) {
		void refreshFundamentals();
	}

	return fundamentals;
};

const refreshFundamentals = () => {
	fundamentalsRefresh ??= (async () => {
		if (Date.now() - lastFundamentalsFailureAt < RETRY_AFTER_MS) {
			return;
		}

		const snapshot = await downloadFundamentals();

		if (!snapshot) {
			lastFundamentalsFailureAt = Date.now();
			return;
		}

		fundamentals = snapshot;
		await redisSetJSON(CACHE_KEY, snapshot, HARD_TTL_MS).catch((error) => {
			logger.warn(`[stock-metrics] Failed to cache fundamentals: ${describe(error)}`);
		});
	})().finally(() => {
		fundamentalsRefresh = null;
	});

	return fundamentalsRefresh;
};

type Fact = { cik: number; start: number | null; end: number; value: number };

const downloadFundamentals = async (): Promise<FundamentalsSnapshot | null> => {
	const now = Date.now();
	const { quarters, years, instants } = recentPeriods(new Date(now));
	let failures = 0;

	const frame = async (concept: string, period: string): Promise<Fact[]> => {
		try {
			return parseFrame(await secText(`${FRAMES_URL}/${concept}/USD/${period}.json`));
		} catch (error) {
			// The latest quarter's frame does not exist until its first filing is in
			if (!(error instanceof Error && error.message === "http_404")) {
				failures += 1;
				logger.warn(`[stock-metrics] ${concept} ${period}: ${describe(error)}`);
			}
			return [];
		}
	};

	const [quarterFacts, yearFacts, instantFacts] = await Promise.all([
		Promise.all(quarters.map((period) => frame("NetIncomeLoss", period))),
		Promise.all(years.map((period) => frame("NetIncomeLoss", period))),
		Promise.all(instants.map((period) => frame("StockholdersEquity", period)))
	]);

	if (failures > 0) {
		// A partial download would leave some companies with a wrong trailing year
		return null;
	}

	const byCik = (facts: Fact[][]) => {
		const map = new Map<number, Fact[]>();

		for (const fact of facts.flat()) {
			const list = map.get(fact.cik) ?? [];
			list.push(fact);
			map.set(fact.cik, list);
		}

		return map;
	};

	const quartersByCik = byCik(quarterFacts);
	const yearsByCik = byCik(yearFacts);
	const earnings: Record<string, number> = {};

	for (const cik of new Set([...quartersByCik.keys(), ...yearsByCik.keys()])) {
		const value = trailingEarnings(
			quartersByCik.get(cik) ?? [],
			yearsByCik.get(cik) ?? [],
			now
		);

		if (value !== null) {
			earnings[cik] = value;
		}
	}

	const bookValue: Record<string, number> = {};

	// Newest quarter first, so each company keeps its latest balance sheet
	for (const fact of instantFacts.flat()) {
		if (!(fact.cik in bookValue) && fact.end >= now - 400 * DAY_MS) {
			bookValue[fact.cik] = fact.value;
		}
	}

	logger.info(
		`[stock-metrics] Loaded earnings for ${Object.keys(earnings).length} companies and book value for ${Object.keys(bookValue).length}`
	);

	return { version: SNAPSHOT_VERSION, fetchedAt: now, earnings, bookValue };
};

/** The SEC's frame names for the last eight quarters, two years and three quarter-ends. */
export const recentPeriods = (now: Date) => {
	const quarters: string[] = [];
	const instants: string[] = [];
	let year = now.getUTCFullYear();
	let quarter = Math.floor(now.getUTCMonth() / 3) + 1;

	for (let index = 0; index < 8; index += 1) {
		quarter -= 1;

		if (quarter === 0) {
			quarter = 4;
			year -= 1;
		}

		quarters.push(`CY${year}Q${quarter}`);

		if (index < 3) {
			instants.push(`CY${year}Q${quarter}I`);
		}
	}

	const thisYear = now.getUTCFullYear();
	return { quarters, years: [`CY${thisYear - 1}`, `CY${thisYear - 2}`], instants };
};

const parseFrame = (text: string): Fact[] => {
	const payload = JSON.parse(text) as { data?: unknown };
	const facts: Fact[] = [];

	for (const row of Array.isArray(payload.data) ? payload.data : []) {
		const end = Date.parse(row?.end);
		const start = row?.start ? Date.parse(row.start) : null;

		if (typeof row?.cik === "number" && typeof row.val === "number" && Number.isFinite(end)) {
			facts.push({
				cik: row.cik,
				start: Number.isFinite(start) ? start : null,
				end,
				value: row.val
			});
		}
	}

	return facts;
};

/**
 * Net income over the last four quarters. Most companies report no fourth quarter of its
 * own (it is in the annual report), so a year's missing last quarter is the year less its
 * other three. Falls back to the latest full year when the quarters do not add up to one.
 */
export const trailingEarnings = (
	quarterFacts: Pick<Fact, "start" | "end" | "value">[],
	yearFacts: Pick<Fact, "start" | "end" | "value">[],
	now: number
): number | null => {
	const slack = 10 * DAY_MS;
	const quarters = [...quarterFacts];

	for (const year of yearFacts) {
		if (year.start === null) {
			continue;
		}

		const inside = quarterFacts.filter(
			(quarter) =>
				quarter.start !== null &&
				quarter.start >= year.start! - slack &&
				quarter.end <= year.end + slack
		);
		const hasLast = inside.some((quarter) => Math.abs(quarter.end - year.end) <= slack);

		if (inside.length === 3 && !hasLast) {
			quarters.push({
				start: Math.max(...inside.map((quarter) => quarter.end)),
				end: year.end,
				value: year.value - inside.reduce((sum, quarter) => sum + quarter.value, 0)
			});
		}
	}

	quarters.sort((a, b) => b.end - a.end);
	const latest = quarters[0];

	if (latest && latest.end >= now - 300 * DAY_MS) {
		// Quarters ending within the year to the latest one: about 0, 91, 182 and 273 days back
		const lastFour = quarters.filter((quarter) => quarter.end > latest.end - 320 * DAY_MS);
		const distinct = lastFour.filter(
			(quarter, index) =>
				lastFour.findIndex((other) => Math.abs(other.end - quarter.end) <= slack) === index
		);

		if (distinct.length === 4) {
			return distinct.reduce((sum, quarter) => sum + quarter.value, 0);
		}
	}

	const latestYear = [...yearFacts].sort((a, b) => b.end - a.end)[0];
	return latestYear && latestYear.end >= now - 550 * DAY_MS ? latestYear.value : null;
};

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
