import config from "@config";

const BASE_URL = "https://www.alphavantage.co/query";
const REQUEST_TIMEOUT_MS = 30 * 1000;

export type AlphaVantageQuote =
	| {
			kind: "ok";
			price: number;
			previousClose: number | null;
			/** The trading day the price is for, YYYY-MM-DD. */
			tradingDay: string | null;
	  }
	| { kind: "error"; reason: string };

/**
 * GLOBAL_QUOTE for one symbol. Covers mutual funds, whose "price" is the latest NAV.
 * Errors, rate limits and unknown symbols all come back as 200, distinguished by the body.
 */
export const alphaVantageQuote = async (symbol: string): Promise<AlphaVantageQuote> => {
	const apiKey = config.alpha_vantage_api_key;

	if (!apiKey) {
		return { kind: "error", reason: "Alpha Vantage API key is not configured" };
	}

	const url = new URL(BASE_URL);
	url.searchParams.set("function", "GLOBAL_QUOTE");
	url.searchParams.set("symbol", symbol);
	url.searchParams.set("apikey", apiKey);

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

	try {
		const response = await fetch(url, { signal: controller.signal });

		if (!response.ok) {
			return { kind: "error", reason: `http_${response.status}` };
		}

		const payload = (await response.json()) as Record<string, any>;
		const message = payload.Information ?? payload.Note ?? payload["Error Message"];

		if (typeof message === "string") {
			return { kind: "error", reason: message.slice(0, 160) };
		}

		const quote = payload["Global Quote"];
		const price = parseFloat(quote?.["05. price"]);

		// Unknown symbols get an empty "Global Quote" object
		if (!Number.isFinite(price) || price <= 0) {
			return { kind: "error", reason: "unknown_symbol" };
		}

		const previousClose = parseFloat(quote["08. previous close"]);
		const tradingDay = quote["07. latest trading day"];

		return {
			kind: "ok",
			price,
			previousClose:
				Number.isFinite(previousClose) && previousClose > 0 ? previousClose : null,
			tradingDay: typeof tradingDay === "string" && tradingDay ? tradingDay : null
		};
	} catch (error) {
		const aborted = error instanceof Error && error.name === "AbortError";
		return {
			kind: "error",
			reason: aborted ? "timeout" : error instanceof Error ? error.message : String(error)
		};
	} finally {
		clearTimeout(timeout);
	}
};
