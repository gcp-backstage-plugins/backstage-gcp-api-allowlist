### Added

- A navigation entry for the page in apps that discover plugins (#20).

### Changed

- Why an API is locked on or off is written under it, not only in a tooltip (#16).

### Fixed

- With `gcpApiAllowlist.simulated: true`, a change can be sent: it is recorded as a dry run, with no Git settings. The
  playbook's "try it" settings use a catalog with APIs and let you change the simulated projects (#17).
