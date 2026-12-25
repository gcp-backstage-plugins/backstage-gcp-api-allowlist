### Fixed

- `repositoryCheck.checked` is `true` only when the repository answered about the change; else the page says that it
  could not be checked (#94).
- A dry run gives its reads of the repository 30 seconds together, instead of 20 seconds each (#94).
- The page no longer says both that a change waits for a review and that it would be refused (#94).
