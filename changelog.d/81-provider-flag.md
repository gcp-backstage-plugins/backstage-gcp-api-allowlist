### Changed

- With a GitOps provider of your own that does not declare `honoursExpectedVersions`, auto-merge is no longer announced
  nor named in the change request; the backend warns at start (#81).

### To do when you upgrade

- Shared foundation `gcp-core` moved to commit `dd90eec`: use it on every gcp-core line.
- Check the Git provider's token: planning a change, in shadow mode too, needs GitLab `read_api`, or GitHub
  **Contents: read** and **Metadata: read** (`HOW_TO_INTEGRATE.md` › Token rights of the Git provider).
