import type { ListContent } from "@db/tables/List";
import type { EtfHoldingsRecord } from "@services/etf-holdings";
import { getFundRecord, type BondHolding, type FundRecord } from "@services/fund-holdings";
import { getMutualFundExpenseRatio } from "@services/fund-fees";
import { getFundProfile, type FundProfile } from "@services/fund-profile";
import { findEtfShareClass, rollUpProfile } from "@services/fund-rollup";
import { getGicsClassifier, type GicsClassifier } from "@services/gics";
import {
	buildPortfolioBreakdown,
	combineBreakdowns,
	type BreakdownSet,
	type PortfolioBreakdown
} from "@services/portfolio-breakdown";
import {
	lookThrough,
	type FundNode,
	type HoldingPath,
	type LookThrough
} from "@services/look-through";
import { getUsListings, isUsListing, registeredName } from "@services/us-listings";
import { getMarketSession } from "@utils/market-hours";
import { getQuoteSnapshots, type PriceStatus, type QuoteSnapshot } from "@utils/quotes";

/**
 * Finnhub's free tier allows ~60 quotes a minute, so only the holdings that matter most
 * get a live price. Every holding still gets a dollar exposure and portfolio percentage,
 * which only need the ETF's own price, but the long tail gets no share count.
 */
export const MAX_QUOTED_HOLDINGS = 300;
/** Rows returned per analysis; anything beyond is summarised in `tail`. */
export const MAX_RETURNED_HOLDINGS = 500;
/** The list's own symbols are priced first: their prices unlock everything else. */
export const INPUT_PRIORITY = 1000;

export type InputKind = "etf" | "mutual-fund" | "stock" | "unknown";

/** Bonds returned per analysis, largest first; the rest still count toward the totals. */
export const MAX_RETURNED_BONDS = 300;

/** One row of the user's list, as they entered it. */
export type ListInput = {
	symbol: string;
	shares: number;
	kind: InputKind;
	price: number | null;
	priceStatus: PriceStatus;
	value: number | null;
	previousClose: number | null;
	/** Dollar change since the previous close for this position. */
	dayChange: number | null;
	percentOfPortfolio: number | null;
	holdingsCount: number | null;
	holdingsAsOf: string | null;
	leveraged: boolean;
	/**
	 * Percent of this fund's weight the holdings data actually accounted for, through every
	 * fund it holds. Well under 100 means positions were omitted (Alpha Vantage only
	 * reports US-listed tickers, so international funds come back badly incomplete) and
	 * this fund's look-through is partial. Null for anything that is not a fund.
	 */
	weightCovered: number | null;
	/** The fund's name, when the provider gives one (the SEC does; etf.com is not asked). */
	name: string | null;
	/**
	 * The funds this fund holds, and the funds they hold, as looked through: the fund
	 * itself first, parents before children. Empty for stocks and for funds that hold
	 * no other funds.
	 */
	underlyingFunds: FundNode[];
	/** Percent per year; null for stocks and when the fund profile is unavailable. */
	expenseRatio: number | null;
	distributionYield: number | null;
};

export type EtfContribution = {
	/** The fund in the list (an ETF or a mutual fund). */
	etf: string;
	/** Percent of that fund this holding represents, through every fund it holds. */
	weight: number;
	exposure: number;
	/** The underlying funds it is reached through, largest first; one path of no funds when held directly. */
	paths: HoldingPath[];
};

/** A bond the user is exposed to through funds. */
export type AnalyzedBond = {
	id: string;
	/** The issuer ("UNITED STATES TREASURY"). */
	name: string;
	/** The issue ("UNITED STATES TREASURY NOTE 4.25% 02-15-28"). */
	title: string | null;
	cusip: string | null;
	type: string;
	country: string | null;
	maturityDate: string | null;
	couponRate: number | null;
	exposure: number;
	percentOfPortfolio: number;
	/** Face (principal) value the exposure amounts to: the bond equivalent of a share count. */
	faceValue: number | null;
	viaFunds: { fund: string; exposure: number }[];
};

/** One security the user is exposed to, directly and/or through ETFs. */
export type AnalyzedHolding = {
	/** Unique per security. Tickers are not: MRK is Merck & Co. and Merck KGaA. */
	id: string;
	symbol: string;
	name: string | null;
	/** GICS sector, when the company is in one of the sector funds used to classify. */
	sector: string | null;
	/** Whether it can be priced as a US listing; when false, there is no share count. */
	usListed: boolean;
	exposure: number;
	percentOfPortfolio: number;
	directShares: number;
	derivedShares: number | null;
	totalShares: number | null;
	price: number | null;
	priceStatus: PriceStatus;
	viaEtfs: EtfContribution[];
};

export type ExposureBucket = {
	exposure: number;
	percentOfPortfolio: number;
};

export type ListAnalysis = {
	generatedAt: string;
	marketOpen: boolean;
	/** Market value of the priced inputs. */
	totalValue: number;
	/** False while any input is still waiting for a price. */
	totalValueComplete: boolean;
	/**
	 * Change since the previous close across the inputs that have one. `complete` is false
	 * when some input has no previous close yet, so the figure is partial.
	 */
	dayChange: { amount: number; percent: number | null; complete: boolean };
	inputs: ListInput[];
	holdings: AnalyzedHolding[];
	/** Holdings beyond MAX_RETURNED_HOLDINGS. */
	tail: ExposureBucket & { count: number };
	/** Cash, treasuries, swaps and other identified positions that are not listed equities. */
	cashAndOther: ExposureBucket & { items: { name: string; exposure: number }[] };
	/**
	 * Bonds held through funds whose data itemises them (mutual funds, from SEC filings).
	 * ETFs' bonds still arrive from etf.com without identifiers and are in cashAndOther.
	 */
	bonds: ExposureBucket & {
		count: number;
		byType: { name: string; exposure: number; percentOfPortfolio: number }[];
		items: AnalyzedBond[];
	};
	/**
	 * Portfolio value the holdings data could not account for at all. This is missing
	 * information, not a position: it is what the provider did not report for each ETF.
	 */
	unaccounted: ExposureBucket & {
		byInput: { symbol: string; exposure: number; weightMissing: number }[];
	};
	/** Inputs whose holdings lookup failed; treated as directly held stock for now. */
	failedTickers: string[];
	/** Sectors, geography, fees, income, valuation, fund overlap and backtest. */
	breakdown: PortfolioBreakdown;
	quotes: {
		requested: number;
		priced: number;
		/** Priced, but past the refresh window; a refresh is queued. */
		stale: number;
		pending: number;
		unavailable: number;
	};
	pendingQuotes: string[];
	quoteFailures: string[];
};

export type ListAnalysisResult = {
	analysis: ListAnalysis;
	/** Every symbol whose price feeds this analysis; a quote update for one warrants a re-run. */
	trackedSymbols: Set<string>;
};

type ExposureEntry = {
	key: string;
	symbol: string;
	name: string | null;
	/** Some fund reports it under a US-shaped ticker. */
	usStyleTicker: boolean;
	/** Held by a fund that is almost entirely North American. */
	inUsFund: boolean;
	/** Can be priced as a US listing; decided once every input is spread. */
	usListed: boolean;
	/** A direct holding whose ticker a different, fund-held company also uses. */
	sharesTicker: boolean;
	directShares: number;
	directExposure: number;
	viaExposure: number;
	viaEtfs: EtfContribution[];
};

type BondEntry = {
	bond: BondHolding;
	exposure: number;
	faceValue: number | null;
	viaFunds: Map<string, number>;
};

export const analyzeList = async (content: ListContent): Promise<ListAnalysisResult> => {
	const entries = parseContent(content);
	const [records, profileList, listings, gics] = await Promise.all([
		Promise.all(entries.map((entry) => getFundRecord(entry.symbol))),
		Promise.all(entries.map((entry) => getFundProfile(entry.symbol))),
		getUsListings(),
		getGicsClassifier()
	]);
	const profiles = new Map(entries.map((entry, index) => [entry.symbol, profileList[index]]));
	// Funds within funds are followed down to the securities underneath
	const looks: (LookThrough | null)[] = await Promise.all(
		entries.map((entry, index) =>
			records[index].status === "fund"
				? lookThrough(entry.symbol, records[index])
				: Promise.resolve(null)
		)
	);

	// etf.com has no profile for a mutual fund. One with an ETF share class (VTSAX's VTI)
	// takes the ETF's; the rest are worked out from their holdings. The fee is the share
	// class's own, from its SEC shareholder report
	await Promise.all(
		entries.map(async (entry, index) => {
			const look = looks[index];

			if (!look || records[index].kind !== "mutual-fund") {
				return;
			}

			if (profiles.get(entry.symbol)?.status === "etf") {
				return;
			}

			const [etfClass, expenseRatio] = await Promise.all([
				findEtfShareClass(entry.symbol),
				getMutualFundExpenseRatio(entry.symbol)
			]);
			const etfProfile = etfClass ? await getFundProfile(etfClass) : null;
			const profile =
				etfProfile?.status === "etf" ? etfProfile : await rollUpProfile(entry.symbol, look);

			if (profile) {
				profiles.set(entry.symbol, { ...profile, expenseRatio });
			}
		})
	);

	// 1. Price the list's own symbols. Everything downstream hangs off these.
	const inputSymbols = entries.map((entry) => entry.symbol);
	const inputPriorities = new Map(inputSymbols.map((symbol) => [symbol, INPUT_PRIORITY]));
	const inputQuotes = await getQuoteSnapshots(inputSymbols, inputPriorities);

	// 2. Spread each input's market value over what it holds.
	const exposures = new Map<string, ExposureEntry>();
	const cashItems = new Map<string, number>();
	const bondEntries = new Map<string, BondEntry>();
	const unaccountedByInput: { symbol: string; exposure: number; weightMissing: number }[] = [];
	const inputs: ListInput[] = [];
	const failedTickers: string[] = [];
	const directHoldings: { symbol: string; shares: number; value: number | null }[] = [];
	let totalValue = 0;
	let totalValueComplete = true;
	let dayChangeTotal = 0;
	let previousValue = 0;
	let dayChangeComplete = true;

	entries.forEach((entry, index) => {
		const record = records[index];
		const look = looks[index];
		const quote = inputQuotes.get(entry.symbol);
		const kind = classifyInput(record);
		const price = quote?.price ?? null;
		const value = price !== null ? entry.shares * price : null;
		const previousClose = quote?.previousClose ?? null;
		const dayChange =
			price !== null && previousClose !== null
				? entry.shares * (price - previousClose)
				: null;

		if (dayChange === null || previousClose === null) {
			dayChangeComplete = false;
		} else {
			dayChangeTotal += dayChange;
			previousValue += entry.shares * previousClose;
		}

		if (kind === "unknown") {
			failedTickers.push(entry.symbol);
		}

		if (value === null) {
			totalValueComplete = false;
		} else {
			totalValue += value;
		}

		const inputRow: ListInput = {
			symbol: entry.symbol,
			shares: entry.shares,
			kind,
			price,
			priceStatus: quote?.status ?? "pending",
			value,
			previousClose,
			dayChange: dayChange === null ? null : round(dayChange, 2),
			percentOfPortfolio: null,
			holdingsCount: look ? look.equities.size + look.bonds.size : null,
			holdingsAsOf: look ? look.oldestAsOf : null,
			leveraged: look !== null && record.leveraged,
			weightCovered: null,
			name: record.name,
			underlyingFunds: look && look.tree.length > 1 ? look.tree : [],
			expenseRatio: look ? (profiles.get(entry.symbol)?.expenseRatio ?? null) : null,
			distributionYield: look ? (profiles.get(entry.symbol)?.distributionYield ?? null) : null
		};

		inputs.push(inputRow);

		if (!look) {
			// Directly held (or unresolvable, treated the same until it resolves). Attached
			// after every fund is spread, so it can join the right listing of its ticker.
			directHoldings.push({ symbol: entry.symbol, shares: entry.shares, value });
			return;
		}

		// Whatever the data did not report is unknown, not cash. Small gaps are just rounding
		// and positions too small to carry a weight; large ones mean the data is incomplete
		// for this fund (or for a fund it holds).
		const missingWeight = look.missing;
		inputRow.weightCovered = round(Math.max(100 - missingWeight, 0), 4);

		if (value === null) {
			// Nothing to spread until the fund itself has a price
			return;
		}

		const usFund = isUsFund(profiles.get(entry.symbol));

		for (const { holding, weight, paths } of look.equities.values()) {
			const exposure = (value * weight) / 100;
			const aggregate = getOrCreateExposure(exposures, holding.key, holding.symbol);
			aggregate.usStyleTicker = aggregate.usStyleTicker || holding.usStyleTicker;
			aggregate.inUsFund = aggregate.inUsFund || usFund;
			aggregate.viaExposure += exposure;
			aggregate.viaEtfs.push({ etf: entry.symbol, weight, exposure, paths });

			if (holding.name && !aggregate.name) {
				aggregate.name = holding.name;
			}
		}

		for (const { bond, weight } of look.bonds.values()) {
			const exposure = (value * weight) / 100;
			let bondEntry = bondEntries.get(bond.key);

			if (!bondEntry) {
				bondEntry = { bond, exposure: 0, faceValue: 0, viaFunds: new Map() };
				bondEntries.set(bond.key, bondEntry);
			}

			bondEntry.exposure += exposure;
			bondEntry.faceValue =
				bondEntry.faceValue === null || bond.facePerDollar === null
					? null
					: bondEntry.faceValue + exposure * bond.facePerDollar;
			bondEntry.viaFunds.set(
				entry.symbol,
				(bondEntry.viaFunds.get(entry.symbol) ?? 0) + exposure
			);
		}

		for (const [name, weight] of look.nonEquity) {
			addCash(cashItems, name, (value * weight) / 100);
		}

		if (missingWeight > 0.005) {
			unaccountedByInput.push({
				symbol: entry.symbol,
				exposure: (value * missingWeight) / 100,
				weightMissing: round(missingWeight, 4)
			});
		}
	});

	for (const direct of directHoldings) {
		const aggregate = findListing(exposures, direct.symbol, listings);
		aggregate.directShares += direct.shares;
		aggregate.directExposure += direct.value ?? 0;
	}

	for (const aggregate of exposures.values()) {
		aggregate.usListed = canPriceAsUsListing(aggregate, listings);
	}

	for (const input of inputs) {
		input.percentOfPortfolio =
			input.value !== null && totalValue > 0
				? round((input.value / totalValue) * 100, 4)
				: null;
	}

	// 3. Rank the look-through holdings and price the ones that matter.
	const ranked = Array.from(exposures.values()).sort(
		(a, b) => totalExposure(b) - totalExposure(a)
	);
	const holdingPriorities = new Map<string, number>();

	for (const aggregate of ranked) {
		if (holdingPriorities.size >= MAX_QUOTED_HOLDINGS) {
			break;
		}

		if (inputPriorities.has(aggregate.symbol)) {
			continue;
		}

		if (!aggregate.usListed) {
			// The quote provider cannot resolve a foreign exchange ticker; asking would
			// only burn the rate limit. Exposure and percent still work without a price.
			continue;
		}

		const exposure = totalExposure(aggregate);

		if (exposure <= 0) {
			break;
		}

		const priority = totalValue > 0 ? (exposure / totalValue) * 100 : 0;
		// Two securities can share a priceable ticker (Rio Tinto plc and Limited)
		holdingPriorities.set(
			aggregate.symbol,
			Math.max(priority, holdingPriorities.get(aggregate.symbol) ?? 0)
		);
	}

	const holdingSymbols = Array.from(
		new Set(
			ranked
				.filter((aggregate) => aggregate.usListed && !inputPriorities.has(aggregate.symbol))
				.map((aggregate) => aggregate.symbol)
		)
	);
	const holdingQuotes = await getQuoteSnapshots(holdingSymbols, holdingPriorities);
	const quoteFor = (symbol: string): QuoteSnapshot | undefined =>
		inputQuotes.get(symbol) ?? holdingQuotes.get(symbol);

	// 4. Assemble the rows.
	const rows: AnalyzedHolding[] = ranked.map((aggregate) => {
		// Never lend a ticker's US price to a different company that shares it
		const quote = aggregate.usListed ? quoteFor(aggregate.symbol) : undefined;
		const price = quote?.price ?? null;
		const exposure = totalExposure(aggregate);
		const derivedShares =
			aggregate.viaEtfs.length === 0
				? 0
				: price !== null
					? aggregate.viaExposure / price
					: null;

		return {
			id: aggregate.key,
			symbol: aggregate.symbol,
			name: aggregate.name,
			sector: gics ? sectorOf(gics, aggregate) : null,
			usListed: aggregate.usListed,
			exposure: round(exposure, 2),
			percentOfPortfolio: totalValue > 0 ? round((exposure / totalValue) * 100, 4) : 0,
			directShares: round(aggregate.directShares, 4),
			derivedShares: derivedShares === null ? null : round(derivedShares, 4),
			totalShares:
				derivedShares === null ? null : round(aggregate.directShares + derivedShares, 4),
			price,
			priceStatus: aggregate.usListed
				? (quote?.status ?? "not-requested")
				: aggregate.usStyleTicker
					? "unconfirmed-listing"
					: "foreign-listing",
			viaEtfs: aggregate.viaEtfs
				.sort((a, b) => b.exposure - a.exposure)
				.map((via) => ({
					...via,
					weight: round(via.weight, 4),
					exposure: round(via.exposure, 2),
					paths: via.paths.map((path) => ({ ...path, weight: round(path.weight, 4) }))
				}))
		};
	});

	const returned = rows.slice(0, MAX_RETURNED_HOLDINGS);
	const tailRows = rows.slice(MAX_RETURNED_HOLDINGS);
	const tailExposure = tailRows.reduce((sum, row) => sum + row.exposure, 0);
	const cashEntries = Array.from(cashItems.entries()).sort((a, b) => b[1] - a[1]);
	const cashExposure = cashEntries.reduce((sum, [, exposure]) => sum + exposure, 0);
	const unaccountedExposure = unaccountedByInput.reduce((sum, item) => sum + item.exposure, 0);
	const bonds = summarizeBonds(bondEntries, totalValue);

	// 5. Quote bookkeeping for the UI.
	const requestedSymbols = [...inputPriorities.keys(), ...holdingPriorities.keys()];
	const pendingQuotes: string[] = [];
	const quoteFailures: string[] = [];
	let priced = 0;
	let stale = 0;

	for (const symbol of requestedSymbols) {
		const status = quoteFor(symbol)?.status;

		if (status === "fresh" || status === "stale") {
			priced += 1;
			if (status === "stale") {
				stale += 1;
			}
		} else if (status === "pending") {
			pendingQuotes.push(symbol);
		} else if (status === "unavailable") {
			quoteFailures.push(symbol);
		}
	}

	const analysis: ListAnalysis = {
		generatedAt: new Date().toISOString(),
		marketOpen: getMarketSession().isOpen,
		totalValue: round(totalValue, 2),
		totalValueComplete,
		dayChange: {
			amount: round(dayChangeTotal, 2),
			percent: previousValue > 0 ? round((dayChangeTotal / previousValue) * 100, 4) : null,
			complete: dayChangeComplete
		},
		inputs,
		holdings: returned,
		tail: {
			count: tailRows.length,
			exposure: round(tailExposure, 2),
			percentOfPortfolio: totalValue > 0 ? round((tailExposure / totalValue) * 100, 4) : 0
		},
		cashAndOther: {
			exposure: round(cashExposure, 2),
			percentOfPortfolio: totalValue > 0 ? round((cashExposure / totalValue) * 100, 4) : 0,
			items: cashEntries.map(([name, exposure]) => ({ name, exposure: round(exposure, 2) }))
		},
		bonds,
		unaccounted: {
			exposure: round(unaccountedExposure, 2),
			percentOfPortfolio:
				totalValue > 0 ? round((unaccountedExposure / totalValue) * 100, 4) : 0,
			byInput: unaccountedByInput
				.sort((a, b) => b.exposure - a.exposure)
				.map((item) => ({ ...item, exposure: round(item.exposure, 2) }))
		},
		failedTickers,
		breakdown: buildPortfolioBreakdown(
			inputs.map((input) => ({ symbol: input.symbol, kind: input.kind, value: input.value })),
			profiles,
			new Map(
				entries.map((entry, index) => [
					entry.symbol,
					flattenedRecord(records[index], looks[index])
				])
			),
			totalValue,
			gics ? classifySectors(exposures, gics, totalValue) : null
		),
		quotes: {
			requested: requestedSymbols.length,
			priced,
			stale,
			pending: pendingQuotes.length,
			unavailable: quoteFailures.length
		},
		pendingQuotes,
		quoteFailures
	};

	return {
		analysis,
		trackedSymbols: new Set([...inputSymbols, ...holdingSymbols])
	};
};

const parseContent = (content: ListContent) => {
	const entries: { symbol: string; shares: number }[] = [];

	for (const [rawTicker, rawShares] of Object.entries(content ?? {})) {
		const symbol = rawTicker.trim().toUpperCase();
		const shares = Number(rawShares);

		if (symbol && Number.isFinite(shares) && shares > 0) {
			entries.push({ symbol, shares });
		}
	}

	return entries;
};

const classifyInput = (record: FundRecord): InputKind => {
	if (record.status === "error") {
		return "unknown";
	}

	return record.status === "fund" ? (record.kind ?? "etf") : "stock";
};

/**
 * A fund's look-through in the shape the portfolio breakdown reads: every security it
 * reaches, through any fund, at its weight in this fund. Fund overlap is worked out on it,
 * so two funds that share an underlying fund overlap as they should.
 */
const flattenedRecord = (record: FundRecord, look: LookThrough | null): EtfHoldingsRecord => ({
	status: look ? "etf" : record.status === "error" ? "error" : "not-etf",
	holdings: look
		? Array.from(look.equities.values(), ({ holding, weight }) => ({ ...holding, weight }))
		: [],
	nonEquity: [],
	totalRows: record.totalRows,
	asOf: look?.oldestAsOf ?? record.asOf,
	leveraged: record.leveraged,
	source: record.source === "sec" ? null : record.source,
	fetchedAt: Date.now()
});

/** N-PORT's categories in plain words; asset-backed categories first, then by issuer. */
const bondType = (bond: BondHolding): string => {
	const asset = bond.assetCategory ?? "";

	if (asset === "ABS-MBS") {
		return "Mortgage-backed";
	}

	if (asset.startsWith("ABS")) {
		return "Asset-backed";
	}

	if (asset === "LON") {
		return "Loans";
	}

	switch (bond.issuerCategory) {
		case "UST":
			return "US Treasury";
		case "USGA":
		case "USGSE":
			return "US agency";
		case "MUN":
			return "Municipal";
		case "NUSS":
			return "Foreign government";
		case "CORP":
			return "Corporate";
		default:
			return "Other bonds";
	}
};

const summarizeBonds = (
	entries: Map<string, BondEntry>,
	totalValue: number
): ListAnalysis["bonds"] => {
	const percent = (exposure: number) =>
		totalValue > 0 ? round((exposure / totalValue) * 100, 4) : 0;
	const sorted = Array.from(entries.values()).sort((a, b) => b.exposure - a.exposure);
	const byType = new Map<string, number>();
	let total = 0;

	for (const entry of sorted) {
		const type = bondType(entry.bond);
		byType.set(type, (byType.get(type) ?? 0) + entry.exposure);
		total += entry.exposure;
	}

	return {
		exposure: round(total, 2),
		percentOfPortfolio: percent(total),
		count: sorted.length,
		byType: Array.from(byType.entries())
			.sort((a, b) => b[1] - a[1])
			.map(([name, exposure]) => ({
				name,
				exposure: round(exposure, 2),
				percentOfPortfolio: percent(exposure)
			})),
		items: sorted.slice(0, MAX_RETURNED_BONDS).map((entry) => ({
			id: entry.bond.key,
			name: entry.bond.name,
			title: entry.bond.title,
			cusip: entry.bond.cusip,
			type: bondType(entry.bond),
			country: entry.bond.country,
			maturityDate: entry.bond.maturityDate,
			couponRate: entry.bond.couponRate,
			exposure: round(entry.exposure, 2),
			percentOfPortfolio: percent(entry.exposure),
			faceValue: entry.faceValue === null ? null : round(entry.faceValue, 2),
			viaFunds: Array.from(entry.viaFunds.entries())
				.sort((a, b) => b[1] - a[1])
				.map(([fund, exposure]) => ({ fund, exposure: round(exposure, 2) }))
		}))
	};
};

/** North American share at or above which a fund's holdings are taken to be US listings. */
const US_FUND_THRESHOLD = 95;

const isUsFund = (profile: FundProfile | undefined) => {
	const northAmerica = profile?.regions.find((region) => region.name === "North America");
	return (northAmerica?.weight ?? 0) >= US_FUND_THRESHOLD;
};

/**
 * Whether a security can be priced under its ticker. Directly held stocks always can.
 * Otherwise the name must match the company the SEC registers under that ticker, or the
 * security must be held by a US fund — which catches renames the SEC list lags on (GE
 * Aerospace is still "GENERAL ELECTRIC CO"), while a foreign company sharing a US ticker
 * (Merck KGaA's MRK) only ever turns up in international funds.
 */
const canPriceAsUsListing = (
	aggregate: ExposureEntry,
	listings: Map<string, string> | null
): boolean => {
	if (aggregate.directShares > 0) {
		return true;
	}

	if (!aggregate.usStyleTicker) {
		return false;
	}

	if (!listings) {
		// Without the SEC list, fall back to the ticker's shape
		return true;
	}

	return isUsListing(listings, aggregate.symbol, aggregate.name) || aggregate.inUsFund;
};

/**
 * The security a directly held ticker refers to: the fund-held one the SEC confirms as
 * that ticker's US listing, else the only one there is, else a row of its own. The only
 * one is skipped when the SEC registers the ticker to another company and no US fund
 * holds it: Fundrise's VCX is not Vicinity Centres, which international funds report as
 * VCX.
 */
const findListing = (
	map: Map<string, ExposureEntry>,
	symbol: string,
	listings: Map<string, string> | null
): ExposureEntry => {
	const candidates = Array.from(map.values()).filter((entry) => entry.symbol === symbol);
	const confirmed = listings
		? candidates.find((entry) => isUsListing(listings, symbol, entry.name))
		: undefined;

	if (confirmed) {
		return confirmed;
	}

	const registered = listings ? registeredName(listings, symbol) : undefined;

	// A US fund's holding is the US listing even when the SEC's name lags a rename
	if (candidates.length === 1 && (registered === undefined || candidates[0].inUsFund)) {
		return candidates[0];
	}

	const own = getOrCreateExposure(map, `${symbol}|direct`, symbol);
	own.name ??= registered ?? null;
	// Its ticker belongs to another company in the funds, so it can't be looked up by ticker
	own.sharesTicker = candidates.length > 0;
	return own;
};

const getOrCreateExposure = (map: Map<string, ExposureEntry>, key: string, symbol: string) => {
	let entry = map.get(key);

	if (!entry) {
		entry = {
			key,
			symbol,
			name: null,
			usStyleTicker: false,
			inUsFund: false,
			usListed: false,
			sharesTicker: false,
			directShares: 0,
			directExposure: 0,
			viaExposure: 0,
			viaEtfs: []
		};
		map.set(key, entry);
	}

	return entry;
};

const sectorOf = (gics: GicsClassifier, aggregate: ExposureEntry) =>
	gics.sectorOf(aggregate.key, aggregate.sharesTicker ? null : aggregate.symbol);

/** Every company's exposure, summed by GICS sector; the rest is unclassified. */
const classifySectors = (
	exposures: Map<string, ExposureEntry>,
	gics: GicsClassifier,
	totalValue: number
): BreakdownSet => {
	const bySector = new Map<string, number>();

	for (const aggregate of exposures.values()) {
		const sector = sectorOf(gics, aggregate);

		if (sector) {
			bySector.set(sector, (bySector.get(sector) ?? 0) + totalExposure(aggregate));
		}
	}

	// As if one fund worth the whole portfolio held the sector totals
	return combineBreakdowns(
		[
			{
				value: totalValue,
				rows: Array.from(bySector.entries()).map(([name, exposure]) => ({
					name,
					weight: totalValue > 0 ? (exposure / totalValue) * 100 : 0
				}))
			}
		],
		totalValue
	);
};

const totalExposure = (entry: ExposureEntry) => entry.directExposure + entry.viaExposure;

const addCash = (map: Map<string, number>, name: string, exposure: number) => {
	map.set(name, (map.get(name) ?? 0) + exposure);
};

const round = (value: number, decimals: number) => {
	const factor = 10 ** decimals;
	return Math.round(value * factor) / factor;
};
