export function safeRpcLabel(value: string): string {
	try {
		const url = new URL(value);
		return `${url.protocol}//${url.host}`;
	} catch {
		return "rpc";
	}
}
