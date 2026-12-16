export class BenchRunActiveError extends Error {
	constructor() {
		super("A bench run is already active");
		this.name = "BenchRunActiveError";
	}
}

export class BenchNoRunError extends Error {
	constructor() {
		super("No bench run is available");
		this.name = "BenchNoRunError";
	}
}

export class BenchValidationError extends Error {
	constructor(readonly field: string) {
		super(`Invalid bench option: ${field}`);
		this.name = "BenchValidationError";
	}
}
