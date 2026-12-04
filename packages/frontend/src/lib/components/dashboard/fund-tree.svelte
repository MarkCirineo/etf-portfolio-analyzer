<script lang="ts">
	import ChevronRight from "@lucide/svelte/icons/chevron-right";
	import { formatDate, formatMoney, formatPercent, plural } from "$lib/format";
	import type { FundNode, ListAnalysis, ListInput } from "$lib/types";

	let { analysis, colors }: { analysis: ListAnalysis; colors: Map<string, string> } = $props();

	/** Funds in the list that hold other funds, largest first. */
	const funds = $derived(
		analysis.inputs
			.filter((input) => input.underlyingFunds.length > 0)
			.sort((a, b) => (b.value ?? -1) - (a.value ?? -1))
	);

	const statusNote = (node: FundNode) =>
		({
			expanded: "",
			failed: "holdings unavailable",
			"too-deep": "not looked through (too deep)",
			cycle: "holds a fund that holds it"
		})[node.status];

	/** A fund's dollars: the list fund's value times its share of it. */
	const dollars = (input: ListInput, node: FundNode) =>
		input.value === null ? null : (input.value * node.weight) / 100;

	/** Funds directly under the list's fund. */
	const directCount = (input: ListInput) =>
		input.underlyingFunds.filter((node) => node.depth === 1).length;
</script>

<section aria-labelledby="fund-tree-title" class="min-w-0 rounded-2xl border bg-card p-5">
	<h2 id="fund-tree-title" class="text-base font-semibold">Funds inside your funds</h2>
	<p class="mt-1 text-[13px] text-muted-foreground">
		Each fund below is looked through to the stocks and bonds it holds; everything else on this
		page counts those, not the funds.
	</p>

	<div class="mt-4 flex flex-col gap-3">
		{#each funds as input (input.symbol)}
			<details class="group rounded-xl border" open={funds.length === 1}>
				<summary
					class="flex min-h-12 cursor-pointer list-none items-center gap-3 px-4 py-2 [&::-webkit-details-marker]:hidden"
				>
					<ChevronRight
						class="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
					/>
					<span
						aria-hidden="true"
						class="size-2.5 shrink-0 rounded-[3px]"
						style:background={colors.get(input.symbol)}
					></span>
					<span class="min-w-0 flex-1">
						<span class="font-semibold">{input.symbol}</span>
						{#if input.name}
							<span class="text-[13px] text-muted-foreground"> · {input.name}</span>
						{/if}
						<span class="block text-xs text-muted-foreground">
							{plural(directCount(input), "underlying fund")}{input.underlyingFunds
								.length -
								1 >
							directCount(input)
								? `, ${input.underlyingFunds.length - 1 - directCount(input)} held by those`
								: ""}
						</span>
					</span>
					<span class="font-mono text-[13px] font-semibold tabular-nums"
						>{formatMoney(input.value)}</span
					>
				</summary>

				<table class="w-full border-collapse text-[13px]">
					<thead class="sr-only">
						<tr>
							<th scope="col">Fund</th>
							<th scope="col">Share of {input.symbol}</th>
							<th scope="col">Value</th>
							<th scope="col">Holdings as of</th>
						</tr>
					</thead>
					<tbody>
						{#each input.underlyingFunds.slice(1) as node, index (`${node.parent}>${node.symbol}>${index}`)}
							<tr class="border-t hover:bg-muted/50">
								<td
									class="py-2 pr-3"
									style:padding-left="{1 + node.depth * 1.25}rem"
								>
									<div class="flex items-center gap-2">
										{#if node.depth > 1}
											<span aria-hidden="true" class="text-muted-foreground"
												>└</span
											>
										{/if}
										<div class="min-w-0">
											<span class="font-medium">{node.symbol}</span>
											<span class="text-muted-foreground">
												{node.name ? ` · ${node.name}` : ""}</span
											>
											{#if statusNote(node)}
												<span
													class="ml-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-300"
													>{statusNote(node)}</span
												>
											{/if}
										</div>
									</div>
								</td>
								<td class="px-3 py-2 text-right font-mono tabular-nums">
									{formatPercent(node.weight)}
								</td>
								<td class="px-3 py-2 text-right font-mono tabular-nums">
									{formatMoney(dollars(input, node))}
								</td>
								<td
									class="hidden py-2 pl-3 pr-4 text-right text-xs text-muted-foreground sm:table-cell"
								>
									{node.asOf
										? `as of ${formatDate(`${node.asOf}T12:00:00`)}`
										: ""}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</details>
		{/each}
	</div>
</section>
