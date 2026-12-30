using System;
using System.IO;

internal static class LogsCargo
{
    private static int Main(string[] args)
    {
        var executable = typeof(LogsCargo).Assembly.Location;
        if (Path.GetFileNameWithoutExtension(executable).Equals("rustup", StringComparison.OrdinalIgnoreCase) &&
            args.Length == 2 && args[0] == "which" && args[1] == "cargo")
        {
            Console.WriteLine(Path.Combine(Path.GetDirectoryName(executable), "cargo.exe"));
            return 0;
        }
        if (args.Length == 2 && args[0] == "nextest" && args[1] == "--version")
        {
            Console.WriteLine("cargo-nextest 0.9.100");
            return 0;
        }
        if (args.Length >= 2 && args[0] == "nextest" && args[1] == "run")
        {
            Console.WriteLine("fixture-rs-nextest-passed-test");
            Console.Error.WriteLine("fixture-rs-nextest-build-diagnostic");
            if (Array.IndexOf(args, "test(fixture_selected)") >= 0)
                Console.WriteLine("fixture-rs-selected-test");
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
