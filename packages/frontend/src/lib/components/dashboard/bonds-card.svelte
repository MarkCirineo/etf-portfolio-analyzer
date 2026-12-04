<script lang="ts">
	import { formatCount, formatDate, formatMoney, formatPercent } from "$lib/format";
	import type { ListAnalysis } from "$lib/types";
	import Button from "$lib/components/ui/button/button.svelte";

	let { analysis }: { analysis: ListAnalysis } = $props();

	const PAGE = 25;

	let shown = $state(PAGE);

	const bonds = $derived(analysis.bonds);
	const visible = $derived(bonds.items.slice(0, shown));
	const largestType = $derived(bonds.byType[0]?.exposure ?? 0);

	/** "4.25%"; zero-coupon bills say so rather than "0.00%". */
	const coupon = (rate: number | null) =>
		rate === null ? "—" : rate === 0 ? "Zero" : formatPercent(rate, rate % 1 === 0 ? 0 : 2);
</script>

<section id="bonds" aria-labelledby="bonds-title" class="min-w-0 rounded-2xl border bg-card p-5">
	<div class="flex flex-wrap items-end justify-between gap-3">
		<div>
			<h2 id="bonds-title" class="text-base font-semibold">Bonds</h2>
			<p class="mt-1 text-[13px] text-muted-foreground">
				{formatCount(bonds.count)} bonds held through your funds ·
				<span class="font-mono tabular-nums">{formatMoney(bonds.exposure)}</span>,
				{formatPercent(bonds.percentOfPortfolio, 1)} of the portfolio
			</p>
		</div>
	</div>

	<div class="mt-4 grid gap-x-8 gap-y-2 sm:grid-cols-2">
		{#each bonds.byType as type (type.name)}
			<div class="flex items-center gap-3 text-[13px]">
				<span class="w-36 shrink-0 truncate">{type.name}</span>
				<span class="h-1.5 flex-1 rounded-full bg-muted">
					<span
						class="block h-1.5 rounded-full bg-indigo-700 dark:bg-indigo-400"
						style:width="{largestType > 0
							? Math.max((type.exposure / largestType) * 100, 1)
							: 0}%"
					></span>
				</span>
				<span class="w-20 text-right font-mono tabular-nums"
					>{formatMoney(type.exposure)}</span
				>
				<span class="w-14 text-right font-mono tabular-nums text-muted-foreground"
					>{formatPercent(type.percentOfPortfolio)}</span
				>
			</div>
		{/each}
	</div>

	<div class="mt-5 overflow-x-auto">
		<table class="w-full min-w-[860px] border-collapse text-[13px]">
			<thead>
				<tr class="text-xs uppercase tracking-wider text-muted-foreground">
					<th scope="col" class="border-b pb-2 pr-3 text-left font-medium">Bond</th>
					<th scope="col" class="border-b px-3 pb-2 text-left font-medium">Type</th>
					<th scope="col" class="border-b px-3 pb-2 text-right font-medium">Coupon</th>
					<th scope="col" class="border-b px-3 pb-2 text-right font-medium">Matures</th>
					<th scope="col" class="border-b px-3 pb-2 text-right font-medium">Exposure</th>
					<th scope="col" class="border-b px-3 pb-2 text-right font-medium">
						<abbr
							title="The principal your exposure amounts to: the bond equivalent of a share count"
							class="no-underline">Face value</abbr
						>
					</th>
					<th scope="col" class="border-b pb-2 pl-3 text-left font-medium">Comes from</th>
				</tr>
			</thead>
			<tbody>
				{#each visible as bond (bond.id)}
					<tr class="hover:bg-muted/50">
						<td class="border-b py-2.5 pr-3">
							<div
								class="max-w-80 truncate font-medium"
								title={bond.title ?? bond.name}
							>
								{bond.title ?? bond.name}
							</div>
							<div class="max-w-80 truncate text-xs text-muted-foreground">
								{bond.name}{bond.cusip ? ` · ${bond.cusip}` : ""}
							</div>
						</td>
						<td class="border-b px-3 py-2.5 text-muted-foreground">{bond.type}</td>
						<td class="border-b px-3 py-2.5 text-right font-mono tabular-nums"
							>{coupon(bond.couponRate)}</td
						>
						<td class="border-b px-3 py-2.5 text-right font-mono tabular-nums"
							>{formatDate(bond.maturityDate && `${bond.maturityDate}T12:00:00`)}</td
						>
						<td
							class="border-b px-3 py-2.5 text-right font-mono font-semibold tabular-nums"
						>
							{formatMoney(bond.exposure)}
							<div class="font-sans text-[11px] font-normal text-muted-foreground">
								{formatPercent(bond.percentOfPortfolio, 3)}
							</div>
						</td>
						<td class="border-b px-3 py-2.5 text-right font-mono tabular-nums"
							>{formatMoney(bond.faceValue)}</td
						>
						<td class="border-b py-2.5 pl-3">
							<div class="flex flex-wrap gap-1">
								{#each bond.viaFunds as via (via.fund)}
									<span
										class="rounded-md bg-muted px-2 py-0.5 text-xs"
										title={`${formatMoney(via.exposure)} through ${via.fund}`}
										>{via.fund}</span
									>
								{/each}
							</div>
						</td>
					</tr>
				{/each}
			</tbody>
		</table>
	</div>

	{#if bonds.items.length > shown}
		<div class="mt-4 flex justify-center">
			<Button variant="outline" onclick={() => (shown += PAGE * 2)}>
				Show {formatCount(Math.min(PAGE * 2, bonds.items.length - shown))} more
			</Button>
		</div>
	{:else if bonds.count > bonds.items.length}
		<p class="mt-3 text-xs text-muted-foreground">
			The largest {formatCount(bonds.items.length)} of {formatCount(bonds.count)} bonds; the rest
			are counted in the totals above.
		</p>
	{/if}
</section>
