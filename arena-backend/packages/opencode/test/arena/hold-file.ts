/** A program that has `file` open and shares it with nobody, as a game editor or an office program does. */
export async function holdFile(file: string, env: Record<string, string> = {}) {
  const script = `$h=[IO.File]::Open($env:HELD_FILE,'Open','ReadWrite','None'); 'held'; Start-Sleep 120`
  const program = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", script], {
    env: { ...process.env, ...env, HELD_FILE: file },
    stdout: "pipe",
  })
  const first = await program.stdout.getReader().read()
  if (first.done) throw new Error(`Could not hold ${file}`)
  return {
    pid: program.pid,
    exited: program.exited,
    close: async () => {
      program.kill()
      await program.exited
    },
  }
}
