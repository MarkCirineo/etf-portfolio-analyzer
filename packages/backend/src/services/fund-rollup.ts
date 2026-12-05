import type { FundRecord } from "@services/fund-holdings";
import { getFundProfile, type Breakdown, type FundProfile } from "@services/fund-profile";
import type { LookThrough } from "@services/look-through";
import { countryName, regionOf } from "@utils/countries";

/**
 * A fund profile for a mutual fund, which etf.com does not cover, worked out from what the
 * look-through found:
 *
 * - Countries and regions from the country the SEC filing gives for every stock and bond.
 * - Funds it holds that are ETFs bring their etf.com profile along at their weight:
 *   countries, regions, market-cap split, P/E, P/B and weighted market cap.
 * - Funds it holds that are mutual funds are worked out the same way, at their weight.
 *
 * Whatever none of these covers (cash, ETFs whose profile failed, funds too deep to look
 * through) stays unclassified. Sectors are left out: the GICS look-through covers them.
 */
export const rollUpProfile = async (
	symbol: string,
	look: LookThrough,
	getProfile: (symbol: string) => Promise<FundProfile> = getFundProfile
): Promise<FundProfile | null> => {
	const root = look.records.get(symbol);

	if (!root) {
		return null;
	}

	const totals: Totals = {
		countries: new Map(),
		regions: new Map(),
		marketCap: new Map(),
		pe: { weight: 0, inverse: 0 },
		pb: { weight: 0, inverse: 0 },
		cap: { weight: 0, sum: 0 }
	};

	await walk(totals, root, 1, [symbol], look, getProfile);

	const harmonic = ({ weight, inverse }: Totals["pe"]) =>
		inverse > 0 ? round(weight / inverse, 2) : null;

	return {
		status: "look-through",
		issuer: null,
		inceptionDate: null,
		expenseRatio: null,
		assetsUnderManagement: null,
		indexTracked: null,
		distributionYield: null,
		priceToEarnings: harmonic(totals.pe),
		priceToBook: harmonic(totals.pb),
		weightedAvgMarketCap:
			totals.cap.weight > 0 ? Math.round(totals.cap.sum / totals.cap.weight) : null,
		valuationCoverage: round(totals.pe.weight * 100, 4),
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
};

const walk = async (
	totals: Totals,
	record: FundRecord,
	/** Fraction of the root fund this fund represents. */
	scale: number,
	path: string[],
	look: LookThrough,
	getProfile: (symbol: string) => Promise<FundProfile>
) => {
	for (const position of [...record.holdings, ...record.bonds]) {
		addCountry(totals, position.country ?? null, position.weight * scale);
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

		await walk(totals, childRecord, childScale, [...path, child.symbol], look, getProfile);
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
