### Added

- **Audit log** in the Administration view: the journal filtered and paged by the server, with the merge request and
  ticket of each change, and its CSV export (#24).
- Routes `GET /api/gcp-api-allowlist/v1/super/audit` and `…/super/audit.csv`, for
  `gcp.apiallowlist.admin.manage` (#24).

### To do when you upgrade

- Holders of `gcp.apiallowlist.admin.manage` can now read and export the audit log, which holds e-mail addresses and
  the reasons users typed (#24).
