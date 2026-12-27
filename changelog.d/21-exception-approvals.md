### Added

- An **Administration** view, for `gcp.apiallowlist.admin.manage`: the exception requests (server-paged, filtered by
  project), approval with an optional last day, rejection with a reason the requester reads; the requester is told (#21).
- In shadow mode or with sample data a decision has no effect outside the plugin and an approval leaves no active
  exception (#21).
- An approval says whether the exception expires; a request whose approval left a merge request open cannot be
  rejected until it is closed (#21).
- Routes `GET /api/gcp-api-allowlist/v1/me`, `GET …/super/exceptions`, `POST …/super/exceptions/:id/approve` and
  `…/reject` (#21).

### To do when you upgrade

- Check who holds `gcp.apiallowlist.admin.manage` in your permission policy: it now opens the merge request of an
  approved exception. To have the requester told, configure `gcpCore.notifications` (#21).
