import { Console, Effect, FileSystem, Option, Path } from "effect"
import { Prompt } from "effect/cli"

import type {
  Assessment,
  Candidate,
  CleanupResult,
  IntegrationEvidence,
  RegisteredWorktree,
  TargetRoot
} from "./domain.js"
import { parseWorktreePorcelain, skipReasonLabel } from "./domain.js"
import { DiscoveryError, InputError } from "./errors.js"
import { Git, memoizeGit } from "./git.js"

const smartRoots = [
  { relative: "worktrees", source: "worktrees" },
  { relative: ".claude/worktrees", source: "claude" },
  { relative: ".codex/worktrees", source: "codex" }
] as const

const trim = (value: string): string => value.trim()

const pathKey = (pathService: Path.Path, value: string): string => {
  const normalized = pathService.normalize(value)
  return pathService.sep === "\\" ? normalized.toLowerCase() : normalized
}

// Per-worktree state files Git keeps while an operation is unfinished. A worktree
// can look clean while one exists, and some (such as a rebase autostash) hold the
// only reference to uncommitted work.
const operationStateFiles = [
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG"
] as const

const discoveryFailure = (path: string, message: string) => (cause: unknown) =>
  new DiscoveryError({ path, message, cause })

export const discoverRoots = Effect.fn("discoverRoots")(function* (
  cwd: string,
  explicitDirectory: Option.Option<string>
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  if (Option.isSome(explicitDirectory)) {
    const requested = path.resolve(cwd, explicitDirectory.value)
    const exists = yield* fs
      .exists(requested)
      .pipe(Effect.mapError(discoveryFailure(requested, "Could not inspect --dir")))
    if (!exists) {
      return yield* new InputError({
        message: `--dir does not exist: ${requested}`,
        exitCode: 2
      })
    }
    const info = yield* fs
      .stat(requested)
      .pipe(Effect.mapError(discoveryFailure(requested, "Could not inspect --dir")))
    if (info.type !== "Directory") {
      return yield* new InputError({
        message: `--dir is not a directory: ${requested}`,
        exitCode: 2
      })
    }
    const canonical = yield* fs
      .realPath(requested)
      .pipe(Effect.mapError(discoveryFailure(requested, "Could not resolve --dir")))
    return [{ path: canonical, source: "explicit" }] satisfies ReadonlyArray<TargetRoot>
  }

  const roots: Array<TargetRoot> = []
  for (const entry of smartRoots) {
    const requested = path.resolve(cwd, entry.relative)
    const exists = yield* fs
      .exists(requested)
      .pipe(Effect.mapError(discoveryFailure(requested, "Could not inspect smart default")))
    if (!exists) continue
    const info = yield* fs
      .stat(requested)
      .pipe(Effect.mapError(discoveryFailure(requested, "Could not inspect smart default")))
    if (info.type !== "Directory") continue
    const canonical = yield* fs
      .realPath(requested)
      .pipe(Effect.mapError(discoveryFailure(requested, "Could not resolve smart default")))
    roots.push({ path: canonical, source: entry.source })
  }

  return roots
})

export const enumerateCandidates = Effect.fn("enumerateCandidates")(function* (
  roots: ReadonlyArray<TargetRoot>
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const candidates: Array<Candidate> = []

  for (const root of roots) {
    const names = yield* fs
      .readDirectory(root.path)
      .pipe(Effect.mapError(discoveryFailure(root.path, "Could not list worktree root")))

    for (const name of names.toSorted()) {
      const requested = path.resolve(root.path, name)
      const info = yield* fs.stat(requested).pipe(
        Effect.catch((cause) =>
          // `stat` follows links, so it fails on a link whose target is missing.
          fs.readLink(requested).pipe(
            Effect.asVoid,
            Effect.mapError(() => discoveryFailure(requested, "Could not inspect candidate")(cause))
          )
        )
      )
      if (info === undefined) {
        candidates.push({
          path: requested,
          root,
          structuralSkip: { reason: "symlink", detail: "its target cannot be reached" }
        })
        continue
      }
      if (info.type !== "Directory") continue

      const canonical = yield* fs
        .realPath(requested)
        .pipe(Effect.mapError(discoveryFailure(requested, "Could not resolve candidate")))
      const normalizedRequested = path.normalize(requested)

      if (canonical !== normalizedRequested) {
        candidates.push({
          path: normalizedRequested,
          root,
          structuralSkip: {
            reason: path.dirname(canonical) === root.path ? "symlink" : "outside-root",
            detail: `resolves to ${canonical}`
          }
        })
        continue
      }
      if (path.dirname(canonical) !== root.path) {
        candidates.push({
          path: canonical,
          root,
          structuralSkip: {
            reason: "outside-root",
            detail: `canonical parent is ${path.dirname(canonical)}`
          }
        })
        continue
      }
      candidates.push({ path: canonical, root })
    }
  }

  const unique = new Map<string, Candidate>()
  for (const candidate of candidates) unique.set(candidate.path, candidate)
  return [...unique.values()]
})

const findCurrentWorktree = Effect.fn("findCurrentWorktree")(function* (cwd: string) {
  const git = yield* Git
  const result = yield* git.run(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel"])
  return result.exitCode === 0 ? trim(result.stdout) : undefined
})

const detectBaseRef = Effect.fn("detectBaseRef")(function* (
  repositoryPath: string,
  mainWorktree: RegisteredWorktree
) {
  const git = yield* Git
  const originHead = yield* git.run(repositoryPath, [
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD"
  ])
  if (originHead.exitCode === 0 && trim(originHead.stdout).length > 0)
    return trim(originHead.stdout)

  for (const ref of ["refs/heads/main", "refs/heads/master"]) {
    const exists = yield* git.run(repositoryPath, ["show-ref", "--verify", "--quiet", ref])
    if (exists.exitCode === 0) return ref
  }

  if (mainWorktree.branch !== undefined) {
    const exists = yield* git.run(repositoryPath, [
      "show-ref",
      "--verify",
      "--quiet",
      mainWorktree.branch
    ])
    if (exists.exitCode === 0) return mainWorktree.branch
  }
  return undefined
})

const skipped = (
  candidate: Candidate,
  reason: Assessment["reason"],
  detail?: string,
  context?: {
    readonly repositoryPath?: string
    readonly worktree?: RegisteredWorktree
    readonly baseRef?: string
  }
): Assessment => ({
  candidate,
  status: "skipped",
  ...(reason === undefined ? {} : { reason }),
  ...(detail === undefined ? {} : { detail }),
  ...(context?.repositoryPath === undefined ? {} : { repositoryPath: context.repositoryPath }),
  ...(context?.worktree === undefined ? {} : { worktree: context.worktree }),
  ...(context?.baseRef === undefined ? {} : { baseRef: context.baseRef })
})

type IntegrationAssessment =
  | { readonly status: "integrated"; readonly evidence: IntegrationEvidence }
  | { readonly status: "not-integrated"; readonly detail: string }
  | { readonly status: "git-error"; readonly detail: string }

const integrated = (evidence: IntegrationEvidence): IntegrationAssessment => ({
  status: "integrated",
  evidence
})

const notIntegrated = (detail: string): IntegrationAssessment => ({
  status: "not-integrated",
  detail
})

const integrationGitError = (detail: string): IntegrationAssessment => ({
  status: "git-error",
  detail
})

const assessIntegration = Effect.fn("assessIntegration")(function* (
  repositoryPath: string,
  worktree: RegisteredWorktree & { readonly head: string },
  baseRef: string
) {
  const git = yield* Git
  const baseCommitResult = yield* git.run(repositoryPath, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${baseRef}^{commit}`
  ])
  if (baseCommitResult.exitCode !== 0) {
    return integrationGitError(trim(baseCommitResult.stderr))
  }
  const baseCommit = trim(baseCommitResult.stdout)

  const ancestor = yield* git.run(repositoryPath, [
    "merge-base",
    "--is-ancestor",
    worktree.head,
    baseCommit
  ])
  if (ancestor.exitCode === 0) return integrated("ancestor")
  if (ancestor.exitCode !== 1) {
    return integrationGitError(trim(ancestor.stderr))
  }

  const baseDetail = `base: ${baseRef}`
  if (worktree.detached || worktree.branch === undefined) {
    return notIntegrated(`${baseDetail}; content-equivalence proof requires an attached branch`)
  }

  const customDrivers = yield* git.run(repositoryPath, [
    "config",
    "--get-regexp",
    "^merge\\..*\\.driver$"
  ])
  if (customDrivers.exitCode === 0) {
    return notIntegrated(
      `${baseDetail}; content-equivalence proof is disabled when custom merge drivers are configured`
    )
  }
  if (customDrivers.exitCode !== 1) {
    return integrationGitError(trim(customDrivers.stderr))
  }

  const defaultDriver = yield* git.run(repositoryPath, ["config", "--get-all", "merge.default"])
  if (defaultDriver.exitCode === 0) {
    return notIntegrated(
      `${baseDetail}; content-equivalence proof is disabled when a default merge driver is configured`
    )
  }
  if (defaultDriver.exitCode !== 1) {
    return integrationGitError(trim(defaultDriver.stderr))
  }

  const baseTreeResult = yield* git.run(repositoryPath, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${baseCommit}^{tree}`
  ])
  if (baseTreeResult.exitCode !== 0) {
    return integrationGitError(trim(baseTreeResult.stderr))
  }

  const mergeTree = yield* git.run(repositoryPath, [
    "merge-tree",
    "--write-tree",
    baseCommit,
    worktree.head
  ])
  if (mergeTree.exitCode === 1) {
    return notIntegrated(`${baseDetail}; simulated merge has conflicts`)
  }
  if (mergeTree.exitCode !== 0) {
    if (mergeTree.exitCode === 129) {
      return integrationGitError("content-equivalence proof requires Git 2.38 or newer")
    }
    const message = trim(mergeTree.stderr)
    return integrationGitError(
      message.length === 0 ? "content-equivalence proof requires Git 2.38 or newer" : message
    )
  }
  if (trim(mergeTree.stdout) !== trim(baseTreeResult.stdout)) {
    return notIntegrated(`${baseDetail}; branch still contributes content not present in the base`)
  }

  const branchHead = yield* git.run(repositoryPath, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${worktree.branch}^{commit}`
  ])
  if (branchHead.exitCode !== 0 || trim(branchHead.stdout) !== worktree.head) {
    return notIntegrated(`${baseDetail}; attached branch no longer points at the assessed HEAD`)
  }

  return integrated("content-equivalent")
})

/**
 * Whether `target` is on disk. A dangling symlink counts, and so does a path that
 * cannot be inspected: absence is not proven.
 */
const mayExist = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem
  if (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => true))) return true
  return yield* Effect.isSuccess(fs.readLink(target))
})

// A path whose bytes are not UTF-8 is decoded with U+FFFD, so it cannot be looked up.
const isUndecodable = (name: string): boolean => name.includes("\uFFFD")

/** First of `names` (absolute, or relative to `base`) that may be on disk. */
const findExisting = Effect.fn("findExisting")(function* (
  base: string,
  names: ReadonlyArray<string>
) {
  const path = yield* Path.Path
  const existing = yield* Effect.filter(
    names,
    (name) => (isUndecodable(name) ? Effect.succeed(true) : mayExist(path.resolve(base, name))),
    { concurrency: 32 }
  )
  return existing[0]
})

/**
 * Drop the Git paths that lie under an absent directory. A sparse checkout can leave
 * out many thousands of files in a few directories, and probing each one is slow.
 */
const dropUnderAbsentDirectories = Effect.fn("dropUnderAbsentDirectories")(function* (
  base: string,
  names: ReadonlyArray<string>
) {
  const path = yield* Path.Path
  const directories = new Map<string, boolean>()
  const kept: Array<string> = []
  for (const name of names) {
    let present = true
    for (let end = name.indexOf("/"); present && end !== -1; end = name.indexOf("/", end + 1)) {
      const directory = name.slice(0, end)
      present = directories.get(directory) ?? (yield* mayExist(path.resolve(base, directory)))
      directories.set(directory, present)
    }
    if (present || isUndecodable(name)) kept.push(name)
  }
  return kept
})

/**
 * Files whose edits `git status` ignores. `git ls-files -v -z` prints "<tag> <path>":
 * lowercase tags are assume-unchanged, S is skip-worktree.
 */
const parseHiddenFiles = (listing: string): ReadonlyArray<string> =>
  listing
    .split("\0")
    .filter((entry) => /^[a-zS] /.test(entry))
    .map((entry) => entry.slice(2))

export const assessCandidate = Effect.fn("assessCandidate")(function* (
  candidate: Candidate,
  currentWorktree: string | undefined
) {
  const git = yield* Git
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  if (candidate.structuralSkip !== undefined) {
    return skipped(candidate, candidate.structuralSkip.reason, candidate.structuralSkip.detail)
  }

  const location = yield* git.run(candidate.path, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
    "--show-prefix"
  ])
  if (location.exitCode !== 0) {
    return skipped(candidate, "not-registered", trim(location.stderr))
  }
  const [topLevel = "", gitDir = "", commonDir = "", prefix = ""] = location.stdout.split(/\r?\n/)
  // Git answers for the enclosing worktree when the candidate is a plain folder inside one.
  if (prefix !== "") return skipped(candidate, "not-registered")

  // Repository-wide reads run from a directory all its worktrees share, so that
  // `memoizeGit` runs each of them once per plan. Git accepted this repository from
  // the candidate just above; naming it keeps Git from judging its directory anew.
  const listResult = yield* git.run(commonDir, [
    `--git-dir=${commonDir}`,
    "worktree",
    "list",
    "--porcelain",
    "-z"
  ])
  if (listResult.exitCode !== 0) {
    return skipped(candidate, "git-error", trim(listResult.stderr))
  }
  const worktrees = parseWorktreePorcelain(listResult.stdout)
  const mainWorktree = worktrees[0]
  if (mainWorktree === undefined) {
    return skipped(candidate, "git-error", "Git returned an empty worktree list")
  }

  // Git for Windows can spell the same path using either its long form or an
  // 8.3 component (for example `runneradmin` versus `RUNNER~1`). Match the
  // path reported by Git from inside the candidate against Git's own list.
  const gitCandidatePath = pathKey(path, topLevel)
  const registered = worktrees.find((entry) => pathKey(path, entry.path) === gitCandidatePath)
  if (registered === undefined) {
    return skipped(candidate, "not-registered")
  }
  const worktree = { ...registered, path: candidate.path }
  const canonicalMain = {
    ...mainWorktree,
    path: yield* fs
      .realPath(mainWorktree.path)
      .pipe(Effect.orElseSucceed(() => path.normalize(mainWorktree.path)))
  }
  const repositoryPath = canonicalMain.path
  const context = { repositoryPath, worktree }

  if (worktree.isMain) return skipped(candidate, "main-worktree", undefined, context)
  if (currentWorktree !== undefined && pathKey(path, currentWorktree) === gitCandidatePath) {
    return skipped(candidate, "current-worktree", undefined, context)
  }
  if (worktree.lockedReason !== undefined) {
    return skipped(candidate, "locked", worktree.lockedReason, context)
  }
  if (worktree.head === undefined) {
    return skipped(candidate, "git-error", "Git did not report a HEAD", context)
  }

  const nestedPrefix = gitCandidatePath + path.sep
  const nestedPaths = worktrees
    .map((entry) => entry.path)
    .filter((entryPath) => pathKey(path, entryPath).startsWith(nestedPrefix))
  // A stale registration whose directory is gone has nothing left to lose.
  const nested = yield* findExisting(candidate.path, nestedPaths)
  if (nested !== undefined) return skipped(candidate, "contains-worktree", nested, context)

  const operation = yield* findExisting(gitDir, operationStateFiles)
  if (operation !== undefined) {
    return skipped(candidate, "operation-in-progress", operation, context)
  }

  const status = yield* git.run(candidate.path, ["status", "--porcelain", "--untracked-files=all"])
  if (status.exitCode !== 0) return skipped(candidate, "git-error", trim(status.stderr), context)
  if (status.stdout.length > 0) return skipped(candidate, "dirty", undefined, context)

  const tracked = yield* git.run(candidate.path, ["ls-files", "-v", "-z"])
  if (tracked.exitCode !== 0) return skipped(candidate, "git-error", trim(tracked.stderr), context)
  // Sparse checkouts mark absent files skip-worktree, which hides nothing.
  const flagged = yield* dropUnderAbsentDirectories(
    candidate.path,
    parseHiddenFiles(tracked.stdout)
  )
  const hidden = yield* findExisting(candidate.path, flagged)
  if (hidden !== undefined) return skipped(candidate, "hidden-changes", hidden, context)

  const baseRef = yield* detectBaseRef(repositoryPath, canonicalMain)
  if (baseRef === undefined) return skipped(candidate, "base-ref-unknown", undefined, context)

  const integration = yield* assessIntegration(
    repositoryPath,
    { ...worktree, head: worktree.head },
    baseRef
  )
  if (integration.status === "not-integrated") {
    return skipped(candidate, "not-merged", integration.detail, { ...context, baseRef })
  }
  if (integration.status === "git-error") {
    return skipped(candidate, "git-error", integration.detail, { ...context, baseRef })
  }

  return {
    candidate,
    repositoryPath,
    worktree,
    baseRef,
    integrationEvidence: integration.evidence,
    status: "removable" as const
  }
})

const renderPlan = Effect.fn("renderPlan")(function* (
  roots: ReadonlyArray<TargetRoot>,
  assessments: ReadonlyArray<Assessment>
) {
  yield* Console.log("Worktree cleanup plan")
  yield* Console.log("Roots:")
  for (const root of roots) yield* Console.log(`  - ${root.path} (${root.source})`)

  const removable = assessments.filter((assessment) => assessment.status === "removable")
  const skippedItems = assessments.filter((assessment) => assessment.status === "skipped")

  yield* Console.log(`Removable (${removable.length}):`)
  if (removable.length === 0) yield* Console.log("  - none")
  for (const assessment of removable) {
    const evidence = assessment.integrationEvidence ?? "unknown"
    yield* Console.log(`  REMOVE ${assessment.candidate.path} [${assessment.baseRef}; ${evidence}]`)
  }

  yield* Console.log(`Skipped (${skippedItems.length}):`)
  if (skippedItems.length === 0) yield* Console.log("  - none")
  for (const assessment of skippedItems) {
    const reason = assessment.reason === undefined ? "unknown" : skipReasonLabel[assessment.reason]
    const detail =
      assessment.detail === undefined || assessment.detail.length === 0
        ? ""
        : `: ${assessment.detail}`
    yield* Console.log(`  skip ${assessment.candidate.path} — ${reason}${detail}`)
  }
})

export interface CleanupOptions {
  readonly cwd: string
  readonly directory: Option.Option<string>
  readonly yes: boolean
  readonly interactive: boolean
}

export const runCleanup = Effect.fn("runCleanup")(function* (options: CleanupOptions) {
  const git = yield* Git
  const roots = yield* discoverRoots(options.cwd, options.directory)
  if (roots.length === 0) {
    yield* Console.log(
      "No worktree roots found (checked worktrees, .claude/worktrees, .codex/worktrees)."
    )
    return {
      removed: [],
      revalidationSkipped: [],
      failures: []
    } satisfies CleanupResult
  }

  const candidates = yield* enumerateCandidates(roots)
  const currentWorktree = yield* findCurrentWorktree(options.cwd)
  // Only the plan may reuse results. The check before each removal reads Git again.
  // Reads inside a candidate are never repeated, and their file listings can be large.
  const candidatePaths = new Set(candidates.map((candidate) => candidate.path))
  const planGit = memoizeGit(git, (cwd) => !candidatePaths.has(cwd))
  const assessments = yield* Effect.forEach(
    candidates,
    (candidate) => assessCandidate(candidate, currentWorktree),
    { concurrency: 8 }
  ).pipe(Effect.provideService(Git, planGit))
  yield* renderPlan(roots, assessments)

  const removable = assessments.filter(
    (
      assessment
    ): assessment is Assessment & {
      readonly repositoryPath: string
      readonly status: "removable"
    } => assessment.status === "removable" && assessment.repositoryPath !== undefined
  )
  if (removable.length === 0) {
    yield* Console.log("Nothing to remove.")
    return {
      removed: [],
      revalidationSkipped: [],
      failures: []
    } satisfies CleanupResult
  }

  if (!options.yes && !options.interactive) {
    return yield* new InputError({
      message: "Refusing to delete without an interactive terminal. Pass --yes to approve.",
      exitCode: 2
    })
  }

  const confirmed = options.yes
    ? true
    : yield* Prompt.run(
        Prompt.Confirm({
          message: `Remove ${removable.length} stale worktree${removable.length === 1 ? "" : "s"}?`,
          initial: false
        })
      ).pipe(Effect.orElseSucceed(() => false))

  if (!confirmed) {
    yield* Console.log("Cleanup cancelled; nothing was removed.")
    return {
      removed: [],
      revalidationSkipped: [],
      failures: []
    } satisfies CleanupResult
  }

  const removed: Array<string> = []
  const revalidationSkipped: Array<Assessment> = []
  const failures: Array<{ path: string; message: string }> = []

  for (const planned of removable) {
    const revalidated = yield* assessCandidate(planned.candidate, currentWorktree)
    if (revalidated.status !== "removable" || revalidated.repositoryPath === undefined) {
      revalidationSkipped.push(revalidated)
      continue
    }

    const removal = yield* git.run(revalidated.repositoryPath, [
      "worktree",
      "remove",
      "--",
      revalidated.candidate.path
    ])
    if (removal.exitCode === 0) {
      removed.push(revalidated.candidate.path)
    } else {
      failures.push({
        path: revalidated.candidate.path,
        message: trim(removal.stderr) || `git exited with ${removal.exitCode}`
      })
    }
  }

  yield* Console.log(
    `Cleanup complete: ${removed.length} removed, ${revalidationSkipped.length} skipped after revalidation, ${failures.length} failed.`
  )
  for (const failure of failures) yield* Console.error(`Failed ${failure.path}: ${failure.message}`)

  if (failures.length > 0) {
    process.exitCode = 1
  }
  return { removed, revalidationSkipped, failures } satisfies CleanupResult
})
