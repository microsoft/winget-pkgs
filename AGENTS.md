# winget-pkgs

Level: Installed by others

Read [AGENTS.project.md](AGENTS.project.md) before starting. The project rules there apply to every agent.

Use `KofTwentyTwo/standards` on `main` at `~/.local/share/standards`. For a fresh copy, run `git clone --depth 1 --branch main git@git.kof22.com:KofTwentyTwo/standards.git ../kof-standards` in bash.
Read `CORE.md`, `practice/agents.md`, `code/README.md` and `practice/changes.md`. For the files you change, see `code/csharp.md`, `code/shell.md`.

## Commands

```bash
git diff --check HEAD
```

## Map

`manifests/` groups package versions. `schemas/` defines their structure. Follow `CONTRIBUTING.md` for submission rules.

## Traps

Work in one package folder. Avoid recursive scans of the manifest tree. Run `winget validate --manifest "$version_folder"` on the selected version on Windows.

## Differences

The forge names `master` as the default branch. Use it as the base for new work unless the project specifies a different target.
