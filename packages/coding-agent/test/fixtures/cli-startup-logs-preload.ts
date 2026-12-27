import { logger } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";

// Model an already-connected transport without starting, stopping, or
// depending on the developer's daemon. A startup record reaching it is a bug.
if (process.env.OMP_TEST_CONNECTED === "1") {
	logger.setRuntimeLogSender(async records => {
		process.stderr.write(`daemon batch: ${JSON.stringify(records)}\n`);
		// A background writer can stay pending past the foreground's exit.
		await Promise.withResolvers<never>().promise;
	});
}

if (process.env.OMP_TEST_READY === "1") {
	const init = Settings.init;
	Settings.init = async options => {
		const settings = await init.call(Settings, options);
		logger.warn("configuration initialization probe");
		return settings;
	};
	const flush = Settings.prototype.flush;
	Settings.prototype.flush = function () {
		logger.warn("runtime readiness probe");
		return flush.call(this);
	};
} else {
	Settings.init = async () => {
		logger.debug("startup debug probe");
		logger.info("startup info probe");
		logger.warn("startup warn probe");
		logger.error("Recoverable startup probe: token=private-notice\nignored second line");
		const cause = Object.assign(new Error("Could not open database: password=private-password"), {
			code: "EACCES",
			path: "/config/settings.sqlite",
		});
		const related = new Error("Could not parse request body: private-request-body");
		const error = new AggregateError([related], `Could not initialize using ${process.env.STARTUP_TEST_SECRET}`, {
			cause,
		});
		error.stack += "\n    at connect (https://secret-user:secret-pass@example.test/stack.ts?token=secret-query:1:2)";
		throw error;
	};
}
