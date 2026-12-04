export type AuthUser = {
	id: number;
	email: string;
	username: string;
	role: string;
	avatar: string | null;
};

export type AccountType = "taxable" | "roth_ira" | "traditional_ira" | "401k" | "hsa" | "other";

/** One brokerage account in a list; the list is its accounts combined. */
export type Account = {
	id: string;
	name: string;
	institution: string | null;
	type: AccountType;
	holdings: Record<string, number>;
};

/** An account valued from the same prices as the analysis. */
export type AccountSummary = {
	id: string;
	name: string;
	institution: string | null;
	type: AccountType;
	value: number;
	/** False while any position is still waiting for a price. */
	valueComplete: boolean;
	/** Share of every account combined, whatever the current scope. */
	percentOfPortfolio: number | null;
	dayChange: number | null;
	positions: {
		symbol: string;
		shares: number;
		price: number | null;
		value: number | null;
		percentOfAccount: number | null;
	}[];
};

export type List = {
	id: string;
	name: string;
	/** Every account's holdings added together. */
	content: Record<string, number>;
	accounts: Account[];
	ownerId: number;
	/** The user's main portfolio; every other list is a scenario. */
	isPrimary: boolean;
	createdAt: string;
	updatedAt: string;
};

export type PriceStatus =
	| "fresh"
	| "stale"
	| "pending"
	| "unavailable"
	| "not-requested"
	/** Reported under a foreign exchange ticker, which the quote provider cannot resolve. */
	| "foreign-listing"
	/** A US-style ticker registered to a differently named company; not priced. */
	| "unconfirmed-listing";

export type InputKind = "etf" | "mutual-fund" | "stock" | "unknown";

/** ETFs and mutual funds are both looked through to what they hold. */
export const isFund = (kind: InputKind) => kind === "etf" || kind === "mutual-fund";

/** A fund reached while looking through a fund in the list. */
export type FundNode = {
	symbol: string;
	name: string | null;
	kind: "etf" | "mutual-fund" | null;
	source: "etf.com" | "alphavantage" | "sec" | null;
	asOf: string | null;
	/** Percent of the list's fund; 100 for the list's fund itself. */
	weight: number;
	depth: number;
	parent: string | null;
	status: "expanded" | "failed" | "too-deep" | "cycle";
	holdingsCount: number;
};

/** How a security is reached: the funds between the list's fund and the security. */
export type HoldingPath = { funds: string[]; weight: number };

/** One row of the list as the user entered it, priced. */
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
	/** Percent of the fund's weight the holdings data accounted for; null for non-funds. */
	weightCovered: number | null;
	name: string | null;
	/** The funds this fund holds, looked through; empty when it holds none. */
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
	paths: HoldingPath[];
};

export type AnalyzedBond = {
	id: string;
	name: string;
	title: string | null;
	cusip: string | null;
	type: string;
	country: string | null;
	maturityDate: string | null;
	couponRate: number | null;
	exposure: number;
	percentOfPortfolio: number;
	/** Face value the exposure amounts to: the bond equivalent of a share count. */
	faceValue: number | null;
	viaFunds: { fund: string; exposure: number }[];
};

/** One security the user is exposed to, directly and/or through ETFs. */
export type AnalyzedHolding = {
	/** Unique per security. Tickers are not: MRK is both Merck & Co. and Merck KGaA. */
	id: string;
	symbol: string;
	name: string | null;
	/** GICS sector, when the company could be classified. */
	sector: string | null;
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
	totalValue: number;
	totalValueComplete: boolean;
	/** Change since the previous close; `complete` is false when some input lacks one. */
	dayChange: { amount: number; percent: number | null; complete: boolean };
	inputs: ListInput[];
	holdings: AnalyzedHolding[];
	tail: ExposureBucket & { count: number };
	cashAndOther: ExposureBucket & { items: { name: string; exposure: number }[] };
	bonds: ExposureBucket & {
		count: number;
		byType: { name: string; exposure: number; percentOfPortfolio: number }[];
		items: AnalyzedBond[];
	};
	unaccounted: ExposureBucket & {
		byInput: { symbol: string; exposure: number; weightMissing: number }[];
	};
	failedTickers: string[];
	breakdown: PortfolioBreakdown;
	quotes: {
		requested: number;
		priced: number;
		stale: number;
		pending: number;
		unavailable: number;
	};
	pendingQuotes: string[];
	quoteFailures: string[];
};

export type ListDetail = {
	list: List;
	/** Covers the accounts in `scope`, or all of them when it is null. */
	analysis: ListAnalysis;
	/** Every account, valued, whatever the scope. */
	accounts: AccountSummary[];
	scope: string[] | null;
};

export type BreakdownRow = { name: string; exposure: number; percent: number };

export type BreakdownSet = {
	rows: BreakdownRow[];
	/** Value no fund attributed to a named row, plus positions without fund data. */
	unclassified: { exposure: number; percent: number };
};

/** Portfolio-level view, weighted by each fund's dollar value. */
export type PortfolioBreakdown = {
	/**
	 * GICS sectors, company by company, as shares of the whole portfolio; companies the
	 * sector lists don't cover are unclassified. FactSet's sectors while GICS is unavailable.
	 */
	sectors: BreakdownSet;
	sectorScheme: "gics" | "factset";
	countries: BreakdownSet;
	regions: BreakdownSet;
	marketCap: BreakdownSet;
	unprofiled: { symbol: string; value: number }[];
	fees: { annual: number; expenseRatio: number; complete: boolean };
	income: { annual: number; yield: number | null; coveredPercent: number };
	valuation: {
		priceToEarnings: number | null;
		priceToBook: number | null;
		weightedAvgMarketCap: number | null;
		coveredPercent: number;
	};
	/** matrix[i][j] = percent of fund i's weight held in securities fund j also holds. */
	overlap: { funds: string[]; matrix: (number | null)[][] };
	/** Growth of $10,000 holding today's mix, rebalanced monthly. Not actual returns. */
	backtest: {
		start: string;
		end: string;
		points: { month: string; value: number }[];
		annualizedReturn: number | null;
		limitedBy: string;
		coveredPercent: number;
	} | null;
};
