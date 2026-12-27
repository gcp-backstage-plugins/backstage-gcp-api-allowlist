### Added

- A navigation entry, **API allowlist**, appears for every user on upgrade in apps that discover plugins (#20). The
  playbook says how to rename, move or hide it.
- Sample data is said on the page, in the API (`sampleData`) and in the start log: with the plugin's simulator or
  gcp-core's simulated clients, the states and the drift are invented (#15).

### Changed

- Why an API is locked on or off is written under it, not only in a tooltip (#16).
- On a phone, each API shows with its action, without sideways scrolling (#16).

### Fixed

- With `gcpApiAllowlist.simulated: true`, a change can be sent: it is recorded as a dry run, with no Git settings. The
  playbook's "try it" settings use a catalog with APIs and let you change the simulated projects (#17).
