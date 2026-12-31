# Oh My Pi (OMP) fork

English · [简体中文](https://github.com/jchanghong023/oh-my-pi/blob/main/README.zh-CN.md)

[OMP beginner’s guide (Chinese)](https://github.com/jchanghong023/oh-my-pi/blob/main/fork-docs/OMP%E6%96%B0%E6%89%8B%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md) — first launch and model sign-in.

## Install

The fork’s standalone builds require no Bun installation. They come from the [CNB releases](https://cnb.cool/jchanghong/bin/-/releases) in `jchanghong/bin` (tag `omp`).

> **Use a trusted release source and network.** The standalone installers and `omp update` skip TLS certificate verification for CNB release requests. They check the executable’s size and SHA-256 against the release metadata, but this does not authenticate the publisher: an interceptor could replace both the executable and the metadata.

### Windows x64

The standalone build requires x86-64-v3, including AVX2, on the CPU or virtual CPU. There is no Windows baseline build on CNB. Use PowerShell 7 or Windows PowerShell 5.1; the command enables TLS 1.2 temporarily on 5.1.

```powershell
$ompInstaller = & {
    $desktop = $PSVersionTable.PSEdition -eq 'Desktop'
    if ($desktop) { $tls = [Net.ServicePointManager]::SecurityProtocol }
    try {
        if ($desktop) { [Net.ServicePointManager]::SecurityProtocol = $tls -bor [Net.SecurityProtocolType]::Tls12 }
        [scriptblock]::Create((Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop 'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.ps1').Content)
    } finally {
        if ($desktop) { [Net.ServicePointManager]::SecurityProtocol = $tls }
    }
}
& $ompInstaller -Binary
```

### Linux / WSL x64

Use a glibc distribution (not Alpine or other musl distributions) with `curl`.

```sh
curl -q -fsSL --proto '=https' --proto-redir '=https' --max-time 60 \
  'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.sh' -o omp-install.sh &&
  sh ./omp-install.sh --binary
```

After installing on either platform, reopen the terminal and run `omp --version`. If Linux cannot find `omp`, follow the installer’s `PATH` instructions.

### Offline CentOS 7 x64

On a connected machine, download `omp-linux-x64` from the `omp` release and transfer it to a private directory on the offline machine. Follow the [CentOS 7 setup in the beginner’s guide](https://github.com/jchanghong023/oh-my-pi/blob/main/fork-docs/OMP%E6%96%B0%E6%89%8B%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md#4-红区内网-linuxc-shell--tcsh) to make it executable and set up the launch command. To update, exit OMP and replace the file with a trusted newer copy; to uninstall, remove the file and any alias you added.

### Other release sources or source install

- To select another public CNB release for standalone installation or update, set `PI_UPDATE_REPOSITORY` to `owner/repository` or `owner/repository@tag` in the terminal. With the installer, `--binary --ref <tag>` (Windows: `-Binary -Ref <tag>`) overrides the tag, not the repository. `PI_BUILD_URL` is not used.
- To build this fork from Git, replace `--binary` with `--source --ref main` (Windows: `-Source -Ref main`). You need Git, Bun 1.4.4 or newer, the project's Rust toolchain including Cargo, and a C/C++ toolchain (MSVC and the Windows SDK on Windows; also install Ninja on macOS). The build goes into the standalone installation directory. Replace `main` with a branch, tag, or commit; rerun with the revision you want to update to. `--source` / `-Source` **without** a ref installs the upstream npm package, not this fork. See [upstream’s installation instructions](https://github.com/can1357/oh-my-pi#install) for its package-manager channels.

## Update

OMP does not check for updates at startup. For a standalone install, run `omp update --check` to check and `omp update` to install. Both are disabled in company intranet mode (`OMP_OFFLINE=1`); `--offline` only changes model settings for that run and does not enable intranet mode.

Windows checks CNB metadata but defaults to downloading `omp.exe` directly from the company intranet over HTTP, without a public fallback. To download from CNB instead, run `$env:JCHTOOLS_UPDATE_SOURCE = 'CNB'` in PowerShell before `omp update`. This setting does not change `omp update --check` or the installer. Linux uses CNB.

Save your work and exit other OMP sessions before installing, updating, or uninstalling. If Windows WeLink forwarding is running, stop it with `omp yellow-welink stop`. On Windows, the installer and updater only stop OMP processes in the target install directory with your consent; otherwise they do not replace the executable while it is in use. On Linux, existing sessions continue running the old version until restarted.

## Uninstall

Run `sh ./omp-install.sh --uninstall` on Linux, or in PowerShell load `$ompInstaller` as shown above and run `& $ompInstaller -Uninstall`.

**The uninstaller also removes any global `@oh-my-pi/pi-coding-agent` packages it finds in Bun and npm, even if installed separately.** To keep those packages, remove only the standalone executable manually instead of running the uninstaller.

The standalone executable is normally `~/.local/bin/omp` on Linux or `%LOCALAPPDATA%\omp\omp.exe` on Windows. If you used `PI_INSTALL_DIR`, set it to the same directory for uninstall. Use the original package manager for other installations. On Windows, the installer’s user `PATH` entry is removed only if the directory was removed and the installer recorded ownership of the entry.

**Keep your data unless you mean to delete it.** Uninstall keeps sessions, settings, credentials, caches, and Git worktrees by default. Confirming deletion at the prompt or adding `--purge` (Windows: `-Purge`) deletes the **entire state directories**, including nested directories and any uncommitted work in those worktrees. This covers `~/.omp` (or the home directory’s `PI_CONFIG_DIR` override) and, on Linux, existing `omp` directories under `$XDG_DATA_HOME`, `$XDG_STATE_HOME`, and `$XDG_CACHE_HOME`. Back up first. To skip state cleanup when using a custom root, set `OMP_CONFIG_ROOT` to that path in the same shell that runs the uninstaller. Windows refuses to purge through a linked state directory or parent (including junctions), even if the executable was already removed.
