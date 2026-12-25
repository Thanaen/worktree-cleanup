import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"
import { Command } from "effect/cli"
import { vi } from "vitest"

import { command } from "../src/cli.js"
import { Git } from "../src/git.js"

const TestLayer = Git.layer.pipe(Layer.provideMerge(NodeServices.layer))

it.effect("accepts an invocation without --yes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    // The command inspects the current directory, so keep it away from the real checkout.
    const empty = yield* fs.makeTempDirectoryScoped({ prefix: "worktree-cleanup-cli-" })
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(empty)
    yield* Effect.addFinalizer(() => Effect.sync(() => cwd.mockRestore()))

    yield* Command.runWith(command, { version: "test" })([])

    // The command reports failures through the exit code instead of failing.
    assert.isUndefined(process.exitCode)
  }).pipe(Effect.provide(TestLayer))
)
