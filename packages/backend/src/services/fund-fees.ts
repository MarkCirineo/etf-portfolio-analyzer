import logger from "@logger";
import { redisGetJSON, redisSetJSON } from "@redis";
import { findFundSeries, secText, type FundSeries } from "@services/fund-filings";

/**
 * Mutual fund expense ratios from the SEC, in the XBRL tags EDGAR extracts from each filing
 * into an instance document (`*_htm.xml`), which is all that is read here.
 *
 * First choice is the fee table in the fund's prospectus (Form 485BPOS): each share class's
 * total annual operating expenses (oef:ExpensesOverAssets), after any fee waiver
 * (oef:NetExpensesOverAssets). That total includes the fees of the funds a fund holds
 * ("acquired fund fees"), so a fund of funds' figure is its whole cost, and it is the
 * figure fund companies quote. RCPTX: 0.50% 12b-1 + 0.15% other + 0.38% underlying funds.
 *
 * Fallback is the expense ratio in the latest shareholder report (Form N-CSR / N-CSRS,
 * oef:ExpenseRatioPct), which covers the fund's own expenses only: 0.66% for RCPTX.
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
/** Version 2 reads the prospectus first; version 1's ratios left out underlying funds. */
const RECORD_VERSION = 2;
/** A trust's prospectus covers all its funds and runs to megabytes; reuse it across classes. */
const DOCUMENT_CACHE_MS = 10 * 60 * 1000;

export type FundFeesRecord = {
	/** "not-found": no shareholder report tags this class's expense ratio. */
	status: "ok" | "not-found" | "error";
	/** Percent per year, e.g. 0.04 for VTSAX. */
	expenseRatio: number | null;
	source?: "prospectus" | "shareholder-report";
	/** End of the period a shareholder report's ratio covers. */
	periodEnd: string | null;
	accession: string | null;
	fetchedAt: number;
	version?: number;
	error?: string;
};

const inFlight = new Map<string, Promise<FundFeesRecord>>();
const documents = new Map<string, { at: number; text: Promise<string> }>();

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
		for (const filing of await listFilings(series.seriesId, "485BPOS")) {
			const xml = await readInstance(series, filing.accession);
			const expenseRatio = xml !== null ? parseProspectusExpenses(xml, series.classId) : null;

			if (expenseRatio !== null) {
				logger.info(
					`[fund-fees] ${series.symbol}: expense ratio ${expenseRatio}% from its prospectus of ${filing.filedAt}`
				);

				return {
					status: "ok",
					expenseRatio,
					source: "prospectus",
					periodEnd: null,
					accession: filing.accession,
					fetchedAt: Date.now()
				};
			}
		}

		for (const filing of await listFilings(series.seriesId, "N-CSR")) {
			const xml = await readInstance(series, filing.accession);
			const found = xml !== null ? parseExpenseRatio(xml, series.classId) : null;

			if (found) {
				logger.info(
					`[fund-fees] ${series.symbol}: expense ratio ${found.expenseRatio}% for the period ending ${found.periodEnd} (shareholder report)`
				);

				return {
					status: "ok",
					...found,
					source: "shareholder-report",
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

/** The XBRL instance EDGAR extracted from a filing, or null when it has none. */
const readInstance = async (series: FundSeries, accession: string): Promise<string | null> => {
	const folder = `${ARCHIVES_URL}/${series.cik}/${accession.replace(/-/g, "")}`;
	const index = JSON.parse(await secText(`${folder}/index.json`));
	const items: { name?: unknown }[] = index?.directory?.item ?? [];
	const instance = items.find(
		(item) => typeof item.name === "string" && item.name.endsWith("_htm.xml")
	);

	if (!instance) {
		return null;
	}

	const url = `${folder}/${instance.name}`;

	for (const [key, entry] of documents) {
		if (Date.now() - entry.at >= DOCUMENT_CACHE_MS) {
			documents.delete(key);
		}
	}

	let entry = documents.get(url);

	if (!entry) {
		entry = { at: Date.now(), text: secText(url) };
		entry.text.catch(() => documents.delete(url));
		documents.set(url, entry);
	}

	return entry.text;
};

/**
 * The fund's filings of a type, newest first, at most MAX_FILINGS_TRIED. "N-CSR" also
 * matches N-CSRS (semi-annual) and amendments.
 */
const listFilings = async (seriesId: string, type: "N-CSR" | "485BPOS") => {
	const pattern = type === "N-CSR" ? /^N-CSRS?(\/A)?$/ : /^485BPOS$/;
	const url = new URL(FILING_INDEX_URL);
	url.searchParams.set("action", "getcompany");
	url.searchParams.set("CIK", seriesId);
	url.searchParams.set("type", type);
	url.searchParams.set("owner", "include");
	url.searchParams.set("count", "10");
	url.searchParams.set("output", "atom");

	const atom = await secText(url);
	const filings: { accession: string; filedAt: string }[] = [];

	for (const [, entry] of atom.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
		const filingType = entry.match(/<filing-type>([^<]*)/)?.[1] ?? "";
		const accession = entry.match(/<accession-number>([^<]*)/)?.[1];
		const filedAt = entry.match(/<filing-date>([^<]*)/)?.[1];

		// The listing repeats a filing once per fund it covers
		if (
			pattern.test(filingType) &&
			accession &&
			filedAt &&
			!filings.some((filing) => filing.accession === accession)
		) {
			filings.push({ accession, filedAt });
		}
	}

	return filings.sort((a, b) => b.filedAt.localeCompare(a.filedAt)).slice(0, MAX_FILINGS_TRIED);
};

/**
 * A share class's total annual operating expenses from a prospectus's fee table, in
 * percent: after a fee waiver when the fund has one. The class's facts are the ones whose
 * context names it on oef:ClassAxis; the context may also name the fund and the document.
 */
export const parseProspectusExpenses = (xml: string, classId: string): number | null => {
	const member = `${classId}Member`;
	const allowed = new Set(["ClassAxis", "LegalEntityAxis", "DocumentInformationDocumentAxis"]);
	const classContexts = new Set<string>();

	for (const [, id, body] of xml.matchAll(
		/<(?:[\w-]+:)?context\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?context>/g
	)) {
		const members = Array.from(
			body.matchAll(
				/<(?:[\w-]+:)?explicitMember[^>]*dimension="([^"]+)"[^>]*>\s*([^<\s]+)\s*</g
			),
			([, dimension, value]) => [dimension.replace(/^.*:/, ""), value.replace(/^.*:/, "")]
		);

		if (
			members.some(([dimension, value]) => dimension === "ClassAxis" && value === member) &&
			members.every(([dimension]) => allowed.has(dimension))
		) {
			classContexts.add(id);
		}
	}

	const read = (element: string) => {
		for (const [, attributes, value] of xml.matchAll(
			new RegExp(`<(?:[\\w-]+:)?${element}\\b([^>]*)>([^<]*)<`, "g")
		)) {
			const context = attributes.match(/contextRef="([^"]+)"/)?.[1];
			const fraction = parseFloat(value.trim());
			const scale = parseInt(attributes.match(/\bscale="(-?\d+)"/)?.[1] ?? "0", 10);

			if (
				context &&
				classContexts.has(context) &&
				Number.isFinite(fraction) &&
				fraction >= 0
			) {
				return round(fraction * 10 ** scale * 100, 4);
			}
		}

		return null;
	};

	return read("NetExpensesOverAssets") ?? read("ExpensesOverAssets");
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
