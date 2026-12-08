import type { EtfHolding } from "@services/etf-holdings";
import {
	getFundRecord,
	type BondHolding,
	type FundKind,
	type FundRecord,
	type FundSource
} from "@services/fund-holdings";

/**
 * Funds within funds are looked through this many levels below the one in the list. A
 * target-date fund needs two (fund → funds → securities); deeper nesting is rare.
 */
export const MAX_FUND_DEPTH = 4;
/** Paths kept per security, largest first, for showing how it is reached. */
const MAX_PATHS_PER_SECURITY = 5;

/** How a security is reached: the funds between the list's fund and the security. */
export type HoldingPath = {
	/** Underlying funds, outermost first; empty when the list's fund holds it itself. */
	funds: string[];
	/** Percent of the list's fund reached this way. */
	weight: number;
};

export type FundNode = {
	symbol: string;
	name: string | null;
	kind: FundKind | null;
	source: FundSource | null;
	asOf: string | null;
	/** Percent of the list's fund; 100 for the list's fund itself. */
	weight: number;
	depth: number;
	/** The fund holding this one; null for the list's fund. */
	parent: string | null;
	/**
	 * "expanded": looked through. "failed": its holdings could not be fetched. "too-deep":
	 * past MAX_FUND_DEPTH. "cycle": it holds a fund that holds it.
	 */
	status: "expanded" | "failed" | "too-deep" | "cycle";
	holdingsCount: number;
};

export type LookThrough = {
	/** Listed securities, by security key, with their weight in the list's fund. */
	equities: Map<string, { holding: EtfHolding; weight: number; paths: HoldingPath[] }>;
	bonds: Map<string, { bond: BondHolding; weight: number }>;
	/** Cash and other positions by name, as percent of the list's fund. */
	nonEquity: Map<string, number>;
	/** Percent of the list's fund the data does not account for. */
	missing: number;
	/** Every fund visited, the list's fund first, parents before children. */
	tree: FundNode[];
	/** Oldest holdings date among the funds visited. */
	oldestAsOf: string | null;
	/** The holdings record of every fund looked through, by symbol. */
	records: Map<string, FundRecord>;
};

/**
 * Spreads a fund over everything it holds, following holdings that are funds down to the
 * securities underneath. Weights multiply on the way down: 10% of RCPTX in New Perspective,
 * which is 4.5% Meta, is 0.45% of RCPTX in Meta.
 */
export const lookThrough = async (
	symbol: string,
	record: FundRecord,
	fetchRecord: (symbol: string) => Promise<FundRecord> = getFundRecord
): Promise<LookThrough> => {
	const result: LookThrough = {
		equities: new Map(),
		bonds: new Map(),
		nonEquity: new Map(),
		missing: 0,
		tree: [],
		oldestAsOf: null,
		records: new Map()
	};

	await walk(result, symbol, record, 1, 0, [symbol], fetchRecord, null);

	for (const entry of result.equities.values()) {
		entry.weight = round(entry.weight);
		entry.paths = entry.paths
			.sort((a, b) => b.weight - a.weight)
			.slice(0, MAX_PATHS_PER_SECURITY)
			.map((path) => ({ ...path, weight: round(path.weight) }));
	}

	result.missing = round(result.missing);

	return result;
};

const walk = async (
	result: LookThrough,
	symbol: string,
	record: FundRecord,
	/** Fraction of the list's fund this fund represents. */
	scale: number,
	depth: number,
	/** Symbols from the list's fund down to this one. */
	path: string[],
	fetchRecord: (symbol: string) => Promise<FundRecord>,
	parent: string | null
) => {
	result.tree.push(node(symbol, record, scale, depth, parent, "expanded"));
	result.records.set(symbol, record);

	if (record.asOf && (!result.oldestAsOf || record.asOf < result.oldestAsOf)) {
		result.oldestAsOf = record.asOf;
	}

	const via = path.slice(1);
	let reported = 0;

	for (const holding of record.holdings) {
		const weight = holding.weight * scale;
		const entry = result.equities.get(holding.key);
		reported += holding.weight;

		if (entry) {
			entry.weight += weight;
			addPath(entry.paths, via, weight);
		} else {
			result.equities.set(holding.key, {
				holding,
				weight,
				paths: [{ funds: via, weight }]
			});
		}
	}

	for (const bond of record.bonds) {
		const entry = result.bonds.get(bond.key);
		reported += bond.weight;

		if (entry) {
			entry.weight += bond.weight * scale;
		} else {
			result.bonds.set(bond.key, { bond, weight: bond.weight * scale });
		}
	}

	for (const item of record.nonEquity) {
		reported += item.weight;
		result.nonEquity.set(
			item.name,
			(result.nonEquity.get(item.name) ?? 0) + item.weight * scale
		);
	}

	// Children are fetched together; the providers queue the requests themselves
	const children = await Promise.all(
		record.funds.map(async (child) => {
			if (path.includes(child.symbol)) {
				return { child, status: "cycle" as const, record: null };
			}

			if (depth + 1 > MAX_FUND_DEPTH) {
				return { child, status: "too-deep" as const, record: null };
			}

			const childRecord = await fetchRecord(child.symbol);
			return {
				child,
				status: childRecord.status === "fund" ? ("expanded" as const) : ("failed" as const),
				record: childRecord
			};
		})
	);

	for (const { child, status, record: childRecord } of children) {
		reported += child.weight;
		const childScale = (scale * child.weight) / 100;

		if (status === "expanded" && childRecord) {
			await walk(
				result,
				child.symbol,
				childRecord,
				childScale,
				depth + 1,
				[...path, child.symbol],
				fetchRecord,
				symbol
			);
			continue;
		}

		// Its holdings are unknown, which is missing information rather than a position
		result.missing += child.weight * scale;
		result.tree.push({
			...node(child.symbol, childRecord, childScale, depth + 1, symbol, status),
			name: childRecord?.name ?? child.name
		});
	}

	// Whatever this fund's data does not report is unknown, not cash
	const unreported = 100 - reported;

	if (unreported > 0.005) {
		result.missing += unreported * scale;
	}
};

const node = (
	symbol: string,
	record: FundRecord | null,
	scale: number,
	depth: number,
	parent: string | null,
	status: FundNode["status"]
): FundNode => ({
	symbol,
	name: record?.name ?? null,
	kind: record?.kind ?? null,
	source: record?.source ?? null,
	asOf: record?.asOf ?? null,
	weight: round(scale * 100),
	depth,
	parent,
	status,
	holdingsCount: record ? record.holdings.length + record.bonds.length : 0
});

const addPath = (paths: HoldingPath[], funds: string[], weight: number) => {
	const existing = paths.find(
		(path) =>
			path.funds.length === funds.length &&
			path.funds.every((symbol, index) => symbol === funds[index])
	);

	if (existing) {
		existing.weight += weight;
	} else {
		paths.push({ funds, weight });
	}
};

const round = (value: number) => Math.round(value * 10000) / 10000;
