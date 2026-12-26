### Fixed

- With a simulated Git provider, gcp-core's default included, a dry run says that the provider is simulated and that
  nothing was tested, and names the configuration to set, instead of saying that the repository was read or that the
  file is missing (#97).

### To do when you upgrade

- API clients: with a simulated Git provider, a change the simulator holds no file for now fails with
  `details.reason: provider-simulated` (with `details.simulated.configure`), not `iac-file-missing` or `iac-file-empty`.
  `details.reason` is an open list: treat a value you do not know as a refusal (#97).
