// Windows shells and programs resolve git.exe. Pass the caller's command line straight
// to Git; only a push needs Git Bash to run the same recorder as macOS and Linux.
using System;
using System.Diagnostics;
using System.IO;

internal static class ContestantGit
{
    public static int Main(string[] args)
    {
        string command = Environment.CommandLine;
        int end = command.StartsWith("\"") ? command.IndexOf('"', 1) + 1 : command.IndexOfAny(new[] { ' ', '\t' });
        string tail = end < 0 ? "" : command.Substring(end).TrimStart(' ', '\t');
        string program = Environment.GetEnvironmentVariable("ARENA_REAL_GIT");
        bool github = String.Equals(Path.GetFileNameWithoutExtension(typeof(ContestantGit).Assembly.Location), "gh", StringComparison.OrdinalIgnoreCase);
        if (github || (args.Length > 0 && args[0] == "push"))
        {
            program = Environment.GetEnvironmentVariable("ARENA_GIT_BASH");
            string script = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, github ? "contestant-gh.sh" : "contestant-git.sh").Replace('\\', '/');
            // The recorder is a POSIX script. Do not source the contestant's Bash startup file a second time.
            tail = "--posix \"" + script + "\" " + tail;
        }
        using (var child = Process.Start(new ProcessStartInfo(program, tail) { UseShellExecute = false }))
        {
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
