import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"

// The desktop build compiles the launcher once. A source checkout uses the same
// compiler shipped with Windows' .NET Framework, without requiring the desktop build.
export async function buildWindowsGitLauncher(output: string) {
  const compiler = path.join(process.env.SystemRoot!, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe")
  const source = path.join(import.meta.dirname, "ContestantGit.cs")
  await promisify(execFile)(
    compiler,
    ["/nologo", "/noconfig", "/reference:System.dll", "/target:exe", "/platform:anycpu", "/out:" + output, source],
    {
      windowsHide: true,
    },
  )
}
