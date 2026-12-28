export interface TerminalInput {
	type(text: string): Promise<void>;
	keys(key: string): Promise<void>;
}

export async function submit(ui: TerminalInput, text: string): Promise<void> {
	await ui.type(text);
	await ui.keys("enter");
}
