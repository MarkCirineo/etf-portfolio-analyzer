import logger from "@logger";
import { redisGetJSON, redisSetJSON } from "@redis";
import { findFundSeries, secText, type FundSeries } from "@services/fund-filings";

/**
 * Mutual fund expense ratios from the SEC. Since mid-2024 every fund's annual and
 * semi-annual shareholder report (Form N-CSR / N-CSRS) is tagged in XBRL, including each
 * share class's expense ratio for the period (oef:ExpenseRatioPct, annualised). EDGAR
 * extracts the tags of each filing into a small instance document (`*_htm.xml`), which is
 * all that is read here; the report itself can run to tens of megabytes.
 *
 * The ratio includes the fees of any funds the fund holds, so a fund of funds' figure is
 * its whole cost.
 */
const FILING_INDEX_URL = "https://www.sec.gov/cgi-bin/browse-edgar";
const ARCHIVES_URL = "https://www.sec.gov/Archives/edgar/data";

const CACHE_PREFIX = "sec:expense";
/** Reports come twice a year; a weekly check is plenty. */
const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const HARD_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const ERROR_TTL_MS = 60 * 60 * 1000;
/** A trust's report may leave out some of its funds; try this many recent ones. */
const MAX_FILINGS_TRIED = 3;
const RECORD_VERSION = 1;

export type FundFeesRecord = {
	/** "not-found": no shareholder report tags this class's expense ratio. */
	status: "ok" | "not-found" | "error";
	/** Percent per year, e.g. 0.04 for VTSAX. */
	expenseRatio: number | null;
	/** End of the period the ratio covers. */
	periodEnd: string | null;
	accession: string | null;
	fetchedAt: number;
	version?: number;
	error?: string;
};

const inFlight = new Map<string, Promise<FundFeesRecord>>();

/** The expense ratio of a mutual fund share class, in percent; null when unknown. */
export const getMutualFundExpenseRatio = async (symbol: string): Promise<number | null> => {
	const series = await findFundSeries(symbol);

	if (!series) {
		return null;
	}

	const record = await getFeesRecord(series);
	return record.expenseRatio;
};

const getFeesRecord = async (series: FundSeries): Promise<FundFeesRecord> => {
	// Per share class: each class of a fund charges its own fee
	const cacheKey = `${CACHE_PREFIX}:${series.classId}`;
	let cached: FundFeesRecord | null = null;

	try {
		const entry = await redisGetJSON<FundFeesRecord>(cacheKey);

		if (entry && entry.version === RECORD_VERSION) {
			cached = entry;
		}
	} catch (error) {
		logger.warn(`[fund-fees] Failed to read cache for ${series.symbol}: ${describe(error)}`);
	}

	if (cached && Date.now() - cached.fetchedAt < REFRESH_AFTER_MS) {
		return cached;
	}

	let pending = inFlight.get(series.classId);

	if (!pending) {
		pending = fetchFees(series).finally(() => inFlight.delete(series.classId));
		inFlight.set(series.classId, pending);
	}

	const record = await pending;

	if (record.status === "error" && cached && cached.status === "ok") {
		return cached;
	}

	record.version = RECORD_VERSION;
	await redisSetJSON(
		cacheKey,
		record,
		record.status === "error" ? ERROR_TTL_MS : HARD_TTL_MS
	).catch((error) => {
		logger.warn(`[fund-fees] Failed to cache ${series.symbol}: ${describe(error)}`);
	});

	return record;
};

const fetchFees = async (series: FundSeries): Promise<FundFeesRecord> => {
	try {
		const filings = await listReports(series.seriesId);

		for (const filing of filings.slice(0, MAX_FILINGS_TRIED)) {
			const folder = `${ARCHIVES_URL}/${series.cik}/${filing.accession.replace(/-/g, "")}`;
			const index = JSON.parse(await secText(`${folder}/index.json`));
			const items: { name?: unknown }[] = index?.directory?.item ?? [];
			const instance = items.find(
				(item) => typeof item.name === "string" && item.name.endsWith("_htm.xml")
			);

			if (!instance) {
				continue;
			}

			const found = parseExpenseRatio(
				await secText(`${folder}/${instance.name}`),
				series.classId
			);

			if (found) {
				logger.info(
					`[fund-fees] ${series.symbol}: expense ratio ${found.expenseRatio}% for the period ending ${found.periodEnd}`
				);

				return {
					status: "ok",
					...found,
					accession: filing.accession,
					fetchedAt: Date.now()
				};
			}
		}

		return {
			status: "not-found",
			expenseRatio: null,
			periodEnd: null,
			accession: null,
			fetchedAt: Date.now()
		};
	} catch (error) {
		logger.warn(`[fund-fees] Failed to fetch fees for ${series.symbol}: ${describe(error)}`);

		return {
			status: "error",
			expenseRatio: null,
			periodEnd: null,
			accession: null,
			fetchedAt: Date.now(),
			error: describe(error)
		};
	}
};

/** The fund's shareholder reports, newest first. The type filter also matches N-CSRS. */
const listReports = async (seriesId: string) => {
	const url = new URL(FILING_INDEX_URL);
	url.searchParams.set("action", "getcompany");
	url.searchParams.set("CIK", seriesId);
	url.searchParams.set("type", "N-CSR");
	url.searchParams.set("owner", "include");
	url.searchParams.set("count", "10");
	url.searchParams.set("output", "atom");

	const atom = await secText(url);
	const filings: { accession: string; filedAt: string }[] = [];

	for (const [, entry] of atom.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
		const type = entry.match(/<filing-type>([^<]*)/)?.[1] ?? "";
		const accession = entry.match(/<accession-number>([^<]*)/)?.[1];
		const filedAt = entry.match(/<filing-date>([^<]*)/)?.[1];

		if (/^N-CSRS?(\/A)?$/.test(type) && accession && filedAt) {
			filings.push({ accession, filedAt });
		}
	}

	return filings.sort((a, b) => b.filedAt.localeCompare(a.filedAt));
};

/**
 * The share class's ExpenseRatioPct from an XBRL instance document. Each fact points at a
 * context; the class's facts are the ones whose context has the class (and nothing else)
 * on oef:ClassAxis. Reported as a fraction (0.0004), returned in percent (0.04).
 */
export const parseExpenseRatio = (
	xml: string,
	classId: string
): { expenseRatio: number; periodEnd: string | null } | null => {
	const classContexts = new Map<string, string | null>();
	const member = `${classId}Member`;

	for (const [, id, body] of xml.matchAll(
		/<(?:[\w-]+:)?context\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?context>/g
	)) {
		const members = Array.from(
			body.matchAll(
				/<(?:[\w-]+:)?explicitMember[^>]*dimension="([^"]+)"[^>]*>\s*([^<\s]+)\s*</g
			),
			([, dimension, value]) => [dimension.replace(/^.*:/, ""), value.replace(/^.*:/, "")]
		);

		if (members.length === 1 && members[0][0] === "ClassAxis" && members[0][1] === member) {
			const end =
				body.match(/<(?:[\w-]+:)?endDate>\s*([^<\s]+)/)?.[1] ??
				body.match(/<(?:[\w-]+:)?instant>\s*([^<\s]+)/)?.[1] ??
				null;
			classContexts.set(id, end);
		}
	}

	let best: { expenseRatio: number; periodEnd: string | null } | null = null;

	for (const [, attributes, value] of xml.matchAll(
		/<(?:[\w-]+:)?ExpenseRatioPct\b([^>]*)>([^<]*)</g
	)) {
		const context = attributes.match(/contextRef="([^"]+)"/)?.[1];

		if (!context || !classContexts.has(context)) {
			continue;
		}

		const fraction = parseFloat(value.trim());
		const scale = parseInt(attributes.match(/\bscale="(-?\d+)"/)?.[1] ?? "0", 10);

		if (!Number.isFinite(fraction) || fraction < 0) {
			continue;
		}

		const periodEnd = classContexts.get(context) ?? null;
		const expenseRatio = round(fraction * 10 ** scale * 100, 4);

		// More than one period: the latest is the current fee
		if (!best || (periodEnd ?? "") > (best.periodEnd ?? "")) {
			best = { expenseRatio, periodEnd };
		}
	}

	return best;
};

const round = (value: number, decimals: number) => {
	const factor = 10 ** decimals;
	return Math.round(value * factor) / factor;
};

const describe = (error: unknown) => {
	if (error instanceof Error) {
		return error.name === "AbortError" ? "timeout" : error.message;
	}

	return String(error);
};
