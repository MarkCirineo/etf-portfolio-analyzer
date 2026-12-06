import {
	getEtfHoldings,
	type EtfHolding,
	type EtfHoldingsRecord,
	type NonEquityHolding
} from "@services/etf-holdings";
import {
	getFundFiling,
	listFundTickers,
	type FilingHolding,
	type FundFilingRecord
} from "@services/fund-filings";
import { findFundTickersByName } from "@services/mutual-fund-directory";
import { resolveStockTickers } from "@services/stock-tickers";
import { getEtfSymbols } from "@services/symbol-directory";
import { securityKey } from "@utils/security-identity";

/**
 * One fund's holdings, whatever the source: etf.com for ETFs, the SEC's N-PORT filings for
 * mutual funds. Holdings that are themselves funds are listed apart in `funds`, so the
 * analysis can look through them in turn (a target-date fund holds a dozen other funds).
 */
export type FundKind = "etf" | "mutual-fund";

export type FundSource = "etf.com" | "alphavantage" | "sec";

/** A bond, loan or asset-backed security: no shares and usually no ticker. */
export type BondHolding = {
	/** CUSIP, else ISIN, else name and title. */
	key: string;
	/** The issuer ("UNITED STATES TREASURY"). */
	name: string;
	/** The issue ("UNITED STATES TREASURY BILL 0.0% 10-29-26"). */
	title: string | null;
	cusip: string | null;
	/** Percent of the fund, 0-100. */
	weight: number;
	/**
	 * Face (principal) value per dollar of market value, from the fund's own position.
	 * Multiplied by a dollar exposure it gives the face value that exposure amounts to,
	 * which is the bond equivalent of a share count. Null when the fund reports no
	 * principal amount.
	 */
	facePerDollar: number | null;
	/** N-PORT's asset category: DBT (debt), ABS-MBS (mortgage-backed), LON (loan), … */
	assetCategory: string | null;
	/** UST (Treasury), USGA (US agency), USGSE, CORP, MUN (municipal), NUSS (foreign sovereign), … */
	issuerCategory: string | null;
	country: string | null;
	maturityDate: string | null;
	couponRate: number | null;
};

/** A holding that is itself a fund, to be looked through. */
export type ChildFund = {
	symbol: string;
	name: string | null;
	/** Percent of the parent fund, 0-100. */
	weight: number;
};

export type FundRecord = {
	/** "not-fund": no provider knows the ticker as a fund, so it is a stock (or unknown). */
	status: "fund" | "not-fund" | "error";
	kind: FundKind | null;
	name: string | null;
	source: FundSource | null;
	/** Listed equities (and anything else held under a ticker that is not a fund). */
	holdings: EtfHolding[];
	bonds: BondHolding[];
	funds: ChildFund[];
	/** Cash, money market sweeps, derivatives and other positions. */
	nonEquity: NonEquityHolding[];
	totalRows: number;
	asOf: string | null;
	leveraged: boolean;
	error?: string;
};

/** US tickers with an optional dot or dash, as in etf-holdings.ts. */
const US_SYMBOL_PATTERN = /^[A-Z][A-Z.-]{0,6}$/;
/**
 * A fund's holding is only taken for another fund when its name says so too: a ticker
 * alone could be a foreign company's local ticker that happens to match a US fund's.
 */
const FUND_NAME_PATTERN =
	/\b(etf|etfs|fund|funds|trust|portfolio|index|ishares|spdr|vanguard|invesco|schwab|shares)\b/i;
const BOND_CATEGORIES = new Set(["DBT", "LON", "SN"]);
/** N-PORT's issuer category for a registered investment company (another fund). */
const FUND_ISSUER_CATEGORY = "RF";
const MONEY_MARKET_TICKER = /^[A-Z]{3}XX$/;

/**
 * etf.com first, since it covers ETFs best and is what the app has always used; the SEC
 * when etf.com does not know the ticker as a fund. Many ETFs are also filed with the SEC
 * as a share class of a mutual fund (Vanguard's are), so the order matters.
 */
export const getFundRecord = async (symbol: string): Promise<FundRecord> => {
	const normalized = symbol.trim().toUpperCase();

	// A mutual fund share class that does not trade on an exchange is no ETF: skip etf.com,
	// whose calls are spaced over a second apart, and go to the SEC directly
	if (await isUnlistedMutualFund(normalized)) {
		const filing = await fromFiling(normalized);

		if (filing) {
			return filing;
		}
	}

	const etf = await getEtfHoldings(normalized);

	if (etf.status === "etf" && etf.holdings.length + etf.nonEquity.length > 0) {
		return fromEtfRecord(etf);
	}

	const filing = await getFundFiling(normalized);

	if (filing.status === "ok") {
		return fromOkFiling(filing);
	}

	if (etf.status === "error" && filing.status === "error") {
		return emptyRecord("error", `${etf.error ?? "etf.com failed"}; sec: ${filing.error}`);
	}

	if (filing.status === "error" && etf.status === "not-etf") {
		// etf.com says it is not an ETF, but whether it is a mutual fund is unknown
		return emptyRecord("error", `sec: ${filing.error}`);
	}

	return emptyRecord("not-fund");
};

const fromFiling = async (symbol: string): Promise<FundRecord | null> => {
	const filing = await getFundFiling(symbol);
	return filing.status === "ok" ? fromOkFiling(filing) : null;
};

const fromOkFiling = async (filing: FundFilingRecord): Promise<FundRecord> => {
	const [fundTickers, tickersByName, tickersByCusip] = await Promise.all([
		knownFundTickers(),
		resolveUntickeredFunds(filing.holdings),
		resolveStockTickers(filing.holdings)
	]);

	return {
		status: "fund",
		kind: "mutual-fund",
		name: filing.seriesName,
		source: "sec",
		...splitFilingHoldings(filing.holdings, fundTickers, tickersByName, tickersByCusip),
		totalRows: filing.holdings.length,
		asOf: filing.asOf,
		leveraged: false
	};
};

/** In the SEC's mutual fund list and, as far as Nasdaq's directory knows, not exchange-traded. */
export const isUnlistedMutualFund = async (symbol: string): Promise<boolean> => {
	const [etfs, mutualFunds] = await Promise.all([getEtfSymbols(), listFundTickers()]);
	// Without the directory there is no telling an ETF share class from a mutual fund one
	return etfs !== null && mutualFunds !== null && mutualFunds.has(symbol) && !etfs.has(symbol);
};

const fromEtfRecord = async (record: EtfHoldingsRecord): Promise<FundRecord> => {
	const fundTickers = await knownFundTickers();
	const holdings: EtfHolding[] = [];
	const funds: ChildFund[] = [];

	for (const holding of record.holdings) {
		if (isChildFund(holding.symbol, holding.name ?? null, fundTickers)) {
			funds.push({
				symbol: holding.symbol,
				name: holding.name ?? null,
				weight: holding.weight
			});
		} else {
			holdings.push(holding);
		}
	}

	return {
		status: "fund",
		kind: "etf",
		name: null,
		source: record.source,
		holdings,
		bonds: [],
		funds,
		nonEquity: record.nonEquity,
		totalRows: record.totalRows,
		asOf: record.asOf,
		leveraged: record.leveraged
	};
};

/**
 * Tickers for the funds a filing lists without one, by the name it gives (Vanguard's
 * target-date funds do this). The fund's ETF share class is preferred where it has one:
 * its holdings then come from etf.com, as for the same ETF held directly, so the two
 * line up security by security, and it brings an etf.com profile.
 */
const resolveUntickeredFunds = async (rows: FilingHolding[]): Promise<Map<string, string>> => {
	const names = new Set(
		rows
			.filter(
				(row) =>
					row.ticker === null &&
					row.issuerCategory === FUND_ISSUER_CATEGORY &&
					(row.assetCategory === "EC" || row.assetCategory === null)
			)
			.map((row) => row.name)
	);
	const resolved = new Map<string, string>();

	if (names.size === 0) {
		return resolved;
	}

	const etfs = await getEtfSymbols();

	for (const name of names) {
		// Money market funds (US tickers ending in XX) file no N-PORT, and are cash anyway
		const symbols = (await findFundTickersByName(name)).filter(
			(symbol) => !MONEY_MARKET_TICKER.test(symbol)
		);
		const ticker = symbols.find((symbol) => etfs?.has(symbol)) ?? symbols[0];

		if (ticker) {
			resolved.set(name, ticker);
		}
	}

	return resolved;
};

export const splitFilingHoldings = (
	rows: FilingHolding[],
	fundTickers: Set<string> | null,
	/** Tickers for funds the filing names without one. */
	tickersByName: Map<string, string> = new Map(),
	/** Tickers for stocks the filing lists by CUSIP alone, by CUSIP. */
	tickersByCusip: Map<string, string> = new Map()
): Pick<FundRecord, "holdings" | "bonds" | "funds" | "nonEquity"> => {
	const holdings = new Map<string, EtfHolding>();
	const bonds = new Map<string, BondHolding>();
	const funds = new Map<string, ChildFund>();
	const nonEquity = new Map<string, number>();

	const addOther = (name: string, weight: number) =>
		nonEquity.set(name, (nonEquity.get(name) ?? 0) + weight);

	for (const row of rows) {
		const category = row.assetCategory ?? "";

		// Money market sweeps are cash in all but name; looking through them only finds T-bills
		if (category === "STIV") {
			addOther(row.name, row.weight);
			continue;
		}

		const isFund =
			row.issuerCategory === FUND_ISSUER_CATEGORY ||
			(row.ticker !== null && isChildFund(row.ticker, row.name, fundTickers));

		if (isFund && (category === "EC" || category === "")) {
			const ticker = row.ticker ?? tickersByName.get(row.name) ?? null;

			if (ticker) {
				const existing = funds.get(ticker);
				funds.set(ticker, {
					symbol: ticker,
					name: row.name,
					weight: round((existing?.weight ?? 0) + row.weight)
				});
			} else {
				// A fund with no ticker cannot be looked up, so it stays opaque
				addOther(row.name, row.weight);
			}
			continue;
		}

		if (category === "EC" || category === "EP") {
			// Some filers (Vanguard) leave tickers out; one is looked up by CUSIP, and failing
			// that the CUSIP itself still identifies the security
			const ticker = row.ticker ?? (row.cusip ? tickersByCusip.get(row.cusip) : undefined);
			const symbol = ticker ?? row.cusip ?? row.isin;

			if (!symbol) {
				addOther(row.name, row.weight);
				continue;
			}

			const key = securityKey(symbol, row.name);
			const existing = holdings.get(key);

			if (existing) {
				existing.weight = round(existing.weight + row.weight);
			} else {
				holdings.set(key, {
					key,
					symbol,
					name: row.name,
					weight: row.weight,
					usStyleTicker: ticker !== undefined && US_SYMBOL_PATTERN.test(ticker),
					country: row.country,
					isin: row.isin,
					cusip: row.cusip
				});
			}
			continue;
		}

		if (BOND_CATEGORIES.has(category) || category.startsWith("ABS")) {
			const key = row.cusip ?? row.isin ?? `${row.name}|${row.title ?? ""}`;
			const existing = bonds.get(key);

			if (existing) {
				existing.weight = round(existing.weight + row.weight);
				continue;
			}

			bonds.set(key, {
				key,
				name: row.name,
				title: row.title,
				cusip: row.cusip,
				weight: row.weight,
				facePerDollar:
					// A principal in reais or euros is no dollar face value
					row.units === "PA" &&
					row.currency === "USD" &&
					row.balance !== null &&
					row.valueUsd
						? row.balance / row.valueUsd
						: null,
				assetCategory: row.assetCategory,
				issuerCategory: row.issuerCategory,
				country: row.country,
				maturityDate: row.maturityDate,
				couponRate: row.couponRate
			});
			continue;
		}

		// Derivatives, real estate, commodities and anything else
		addOther(row.name, row.weight);
	}

	return {
		holdings: Array.from(holdings.values()).sort((a, b) => b.weight - a.weight),
		bonds: Array.from(bonds.values()).sort((a, b) => b.weight - a.weight),
		funds: Array.from(funds.values()).sort((a, b) => b.weight - a.weight),
		nonEquity: Array.from(nonEquity.entries())
			.map(([name, weight]) => ({ name, weight: round(weight) }))
			.sort((a, b) => b.weight - a.weight)
	};
};

const isChildFund = (symbol: string, name: string | null, fundTickers: Set<string> | null) =>
	fundTickers !== null &&
	US_SYMBOL_PATTERN.test(symbol) &&
	fundTickers.has(symbol) &&
	FUND_NAME_PATTERN.test(name ?? "");

let fundTickerMemo: { etfs: unknown; mutualFunds: unknown; set: Set<string> } | null = null;

/** US-listed ETFs plus every mutual fund share class the SEC lists. */
const knownFundTickers = async (): Promise<Set<string> | null> => {
	const [etfs, mutualFunds] = await Promise.all([getEtfSymbols(), listFundTickers()]);

	if (!etfs && !mutualFunds) {
		return null;
	}

	// Both sources hand back the same objects until they refresh, so the union is reused
	if (fundTickerMemo?.etfs !== etfs || fundTickerMemo?.mutualFunds !== mutualFunds) {
		fundTickerMemo = {
			etfs,
			mutualFunds,
			set: new Set([...(etfs ?? []), ...(mutualFunds?.keys() ?? [])])
		};
	}

	return fundTickerMemo.set;
};

const emptyRecord = (status: FundRecord["status"], error?: string): FundRecord => ({
	status,
	kind: null,
	name: null,
	source: null,
	holdings: [],
	bonds: [],
	funds: [],
	nonEquity: [],
	totalRows: 0,
	asOf: null,
	leveraged: false,
	...(error && { error })
});

const round = (value: number) => Math.round(value * 10000) / 10000;
