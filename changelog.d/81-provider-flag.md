### Changed

- With a GitOps provider of your own that does not declare `honoursExpectedVersions`, auto-merge is no longer announced
  nor named in the change request; the backend warns at start (#81).
- A refusal of the Git provider says what to look at (a linked file, the token's rights, a repository rule) instead of
  "the GitOps provider failed", in the answer, the log and the audit (#81).

### To do when you upgrade

- Shared foundation `gcp-core` moved to commit `dd90eec`: use it on every gcp-core line.
- Check the Git provider's token before switching shadow mode off: planning a change needs GitLab `read_api`, or GitHub
  **Contents: read** and **Metadata: read**, and shadow mode does not test it (`HOW_TO_INTEGRATE.md` › Token rights of
  the Git provider).
