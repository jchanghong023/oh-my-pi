import { expect, it, spyOn } from "bun:test";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AvatarLoader } from "../src/cli/git-tui/avatar";

it("uses a personal avatar or miss marker before making a network request", async () => {
	using dir = TempDir.createSync("git-avatar-fallback-");
	const avatarDir = spyOn(dirs, "getAvatarCacheDir").mockReturnValue(dir.join("shared"));
	const fallback = spyOn(dirs, "intranetFallbackPath").mockImplementation(file =>
		file.startsWith(dir.join("shared")) ? file.replace(dir.join("shared"), dir.join("personal")) : undefined,
	);
	const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be used"));
	try {
		for (const [email, ext, contents, expected] of [
			["cached@example.test", "png", "cached-avatar", btoa("cached-avatar")],
			["missing@example.test", "miss", "", null],
		] as const) {
			const key = new Bun.CryptoHasher("md5").update(email).digest("hex");
			await Bun.write(dir.join("personal", `${key}.${ext}`), contents);
			const ready = Promise.withResolvers<void>();
			const loader = new AvatarLoader(ready.resolve);
			loader.get(email, dir.path());
			await ready.promise;
			expect(loader.get(email, dir.path())).toBe(expected);
		}
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
		fallback.mockRestore();
		avatarDir.mockRestore();
	}
});
