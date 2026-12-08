import { getFundFiling, type FilingHolding } from "@services/fund-filings";
import { getUsListings, registeredName } from "@services/us-listings";
import { nameWords, stripStateSuffixes } from "@utils/security-identity";

/**
 * US tickers for the stocks a mutual fund's filing lists without one. Vanguard's filings
 * give each stock's CUSIP and name only (NVIDIA is 67066G104), and a CUSIP can't be priced
 * or matched up with the same stock held through an ETF.
 *
 * iShares' Russell 3000 ETF (IWV) files both CUSIP and ticker for about 2,400 US stocks,
 * 97% of the US market by value. The rest are found by company name in the SEC's ticker
 * list, which brings VTSAX to about 99.8%.
 */
const REFERENCE_FUND = "IWV";

let cusipMemo: { accession: string | null; map: Map<string, string> } | null = null;
let nameMemo: { listings: unknown; map: Map<string, string> } | null = null;

/** CUSIP → ticker (BRK.B style) for the stock rows that have no ticker. */
export const resolveStockTickers = async (rows: FilingHolding[]): Promise<Map<string, string>> => {
	const targets = rows.filter(
		(row) =>
			row.ticker === null &&
			row.cusip !== null &&
			row.issuerCategory !== "RF" &&
			(row.assetCategory === "EC" || row.assetCategory === "EP")
	);
	const resolved = new Map<string, string>();

	if (targets.length === 0) {
		return resolved;
	}

	const [reference, listings] = await Promise.all([
		getFundFiling(REFERENCE_FUND),
		getUsListings()
	]);

	if (reference.status === "ok" && cusipMemo?.accession !== reference.accession) {
		const map = new Map<string, string>();

		for (const holding of reference.holdings) {
			const ticker = holding.ticker?.replace(/\s+/g, "").replace(/\//g, ".");

			if (holding.cusip && ticker && /^[A-Z][A-Z.]{0,6}$/.test(ticker)) {
				map.set(holding.cusip, ticker);
			}
		}

		cusipMemo = { accession: reference.accession, map };
	}

	if (listings && nameMemo?.listings !== listings) {
		nameMemo = { listings, map: buildNameIndex(listings) };
	}

	for (const row of targets) {
		const byCusip = cusipMemo?.map.get(row.cusip!);
		// A US company; the name match is not tried for foreign ones, which share no SEC list
		const domestic = row.country === "US" || row.isin?.startsWith("US") === true;
		const byName = domestic ? nameMemo?.map.get(nameKey(row.name)) : undefined;

		// A CUSIP is exact, but iShares' tickers can be stale or a when-issued one
		const listed = (ticker: string | undefined) =>
			ticker !== undefined && (!listings || registeredName(listings, ticker) !== undefined);

		const ticker = listed(byCusip) ? byCusip : (byName ?? byCusip);

		if (ticker) {
			resolved.set(row.cusip!, ticker);
		}
	}

	return resolved;
};

/**
 * Company name → its common stock's ticker. A name with several tickers is kept only when
 * one is the stem of the rest, as a company's preferred shares and warrants are (ACGL,
 * ACGLN, ACGLO); Berkshire's BRK-A and BRK-B are two classes, so neither is picked.
 */
const buildNameIndex = (listings: Map<string, string>) => {
	const byName = new Map<string, string[]>();

	for (const [ticker, title] of listings) {
		const key = nameKey(title);

		if (key) {
			byName.set(key, [...(byName.get(key) ?? []), ticker]);
		}
	}

	const index = new Map<string, string>();

	for (const [key, tickers] of byName) {
		const [stem, ...rest] = [...tickers].sort((a, b) => a.length - b.length);

		if (rest.every((ticker) => ticker.length > stem.length && ticker.startsWith(stem))) {
			// The SEC writes share classes with a dash (BRK-B); funds and quotes use a dot
			index.set(key, stem.replace(/-/g, "."));
		}
	}

	return index;
};

const nameKey = (name: string) =>
	Array.from(new Set(nameWords(stripStateSuffixes(name))))
		.sort()
		.join(" ");
