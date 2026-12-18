import { createSurface, startHost } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { logger, postmortem } from "@oh-my-pi/pi-utils";

const native = process.argv.includes("--native");
const fullscreen = process.argv.includes("--fullscreen");
logger.beginStartupLogging(postmortem.writeStartupDiagnostic);
postmortem.setStartupPhase("starting the terminal surface");
if (native) postmortem.installProcessHandlers();

const theme = loadThemeSync("dark");
const surface = createSurface(() => ({
	main: jsx("text", { text: "safe transcript" }),
	dock: jsx("text", { text: "╰─ " }),
}));

const host = await startHost({
	screen: () => (fullscreen ? "fullscreen" : "inline"),
	surface,
	theme: () => theme,
	native,
	// The PTY sends Enter only after a painted composer row or a native surface frame.
	onKey: key => {
		if (key.id !== "enter") return false;
		if (native) {
			const cause = new Error("surface unavailable: password=native-plaintext");
			void Promise.reject(new Error("unhandled native PTY fixture", { cause }));
			void Promise.reject(new Error("duplicate PTY failure"));
		} else void postmortem.fatal(new Error("fatal PTY fixture"));
		return true;
	},
});

if (fullscreen) host.setMouse("drag");
