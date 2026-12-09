
export interface SubagentSlot {
	release(): void;
}

export class SubagentSlots {
	private inUse = 0;
	private readonly getLimit: () => number;

	constructor(limit: number | (() => number)) {
		this.getLimit = typeof limit === "function" ? limit : () => limit;
	}

	get limit(): number {
		return this.getLimit();
	}

	get inUseCount(): number {
		return this.inUse;
	}

	get free(): number {
		return Math.max(0, this.limit - this.inUse);
	}

	acquire(): SubagentSlot | undefined {
		if (this.inUse >= this.limit) return undefined;
		return this.take();
	}

	occupy(): SubagentSlot {
		return this.take();
	}

	private take(): SubagentSlot {
		this.inUse++;
		let released = false;
		return {
			release: () => {
				if (released) return;
				released = true;
				this.inUse--;
			},
		};
	}
}
