import { listFundTickers } from "@services/fund-filings";
import type { FundRecord } from "@services/fund-holdings";
import { getFundProfile, type Breakdown, type FundProfile } from "@services/fund-profile";
import type { LookThrough } from "@services/look-through";
import { getStockMetrics, sizeBucket, type StockMetricsLookup } from "@services/stock-metrics";
import { getEtfSymbols } from "@services/symbol-directory";
import { countryName, regionOf } from "@utils/countries";

/**
 * P/E and P/B are left out when they describe less than this share of the fund's stocks:
 * an international fund's few US-filing holdings say little about the whole fund.
 */
const MIN_VALUATION_SHARE = 0.5;

/**
 * A fund profile for a mutual fund, which etf.com does not cover, worked out from what the
 * look-through found:
 *
 * - Countries and regions from the country the SEC filing gives for every stock and bond.
 * - Funds it holds that are ETFs bring their etf.com profile along at their weight:
 *   countries, regions, market-cap split, P/E, P/B and weighted market cap.
 * - Funds it holds that are mutual funds are worked out the same way, at their weight.
 * - Stocks it holds directly bring an estimated market cap, P/E and P/B (stock-metrics.ts).
 *
 * Whatever none of these covers (cash, ETFs whose profile failed, funds too deep to look
 * through) stays unclassified. Sectors are left out: the GICS look-through covers them.
 */
export const rollUpProfile = async (
	symbol: string,
	look: LookThrough,
	getProfile: (symbol: string) => Promise<FundProfile> = getFundProfile,
	getMetrics: () => Promise<StockMetricsLookup | null> = getStockMetrics
): Promise<FundProfile | null> => {
	const root = look.records.get(symbol);

	if (!root) {
		return null;
	}

	const metrics = await getMetrics().catch(() => null);

	const totals: Totals = {
		countries: new Map(),
		regions: new Map(),
		marketCap: new Map(),
		pe: { weight: 0, inverse: 0 },
		pb: { weight: 0, inverse: 0 },
		cap: { weight: 0, sum: 0 },
		stocks: 0
	};

	await walk(totals, root, 1, [symbol], { look, getProfile, metrics });

	const harmonic = ({ weight, inverse }: Totals["pe"]) =>
		inverse > 0 && weight >= totals.stocks * MIN_VALUATION_SHARE
			? round(weight / inverse, 2)
			: null;
	const priceToEarnings = harmonic(totals.pe);

	return {
		status: "look-through",
		issuer: null,
		inceptionDate: null,
		expenseRatio: null,
		assetsUnderManagement: null,
		indexTracked: null,
		distributionYield: null,
		priceToEarnings,
		priceToBook: harmonic(totals.pb),
		weightedAvgMarketCap:
			totals.cap.weight > 0 ? Math.round(totals.cap.sum / totals.cap.weight) : null,
		valuationCoverage: priceToEarnings !== null ? round(totals.pe.weight * 100, 4) : 0,
		marketCapCoverage: round(totals.cap.weight * 100, 4),
		sectors: [],
		countries: toBreakdown(totals.countries),
		regions: toBreakdown(totals.regions),
		marketCap: toBreakdown(totals.marketCap),
		growth: [],
		competitors: [],
		fetchedAt: Date.now()
	};
};

type Totals = {
	/** Name → percent of the root fund. */
	countries: Map<string, number>;
	regions: Map<string, number>;
	marketCap: Map<string, number>;
	/** Weights are fractions of the root fund. */
	pe: { weight: number; inverse: number };
	pb: { weight: number; inverse: number };
	cap: { weight: number; sum: number };
	/** Fraction of the root fund in stocks a P/E could describe, held directly or through ETFs. */
	stocks: number;
};

type Sources = {
	look: LookThrough;
	getProfile: (symbol: string) => Promise<FundProfile>;
	metrics: StockMetricsLookup | null;
};

const walk = async (
	totals: Totals,
	record: FundRecord,
	/** Fraction of the root fund this fund represents. */
	scale: number,
	path: string[],
	sources: Sources
) => {
	const { look, getProfile, metrics } = sources;

	for (const position of [...record.holdings, ...record.bonds]) {
		addCountry(totals, position.country ?? null, position.weight * scale);
	}

	for (const holding of record.holdings) {
		const weight = (holding.weight * scale) / 100;
		const stock = metrics?.(holding) ?? null;
		totals.stocks += Math.max(weight, 0);

		if (!stock?.marketCap || weight <= 0) {
			continue;
		}

		add(totals.marketCap, sizeBucket(stock.marketCap), weight * 100);
		totals.cap.weight += weight;
		totals.cap.sum += weight * stock.marketCap;

		if (stock.priceToEarnings !== null) {
			totals.pe.weight += weight;
			totals.pe.inverse += weight / stock.priceToEarnings;
		}

		if (stock.priceToBook !== null) {
			totals.pb.weight += weight;
			totals.pb.inverse += weight / stock.priceToBook;
		}
	}

	for (const child of record.funds) {
		const childRecord = look.records.get(child.symbol);

		if (!childRecord || path.includes(child.symbol)) {
			// Not looked through (failed, too deep, a cycle): its make-up is unknown
			continue;
		}

		const childScale = (scale * child.weight) / 100;

		if (childRecord.kind === "etf") {
			const profile = await getProfile(child.symbol);

			if (profile.status === "etf") {
				addProfile(totals, profile, childScale);
			}

			continue;
		}

		await walk(totals, childRecord, childScale, [...path, child.symbol], sources);
	}
};

const addCountry = (totals: Totals, code: string | null, weight: number) => {
	const name = countryName(code);
	const region = regionOf(code);

	if (!name || !region || weight <= 0) {
		return;
	}

	add(totals.countries, name, weight);
	add(totals.regions, region, weight);
};

const addProfile = (totals: Totals, profile: FundProfile, scale: number) => {
	for (const row of profile.countries) {
		add(totals.countries, row.name, row.weight * scale);
	}

	for (const row of profile.regions) {
		add(totals.regions, row.name, row.weight * scale);
	}

	for (const row of profile.marketCap) {
		add(totals.marketCap, row.name, row.weight * scale);
	}

	if (profile.priceToEarnings !== null && profile.priceToEarnings > 0) {
		totals.stocks += scale;
		totals.pe.weight += scale;
		totals.pe.inverse += scale / profile.priceToEarnings;
	}

	if (profile.priceToBook !== null && profile.priceToBook > 0) {
		totals.pb.weight += scale;
		totals.pb.inverse += scale / profile.priceToBook;
	}

	if (profile.weightedAvgMarketCap !== null && profile.weightedAvgMarketCap > 0) {
		totals.cap.weight += scale;
		totals.cap.sum += scale * profile.weightedAvgMarketCap;
	}
};

/**
 * The ETF share class of a mutual fund that has one (VTI for VTSAX): every class of a
 * fund holds the same portfolio, so etf.com's profile of the ETF describes the fund.
 */
export const findEtfShareClass = async (symbol: string): Promise<string | null> => {
	const [tickers, etfs] = await Promise.all([listFundTickers(), getEtfSymbols()]);
	const series = tickers?.get(symbol)?.seriesId;

	if (!tickers || !etfs || !series) {
		return null;
	}

	if (classesMemo?.tickers !== tickers) {
		const bySeries = new Map<string, string[]>();

		for (const fund of tickers.values()) {
			const symbols = bySeries.get(fund.seriesId) ?? [];
			symbols.push(fund.symbol.toUpperCase());
			bySeries.set(fund.seriesId, symbols);
		}

		classesMemo = { tickers, bySeries };
	}

	return (
		(classesMemo.bySeries.get(series) ?? [])
			.filter((other) => other !== symbol && etfs.has(other))
			.sort()[0] ?? null
	);
};

let classesMemo: { tickers: unknown; bySeries: Map<string, string[]> } | null = null;

const add = (map: Map<string, number>, name: string, weight: number) =>
	map.set(name, (map.get(name) ?? 0) + weight);

const toBreakdown = (map: Map<string, number>): Breakdown =>
	Array.from(map, ([name, weight]) => ({ name, weight: round(weight, 4) }))
		.filter((row) => row.weight > 0)
		.sort((a, b) => b.weight - a.weight);

const round = (value: number, decimals: number) => {
	const factor = 10 ** decimals;
	return Math.round(value * factor) / factor;
};
