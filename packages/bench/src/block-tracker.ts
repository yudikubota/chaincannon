export interface BlockStats {
	blockNumber: number;
	timestamp: number;
	txCount: number;
	txHashes: string[];
	gasUsed: bigint;
}

/**
 * Tracks how many of our transactions land in each block.
 * Useful for visualizing throughput distribution across blocks.
 */
export class BlockTracker {
	private blocks: Map<number, BlockStats> = new Map();
	private recorded = new Map<string, { blockNumber: number; txHash: string; gasUsed: bigint }>();
	constructor(private readonly historyLimit = 10_000) {}

	record(
		blockNumber: number,
		blockTimestamp: number,
		txHash: string,
		gasUsed: bigint | null,
		operationId: string = txHash,
	): void {
		const previous = this.recorded.get(operationId);
		if (previous?.blockNumber === blockNumber && previous.txHash === txHash) {
			const nextGasUsed = gasUsed ?? previous.gasUsed;
			const stats = this.blocks.get(blockNumber);
			if (stats) stats.gasUsed += nextGasUsed - previous.gasUsed;
			this.recorded.set(operationId, { ...previous, gasUsed: nextGasUsed });
			return;
		}
		if (previous) this.remove(previous);
		this.recorded.set(operationId, { blockNumber, txHash, gasUsed: gasUsed ?? 0n });
		let stats = this.blocks.get(blockNumber);
		if (!stats) {
			stats = {
				blockNumber,
				timestamp: blockTimestamp,
				txCount: 0,
				txHashes: [],
				gasUsed: 0n,
			};
			this.blocks.set(blockNumber, stats);
		}
		stats.txCount++;
		stats.txHashes.push(txHash);
		if (gasUsed !== null) stats.gasUsed += gasUsed;
		while (this.recorded.size > this.historyLimit) {
			const oldest = this.recorded.keys().next().value;
			if (oldest === undefined) break;
			const evicted = this.recorded.get(oldest);
			this.recorded.delete(oldest);
			if (evicted) this.remove(evicted);
		}
	}

	private remove(previous: { blockNumber: number; txHash: string; gasUsed: bigint }): void {
		const stats = this.blocks.get(previous.blockNumber);
		if (!stats) return;
		stats.txHashes = stats.txHashes.filter((hash) => hash !== previous.txHash);
		stats.txCount = stats.txHashes.length;
		stats.gasUsed -= previous.gasUsed;
		if (stats.txCount === 0) this.blocks.delete(previous.blockNumber);
	}

	getAll(): BlockStats[] {
		return Array.from(this.blocks.values())
			.map((block) => ({ ...block, txHashes: [...block.txHashes] }))
			.sort((a, b) => a.blockNumber - b.blockNumber);
	}

	formatHistogram(barWidth = 40): string {
		const blocks = this.getAll();
		if (blocks.length === 0) return "No blocks recorded.";

		const maxTx = Math.max(...blocks.map((b) => b.txCount));
		const lines: string[] = ["─── Transactions Per Block ────────────────────────"];

		for (const block of blocks) {
			const barLen = maxTx > 0 ? Math.round((block.txCount / maxTx) * barWidth) : 0;
			const bar = "█".repeat(barLen) + "░".repeat(barWidth - barLen);
			lines.push(
				`  #${block.blockNumber} │${bar}│ ${block.txCount} tx (${block.gasUsed.toLocaleString()} gas)`,
			);
		}

		const totalTx = blocks.reduce((sum, b) => sum + b.txCount, 0);
		const avgTx = totalTx / blocks.length;
		const totalGas = blocks.reduce((sum, b) => sum + b.gasUsed, 0n);

		lines.push("");
		lines.push(
			`  Blocks: ${blocks.length} | Total txs: ${totalTx} | Avg tx/block: ${avgTx.toFixed(1)} | Total gas: ${totalGas.toLocaleString()}`,
		);

		// Block time analysis
		if (blocks.length >= 2) {
			const intervals: number[] = [];
			for (let i = 1; i < blocks.length; i++) {
				const current = blocks[i];
				const previous = blocks[i - 1];
				if (current && previous && current.blockNumber > previous.blockNumber)
					intervals.push(
						(current.timestamp - previous.timestamp) / (current.blockNumber - previous.blockNumber),
					);
			}
			const avgBlockTime = intervals.reduce((a, b) => a + b, 0) / intervals.length;
			lines.push(
				`  Avg block time: ${avgBlockTime.toFixed(1)}s (measured from ${blocks.length} blocks)`,
			);
		}

		return lines.join("\n");
	}
}
