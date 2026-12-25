### Added

- `POST …/changes` in shadow mode and `POST …/changes/preview` answer `repositoryCheck`: whether the Git repository
  could be read, why the change would be refused, and what no read can test (`notChecked`). The page says it (#91).

### Changed

- A dry run, whichever shadow switch is on, asks gcp-core's read-only preview: a missing read right, a linked file or
  directory or a taken branch fails it as a real send would; nothing is written (#91).
- With auto-merge on, no merge is announced for a change the Git provider would refuse (#91).
- A linked directory answers `409` `iac-file-link`, like a linked file. New `reason` values: `iac-file-unreadable`,
  `change-conflict`, `request-refused`, `rate-limited`, `forge-error`, `provider-misconfigured` (#91).

### To do when you upgrade

- Move the `gcp-core` lines of your `resolutions` to `a09edd3`, `gcp-core-backend` included (#91).
- A dry run that passed before may now fail: that is what a real send would have met. It does not test write rights
  nor repository rules (`HOW_TO_INTEGRATE.md` › Token rights of the Git provider) (#91).
