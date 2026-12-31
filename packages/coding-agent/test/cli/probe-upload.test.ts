import { expect, it, spyOn } from "bun:test";
import ProbeUpload from "@oh-my-pi/pi-coding-agent/commands/probe-upload";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CliUsageError } from "@oh-my-pi/pi-utils/cli";

it.each(["3.5", "3abc", "3e2", "0", "9007199254740992"])(
	"rejects probe-upload --count %s before setup",
	async count => {
		const load = spyOn(Settings, "loadReadOnly").mockRejectedValue(new Error("unexpected probe setup"));
		try {
			const command = new ProbeUpload(["--count", count], {
				bin: "omp",
				version: "0.0.0-test",
				commands: new Map(),
			});
			await expect(command.run()).rejects.toBeInstanceOf(CliUsageError);
			expect(load).not.toHaveBeenCalled();
		} finally {
			load.mockRestore();
		}
	},
);
