# FriCAS VS Code extension

[![FriCAS VS Code extension](https://github.com/gvanuxem/fricas-vscode/actions/workflows/main.yml/badge.svg)](https://github.com/gvanuxem/fricas-vscode/actions/workflows/main.yml)

This [VS Code](https://code.visualstudio.com) (and forks) extension provides support for the [FriCAS Computer Algebra System](https://fricas.github.io/). A lot of features require [jlFriCAS](https://github.com/gvanuxem/jlfricas) though, jlFriCAS includes a [Julia](https://julialang.org/) interface. See below.

![Capture1](https://github.com/user-attachments/assets/6bf2fd53-3b26-403d-8ce7-bae964ac98c0)

## Documentation

![Capture2](https://github.com/user-attachments/assets/86c314f7-e4c1-4437-80c1-7c2e43fef1d1)

## Code navigation

![Capture3](https://github.com/user-attachments/assets/52a95ce2-a6a2-42d9-8117-aac7d8385aae)

## Jupyter Notebooks support

![Capture4](https://github.com/user-attachments/assets/fe5b5ca3-eea4-49c2-b797-3ee341dd57e8)


## Getting started

### Building the extension
1. Clone the repository:
    git clone  https://github.com/gvanuxem/fricas-vscode
2. Install npm for your distro/system (Node.js package manager)
3. Install vsce using npm:
    * Run `sudo npm install -g @vscode/vsce` in a terminal.
4. Install required node modules:
    * Run `npm install` in the root directory
5. Build the extension:
    * Run `vsce package`

### Installing FriCAS/VSCode extension
1. Install jlFriCAS for your platform: https://github.com/gvanuxem/jlfricas
2. Install VS Code for your platform: https://code.visualstudio.com/download or
    install the open source version, on a Debian-based system issue
    <code>sudo apt install code-oss</code> in a terminal. At the end of this step you
    should be able to start VS Code.
3.  1. Start VS Code.
    2. Inside VS Code, go to the extensions view either by
        executing the ``View: Show Extensions`` command (click View->Command Palette...)
        or by clicking on the extension icon on the left side of the VS Code
        window.
    3. In the extensions view, click at the top right, the three dots  ``...``
       and choose ``Install from VSIX...`` You will be able to choose
       the ``language-fricas-*.vsix`` VSIX file. Or in the ``Command  Palette...``
       execute ``Extensions: Install from VSIX...`` and choose the extension.
    4. Alternatively, you can issue in a VSCode Terminal `code --install-extension language-fricas-*.*.*-alpha.vsix` (resp. `antigravity` instead of `code` for Antigravity) in the directory where you saved the VSIX file.


### Configure the FriCAS extension

If you have installed FriCAS into a standard location on Mac or Windows, or
if the FriCAS binary is on your ``PATH``, the FriCAS VS Code extension should
automatically find your FriCAS installation and you should not need to
configure anything.

If the extension does not find your FriCAS installation automatically, or
if you want to use a different FriCAS installation than the default one,
you can set the ``fricas.executablePath`` to point to the FriCAS executable
that the extension should use. In that case the
extension will always use that version of FriCAS. To edit your configuration
settings, execute the ``Preferences: Open User Settings`` command (you can
also access it via the menu ``File->Preferences->Settings``), and
then make sure your user settings include the ``fricas.executablePath``
setting. The format of the string should follow your platform specific
conventions, and be aware that the backlash ``\`` is the escape character
in JSON, so you need to use ``\\`` as the path separator character on Windows.

## Features

The extension currently provides:

* ``done`` syntax highlighting
* ``work in progress`` FriCAS specific commands
* ``done`` integrated FriCAS REPL (require FriCAS with MCP support)
* ``done`` Jupyter Notebooks support (require FriCAS with MCP support and [jfricas](https://github.com/fricas/jfricas))
* ``done`` code completion
* ``done`` documentation navigation/search
* ``done`` hover help (require FriCAS with MCP support)
* ``done`` code navigation
* ``done`` integrated plots (require jlFriCAS with MCP support)


## Questions, Feature requests and contributions

1. If you face any issues, please open an issue [here](https://github.com/gvanuxem/fricas-vscode/issues).
2. If there is already an issue opened related to yours, please leave an upvote/downvote on the issue.
3. Contributions are always welcome!

## Trademark notice

1. Google is a registered trademark of Google Inc.  All rights reserved.
