using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;

public static class GitProbeFixture {
    public static int Main(string[] args) {
        string evidence = Environment.GetEnvironmentVariable("OMP_E2E_GIT_EVIDENCE");
        string system = Environment.GetEnvironmentVariable("OMP_E2E_GIT_SYSTEM");
        if (args.SequenceEqual(new[] { "var", "GIT_CONFIG_SYSTEM" })) {
            bool first = !File.Exists(evidence);
            File.AppendAllText(evidence, first ? "probe-failed\n" : "probe-recovered\n");
            if (first) return 1;
            Console.WriteLine(system);
            return 0;
        }
        string source = args.FirstOrDefault(arg => arg.StartsWith("http://") || arg.StartsWith("https://"));
        if (args.Contains("clone")) {
            Uri url;
            if (!Uri.TryCreate(source, UriKind.Absolute, out url) || url.Host != "127.0.0.1") return 99;
            string configured = Environment.GetEnvironmentVariable("GIT_CONFIG_SYSTEM");
            File.AppendAllText(evidence, "clone " + url.AbsolutePath + (configured == null ? " native\n" : " fallback\n"));
        }
        var invocation = new ProcessStartInfo {
            FileName = Environment.GetEnvironmentVariable("OMP_E2E_GIT_EXE"),
            Arguments = String.Join(" ", args.Select(Quote)),
            UseShellExecute = false,
            WorkingDirectory = Environment.CurrentDirectory,
        };
        // With no fallback, the real Git still sees an isolated, empty system file.
        if (!invocation.EnvironmentVariables.ContainsKey("GIT_CONFIG_SYSTEM"))
            invocation.EnvironmentVariables["GIT_CONFIG_SYSTEM"] = system;
        using (var child = Process.Start(invocation)) {
            child.WaitForExit();
            return child.ExitCode;
        }
    }

    private static string Quote(string argument) {
        return "\"" + Regex.Replace(argument, "(\\\\*)(\"|$)", match =>
            match.Groups[1].Value + match.Groups[1].Value + (match.Groups[2].Success && match.Groups[2].Length > 0 ? "\\\"" : "")) + "\"";
    }
}
