import { type ChildProcess, execFile } from "node:child_process"

import { Context, Effect, Layer } from "effect"

import { GitExecutionError } from "./errors.js"

export interface GitResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface GitService {
  readonly run: (
    cwd: string,
    args: ReadonlyArray<string>
  ) => Effect.Effect<GitResult, GitExecutionError>
}

/** Stop a Git process that is still running, and wait until it is gone. */
const stop = (child: ChildProcess) =>
  Effect.callback<void>((resume) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      resume(Effect.void)
      return
    }
    child.once("exit", () => resume(Effect.void))
    // Git for Windows is often a wrapper around the real process, so end the whole tree.
    if (process.platform === "win32") execFile("taskkill", ["/pid", `${child.pid}`, "/T", "/F"])
    else child.kill()
  })

export class Git extends Context.Service<Git, GitService>()("@thanaen/worktree-cleanup/Git") {
  static readonly layer = Layer.succeed(
    Git,
    Git.of({
      // Not Effect's ChildProcess: on Windows it starts `taskkill` twice, and waits for
      // it, after every non-zero exit. Git uses exit code 1 to answer "no". See
      // "Git process execution" in specs/001-core-cleanup/research.md.
      run: Effect.fn("Git.run")((cwd: string, args: ReadonlyArray<string>) =>
        Effect.callback<GitResult, GitExecutionError>((resume) => {
          const child = execFile(
            "git",
            [...args],
            { cwd, encoding: "utf8", maxBuffer: Infinity, windowsHide: true },
            (error, stdout, stderr) => {
              const exitCode = error === null ? 0 : error.code
              resume(
                typeof exitCode === "number"
                  ? Effect.succeed({ exitCode, stdout, stderr })
                  : Effect.fail(
                      new GitExecutionError({
                        operation: `git ${args.join(" ")}`,
                        message: `Could not run Git in ${cwd}`,
                        cause: error
                      })
                    )
              )
            }
          )
          return stop(child)
        })
      )
    })
  )
}
