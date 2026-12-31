import * as path from "node:path";

// Bun prepends workspace node_modules/.bin launchers to PATH. Those run the checkout itself.
export async function findInstalledOmp(onMissing?: (reason: string) => never): Promise<string> {
	const override = Bun.env.PI_INSTALL_DIR?.trim();
	const dirs = override ? [override] : (Bun.env.PATH ?? "").split(path.delimiter);
	if (!override && Bun.env.LOCALAPPDATA) dirs.push(path.join(Bun.env.LOCALAPPDATA, "omp"));
	for (const entry of dirs) {
		const dir = entry.trim().replace(/^"|"$/g, "");
		if (!dir || (!override && !path.isAbsolute(dir))) continue;
		const exe = path.resolve(dir, "omp.exe");
		if (exe.toLowerCase().split(path.sep).includes("node_modules")) continue;
		if (await Bun.file(exe).exists()) return exe;
	}
	const reason = override
		? `PI_INSTALL_DIR 必须指向安装版 omp.exe 所在目录，请检查：${override}`
		: "未找到安装版 omp.exe，请将 PI_INSTALL_DIR 指向安装版 omp.exe 所在目录。";
	if (onMissing) onMissing(reason);
	throw new Error(reason);
}
