/**
 * Country and region names, so geography from SEC filings (ISO codes) and from etf.com
 * (display names, with a few quirks) lands in the same rows.
 */

/**
 * etf.com's region labels. Its "North America" is really the Americas (Brazil and Mexico
 * count toward it) and its "Europe" takes in the Middle East and Africa: VWO's Europe
 * share matches its European, Middle Eastern and African countries combined.
 */
export type Region = "North America" | "Europe" | "Asia Pacific";

const AMERICAS = new Set(
	(
		"US CA MX BM PR BR CL CO PE AR UY PY VE BO EC GY SR GF FK PA CR NI HN SV GT BZ CU DO HT " +
		"JM BS BB TT AG DM GD KN LC VC KY VG VI AI MS TC AW CW SX BQ GP MQ BL MF PM GL UM"
	).split(" ")
);

const ASIA_PACIFIC = new Set(
	(
		"JP CN TW IN KR KP HK MO AU NZ SG ID MY TH PH VN KH LA MM BD PK LK NP BT MV MN KZ UZ " +
		"KG TJ TM AF BN TL PG FJ SB VU NC PF WS TO KI TV NR MH FM PW GU MP AS CK NU TK WF NF CX CC"
	).split(" ")
);

/** Where the built-in names differ from etf.com's, or read awkwardly. */
const NAME_OVERRIDES: Record<string, string> = {
	CD: "DR Congo",
	CG: "Republic of the Congo",
	CI: "Ivory Coast",
	CZ: "Czech Republic",
	HK: "Hong Kong",
	KP: "North Korea",
	KR: "Korea",
	KY: "Cayman Islands",
	MM: "Myanmar",
	MO: "Macao",
	TR: "Turkey"
};

/** Codes for groupings rather than countries. */
const NOT_COUNTRIES = new Set(["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"]);

/** etf.com's own spellings that differ from the ones above. */
const ETF_COM_ALIASES: Record<string, string> = {
	"Caymen Islands": "Cayman Islands"
};

let displayNames: Intl.DisplayNames | null = null;

/** "KR" → "Korea"; null when the code names no country. */
export const countryName = (code: string | null | undefined): string | null => {
	const iso = code?.trim().toUpperCase();

	if (!iso || !/^[A-Z]{2}$/.test(iso) || NOT_COUNTRIES.has(iso)) {
		return null;
	}

	if (NAME_OVERRIDES[iso]) {
		return NAME_OVERRIDES[iso];
	}

	try {
		displayNames ??= new Intl.DisplayNames(["en"], { type: "region" });
		const name = displayNames.of(iso);
		return name && name !== iso && !/unknown/i.test(name) ? name : null;
	} catch {
		return null;
	}
};

/**
 * etf.com's country label in the shared spelling. It sometimes reports a bare ISO code
 * ("BG", "HR") and misspells the Cayman Islands.
 */
export const normalizeCountryName = (name: string): string => {
	const trimmed = name.trim();

	if (/^[A-Z]{2}$/.test(trimmed)) {
		return countryName(trimmed) ?? trimmed;
	}

	return ETF_COM_ALIASES[trimmed] ?? trimmed;
};

/** The etf.com region a country falls in; null when the code names no country. */
export const regionOf = (code: string | null | undefined): Region | null => {
	const iso = code?.trim().toUpperCase();

	if (!iso || countryName(iso) === null) {
		return null;
	}

	if (AMERICAS.has(iso)) {
		return "North America";
	}

	return ASIA_PACIFIC.has(iso) ? "Asia Pacific" : "Europe";
};
