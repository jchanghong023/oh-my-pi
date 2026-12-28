using System;
using System.IO;
using System.Threading.Tasks;

internal static class LogsCargo
{
    private static int Main(string[] args)
    {
        var scenario = Environment.GetEnvironmentVariable("LOGS_FIXTURE_RUST");
        var executable = typeof(LogsCargo).Assembly.Location;
        if (Path.GetFileNameWithoutExtension(executable).Equals("rustup", StringComparison.OrdinalIgnoreCase) &&
            args.Length == 2 && args[0] == "which" && args[1] == "cargo")
        {
            var name = scenario == "no-cargo" ? "absent-cargo.exe" : "cargo.exe";
            Console.WriteLine(Path.Combine(Path.GetDirectoryName(executable), name));
            return 0;
        }
        if (args.Length == 2 && args[0] == "nextest" && args[1] == "--version")
        {
            if (scenario == "no-nextest")
            {
                Console.Error.WriteLine("fixture-rs-nextest-missing");
                return 101;
            }
            Console.WriteLine("cargo-nextest 0.9.100");
            return 0;
        }
        if (args.Length >= 2 && args[0] == "nextest" && args[1] == "run")
        {
            Console.WriteLine("fixture-rs-nextest-passed-test");
            Console.Error.WriteLine("fixture-rs-nextest-build-diagnostic");
            if (Array.IndexOf(args, "test(fixture_selected)") >= 0)
                Console.WriteLine("fixture-rs-selected-test");
            if (scenario == "first-failure-134" && !File.Exists("rust-first-attempt"))
            {
                File.WriteAllText("rust-first-attempt", "attempted");
                Console.Error.WriteLine("fixture-rs-first-failure-134");
                return 134;
            }
            if (scenario == "test-failure")
            {
                Console.Error.WriteLine("fixture-rs-nextest-failed-test");
                var release = Environment.GetEnvironmentVariable("LOGS_FIXTURE_RS_RELEASE");
                if (!String.IsNullOrEmpty(release))
                {
                    var ready = new TaskCompletionSource<bool>();
                    using (var gate = new FileSystemWatcher(Path.GetDirectoryName(release), Path.GetFileName(release)))
                    {
                        gate.Created += (sender, eventArgs) => ready.TrySetResult(true);
                        gate.EnableRaisingEvents = true;
                        if (!File.Exists(release))
                            ready.Task.Wait(15000);
                    }
                    if (!File.Exists(release))
                    {
                        Console.Error.WriteLine("fixture Rust gate expired");
                        return 2;
                    }
                }
                return 100;
            }
            return 0;
        }
        if (args.Length >= 2 && args[0] == "test" && args[1] == "--doc")
        {
            Console.WriteLine("fixture-rs-doctest-passed-test");
            Console.Error.WriteLine("fixture-rs-doctest-build-diagnostic");
            return 0;
        }
        Console.Error.WriteLine("Unexpected fixture cargo invocation: " + String.Join(" ", args));
        return 2;
    }
}
