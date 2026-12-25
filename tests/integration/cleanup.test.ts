import { symlinkSync } from "node:fs"

import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Option, Path } from "effect"

import { assessCandidate, runCleanup } from "../../src/cleanup.js"
import { InputError } from "../../src/errors.js"
import { Git } from "../../src/git.js"

const TestLayer = Git.layer.pipe(Layer.provideMerge(NodeServices.layer))

const runGit = Effect.fn("test.runGit")(function* (cwd: string, args: ReadonlyArray<string>) {
  const git = yield* Git
  const result = yield* git.run(cwd, args)
  assert.strictEqual(
    result.exitCode,
    0,
    `git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr}`
  )
  return result.stdout.trim()
})

const makeRepository = Effect.fn("test.makeRepository")(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = yield* fs.makeTempDirectory({ prefix: "worktree-cleanup-test-" })
  const repository = path.join(parent, "repository")
  yield* fs.makeDirectory(repository)
  yield* runGit(repository, ["init", "-b", "main"])
  yield* runGit(repository, ["config", "user.name", "Worktree Cleanup Test"])
  yield* runGit(repository, ["config", "user.email", "test@example.invalid"])
  yield* fs.writeFileString(path.join(repository, "README.md"), "initial\n")
  yield* runGit(repository, ["add", "README.md"])
  yield* runGit(repository, ["commit", "-m", "initial"])
  return { parent, repository }
})

describe("runCleanup with real Git worktrees", () => {
  it.effect("removes only merged, clean, unlocked worktrees", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const root = path.join(repository, "worktrees")
        yield* fs.makeDirectory(root)

        const merged = path.join(root, "merged worktree")
        const unmerged = path.join(root, "unmerged")
        const dirty = path.join(root, "dirty")
        const locked = path.join(root, "locked")

        yield* runGit(repository, ["worktree", "add", "-b", "merged", merged, "main"])
        yield* runGit(repository, ["worktree", "add", "-b", "feature", unmerged, "main"])
        yield* fs.writeFileString(path.join(unmerged, "feature.txt"), "feature\n")
        yield* runGit(unmerged, ["add", "feature.txt"])
        yield* runGit(unmerged, ["commit", "-m", "unmerged feature"])

        yield* runGit(repository, ["worktree", "add", "-b", "dirty", dirty, "main"])
        yield* fs.writeFileString(path.join(dirty, "untracked.txt"), "do not delete\n")

        yield* runGit(repository, ["worktree", "add", "-b", "locked", locked, "main"])
        yield* runGit(repository, ["worktree", "lock", "--reason", "active agent", locked])
        const canonicalMerged = yield* fs.realPath(merged)

        const result = yield* runCleanup({
          cwd: repository,
          directory: Option.none(),
          yes: true,
          interactive: false
        })

        assert.deepStrictEqual(result.removed, [canonicalMerged])
        // Git also refuses dirty and locked worktrees, so a failure would mean the
        // plan offered one of them.
        assert.deepStrictEqual(result.failures, [])
        assert.isFalse(yield* fs.exists(merged))
        assert.isTrue(yield* fs.exists(unmerged))
        assert.isTrue(yield* fs.exists(dirty))
        assert.isTrue(yield* fs.exists(locked))
        assert.isTrue(yield* fs.exists(path.join(dirty, "untracked.txt")))
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("an explicit directory ignores smart-default roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const defaultRoot = path.join(repository, "worktrees")
        const explicitRoot = path.join(parent, "explicit worktrees")
        yield* fs.makeDirectory(defaultRoot)
        yield* fs.makeDirectory(explicitRoot)

        const defaultWorktree = path.join(defaultRoot, "default")
        const explicitWorktree = path.join(explicitRoot, "explicit")
        yield* runGit(repository, [
          "worktree",
          "add",
          "-b",
          "default-candidate",
          defaultWorktree,
          "main"
        ])
        yield* runGit(repository, [
          "worktree",
          "add",
          "-b",
          "explicit-candidate",
          explicitWorktree,
          "main"
        ])
        const canonicalExplicitWorktree = yield* fs.realPath(explicitWorktree)

        const result = yield* runCleanup({
          cwd: repository,
          directory: Option.some(explicitRoot),
          yes: true,
          interactive: false
        })

        assert.deepStrictEqual(result.removed, [canonicalExplicitWorktree])
        assert.isTrue(yield* fs.exists(defaultWorktree))
        assert.isFalse(yield* fs.exists(explicitWorktree))
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect(
    "removes squash-merged and rebased attached branches",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { parent, repository } = yield* makeRepository()

        try {
          const root = path.join(repository, "worktrees")
          yield* fs.makeDirectory(root)

          const squashed = path.join(root, "squashed")
          yield* runGit(repository, ["worktree", "add", "-b", "squashed", squashed, "main"])
          yield* fs.writeFileString(path.join(squashed, "squashed-a.txt"), "A\n")
          yield* runGit(squashed, ["add", "squashed-a.txt"])
          yield* runGit(squashed, ["commit", "-m", "squashed A"])
          yield* fs.writeFileString(path.join(squashed, "squashed-b.txt"), "B\n")
          yield* runGit(squashed, ["add", "squashed-b.txt"])
          yield* runGit(squashed, ["commit", "-m", "squashed B"])
          yield* runGit(repository, ["merge", "--squash", "squashed"])
          yield* runGit(repository, ["commit", "-m", "integrate squashed branch"])

          const rebasePoint = yield* runGit(repository, ["rev-parse", "main"])
          const rebased = path.join(root, "rebased")
          yield* runGit(repository, ["worktree", "add", "-b", "rebase-original", rebased, "main"])
          yield* fs.writeFileString(path.join(rebased, "rebased-a.txt"), "A\n")
          yield* runGit(rebased, ["add", "rebased-a.txt"])
          yield* runGit(rebased, ["commit", "-m", "rebased A"])
          yield* fs.writeFileString(path.join(rebased, "rebased-b.txt"), "B\n")
          yield* runGit(rebased, ["add", "rebased-b.txt"])
          yield* runGit(rebased, ["commit", "-m", "rebased B"])

          yield* fs.writeFileString(path.join(repository, "base-progress.txt"), "base progress\n")
          yield* runGit(repository, ["add", "base-progress.txt"])
          yield* runGit(repository, ["commit", "-m", "advance base"])
          yield* runGit(repository, ["branch", "rebase-integrated", "rebase-original"])
          yield* runGit(repository, ["rebase", "--onto", "main", rebasePoint, "rebase-integrated"])
          yield* runGit(repository, ["checkout", "main"])
          yield* runGit(repository, ["merge", "--ff-only", "rebase-integrated"])

          const canonicalSquashed = yield* fs.realPath(squashed)
          const canonicalRebased = yield* fs.realPath(rebased)
          const targetRoot = { path: root, source: "worktrees" as const }
          const squashedAssessment = yield* assessCandidate(
            { path: canonicalSquashed, root: targetRoot },
            undefined
          )
          const rebasedAssessment = yield* assessCandidate(
            { path: canonicalRebased, root: targetRoot },
            undefined
          )

          assert.strictEqual(squashedAssessment.status, "removable")
          assert.strictEqual(squashedAssessment.integrationEvidence, "content-equivalent")
          assert.strictEqual(rebasedAssessment.status, "removable")
          assert.strictEqual(rebasedAssessment.integrationEvidence, "content-equivalent")

          const result = yield* runCleanup({
            cwd: repository,
            directory: Option.none(),
            yes: true,
            interactive: false
          })

          assert.deepStrictEqual(result.removed.toSorted(), [canonicalRebased, canonicalSquashed])
          assert.isFalse(yield* fs.exists(squashed))
          assert.isFalse(yield* fs.exists(rebased))
          assert.match(
            yield* runGit(repository, ["show-ref", "--verify", "refs/heads/squashed"]),
            / refs\/heads\/squashed$/
          )
          assert.match(
            yield* runGit(repository, ["show-ref", "--verify", "refs/heads/rebase-original"]),
            / refs\/heads\/rebase-original$/
          )
        } finally {
          yield* fs.remove(parent, { recursive: true, force: true })
        }
      }).pipe(Effect.provide(TestLayer)),
    30_000
  )

  it.effect(
    "keeps partial, modified, reverted, conflicting, and detached integrations",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { parent, repository } = yield* makeRepository()

        try {
          const root = path.join(repository, "worktrees")
          yield* fs.makeDirectory(root)

          const partial = path.join(root, "partial")
          yield* runGit(repository, ["worktree", "add", "-b", "partial", partial, "main"])
          yield* fs.writeFileString(path.join(partial, "partial-a.txt"), "A\n")
          yield* runGit(partial, ["add", "partial-a.txt"])
          yield* runGit(partial, ["commit", "-m", "partial A"])
          const partialA = yield* runGit(partial, ["rev-parse", "HEAD"])
          yield* fs.writeFileString(path.join(partial, "partial-b.txt"), "B\n")
          yield* runGit(partial, ["add", "partial-b.txt"])
          yield* runGit(partial, ["commit", "-m", "partial B"])
          yield* runGit(repository, ["cherry-pick", partialA])

          const modified = path.join(root, "modified")
          yield* runGit(repository, ["worktree", "add", "-b", "modified", modified, "main"])
          yield* fs.writeFileString(path.join(modified, "modified.txt"), "feature version\n")
          yield* runGit(modified, ["add", "modified.txt"])
          yield* runGit(modified, ["commit", "-m", "original feature content"])
          yield* fs.writeFileString(path.join(repository, "modified.txt"), "modified version\n")
          yield* runGit(repository, ["add", "modified.txt"])
          yield* runGit(repository, ["commit", "-m", "integrate modified content"])

          const reverted = path.join(root, "reverted")
          yield* runGit(repository, ["worktree", "add", "-b", "reverted", reverted, "main"])
          yield* fs.writeFileString(path.join(reverted, "reverted.txt"), "reverted\n")
          yield* runGit(reverted, ["add", "reverted.txt"])
          yield* runGit(reverted, ["commit", "-m", "eventually reverted"])
          yield* runGit(repository, ["merge", "--squash", "reverted"])
          yield* runGit(repository, ["commit", "-m", "temporarily integrate reverted branch"])
          yield* runGit(repository, ["revert", "--no-edit", "HEAD"])

          yield* fs.writeFileString(path.join(repository, "conflict.txt"), "original\n")
          yield* runGit(repository, ["add", "conflict.txt"])
          yield* runGit(repository, ["commit", "-m", "add conflict fixture"])
          const conflicting = path.join(root, "conflicting")
          yield* runGit(repository, ["worktree", "add", "-b", "conflicting", conflicting, "main"])
          yield* fs.writeFileString(path.join(conflicting, "conflict.txt"), "feature\n")
          yield* runGit(conflicting, ["add", "conflict.txt"])
          yield* runGit(conflicting, ["commit", "-m", "feature conflict"])
          yield* fs.writeFileString(path.join(repository, "conflict.txt"), "base\n")
          yield* runGit(repository, ["add", "conflict.txt"])
          yield* runGit(repository, ["commit", "-m", "base conflict"])

          const detached = path.join(root, "detached")
          yield* runGit(repository, [
            "worktree",
            "add",
            "-b",
            "detached-original",
            detached,
            "main"
          ])
          yield* fs.writeFileString(path.join(detached, "detached.txt"), "detached\n")
          yield* runGit(detached, ["add", "detached.txt"])
          yield* runGit(detached, ["commit", "-m", "detached content"])
          yield* runGit(repository, ["merge", "--squash", "detached-original"])
          yield* runGit(repository, ["commit", "-m", "integrate detached content"])
          yield* runGit(detached, ["checkout", "--detach"])

          const result = yield* runCleanup({
            cwd: repository,
            directory: Option.none(),
            yes: true,
            interactive: false
          })

          assert.deepStrictEqual(result.removed, [])
          for (const candidate of [partial, modified, reverted, conflicting, detached]) {
            const assessment = yield* assessCandidate(
              {
                path: yield* fs.realPath(candidate),
                root: { path: root, source: "worktrees" }
              },
              undefined
            )
            assert.strictEqual(assessment.reason, "not-merged", candidate)
          }
          assert.isTrue(yield* fs.exists(partial))
          assert.isTrue(yield* fs.exists(modified))
          assert.isTrue(yield* fs.exists(reverted))
          assert.isTrue(yield* fs.exists(conflicting))
          assert.isTrue(yield* fs.exists(detached))
        } finally {
          yield* fs.remove(parent, { recursive: true, force: true })
        }
      }).pipe(Effect.provide(TestLayer)),
    30_000
  )

  it.effect("does not run content-equivalence proof with custom merge drivers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const root = path.join(repository, "worktrees")
        yield* fs.makeDirectory(root)
        const candidate = path.join(root, "custom-driver")
        yield* runGit(repository, ["worktree", "add", "-b", "custom-driver", candidate, "main"])
        yield* fs.writeFileString(path.join(candidate, "custom-driver.txt"), "content\n")
        yield* runGit(candidate, ["add", "custom-driver.txt"])
        yield* runGit(candidate, ["commit", "-m", "custom driver content"])
        yield* runGit(repository, ["merge", "--squash", "custom-driver"])
        yield* runGit(repository, ["commit", "-m", "integrate custom driver content"])
        yield* runGit(repository, ["config", "merge.test.driver", "false"])

        const canonicalCandidate = yield* fs.realPath(candidate)
        const assessment = yield* assessCandidate(
          {
            path: canonicalCandidate,
            root: { path: root, source: "worktrees" }
          },
          undefined
        )

        assert.strictEqual(assessment.status, "skipped")
        assert.strictEqual(assessment.reason, "not-merged")
        assert.include(assessment.detail ?? "", "custom merge drivers")
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("keeps the worktree the command runs from", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const root = path.join(repository, "worktrees")
        const current = path.join(root, "current")
        yield* runGit(repository, ["worktree", "add", "-b", "current", current, "main"])
        const cwd = path.join(current, "subdirectory")
        yield* fs.makeDirectory(cwd)

        const result = yield* runCleanup({
          cwd,
          directory: Option.some(root),
          yes: true,
          interactive: false
        })

        assert.deepStrictEqual(result.removed, [])
        assert.isTrue(yield* fs.exists(cwd))
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("does not mistake a plain folder for the worktree around it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const linked = path.join(parent, "linked")
        yield* runGit(repository, ["worktree", "add", "-b", "linked", linked, "main"])
        const root = path.join(linked, "worktrees")
        const folder = path.join(root, "leftover")
        yield* fs.makeDirectory(folder, { recursive: true })

        const assessment = yield* assessCandidate(
          { path: yield* fs.realPath(folder), root: { path: root, source: "worktrees" } },
          undefined
        )

        assert.strictEqual(assessment.status, "skipped")
        assert.strictEqual(assessment.reason, "not-registered")
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("keeps a merged worktree that contains another worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        yield* fs.writeFileString(path.join(repository, ".gitignore"), ".claude/worktrees/\n")
        yield* runGit(repository, ["add", ".gitignore"])
        yield* runGit(repository, ["commit", "-m", "ignore agent worktrees"])

        const outer = path.join(repository, "worktrees", "outer")
        const nested = path.join(outer, ".claude", "worktrees", "nested")
        yield* runGit(repository, ["worktree", "add", "-b", "outer", outer, "main"])
        yield* runGit(outer, ["worktree", "add", "-b", "nested", nested, "main"])
        const work = path.join(nested, "uncommitted.txt")
        yield* fs.writeFileString(work, "do not delete\n")
        const canonicalOuter = yield* fs.realPath(outer)
        const options = {
          cwd: repository,
          directory: Option.none(),
          yes: true,
          interactive: false
        }

        assert.deepStrictEqual((yield* runCleanup(options)).removed, [])
        assert.isTrue(yield* fs.exists(work))

        // A registration left behind by a deleted directory does not block cleanup.
        yield* fs.remove(nested, { recursive: true })
        assert.deepStrictEqual((yield* runCleanup(options)).removed, [canonicalOuter])
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("keeps a clean worktree whose rebase holds autostashed changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const candidate = path.join(repository, "worktrees", "rebasing")
        yield* runGit(repository, ["worktree", "add", "-b", "rebasing", candidate, "main"])
        yield* runGit(candidate, ["commit", "--allow-empty", "-m", "to rebase"])
        yield* fs.writeFileString(path.join(candidate, "README.md"), "uncommitted\n")
        // `break` stops the rebase on the base commit, before replaying the branch.
        const todo = path.join(parent, "todo").replaceAll("\\", "/")
        yield* fs.writeFileString(todo, "break\n")
        yield* runGit(candidate, [
          "-c",
          `sequence.editor=cp "${todo}"`,
          "rebase",
          "--interactive",
          "--autostash",
          "main"
        ])
        assert.strictEqual(yield* runGit(candidate, ["status", "--porcelain"]), "")

        const assessment = yield* assessCandidate(
          {
            path: yield* fs.realPath(candidate),
            root: { path: path.dirname(candidate), source: "worktrees" }
          },
          undefined
        )

        assert.strictEqual(assessment.status, "skipped")
        assert.strictEqual(assessment.reason, "operation-in-progress")
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("keeps edits that index flags hide from git status", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const root = path.join(repository, "worktrees")
        for (const flag of ["skip-worktree", "assume-unchanged"]) {
          const candidate = path.join(root, flag)
          yield* runGit(repository, ["worktree", "add", "-b", flag, candidate, "main"])
          yield* runGit(candidate, ["update-index", `--${flag}`, "README.md"])
          yield* fs.writeFileString(path.join(candidate, "README.md"), "local edit\n")
        }
        // Sparse checkouts flag files that are absent from disk, which hides nothing.
        const sparse = path.join(root, "sparse")
        yield* runGit(repository, ["worktree", "add", "-b", "sparse", sparse, "main"])
        yield* runGit(sparse, ["sparse-checkout", "set", "--no-cone", "nothing"])
        const canonicalSparse = yield* fs.realPath(sparse)

        const result = yield* runCleanup({
          cwd: repository,
          directory: Option.none(),
          yes: true,
          interactive: false
        })

        assert.deepStrictEqual(result.removed, [canonicalSparse])
        assert.isTrue(yield* fs.exists(path.join(root, "skip-worktree")))
        assert.isTrue(yield* fs.exists(path.join(root, "assume-unchanged")))
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("finds a hidden edit in a nested directory next to absent ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const files = ["absent/deep/a.txt", "present/absent/b.txt", "present/deep/c.txt"]
        for (const file of files) {
          const target = path.join(repository, file)
          yield* fs.makeDirectory(path.dirname(target), { recursive: true })
          yield* fs.writeFileString(target, "initial\n")
        }
        yield* runGit(repository, ["add", "."])
        yield* runGit(repository, ["commit", "-m", "nested files"])

        const root = path.join(repository, "worktrees")
        const edited = path.join(root, "edited")
        const absent = path.join(root, "absent")
        for (const candidate of [edited, absent]) {
          const branch = path.basename(candidate)
          yield* runGit(repository, ["worktree", "add", "-b", branch, candidate, "main"])
          yield* runGit(candidate, ["update-index", "--skip-worktree", ...files])
          yield* fs.remove(path.join(candidate, "absent"), { recursive: true })
          yield* fs.remove(path.join(candidate, "present/absent"), { recursive: true })
        }
        yield* fs.writeFileString(path.join(edited, "present/deep/c.txt"), "local edit\n")
        yield* fs.remove(path.join(absent, "present/deep/c.txt"))
        const canonicalAbsent = yield* fs.realPath(absent)

        const result = yield* runCleanup({
          cwd: repository,
          directory: Option.none(),
          yes: true,
          interactive: false
        })

        assert.deepStrictEqual(result.removed, [canonicalAbsent])
        assert.strictEqual(
          yield* fs.readFileString(path.join(edited, "present/deep/c.txt")),
          "local edit\n"
        )
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("keeps a worktree whose flagged file name cannot be decoded", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        // A name that is not valid UTF-8 decodes to U+FFFD, so it never matches the disk.
        const name = "undecodable-\uFFFD.txt"
        yield* fs.writeFileString(path.join(repository, name), "content\n")
        yield* runGit(repository, ["add", "."])
        yield* runGit(repository, ["commit", "-m", "add undecodable name"])
        const candidate = path.join(repository, "worktrees", "undecodable")
        yield* runGit(repository, ["worktree", "add", "-b", "undecodable", candidate, "main"])
        yield* runGit(candidate, ["update-index", "--skip-worktree", name])
        yield* fs.remove(path.join(candidate, name))

        const assessment = yield* assessCandidate(
          {
            path: yield* fs.realPath(candidate),
            root: { path: path.dirname(candidate), source: "worktrees" }
          },
          undefined
        )

        assert.strictEqual(assessment.reason, "hidden-changes")
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("plans from one repository snapshot but rechecks before each removal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const git = yield* Git
      const { parent, repository } = yield* makeRepository()

      try {
        const root = path.join(repository, "worktrees")
        const first = path.join(root, "first")
        const second = path.join(root, "second")
        yield* runGit(repository, ["worktree", "add", "-b", "first", first, "main"])
        yield* runGit(repository, ["worktree", "add", "-b", "second", second, "main"])
        const canonicalFirst = yield* fs.realPath(first)

        let listed = 0
        let listedForPlan = 0
        const observed = Git.of({
          run: (cwd, args) =>
            Effect.gen(function* () {
              if (args.includes("list")) listed++
              if (args.includes("remove")) {
                // Work appears in the second worktree while the first one is being removed.
                listedForPlan ||= listed - 1
                yield* Effect.orDie(fs.writeFileString(path.join(second, "late.txt"), "late\n"))
              }
              return yield* git.run(cwd, args)
            })
        })

        const result = yield* runCleanup({
          cwd: repository,
          directory: Option.none(),
          yes: true,
          interactive: false
        }).pipe(Effect.provideService(Git, observed))

        assert.deepStrictEqual(result.removed, [canonicalFirst])
        assert.deepStrictEqual(
          result.revalidationSkipped.map((assessment) => assessment.reason),
          ["dirty"]
        )
        assert.isTrue(yield* fs.exists(path.join(second, "late.txt")))
        assert.strictEqual(listedForPlan, 1)
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("skips a dangling symlink and still cleans the other worktrees", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const root = path.join(repository, "worktrees")
        const merged = path.join(root, "merged")
        yield* runGit(repository, ["worktree", "add", "-b", "merged", merged, "main"])
        const canonicalMerged = yield* fs.realPath(merged)
        // A junction needs no special rights on Windows. Other systems ignore the type.
        symlinkSync(path.join(parent, "missing"), path.join(root, "dangling"), "junction")

        const result = yield* runCleanup({
          cwd: repository,
          directory: Option.none(),
          yes: true,
          interactive: false
        })

        assert.deepStrictEqual(result.removed, [canonicalMerged])
        assert.include(yield* fs.readDirectory(root), "dangling")
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("refuses non-interactive deletion without --yes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { parent, repository } = yield* makeRepository()

      try {
        const root = path.join(repository, "worktrees")
        yield* fs.makeDirectory(root)
        const candidate = path.join(root, "needs confirmation")
        yield* runGit(repository, [
          "worktree",
          "add",
          "-b",
          "needs-confirmation",
          candidate,
          "main"
        ])

        const error = yield* Effect.flip(
          runCleanup({
            cwd: repository,
            directory: Option.none(),
            yes: false,
            interactive: false
          })
        )

        assert.instanceOf(error, InputError)
        assert.strictEqual(error.exitCode, 2)
        assert.isTrue(yield* fs.exists(candidate))
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )
})

describe("Git.run", () => {
  it.effect("returns a non-zero exit as a result and fails when Git cannot start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const git = yield* Git
      const { parent, repository } = yield* makeRepository()

      try {
        const answeredNo = yield* git.run(repository, ["config", "--get", "missing.key"])
        assert.deepStrictEqual(answeredNo, { exitCode: 1, stdout: "", stderr: "" })

        const refused = yield* git.run(repository, ["rev-parse", "--verify", "missing"])
        assert.strictEqual(refused.exitCode, 128)
        assert.include(refused.stderr, "fatal")

        const error = yield* Effect.flip(git.run(path.join(parent, "missing"), ["status"]))
        assert.strictEqual(error._tag, "GitExecutionError")
      } finally {
        yield* fs.remove(parent, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(TestLayer))
  )
})
