# GitHub Copilot CLI

Runs GitHub's Copilot CLI as a route, its tool calls served by Beethoven.

A plugin for [Beethoven](https://github.com/beethovenstudios). This repository is the plugin folder itself: Beethoven installs it as `plugins/copilot_cli/`.

It requires the `cli_host` plugin.

Beethoven trusts this plugin when the folder's digest is the one its plugin list (`files/config/plugins.ini` in Beethoven's repository) names for this release. A change is offered by a pull request here; a new release is listed by a pull request to that list.

Licensed under the Apache License, Version 2.0 (see `LICENSE`).
