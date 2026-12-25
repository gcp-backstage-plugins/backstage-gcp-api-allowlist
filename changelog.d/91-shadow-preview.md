### Changed

- A dry run in shadow mode now goes through gcp-core's preview when `gcpCore.shadowMode` is on: a missing read right or
  a linked file fails it, with the same words as a real send; nothing is written (#91).

### To do when you upgrade

- A dry run that passed before may now fail: that is what a real send would have met. It does not test write rights
  nor repository rules (`HOW_TO_INTEGRATE.md` › Token rights of the Git provider).
